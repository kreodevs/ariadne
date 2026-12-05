/**
 * Servicio de ejecución Cypher y formateo de resultados para el chat.
 * Usa cliente Falkor compartido + semáforo de concurrencia (evita Max pending queries exceeded).
 */

import { Injectable, Logger } from '@nestjs/common';
import { guardCypherQuery } from 'ariadne-common';
import { graphNameForProject, isProjectShardingEnabled } from '../pipeline/falkor';
import { FalkorClientService } from '../pipeline/falkor-client.service';
import { AsyncSemaphore } from '../pipeline/async-semaphore';
import { RepositoriesService } from '../repositories/repositories.service';
import { ProjectsService } from '../projects/projects.service';

function falkorQueryConcurrency(): number {
  const raw = process.env.FALKOR_QUERY_CONCURRENCY?.trim();
  const n = raw ? parseInt(raw, 10) : 6;
  if (!Number.isFinite(n) || n < 1) return 6;
  return Math.min(n, 32);
}

@Injectable()
export class ChatCypherService {
  private readonly logger = new Logger(ChatCypherService.name);
  private readonly querySemaphore = new AsyncSemaphore(falkorQueryConcurrency());

  constructor(
    private readonly repos: RepositoriesService,
    private readonly projects: ProjectsService,
    private readonly falkor: FalkorClientService,
  ) {}

  /**
   * Excluye skills/IDE y node_modules del muestreo (no afecta COUNT).
   * `pathExpr` debe ser una expresión Cypher válida (p. ej. `n.path`, `f.path`).
   */
  private static wherePathNotGraphNoise(pathExpr: string): string {
    const p = `toLower(coalesce(toString(${pathExpr}), ''))`;
    return `(
      ${p} = ''
      OR NOT (
        ${p} STARTS WITH '.antigravity/'
        OR ${p} STARTS WITH '.cursor/'
        OR ${p} STARTS WITH '.trae/'
        OR ${p} STARTS WITH '.gemini/'
        OR ${p} STARTS WITH '.vscode/'
        OR ${p} CONTAINS '/.cursor/'
        OR ${p} CONTAINS '/.antigravity/'
        OR ${p} CONTAINS '/node_modules/'
      )
    )`;
  }

  /**
   * Excluye de **muestras** (File/Function/archivos en joins) documentación suelta, scripts de repo,
   * lockfiles y configs de tooling que no aportan a “arquitectura de código”. No afecta COUNT.
   */
  /** Mantener criterio alineado con `chat-evidence-path-filter.isNonSourceEvidenceNoisePath`. */
  private static wherePathNotNonSourceEvidenceNoise(pathExpr: string): string {
    const p = `toLower(coalesce(toString(${pathExpr}), ''))`;
    return `(
      ${p} = ''
      OR NOT (
        ${p} ENDS WITH '.md'
        OR ${p} ENDS WITH '.mdx'
        OR ${p} ENDS WITH '.rst'
        OR ${p} STARTS WITH 'docs/'
        OR ${p} STARTS WITH 'documents/'
        OR ${p} STARTS WITH 'scripts/'
        OR ${p} STARTS WITH 'prompts/'
        OR ${p} STARTS WITH 'ariadne-internal/'
        OR ${p} STARTS WITH '.github/'
        OR ${p} CONTAINS '/__tests__/'
        OR ${p} CONTAINS '/__mocks__/'
        OR ${p} CONTAINS '/coverage/'
        OR ${p} CONTAINS '/playwright-report/'
        OR ${p} CONTAINS '.stories.'
        OR ${p} CONTAINS '/e2e/'
        OR ${p} CONTAINS '/tests/'
        OR ${p} CONTAINS '/test/'
        OR ${p} = 'package.json'
        OR ${p} = 'package-lock.json'
        OR ${p} = 'pnpm-lock.yaml'
        OR ${p} = 'yarn.lock'
        OR ${p} = 'openapi.json'
        OR ${p} ENDS WITH '/openapi.json'
        OR ${p} STARTS WITH 'eslint'
        OR ${p} STARTS WITH 'playwright.'
        OR ${p} STARTS WITH 'postcss.'
        OR ${p} STARTS WITH 'tailwind.'
        OR ${p} STARTS WITH 'vite.'
        OR ${p} STARTS WITH 'vitest.'
        OR ${p} STARTS WITH 'jest.'
        OR ${p} STARTS WITH 'webpack.'
        OR ${p} STARTS WITH 'rollup.'
        OR ${p} STARTS WITH 'biome.'
        OR ${p} STARTS WITH 'ecosystem.'
        OR ${p} CONTAINS 'fix-eslint-warnings'
      )
    )`;
  }

  /** Prioriza carpetas de código antes que raíz genérica (mejor evidencia con LIMIT). */
  private static orderByArchitecturePath(pathAlias: string): string {
    const p = `toLower(coalesce(toString(${pathAlias}), ''))`;
    return `ORDER BY CASE
      WHEN ${p} STARTS WITH 'src/' THEN 0
      WHEN ${p} STARTS WITH 'apps/' THEN 1
      WHEN ${p} STARTS WITH 'packages/' THEN 2
      WHEN ${p} STARTS WITH 'lib/' THEN 3
      WHEN ${p} STARTS WITH 'server/' THEN 3
      WHEN ${p} STARTS WITH 'api/' THEN 3
      ELSE 9
    END, ${pathAlias}`;
  }

  private static dedupeSampleRows(rows: unknown[]): unknown[] {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const row of rows) {
      const key = JSON.stringify(row);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
    return out;
  }

  private async resolveProjectIdForRepo(repoId: string): Promise<string> {
    const ids = await this.repos.getProjectIdsForRepo(repoId);
    return ids[0] ?? repoId;
  }

  /** Prefijos típicos de monorepos para muestreo estratificado (evita sesgo alfabético hacia apps/admin). */
  private static MONOREPO_PREFIXES = ['apps/admin', 'apps/api', 'apps/worker', 'apps/web', 'packages/'];

  /** Resumen por projectId directo (multi-root). Usado por analyzeByProject. */
  async getGraphSummaryForProject(
    projectId: string,
    full = true,
    /** Si >0, LIMIT por label en muestras (counts sin cambio). raw_evidence lo usa vía retriever. */
    sampleCap?: number,
  ): Promise<{
    counts: Record<string, number>;
    samples: Record<string, unknown[]>;
  }> {
    return this.getGraphSummaryInternal(projectId, full, undefined, sampleCap);
  }

  /** Resumen de lo indexado en FalkorDB. full=true (default) devuelve todos los ítems (sin LIMIT); full=false: muestras estratificadas por apps/ para monorepos. */
  async getGraphSummary(
    repositoryId: string,
    full = true,
    repoScoped = false,
    sampleCap?: number,
  ): Promise<{
    counts: Record<string, number>;
    samples: Record<string, unknown[]>;
  }> {
    const repo = await this.repos.findOne(repositoryId);
    const projectId = await this.resolveProjectIdForRepo(repo.id);
    const repoIdFilter = repoScoped ? repo.id : undefined;
    return this.getGraphSummaryInternal(projectId, full, repoIdFilter, sampleCap);
  }

  private async getGraphSummaryInternal(
    projectId: string,
    full = true,
    repoIdFilter?: string,
    sampleCap?: number,
  ): Promise<{
    counts: Record<string, number>;
    samples: Record<string, unknown[]>;
  }> {
    // Hold one concurrency slot for the whole summary (many sequential GRAPH.QUERY).
    return this.querySemaphore.run(() =>
      this.runGraphSummaryInternal(projectId, full, repoIdFilter, sampleCap),
    );
  }

  private async runGraphSummaryInternal(
    projectId: string,
    full = true,
    repoIdFilter?: string,
    sampleCap?: number,
  ): Promise<{
    counts: Record<string, number>;
    samples: Record<string, unknown[]>;
  }> {

    const client = await this.falkor.getClient();

    const defaultRowLimit = full ? '' : ' LIMIT 12';
    const rowLimit =
      sampleCap != null && sampleCap > 0
        ? ` LIMIT ${Math.min(2000, Math.max(8, Math.floor(sampleCap)))}`
        : defaultRowLimit;
    const limitPerPrefix = full ? '' : ' LIMIT 4';
    const noiseN = ChatCypherService.wherePathNotGraphNoise('n.path');
    const noiseF = ChatCypherService.wherePathNotGraphNoise('f.path');
    const noiseSource = ChatCypherService.wherePathNotGraphNoise('n.sourcePath');
    const noiseSpec = ChatCypherService.wherePathNotGraphNoise('n.specPath');
    const archN = ChatCypherService.wherePathNotNonSourceEvidenceNoise('n.path');
    const archF = ChatCypherService.wherePathNotNonSourceEvidenceNoise('f.path');
    const labels = [
      'File',
      'Component',
      'Function',
      'Model',
      'OpenApiOperation',
      'StrapiContentType',
      'StrapiRoute',
      'StrapiController',
      'StrapiService',
      'ApiClientReference',
      'Route',
      'Hook',
      'Context',
      'DomainConcept',
      'Prop',
      'NestController',
      'NestService',
      'NestModule',
    ];
    const counts: Record<string, number> = {};
    const samples: Record<string, unknown[]> = {};

    const wn = repoIdFilter ? ' AND n.repoId = $repoIdFilter' : '';
    const wfn = repoIdFilter ? ' AND f.repoId = $repoIdFilter AND n.repoId = $repoIdFilter' : '';

    const shardContexts = await this.projects.getCypherShardContexts(projectId, {
      includeSiblingProjects: !repoIdFilter,
    });

    try {
      for (const shard of shardContexts.length > 0
        ? shardContexts
        : [{ graphName: graphNameForProject(isProjectShardingEnabled() ? projectId : undefined), cypherProjectId: projectId }]) {
        const graph = client.selectGraph(shard.graphName);
        const pid = shard.cypherProjectId;
        const params: Record<string, string> = { projectId: pid };
        if (repoIdFilter) params.repoIdFilter = repoIdFilter;

        for (const label of labels) {
          const countRes = await graph.query(
            `MATCH (n:${label}) WHERE n.projectId = $projectId${wn} RETURN count(n) as c`,
            { params },
          );
          const count = ((countRes as { data?: [{ c: number }] })?.data?.[0]?.c) ?? 0;
          if (count > 0) {
            counts[label] = (counts[label] ?? 0) + count;

            const pathLabels = ['File', 'Component', 'Function', 'Model', 'Route', 'NestController', 'NestService', 'NestModule'];
            const useStratified = !full && pathLabels.includes(label);

            let stratifiedMerged: Record<string, unknown>[] = [];
            if (useStratified) {
              const seen = new Set<string>();
              for (const prefix of ChatCypherService.MONOREPO_PREFIXES) {
                let q: string;
                if (label === 'File') {
                  q = `MATCH (n:File) WHERE n.projectId = $projectId${wn} AND n.path STARTS WITH $prefix AND ${noiseN} AND ${archN} RETURN n.path as path ${ChatCypherService.orderByArchitecturePath('n.path')}${limitPerPrefix}`;
                } else if (label === 'Component') {
                  q = `MATCH (f:File)-[:CONTAINS]->(n:Component) WHERE n.projectId = $projectId AND f.projectId = $projectId${wfn} AND f.path STARTS WITH $prefix AND ${noiseF} AND ${archF} RETURN f.path as path, n.name as name ORDER BY f.path, n.name${limitPerPrefix}`;
                } else if (label === 'Function') {
                  q = `MATCH (n:Function) WHERE n.projectId = $projectId${wn} AND n.path STARTS WITH $prefix AND ${noiseN} AND ${archN} RETURN n.path as path, n.name as name ORDER BY n.path, n.name${limitPerPrefix}`;
                } else if (label === 'Model') {
                  q = `MATCH (n:Model) WHERE n.projectId = $projectId${wn} AND n.path STARTS WITH $prefix AND ${noiseN} RETURN n.path as path, n.name as name ORDER BY n.path, n.name${limitPerPrefix}`;
                } else if (label === 'Route') {
                  q = `MATCH (n:Route) WHERE n.projectId = $projectId${wn} AND n.path STARTS WITH $prefix AND ${noiseN} RETURN n.path as path, n.componentName as componentName ORDER BY n.path${limitPerPrefix}`;
                } else {
                  q = `MATCH (n:${label}) WHERE n.projectId = $projectId${wn} AND n.path STARTS WITH $prefix AND ${noiseN} RETURN n.name as name, n.path as path ORDER BY n.path, n.name${limitPerPrefix}`;
                }
                try {
                  const res = await graph.query(q, { params: { ...params, prefix } });
                  const rows = (res as { data?: Record<string, unknown>[] })?.data ?? [];
                  for (const row of rows) {
                    const key = (row.path ?? row.name ?? JSON.stringify(row)) as string;
                    if (!seen.has(key)) {
                      seen.add(key);
                      stratifiedMerged.push(row);
                    }
                  }
                } catch {
                  /* prefix sin resultados, seguir */
                }
              }
              if (stratifiedMerged.length > 0) {
                samples[label] = [...(samples[label] ?? []), ...stratifiedMerged];
              }
            }

            const needDefaultSamples = !useStratified || stratifiedMerged.length === 0;
            if (needDefaultSamples) {
              let sampleQuery: string;
              if (label === 'File')
                sampleQuery = `MATCH (n:File) WHERE n.projectId = $projectId${wn} AND ${noiseN} AND ${archN} RETURN n.path as path ${ChatCypherService.orderByArchitecturePath('n.path')}${rowLimit}`;
              else if (label === 'Component')
                sampleQuery = `MATCH (f:File)-[:CONTAINS]->(n:Component) WHERE n.projectId = $projectId AND f.projectId = $projectId${wfn} AND ${noiseF} AND ${archF} RETURN f.path as path, n.name as name ORDER BY f.path, n.name${rowLimit}`;
              else if (label === 'Function')
                sampleQuery = `MATCH (n:Function) WHERE n.projectId = $projectId${wn} AND ${noiseN} AND ${archN} RETURN n.path as path, n.name as name, n.endpointCalls as endpointCalls ORDER BY n.path, n.name${rowLimit}`;
              else if (label === 'Model') sampleQuery = `MATCH (n:Model) WHERE n.projectId = $projectId${wn} AND ${noiseN} RETURN n.path as path, n.name as name ORDER BY n.path, n.name${rowLimit}`;
              else if (label === 'Route') sampleQuery = `MATCH (n:Route) WHERE n.projectId = $projectId${wn} AND ${noiseN} RETURN n.path as path, n.componentName as componentName ORDER BY n.path${rowLimit}`;
              else if (label === 'Hook') sampleQuery = `MATCH (n:Hook) WHERE n.projectId = $projectId${wn} RETURN n.name as name ORDER BY n.name${rowLimit}`;
              else if (label === 'Context')
                sampleQuery = `MATCH (f:File)-[:CONTAINS]->(n:Context) WHERE n.projectId = $projectId AND f.projectId = $projectId${wfn} AND ${noiseF} AND ${archF} RETURN n.name as name, f.path as path ORDER BY n.name, f.path${rowLimit}`;
              else if (label === 'DomainConcept') sampleQuery = `MATCH (n:DomainConcept) WHERE n.projectId = $projectId${wn} AND ${noiseSource} RETURN n.name as name, n.category as category, n.sourcePath as path ORDER BY n.category, n.name${rowLimit}`;
              else if (label === 'OpenApiOperation') {
                /** Ver `openapi-spec-ingest.ts`: method, pathTemplate, specPath (sin concat `+` por compat Falkor). */
                sampleQuery = `MATCH (n:OpenApiOperation) WHERE n.projectId = $projectId${wn} AND ${noiseSpec} RETURN n.method AS method, n.pathTemplate AS pathTemplate, n.specPath AS specPath ORDER BY n.specPath, n.pathTemplate, n.method${rowLimit}`;
              } else if (label === 'StrapiContentType') {
                sampleQuery = `MATCH (n:StrapiContentType) WHERE n.projectId = $projectId${wn} RETURN n.path AS path, n.name AS name, n.strapiUid AS strapiUid ORDER BY n.path${rowLimit}`;
              } else if (label === 'StrapiRoute') {
                sampleQuery = `MATCH (n:StrapiRoute) WHERE n.projectId = $projectId${wn} RETURN n.method AS method, n.routePath AS routePath, n.apiName AS apiName ORDER BY n.routePath, n.method${rowLimit}`;
              } else if (label === 'ApiClientReference') {
                sampleQuery = `MATCH (n:ApiClientReference) WHERE n.projectId = $projectId${wn} RETURN n.apiPath AS apiPath, n.filePath AS filePath ORDER BY n.apiPath${rowLimit}`;
              } else if (label === 'StrapiController' || label === 'StrapiService') {
                sampleQuery = `MATCH (n:${label}) WHERE n.projectId = $projectId${wn} RETURN n.path AS path, n.name AS name, n.apiName AS apiName ORDER BY n.path, n.name${rowLimit}`;
              } else if (label === 'Prop') {
                sampleQuery = `MATCH (n:Prop) WHERE n.projectId = $projectId${wn} RETURN n.name AS name, coalesce(n.componentName, '') AS path ORDER BY n.componentName, n.name${rowLimit}`;
              } else sampleQuery = `MATCH (n:${label}) WHERE n.projectId = $projectId${wn} AND ${noiseN} AND ${archN} RETURN n.name as name, n.path as path ORDER BY n.path, n.name${rowLimit}`;

              const sampleRes = await graph.query(sampleQuery, { params });
              const chunk = (sampleRes as { data?: Record<string, unknown>[] })?.data ?? [];
              const prevLen = (samples[label] ?? []).length;
              samples[label] = [...(samples[label] ?? []), ...chunk];

              if (
                label === 'Component' &&
                count > 0 &&
                (samples[label] ?? []).length === prevLen
              ) {
                const fb = await graph.query(
                  `MATCH (n:Component) WHERE n.projectId = $projectId${wn} RETURN n.name as name, '' as path ORDER BY n.name${rowLimit}`,
                  { params },
                );
                samples[label] = [...(samples[label] ?? []), ...((fb as { data?: Record<string, unknown>[] })?.data ?? [])];
              }
            }

            if (full && label === 'Hook') {
              const byName = new Map<string, { name: string; path?: string }>();
              for (const row of samples[label] as Array<{ name: string; path?: string }>) {
                if (!byName.has(row.name)) byName.set(row.name, { name: row.name, path: row.path });
              }
              samples[label] = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
            }
          }
        }
      }
    } catch (err) {
      this.logger.warn(
        `getGraphSummaryInternal failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }

    for (const k of Object.keys(samples)) {
      samples[k] = ChatCypherService.dedupeSampleRows(samples[k] ?? []);
    }

    return { counts, samples };
  }

  /** Ejecuta una query Cypher en FalkorDB con projectId como param. */
  async executeCypher(
    projectId: string,
    cypher: string,
    extraParams?: Record<string, unknown>,
    options?: { limit?: number; appendLimit?: boolean },
  ): Promise<unknown[]> {
    const guarded = guardCypherQuery(cypher, {
      projectId,
      limit: options?.limit ?? 50,
      appendLimit: options?.appendLimit ?? true,
    });
    const guardedCypher = guarded.query;

    return this.querySemaphore.run(async () => {
      const client = await this.falkor.getClient();
      const contexts = await this.projects.getCypherShardContexts(projectId);
      const shards =
        contexts.length > 0
          ? contexts
          : [
              {
                graphName: graphNameForProject(isProjectShardingEnabled() ? projectId : undefined),
                cypherProjectId: projectId,
              },
            ];
      const merged: unknown[] = [];
      const seen = new Set<string>();
      try {
        for (const s of shards) {
          const graph = client.selectGraph(s.graphName);
          const params = { ...guarded.params, ...extraParams, projectId: s.cypherProjectId };
          const res = await graph.query(guardedCypher, { params });
          const rows = (res as { data?: Record<string, unknown>[] })?.data ?? [];
          for (const row of rows) {
            const key = JSON.stringify(row);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(row);
          }
        }
        return merged;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/max pending queries/i.test(msg) || /socket closed/i.test(msg)) {
          this.logger.warn(`Falkor query pressure (${msg}); resetting client`);
          await this.falkor.reset();
        }
        throw err;
      }
    });
  }

  /** Ejecuta Cypher sin params (para vector query con vecf32 inline). */
  /** Cypher sin params (p. ej. vector). Con sharding, indica el projectId del shard. */
  async executeCypherRaw(cypher: string, shardProjectId?: string): Promise<unknown[]> {
    return this.querySemaphore.run(async () => {
      const client = await this.falkor.getClient();
      try {
        const graph = client.selectGraph(
          graphNameForProject(
            isProjectShardingEnabled() && shardProjectId ? shardProjectId : undefined,
          ),
        );
        const res = await graph.query(cypher);
        return (res as { data?: Record<string, unknown>[] })?.data ?? [];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/max pending queries/i.test(msg) || /socket closed/i.test(msg)) {
          this.logger.warn(`Falkor raw query pressure (${msg}); resetting client`);
          await this.falkor.reset();
        }
        throw err;
      }
    });
  }

  /** Formatea resultados para lectura humana (sin JSON crudo). Sin `max`: todas las filas (comportamiento por defecto en chat/MCP). */
  formatResultsHuman(rows: unknown[], max?: number): string {
    if (rows.length === 0) return '';
    const cap = max ?? rows.length;
    const arr = rows.slice(0, cap) as Record<string, unknown>[];
    const rawKeys = Array.from(new Set(arr.flatMap((r) => Object.keys(r)))).filter((k) => k !== 'projectId');
    const norm = (r: Record<string, unknown>) => {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(r)) {
        const clean = k.replace(/^(fn|f|c|r|dc)\./, '');
        out[clean] = r[k];
      }
      return out;
    };
    const keys = rawKeys.map((k) => k.replace(/^(fn|f|c|r|dc)\./, ''));

    const hasDomainConcept = keys.some((k) => k === 'category') && keys.some((k) => k === 'name');
    if (hasDomainConcept && arr.length > 5) {
      const byCategory = new Map<string, string[]>();
      for (const r of arr.map(norm)) {
        const name = String(r.name ?? '');
        const cat = String(r.category ?? 'concepto');
        if (!byCategory.has(cat)) byCategory.set(cat, []);
        byCategory.get(cat)!.push(name);
      }
      const lines: string[] = [];
      for (const [cat, names] of byCategory) {
        const uniq = Array.from(new Set(names));
        lines.push(`**${cat}**: ${uniq.join(', ')}`);
      }
      const more = rows.length > cap ? `\n\n_… ${rows.length - cap} conceptos más (usa el chat para tipos de cotización)_` : '';
      return lines.join('\n') + more;
    }

    const hasPath = keys.some((k) => k === 'path' || k === 'file');
    const hasName = keys.some((k) => k === 'name' || k === 'component');
    const hasUsos = keys.some((k) => k === 'usos');

    if (hasPath && hasName) {
      const byPath = new Map<string, string[]>();
      for (const r of arr.map(norm)) {
        const path = String(r.path ?? r.file ?? '');
        const name = String(r.name ?? r.component ?? '');
        const usos = r.usos != null ? ` (${r.usos} usos)` : '';
        if (!byPath.has(path)) byPath.set(path, []);
        byPath.get(path)!.push(name + usos);
      }
      const lines: string[] = [];
      for (const [path, names] of byPath) {
        const short = path.split('/').pop() ?? path;
        lines.push(`**${short}**\n  ${names.join(', ')}`);
      }
      const more = rows.length > cap ? `\n\n_… y ${rows.length - cap} más_` : '';
      return lines.join('\n\n') + more;
    }

    if (keys.length <= 3) {
      const lines = arr.map((r) => {
        const n = norm(r);
        return keys.map((k) => String(n[k] ?? '—')).join(' · ');
      });
      return lines.join('\n') + (rows.length > cap ? `\n\n_… y ${rows.length - cap} más_` : '');
    }

    return arr.map((r) => JSON.stringify(norm(r))).join('\n') + (rows.length > cap ? `\n\n_… y ${rows.length - cap} más_` : '');
  }

  /** Tabla markdown genérica (listados de chat sin sintetizador). */
  formatGenericMarkdownTable(
    rows: Record<string, unknown>[],
    columns: Array<{ key: string; label: string; max?: number }>,
  ): string {
    if (rows.length === 0) return '_Sin filas._';
    const esc = (v: unknown, max = 220): string => {
      const s = v === null || v === undefined ? '—' : String(v);
      const t = s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
      return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
    };
    const header = `| ${columns.map((c) => c.label).join(' | ')} |`;
    const sep = `| ${columns.map(() => '---').join(' | ')} |`;
    const body = rows.map((r) => {
      const cells = columns.map((c) => {
        const raw = esc(r[c.key], c.max ?? 220);
        return c.key === 'routePath' || c.key === 'apiPath' || c.key === 'path' || c.key === 'file'
          ? `\`${raw}\``
          : raw;
      });
      return `| ${cells.join(' | ')} |`;
    });
    return [header, sep, ...body].join('\n');
  }

  /** Tabla markdown de Component (listados completos; una fila por componente indexado). */
  formatComponentsMarkdownTable(rows: Record<string, unknown>[]): string {
    if (rows.length === 0) return '_Sin filas._';
    const esc = (v: unknown, max = 220): string => {
      const s = v === null || v === undefined ? '—' : String(v);
      const t = s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
      return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
    };
    const legacy = (v: unknown): string => {
      if (v === null || v === undefined) return '—';
      if (typeof v === 'boolean') return v ? 'sí' : 'no';
      return esc(v, 32);
    };
    const hasType = rows.some((r) => {
      const x = r.type;
      return x != null && String(x).trim() !== '';
    });
    if (!hasType) {
      const lines = [
        '| Componente | repoId | Archivo | legacy |',
        '|------------|--------|---------|--------|',
        ...rows.map((r) => {
          const n = esc(r.name, 80);
          const rid = esc(r.repoId, 40);
          const p = esc(r.path, 220);
          const leg = legacy(r.isLegacy);
          return `| \`${n}\` | \`${rid}\` | \`${p}\` | ${leg} |`;
        }),
      ];
      return lines.join('\n');
    }
    const lines = [
      '| Componente | repoId | Archivo | tipo | legacy |',
      '|------------|--------|---------|------|--------|',
      ...rows.map((r) => {
        const n = esc(r.name, 80);
        const rid = esc(r.repoId, 40);
        const p = esc(r.path, 200);
        const ty = esc(r.type, 48);
        const leg = legacy(r.isLegacy);
        return `| \`${n}\` | \`${rid}\` | \`${p}\` | ${ty} | ${leg} |`;
      }),
    ];
    return lines.join('\n');
  }

  /** Tabla markdown: nombre + repo + path (Hooks u otros símbolos en archivo). */
  formatNameRepoPathMarkdownTable(rows: Record<string, unknown>[], nameHeader: string): string {
    if (rows.length === 0) return '_Sin filas._';
    const esc = (v: unknown, max = 220): string => {
      const s = v === null || v === undefined ? '—' : String(v);
      const t = s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
      return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
    };
    const lines = [
      `| ${nameHeader} | repoId | Archivo |`,
      '|--------------|--------|---------|',
      ...rows.map((r) => {
        const n = esc(r.name, 80);
        const rid = esc(r.repoId, 40);
        const p = esc(r.path, 220);
        return `| \`${n}\` | \`${rid}\` | \`${p}\` |`;
      }),
    ];
    return lines.join('\n');
  }

  /** Tabla markdown: Function (nombre, archivo, métricas opcionales). */
  formatFunctionsMarkdownTable(rows: Record<string, unknown>[]): string {
    if (rows.length === 0) return '_Sin filas._';
    const esc = (v: unknown, max = 200): string => {
      const s = v === null || v === undefined ? '—' : String(v);
      const t = s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
      return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
    };
    const hasCx = rows.some((r) => r.complexity != null && String(r.complexity).trim() !== '');
    const hasLoc = rows.some((r) => r.loc != null && String(r.loc).trim() !== '');
    if (!hasCx && !hasLoc) {
      return this.formatNameRepoPathMarkdownTable(rows, 'Función');
    }
    const lines = [
      '| Función | repoId | Archivo | complejidad | loc |',
      '|---------|--------|---------|-------------|-----|',
      ...rows.map((r) => {
        const n = esc(r.name, 64);
        const rid = esc(r.repoId, 36);
        const p = esc(r.path, 160);
        const cx = esc(r.complexity, 8);
        const loc = esc(r.loc, 8);
        return `| \`${n}\` | \`${rid}\` | \`${p}\` | ${cx} | ${loc} |`;
      }),
    ];
    return lines.join('\n');
  }

  /** DomainConcept indexados (concepto de dominio + categoría + archivo fuente). */
  formatDomainConceptsMarkdownTable(rows: Record<string, unknown>[]): string {
    if (rows.length === 0) return '_Sin filas._';
    const esc = (v: unknown, max = 200): string => {
      const s = v === null || v === undefined ? '—' : String(v);
      const t = s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
      return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
    };
    const lines = [
      '| Concepto | categoría | repoId | Archivo |',
      '|----------|-----------|--------|---------|',
      ...rows.map((r) => {
        const n = esc(r.name, 64);
        const cat = esc(r.category, 48);
        const rid = esc(r.repoId, 36);
        const p = esc(r.path, 160);
        return `| \`${n}\` | ${cat} | \`${rid}\` | \`${p}\` |`;
      }),
    ];
    return lines.join('\n');
  }
}
