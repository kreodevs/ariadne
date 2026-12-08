/**
 * Construye Cypher desde ParsedFile y ejecuta batch contra FalkorDB.
 * Incluye MERGE para File, Component, Function, Route, IMPORTS, CALLS, etc.
 * @module pipeline/producer
 */

import {
  cypherSafe,
  buildExportsMap,
  executeUnwindBatch,
  resolveCrossFileCalls,
  runCypherBatch,
  type GraphClient,
  type ResolvedCallInfo,
} from 'ariadne-common';
import type { ParsedFile } from './parser';
import { resolveTypeOrmTargetName } from './typeorm-schema.util';
import type { TsconfigPaths } from './tsconfig-resolve';
import { resolveWithTsconfig } from './tsconfig-resolve';
import type { StorybookDocumentationExtract } from './storybook-documentation';
import { STORYBOOK_MAX_EMBED_CHARS } from './storybook-documentation';
import { importInfosToStorybookBindings, isStorybookStoriesPath } from './storybook-csf-ast';
import { isNonSourceEvidenceNoisePath } from '../chat/chat-evidence-path-filter';
import { apiNameFromStrapiUid } from './strapi-uid-reference-extract';
import { flowRowsToCypher } from './flow-graph-index';
import type { ParsedFlowDef } from './flow-extract';

export type { GraphClient } from 'ariadne-common';

/** Candidatos de extensión para resolver imports sin extensión. */
const EXT_CANDIDATES = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
];

/**
 * TypeScript ESM escribe el import con la extensión de SALIDA (`./x.js`) aunque el archivo sea `x.ts`.
 * Mapa extensión escrita → extensiones de fuente posibles.
 */
const JS_TO_SOURCE_EXT: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/** Normaliza `.` y `..` de una ruta relativa al repo. `null` si sube por encima de la raíz. */
function normalizeRepoPath(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

function tryResolve(basePath: string, existingPaths: Set<string>): string | null {
  const normalized = basePath.replace(/\/index\.(js|jsx|ts|tsx)$/, '');
  const jsExt = /\.(?:js|jsx|mjs|cjs)$/.exec(basePath)?.[0];
  const stem = jsExt ? basePath.slice(0, -jsExt.length) : null;
  const variants = [
    basePath,
    ...(stem !== null ? (JS_TO_SOURCE_EXT[jsExt!] ?? []).map((ext) => stem + ext) : []),
    ...EXT_CANDIDATES.map((ext) => basePath + ext),
    ...EXT_CANDIDATES.map((ext) => normalized + ext),
  ];
  for (const p of variants) {
    if (existingPaths.has(p)) return p;
  }
  return null;
}

/** Une prefijo `@Controller('a')` y segmento `@Get('b')` en path tipo Nest (`/a/b`). */
function nestHttpFullPath(controllerRoute: string | null | undefined, routeSegment: string | undefined): string {
  const prefixParts = (controllerRoute ?? '').split('/').filter(Boolean);
  const segParts = routeSegment !== undefined ? routeSegment.split('/').filter(Boolean) : [];
  const parts = [...prefixParts, ...segParts];
  return parts.length ? `/${parts.join('/')}` : '/';
}

/** Resuelve alias @/ y @/* al path (p. ej. @/models/X -> {prefix}/src/models/X). */
function resolvePathAlias(specifier: string, fromPath: string): string[] {
  if (!specifier.startsWith('@/') && !specifier.startsWith('@')) return [];
  const suffix = specifier.startsWith('@/') ? specifier.slice(2) : specifier.slice(1);
  const parts = fromPath.split('/');
  const srcIdx = parts.indexOf('src');
  const root =
    srcIdx >= 0
      ? parts.slice(0, srcIdx).join('/') + '/'
      : parts.length > 1
        ? parts[0] + '/'
        : '';
  return [
    root + 'src/' + suffix,
    root + suffix,
    root + 'lib/' + suffix,
    root + 'app/' + suffix,
  ].filter(Boolean);
}

export interface ResolveImportPathOptions {
  tsconfig?: TsconfigPaths | null;
  /** Prefijo del repo (ej. "repo-slug/") para paths resueltos desde tsconfig */
  prefix?: string;
}

/**
 * Resuelve una ruta de import (./foo, @/models/foo) contra el conjunto de paths existentes.
 * Soporta: relativos, alias @/, y paths de tsconfig si se provee.
 */
export function resolveImportPath(
  fromPath: string,
  specifier: string,
  existingPaths: Set<string>,
  opts?: ResolveImportPathOptions | null,
): string | null {
  if (specifier.startsWith('.')) {
    const base = fromPath.slice(0, fromPath.lastIndexOf('/') + 1);
    const joined = normalizeRepoPath(base + specifier);
    return joined === null ? null : tryResolve(joined, existingPaths);
  }

  const prefix = opts?.prefix ?? fromPath.split('/').slice(0, 2).join('/') + '/';

  if (opts?.tsconfig) {
    for (const candidate of resolveWithTsconfig(specifier, opts.tsconfig, prefix)) {
      const r = tryResolve(candidate, existingPaths);
      if (r) return r;
    }
  }

  if (specifier.startsWith('@/') || specifier.startsWith('@')) {
    for (const candidate of resolvePathAlias(specifier, fromPath)) {
      const r = tryResolve(candidate, existingPaths);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Resuelve imports PascalCase del MDX a paths de archivo del repo (misma lógica que IMPORTS).
 * Si hay `storyMetaTargets` (component/of), solo enlaza esos nombres; si no, todos los PascalCase resolubles.
 */
export function collectResolvedStorybookTargets(
  docPath: string,
  sb: StorybookDocumentationExtract,
  existingPaths: Set<string>,
  opts?: ResolveImportPathOptions | null,
): Array<{ localName: string; targetPath: string }> {
  const out: Array<{ localName: string; targetPath: string }> = [];
  const seen = new Set<string>();
  const primary = new Set(sb.storyMetaTargets);
  const expandAllPascal = primary.size === 0;

  for (const b of sb.importBindings) {
    if (!/^[A-Z]/.test(b.localName)) continue;
    if (!expandAllPascal && !primary.has(b.localName)) continue;
    const resolved = resolveImportPath(docPath, b.specifier, existingPaths, opts);
    if (!resolved) continue;
    const key = `${b.localName}\0${resolved}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ localName: b.localName, targetPath: resolved });
  }
  return out;
}

/** Re-export para callers que importan desde producer. */
export { buildExportsMap, resolveCrossFileCalls } from 'ariadne-common';

export interface ChunkingContext {
  /** Commit SHA for webhook bridge and traceability */
  commitSha?: string | null;
}

/**
 * Genera las sentencias Cypher (MERGE) para un archivo parseado.
 * Path debe ser relativo al repo. Todos los nodos llevan projectId y repoId (multi-root).
 * @param parsed - Resultado del parser (parsed.path = path relativo al repo)
 * @param resolvedImportPaths - Paths resueltos de los imports (mismo repo, relativos)
 * @param allFilePaths - Todos los paths del repo en este sync
 * @param resolvedCalls - Llamadas cross-file resueltas
 * @param projectId - ID del proyecto (Project.id o repo.id si 1:1)
 * @param repoId - ID del repositorio (Repository.id)
 * @param context - commitSha opcional
 * @riskScore 95 — Lógica crítica del grafo; cambios afectan sync, webhooks, shadow. Probar con repo real.
 */
export function buildCypherForFile(
  parsed: ParsedFile,
  resolvedImportPaths: string[],
  allFilePaths: Set<string>,
  resolvedCalls: ResolvedCallInfo[] = [],
  projectId: string,
  repoId: string,
  context?: ChunkingContext,
  importResolveOpts?: ResolveImportPathOptions | null,
): string[] {
  const path = parsed.path;
  const ext = path.slice(path.lastIndexOf('.')) || '.js';
  const now = new Date().toISOString();
  const statements: string[] = [];
  const pid = cypherSafe(projectId);
  const rid = cypherSafe(repoId);

  const commitShaProp =
    context?.commitSha != null ? `, f.commitSha = ${cypherSafe(context.commitSha)}` : '';
  const fileRoleProp =
    parsed.fileRole != null ? `, f.fileRole = ${cypherSafe(parsed.fileRole)}` : '';
  statements.push(
    `MERGE (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET f.extension = ${cypherSafe(ext)}, f.lastScan = ${cypherSafe(now)}${commitShaProp}${fileRoleProp} ON MATCH SET f.extension = ${cypherSafe(ext)}, f.lastScan = ${cypherSafe(now)}${commitShaProp}${fileRoleProp}`,
  );
  statements.push(
    `MATCH (p:Project {projectId: ${pid}}) MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (p)-[:CONTAINS]->(f)`,
  );

  for (const c of parsed.components) {
    const descProp =
      c.description != null && c.description.trim()
        ? `, c.description = ${cypherSafe(c.description.trim())}`
        : '';
    const props = parsed.propsByComponent?.[c.name] ?? [];
    const propsContractProp = props.length
      ? `, c.propsContract = ${cypherSafe(JSON.stringify(props))}`
      : ', c.propsContract = null';
    const propsSummaryProp = props.length
      ? `, c.propsSummary = ${cypherSafe(JSON.stringify(props.map((p) => p.name)))}`
      : ', c.propsSummary = null';

    statements.push(
      `MERGE (c:Component {name: ${cypherSafe(c.name)}, path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET c.type = ${cypherSafe(c.type)}, c.isLegacy = ${c.isLegacy}${propsContractProp}${propsSummaryProp}${descProp} ON MATCH SET c.type = ${cypherSafe(c.type)}, c.isLegacy = ${c.isLegacy}${propsContractProp}${propsSummaryProp}${descProp}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (comp:Component {name: ${cypherSafe(c.name)}, path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(comp)`,
    );

    const hooksToLink = c.hooksUsed && c.hooksUsed.length > 0 ? c.hooksUsed : parsed.hooksUsed.map((h) => h.name);
    for (const hName of hooksToLink) {
      statements.push(`MERGE (h:Hook {name: ${cypherSafe(hName)}, projectId: ${pid}, repoId: ${rid}})`);
      statements.push(
        `MATCH (comp:Component {name: ${cypherSafe(c.name)}, path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (h:Hook {name: ${cypherSafe(hName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (comp)-[:USES_HOOK]->(h)`,
      );
    }

    const rendersToLink = c.renders && c.renders.length > 0 ? c.renders : parsed.renders.map((r) => r.componentName);
    for (const rName of rendersToLink) {
      if (rName === c.name) continue; // Previene autorreferencias y falsos ciclos circulares
      statements.push(`MERGE (child:Component {name: ${cypherSafe(rName)}, projectId: ${pid}, repoId: ${rid}})`);
      statements.push(
        `MATCH (parent:Component {name: ${cypherSafe(c.name)}, path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (child:Component {name: ${cypherSafe(rName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (parent)-[:RENDERS]->(child)`,
      );
    }
  }

  /** RENDERS desde `<Route element={<Page/>}/>`: el parser infiere `enclosingComponent`; si no, archivo mono-componente. */
  for (const r of parsed.routes ?? []) {
    const parents: string[] = [];
    if (
      r.enclosingComponent &&
      parsed.components.some((c) => c.name === r.enclosingComponent)
    ) {
      parents.push(r.enclosingComponent);
    } else if (parsed.components.length === 1) {
      parents.push(parsed.components[0]!.name);
    }
    for (const parentName of parents) {
      if (parentName === r.componentName) continue;
      statements.push(`MERGE (child:Component {name: ${cypherSafe(r.componentName)}, projectId: ${pid}, repoId: ${rid}})`);
      statements.push(
        `MATCH (parent:Component {name: ${cypherSafe(parentName)}, path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (child:Component {name: ${cypherSafe(r.componentName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (parent)-[:RENDERS]->(child)`,
      );
    }
  }

  for (const ctx of parsed.contexts ?? []) {
    statements.push(
      `MERGE (ctx:Context {name: ${cypherSafe(ctx.name)}, projectId: ${pid}, repoId: ${rid}})`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (ctx:Context {name: ${cypherSafe(ctx.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(ctx)`,
    );
  }

  for (const h of parsed.hooksDefined ?? []) {
    statements.push(`MERGE (h:Hook {name: ${cypherSafe(h.name)}, projectId: ${pid}, repoId: ${rid}})`);
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (h:Hook {name: ${cypherSafe(h.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(h)`,
    );
  }

  if (parsed.flows?.length) {
    const flowRows = parsed.flows.map((fl: ParsedFlowDef) => ({
      flowId: fl.flowId,
      kind: fl.kind,
      label: fl.label,
      description: fl.description ?? '',
      sourcePath: fl.sourcePath,
      payload: fl.payload,
    }));
    statements.push(...flowRowsToCypher(projectId, repoId, flowRows));
  }

  for (const r of parsed.routes ?? []) {
    const publicEntry = r.isPublicEntry ? 'true' : 'false';
    const routeSourceSet = r.routeSource
      ? `, rt.routeSource = ${cypherSafe(r.routeSource)}`
      : '';
    statements.push(
      `MERGE (rt:Route {path: ${cypherSafe(r.path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET rt.componentName = ${cypherSafe(r.componentName)}, rt.isPublicEntry = ${publicEntry}${routeSourceSet} ON MATCH SET rt.componentName = ${cypherSafe(r.componentName)}, rt.isPublicEntry = ${publicEntry}${routeSourceSet}`,
    );
    statements.push(
      `MATCH (p:Project {projectId: ${pid}}) MATCH (rt:Route {path: ${cypherSafe(r.path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (p)-[:HAS_ROUTE]->(rt)`,
    );
    statements.push(
      `MERGE (comp:Component {name: ${cypherSafe(r.componentName)}, projectId: ${pid}, repoId: ${rid}})`,
    );
    statements.push(
      `MATCH (rt:Route {path: ${cypherSafe(r.path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (comp:Component {name: ${cypherSafe(r.componentName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (rt)-[:ROUTE_TO_COMPONENT]->(comp)`,
    );
  }

  for (const m of parsed.models ?? []) {
    const sets: string[] = [];
    if (m.source) sets.push(`m.source = ${cypherSafe(m.source)}`);
    if (m.tableName?.trim()) sets.push(`m.tableName = ${cypherSafe(m.tableName.trim())}`);
    if (m.embeddable) sets.push(`m.embeddable = true`);
    if (m.indexSummary?.trim()) sets.push(`m.indexSummary = ${cypherSafe(m.indexSummary.trim())}`);
    if (m.entityFields?.length) {
      sets.push(`m.fieldSummary = ${cypherSafe(JSON.stringify(m.entityFields.slice(0, 120)))}`);
    }
    if (m.description?.trim()) sets.push(`m.description = ${cypherSafe(m.description.trim())}`);
    const sm = sets.length ? ` ON CREATE SET ${sets.join(', ')} ON MATCH SET ${sets.join(', ')}` : '';
    statements.push(
      `MERGE (m:Model {path: ${cypherSafe(path)}, name: ${cypherSafe(m.name)}, projectId: ${pid}, repoId: ${rid}})${sm}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (m:Model {path: ${cypherSafe(path)}, name: ${cypherSafe(m.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(m)`,
    );
  }

  const modelNamesInFile = (parsed.models ?? []).map((m) => m.name);
  for (const m of parsed.models ?? []) {
    for (const rel of m.entityRelations ?? []) {
      const targetName =
        resolveTypeOrmTargetName(rel.targetType, modelNamesInFile) ??
        (rel.targetType.endsWith('Entity') ? rel.targetType.slice(0, -6) : rel.targetType);
      const relSets: string[] = [`r.field = ${cypherSafe(rel.field)}`];
      if (rel.relationKind) relSets.push(`r.relationKind = ${cypherSafe(rel.relationKind)}`);
      if (rel.joinColumn?.trim()) relSets.push(`r.joinColumn = ${cypherSafe(rel.joinColumn.trim())}`);
      if (rel.joinTable?.trim()) relSets.push(`r.joinTable = ${cypherSafe(rel.joinTable.trim())}`);
      const relSetClause = relSets.join(', ');
      statements.push(
        `MATCH (a:Model {path: ${cypherSafe(path)}, name: ${cypherSafe(m.name)}, projectId: ${pid}, repoId: ${rid}}) MATCH (b:Model {name: ${cypherSafe(targetName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (a)-[r:RELATES_TO]->(b) ON CREATE SET ${relSetClause} ON MATCH SET ${relSetClause}`,
      );
    }
  }

  for (const asset of parsed.staticAssets ?? []) {
    const detailJson = asset.cssDetail
      ? JSON.stringify(asset.cssDetail)
      : asset.htmlDetail
        ? JSON.stringify(asset.htmlDetail)
        : null;
    const detailProp = detailJson ? `, sa.detailJson = ${cypherSafe(detailJson.slice(0, 8000))}` : '';
    statements.push(
      `MERGE (sa:StaticAsset {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET sa.kind = ${cypherSafe(asset.kind)}, sa.summary = ${cypherSafe(asset.summary.slice(0, 4000))}, sa.tokensJson = ${cypherSafe(JSON.stringify(asset.tokens.slice(0, 200)))}${detailProp} ON MATCH SET sa.kind = ${cypherSafe(asset.kind)}, sa.summary = ${cypherSafe(asset.summary.slice(0, 4000))}, sa.tokensJson = ${cypherSafe(JSON.stringify(asset.tokens.slice(0, 200)))}${detailProp}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (sa:StaticAsset {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(sa)`,
    );
  }

  for (const targetPath of resolvedImportPaths) {
    if (!allFilePaths.has(targetPath)) continue;
    if (targetPath === path) continue;
    statements.push(`MERGE (b:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}})`);
    statements.push(
      `MATCH (a:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (b:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}}) MERGE (a)-[:IMPORTS]->(b)`,
    );
  }

  for (const fn of parsed.functions ?? []) {
    const onCreateSets: string[] = [];
    const onMatchSets: string[] = [];
    if (fn.lineRange) {
      const loc = fn.lineRange.end - fn.lineRange.start + 1;
      onCreateSets.push(`fn.startLine = ${fn.lineRange.start}`, `fn.endLine = ${fn.lineRange.end}`, `fn.loc = ${loc}`);
      onMatchSets.push(`fn.startLine = ${fn.lineRange.start}`, `fn.endLine = ${fn.lineRange.end}`, `fn.loc = ${loc}`);
    }
    if (fn.complexity != null && fn.complexity > 0) {
      onCreateSets.push(`fn.complexity = ${fn.complexity}`);
      onMatchSets.push(`fn.complexity = ${fn.complexity}`);
    }
    if (fn.nestingDepth != null && fn.nestingDepth >= 0) {
      onCreateSets.push(`fn.nestingDepth = ${fn.nestingDepth}`);
      onMatchSets.push(`fn.nestingDepth = ${fn.nestingDepth}`);
    }
    if (context?.commitSha != null) {
      onCreateSets.push(`fn.commitSha = ${cypherSafe(context.commitSha)}`);
      onMatchSets.push(`fn.commitSha = ${cypherSafe(context.commitSha)}`);
    }
    if (fn.description != null && fn.description.trim()) {
      onCreateSets.push(`fn.description = ${cypherSafe(fn.description.trim())}`);
      onMatchSets.push(`fn.description = ${cypherSafe(fn.description.trim())}`);
    }
    if (fn.endpointCalls?.length) {
      const json = cypherSafe(JSON.stringify(fn.endpointCalls));
      onCreateSets.push(`fn.endpointCalls = ${json}`);
      onMatchSets.push(`fn.endpointCalls = ${json}`);
    }
    const onCreate =
      onCreateSets.length > 0 ? ` ON CREATE SET ${onCreateSets.join(', ')}` : '';
    const onMatch =
      onMatchSets.length > 0 ? ` ON MATCH SET ${onMatchSets.join(', ')}` : '';
    statements.push(
      `MERGE (fn:Function {path: ${cypherSafe(path)}, name: ${cypherSafe(fn.name)}, projectId: ${pid}, repoId: ${rid}})${onCreate}${onMatch}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (fn:Function {path: ${cypherSafe(path)}, name: ${cypherSafe(fn.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(fn)`,
    );
  }
  for (const call of parsed.calls ?? []) {
    statements.push(
      `MATCH (caller:Function {path: ${cypherSafe(path)}, name: ${cypherSafe(call.caller)}, projectId: ${pid}, repoId: ${rid}}) MATCH (callee:Function {path: ${cypherSafe(path)}, name: ${cypherSafe(call.callee)}, projectId: ${pid}, repoId: ${rid}}) MERGE (caller)-[:CALLS]->(callee)`,
    );
  }

  for (const rc of resolvedCalls) {
    if (rc.callerPath !== path) continue;
    statements.push(`MERGE (callee:Function {path: ${cypherSafe(rc.calleePath)}, name: ${cypherSafe(rc.calleeName)}, projectId: ${pid}, repoId: ${rid}})`);
    statements.push(
      `MATCH (caller:Function {path: ${cypherSafe(rc.callerPath)}, name: ${cypherSafe(rc.callerName)}, projectId: ${pid}, repoId: ${rid}}) MATCH (callee:Function {path: ${cypherSafe(rc.calleePath)}, name: ${cypherSafe(rc.calleeName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (caller)-[:CALLS]->(callee)`,
    );
  }

  for (const c of parsed.nestControllers ?? []) {
    const rolesProp =
      c.roles && c.roles.length > 0
        ? `, c.roles = ${cypherSafe(JSON.stringify(c.roles))}`
        : ', c.roles = null';
    statements.push(
      `MERGE (c:NestController {path: ${cypherSafe(path)}, name: ${cypherSafe(c.name)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET c.route = ${c.route != null ? cypherSafe(c.route) : 'null'}${rolesProp} ON MATCH SET c.route = ${c.route != null ? cypherSafe(c.route) : 'null'}${rolesProp}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (c:NestController {path: ${cypherSafe(path)}, name: ${cypherSafe(c.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(c)`,
    );
  }

  const controllerRouteByName = new Map<string, string | undefined>();
  for (const c of parsed.nestControllers ?? []) {
    controllerRouteByName.set(c.name, c.route);
  }
  for (const rt of parsed.nestHttpRoutes ?? []) {
    const fullPath = nestHttpFullPath(controllerRouteByName.get(rt.controllerName), rt.routeSegment);
    const segProp = rt.routeSegment !== undefined ? cypherSafe(rt.routeSegment) : 'null';
    const fp = cypherSafe(fullPath);
    const rolesProp =
      rt.roles && rt.roles.length > 0
        ? `, nr.roles = ${cypherSafe(JSON.stringify(rt.roles))}`
        : ', nr.roles = null';
    const guardsProp =
      rt.guardNames && rt.guardNames.length > 0
        ? `, nr.guards = ${cypherSafe(JSON.stringify(rt.guardNames))}`
        : ', nr.guards = null';
    statements.push(
      `MERGE (nr:NestRoute {path: ${cypherSafe(path)}, controllerName: ${cypherSafe(rt.controllerName)}, handlerName: ${cypherSafe(rt.handlerName)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET nr.httpMethod = ${cypherSafe(rt.httpMethod)}, nr.handlerLine = ${rt.handlerLine}, nr.routeSegment = ${segProp}, nr.fullPath = ${fp}${rt.httpStatusCode != null ? `, nr.httpStatusCode = ${rt.httpStatusCode}` : ''}${rolesProp}${guardsProp} ON MATCH SET nr.httpMethod = ${cypherSafe(rt.httpMethod)}, nr.handlerLine = ${rt.handlerLine}, nr.routeSegment = ${segProp}, nr.fullPath = ${fp}${rt.httpStatusCode != null ? `, nr.httpStatusCode = ${rt.httpStatusCode}` : ''}${rolesProp}${guardsProp}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (nr:NestRoute {path: ${cypherSafe(path)}, controllerName: ${cypherSafe(rt.controllerName)}, handlerName: ${cypherSafe(rt.handlerName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(nr)`,
    );
    statements.push(
      `MATCH (nc:NestController {path: ${cypherSafe(path)}, name: ${cypherSafe(rt.controllerName)}, projectId: ${pid}, repoId: ${rid}}) MATCH (nr:NestRoute {path: ${cypherSafe(path)}, controllerName: ${cypherSafe(rt.controllerName)}, handlerName: ${cypherSafe(rt.handlerName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (nc)-[:DECLARES_ROUTE]->(nr)`,
    );
  }

  for (const s of parsed.nestServices ?? []) {
    statements.push(`MERGE (s:NestService {path: ${cypherSafe(path)}, name: ${cypherSafe(s.name)}, projectId: ${pid}, repoId: ${rid}})`);
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (s:NestService {path: ${cypherSafe(path)}, name: ${cypherSafe(s.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(s)`,
    );
  }
  for (const mod of parsed.nestModules ?? []) {
    statements.push(`MERGE (n:NestModule {path: ${cypherSafe(path)}, name: ${cypherSafe(mod.name)}, projectId: ${pid}, repoId: ${rid}})`);
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (n:NestModule {path: ${cypherSafe(path)}, name: ${cypherSafe(mod.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(n)`,
    );
    for (const cName of mod.controllers) {
      statements.push(
        `MATCH (m:NestModule {path: ${cypherSafe(path)}, name: ${cypherSafe(mod.name)}, projectId: ${pid}, repoId: ${rid}}) MATCH (c:NestController {path: ${cypherSafe(path)}, name: ${cypherSafe(cName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (m)-[:DECLARES]->(c)`,
      );
    }
    for (const pName of mod.providers) {
      statements.push(
        `MATCH (m:NestModule {path: ${cypherSafe(path)}, name: ${cypherSafe(mod.name)}, projectId: ${pid}, repoId: ${rid}}) MATCH (s:NestService {path: ${cypherSafe(path)}, name: ${cypherSafe(pName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (m)-[:DECLARES]->(s)`,
      );
    }
  }

  for (const ct of parsed.strapiContentTypes ?? []) {
    const displayName = ct.displayName != null ? cypherSafe(ct.displayName) : 'null';
    const collectionName = ct.collectionName != null ? cypherSafe(ct.collectionName) : 'null';
    const kind = ct.kind != null ? cypherSafe(ct.kind) : 'null';
    const apiName = ct.apiName != null ? cypherSafe(ct.apiName) : 'null';
    const attrs =
      ct.attributesSummary != null && ct.attributesSummary.length > 0
        ? cypherSafe(ct.attributesSummary)
        : 'null';
    const strapiUid = ct.strapiUid != null ? cypherSafe(ct.strapiUid) : 'null';
    statements.push(
      `MERGE (ct:StrapiContentType {path: ${cypherSafe(path)}, name: ${cypherSafe(ct.name)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET ct.displayName = ${displayName}, ct.collectionName = ${collectionName}, ct.kind = ${kind}, ct.apiName = ${apiName}, ct.attributesSummary = ${attrs}, ct.strapiUid = ${strapiUid} ON MATCH SET ct.displayName = ${displayName}, ct.collectionName = ${collectionName}, ct.kind = ${kind}, ct.apiName = ${apiName}, ct.attributesSummary = ${attrs}, ct.strapiUid = ${strapiUid}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (ct:StrapiContentType {path: ${cypherSafe(path)}, name: ${cypherSafe(ct.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(ct)`,
    );
  }
  for (const c of parsed.strapiControllers ?? []) {
    const apiName = c.apiName != null ? cypherSafe(c.apiName) : 'null';
    statements.push(
      `MERGE (c:StrapiController {path: ${cypherSafe(path)}, name: ${cypherSafe(c.name)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET c.apiName = ${apiName} ON MATCH SET c.apiName = ${apiName}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (c:StrapiController {path: ${cypherSafe(path)}, name: ${cypherSafe(c.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(c)`,
    );
  }
  for (const s of parsed.strapiServices ?? []) {
    const apiName = s.apiName != null ? cypherSafe(s.apiName) : 'null';
    statements.push(
      `MERGE (s:StrapiService {path: ${cypherSafe(path)}, name: ${cypherSafe(s.name)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET s.apiName = ${apiName} ON MATCH SET s.apiName = ${apiName}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (s:StrapiService {path: ${cypherSafe(path)}, name: ${cypherSafe(s.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(s)`,
    );
  }

  for (const rt of parsed.strapiRoutes ?? []) {
    const handler = rt.handler != null ? cypherSafe(rt.handler) : 'null';
    const apiName = rt.apiName != null ? cypherSafe(rt.apiName) : 'null';
    const routeSource = cypherSafe(rt.routeSource);
    const description = rt.description != null ? cypherSafe(rt.description.slice(0, 500)) : 'null';
    const publicRoute = rt.publicRoute ? 'true' : 'false';
    const implicitConsumer =
      rt.routeSource === 'core_router' ? cypherSafe('strapi_admin') : 'null';
    statements.push(
      `MERGE (sr:StrapiRoute {path: ${cypherSafe(path)}, method: ${cypherSafe(rt.method)}, routePath: ${cypherSafe(rt.path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET sr.handler = ${handler}, sr.apiName = ${apiName}, sr.routeSource = ${routeSource}, sr.description = ${description}, sr.publicRoute = ${publicRoute}, sr.implicitConsumer = ${implicitConsumer} ON MATCH SET sr.handler = ${handler}, sr.apiName = ${apiName}, sr.routeSource = ${routeSource}, sr.description = ${description}, sr.publicRoute = ${publicRoute}, sr.implicitConsumer = ${implicitConsumer}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (sr:StrapiRoute {path: ${cypherSafe(path)}, method: ${cypherSafe(rt.method)}, routePath: ${cypherSafe(rt.path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(sr)`,
    );
  }

  for (const ref of parsed.apiClientReferences ?? []) {
    statements.push(
      `MERGE (acr:ApiClientReference {apiPath: ${cypherSafe(ref.apiPath)}, normalizedPath: ${cypherSafe(ref.normalizedPath)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET acr.isDynamic = ${ref.isDynamic ? 'true' : 'false'} ON MATCH SET acr.isDynamic = ${ref.isDynamic ? 'true' : 'false'}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (acr:ApiClientReference {apiPath: ${cypherSafe(ref.apiPath)}, normalizedPath: ${cypherSafe(ref.normalizedPath)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:REFERENCES_API]->(acr)`,
    );
  }

  for (const ext of parsed.externalApiReferences ?? []) {
    statements.push(
      `MERGE (ear:ExternalApiReference {baseUrl: ${cypherSafe(ext.baseUrl)}, apiPath: ${cypherSafe(ext.apiPath)}, normalizedPath: ${cypherSafe(ext.normalizedPath)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET ear.service = ${cypherSafe(ext.service)}, ear.isDynamic = ${ext.isDynamic ? 'true' : 'false'} ON MATCH SET ear.service = ${cypherSafe(ext.service)}, ear.isDynamic = ${ext.isDynamic ? 'true' : 'false'}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (ear:ExternalApiReference {baseUrl: ${cypherSafe(ext.baseUrl)}, apiPath: ${cypherSafe(ext.apiPath)}, normalizedPath: ${cypherSafe(ext.normalizedPath)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:REFERENCES_EXTERNAL_API]->(ear)`,
    );
  }

  for (const uid of parsed.strapiUidReferences ?? []) {
    const apiNameLit = cypherSafe(apiNameFromStrapiUid(uid) ?? '');
    statements.push(
      `MERGE (uid:StrapiUidReference {uid: ${cypherSafe(uid)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET uid.apiName = ${apiNameLit} ON MATCH SET uid.apiName = ${apiNameLit}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (uid:StrapiUidReference {uid: ${cypherSafe(uid)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:REFERENCES_STRAPI_UID]->(uid)`,
    );
  }

  for (const gcr of parsed.graphQlClientReferences ?? []) {
    statements.push(
      `MERGE (gcr:GraphQlClientReference {operationName: ${cypherSafe(gcr.operationName)}, rootField: ${cypherSafe(gcr.rootField)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}})`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (gcr:GraphQlClientReference {operationName: ${cypherSafe(gcr.operationName)}, rootField: ${cypherSafe(gcr.rootField)}, filePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:REFERENCES_GRAPHQL]->(gcr)`,
    );
    statements.push(
      `MATCH (gcr:GraphQlClientReference {operationName: ${cypherSafe(gcr.operationName)}, projectId: ${pid}, repoId: ${rid}}) MATCH (gq:GraphQlQuery {name: ${cypherSafe(gcr.operationName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (gcr)-[:RESOLVES_OPERATION]->(gq)`,
    );
  }

  for (const gq of parsed.graphQlQueries ?? []) {
    const desc = gq.description != null ? cypherSafe(gq.description) : 'null';
    const resolverOf = gq.resolverOf != null ? cypherSafe(gq.resolverOf) : 'null';
    const resolverAction = gq.resolverAction != null ? cypherSafe(gq.resolverAction) : 'null';
    statements.push(
      `MERGE (gq:GraphQlQuery {path: ${cypherSafe(path)}, name: ${cypherSafe(gq.name)}, operationKind: ${cypherSafe(gq.operationKind)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET gq.apiName = ${cypherSafe(gq.apiName)}, gq.description = ${desc}, gq.resolverOf = ${resolverOf}, gq.resolverAction = ${resolverAction}, gq.implicitConsumer = null ON MATCH SET gq.apiName = ${cypherSafe(gq.apiName)}, gq.description = ${desc}, gq.resolverOf = ${resolverOf}, gq.resolverAction = ${resolverAction}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (gq:GraphQlQuery {path: ${cypherSafe(path)}, name: ${cypherSafe(gq.name)}, operationKind: ${cypherSafe(gq.operationKind)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(gq)`,
    );
  }

  for (const gt of parsed.graphQlTypes ?? []) {
    const desc = gt.description != null ? cypherSafe(gt.description) : 'null';
    const fieldsJson = cypherSafe(JSON.stringify(gt.fields));
    statements.push(
      `MERGE (gt:GraphQlType {path: ${cypherSafe(path)}, name: ${cypherSafe(gt.name)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET gt.kind = ${cypherSafe(gt.kind)}, gt.fields = ${fieldsJson}, gt.description = ${desc} ON MATCH SET gt.kind = ${cypherSafe(gt.kind)}, gt.fields = ${fieldsJson}, gt.description = ${desc}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (gt:GraphQlType {path: ${cypherSafe(path)}, name: ${cypherSafe(gt.name)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:CONTAINS]->(gt)`,
    );
  }

  const normPath = path.replace(/\\/g, '/');
  const lifecycleMatch = normPath.match(
    /\/(?:api|extensions)\/([^/]+)\/content-types\/([^/]+)\/lifecycles\.js$/i,
  );
  if (lifecycleMatch) {
    const schemaPath = normPath.replace(/lifecycles\.js$/i, 'schema.json');
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (ct:StrapiContentType {path: ${cypherSafe(schemaPath)}, name: ${cypherSafe(lifecycleMatch[2]!)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:LIFECYCLE_OF]->(ct)`,
    );
  }

  const sb = parsed.storybookDocumentation;
  if (sb) {
    const resolvedTargets = collectResolvedStorybookTargets(path, sb, allFilePaths, importResolveOpts ?? null);
    const appendix =
      resolvedTargets.length > 0
        ? `\n\nResolved import → module path:\n${resolvedTargets.map((r) => `- ${r.localName} → ${r.targetPath}`).join('\n')}`
        : '';
    const enrichedDoc = (sb.bodyForEmbedding + appendix).slice(0, STORYBOOK_MAX_EMBED_CHARS);
    const docText = cypherSafe(enrichedDoc);
    const titleS = cypherSafe(sb.titleHint);
    statements.push(
      `MERGE (sd:StorybookDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET sd.title = ${titleS}, sd.documentationText = ${docText} ON MATCH SET sd.title = ${titleS}, sd.documentationText = ${docText}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (sd:StorybookDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:HAS_STORYBOOK_DOC]->(sd)`,
    );
    for (const compName of sb.linkedComponentNames) {
      statements.push(
        `MATCH (sd:StorybookDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (c:Component {name: ${cypherSafe(compName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (sd)-[:STORYBOOK_DESCRIBES]->(c)`,
      );
    }
    for (const { localName, targetPath } of resolvedTargets) {
      statements.push(
        `MERGE (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}})`,
      );
      statements.push(
        `MATCH (sd:StorybookDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}}) MERGE (sd)-[:STORYBOOK_TARGETS_FILE {binding: ${cypherSafe(localName)}}]->(tf)`,
      );
    }
  }

  if (isStorybookStoriesPath(path)) {
    const bindings = importInfosToStorybookBindings(parsed.imports);
    const csfPayload: StorybookDocumentationExtract = {
      bodyForEmbedding: '',
      titleHint: '',
      linkedComponentNames: [],
      importBindings: bindings,
      storyMetaTargets: parsed.storybookCsf?.storyMetaTargets ?? [],
    };
    const csfResolved = collectResolvedStorybookTargets(
      path,
      csfPayload,
      allFilePaths,
      importResolveOpts ?? null,
    );
    for (const { localName, targetPath } of csfResolved) {
      if (targetPath === path) continue;
      statements.push(
        `MERGE (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}})`,
      );
      statements.push(
        `MATCH (sf:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}}) MERGE (sf)-[:STORYBOOK_TARGETS_FILE {binding: ${cypherSafe(localName)}}]->(tf)`,
      );
    }
  }

  const pmd = parsed.projectMarkdown;
  if (pmd && !isNonSourceEvidenceNoisePath(path)) {
    const resolvedTargets = collectResolvedStorybookTargets(path, pmd, allFilePaths, importResolveOpts ?? null);
    const appendix =
      resolvedTargets.length > 0
        ? `\n\nResolved import → module path:\n${resolvedTargets.map((r) => `- ${r.localName} → ${r.targetPath}`).join('\n')}`
        : '';
    const enrichedDoc = (pmd.bodyForEmbedding + appendix).slice(0, STORYBOOK_MAX_EMBED_CHARS);
    const docText = cypherSafe(enrichedDoc);
    const titleS = cypherSafe(pmd.titleHint);
    statements.push(
      `MERGE (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) ON CREATE SET md.title = ${titleS}, md.documentationText = ${docText} ON MATCH SET md.title = ${titleS}, md.documentationText = ${docText}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MERGE (f)-[:HAS_MARKDOWN_DOC]->(md)`,
    );
    for (const compName of pmd.linkedComponentNames) {
      statements.push(
        `MATCH (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (c:Component {name: ${cypherSafe(compName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (md)-[:MARKDOWN_DESCRIBES]->(c)`,
      );
      statements.push(
        `MATCH (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (s:NestService {name: ${cypherSafe(compName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (md)-[:MARKDOWN_DESCRIBES]->(s)`,
      );
      statements.push(
        `MATCH (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (m:NestModule {name: ${cypherSafe(compName)}, projectId: ${pid}, repoId: ${rid}}) MERGE (md)-[:MARKDOWN_DESCRIBES]->(m)`,
      );
    }
    for (const { localName, targetPath } of resolvedTargets) {
      statements.push(
        `MERGE (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}})`,
      );
      statements.push(
        `MATCH (md:MarkdownDoc {sourcePath: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (tf:File {path: ${cypherSafe(targetPath)}, projectId: ${pid}, repoId: ${rid}}) MERGE (md)-[:MARKDOWN_TARGETS_FILE {binding: ${cypherSafe(localName)}}]->(tf)`,
      );
    }
  }

  for (const dc of parsed.domainConcepts ?? []) {
    const descProp = dc.description?.trim() ? `, dc.description = ${cypherSafe(dc.description.trim())}` : '';
    const optionsProp =
      dc.options?.length && dc.options.length <= 50
        ? `, dc.options = ${cypherSafe(JSON.stringify(dc.options))}`
        : '';
    statements.push(
      `MERGE (dc:DomainConcept {name: ${cypherSafe(dc.name)}, projectId: ${pid}, repoId: ${rid}, sourcePath: ${cypherSafe(path)}}) ON CREATE SET dc.category = ${cypherSafe(dc.category)}, dc.sourceRef = ${cypherSafe(dc.sourceRef)}${descProp}${optionsProp} ON MATCH SET dc.category = ${cypherSafe(dc.category)}, dc.sourceRef = ${cypherSafe(dc.sourceRef)}${descProp}${optionsProp}`,
    );
    statements.push(
      `MATCH (f:File {path: ${cypherSafe(path)}, projectId: ${pid}, repoId: ${rid}}) MATCH (dc:DomainConcept {name: ${cypherSafe(dc.name)}, projectId: ${pid}, repoId: ${rid}, sourcePath: ${cypherSafe(path)}}) MERGE (dc)-[:DEFINED_IN]->(f)`,
    );
  }

  return statements;
}

/** Re-export para callers que importan desde producer. */
export { runCypherBatch } from 'ariadne-common';

/** Índices recomendados para File, Function, Component, DomainConcept (projectId, repoId, path, name). */
const FALKOR_INDEXES = [
  'CREATE INDEX FOR (f:File) ON (f.projectId)',
  'CREATE INDEX FOR (f:File) ON (f.projectId, f.repoId)',
  'CREATE INDEX FOR (f:File) ON (f.path)',
  'CREATE INDEX FOR (fn:Function) ON (fn.projectId)',
  'CREATE INDEX FOR (fn:Function) ON (fn.path)',
  'CREATE INDEX FOR (fn:Function) ON (fn.name)',
  'CREATE INDEX FOR (c:Component) ON (c.projectId)',
  'CREATE INDEX FOR (c:Component) ON (c.name)',
  'CREATE INDEX FOR (c:Component) ON (c.path)',
  'CREATE INDEX FOR (m:Model) ON (m.projectId)',
  'CREATE INDEX FOR (m:Model) ON (m.projectId, m.repoId)',
  'CREATE INDEX FOR (m:Model) ON (m.name)',
  'CREATE INDEX FOR (m:Model) ON (m.source)',
  'CREATE INDEX FOR (e:Enum) ON (e.projectId)',
  'CREATE INDEX FOR (e:Enum) ON (e.projectId, e.repoId)',
  'CREATE INDEX FOR (e:Enum) ON (e.name)',
  'CREATE INDEX FOR (dc:DomainConcept) ON (dc.projectId)',
  'CREATE INDEX FOR (dc:DomainConcept) ON (dc.category)',
  'CREATE INDEX FOR (ctx:Context) ON (ctx.projectId)',
  'CREATE INDEX FOR (ctx:Context) ON (ctx.name)',
  'CREATE INDEX FOR (d:Document) ON (d.projectId)',
  'CREATE INDEX FOR (d:Document) ON (d.path)',
  'CREATE INDEX FOR (sb:StorybookDoc) ON (sb.projectId)',
  'CREATE INDEX FOR (sb:StorybookDoc) ON (sb.projectId, sb.repoId)',
  'CREATE INDEX FOR (sb:StorybookDoc) ON (sb.sourcePath)',
  'CREATE INDEX FOR (md:MarkdownDoc) ON (md.projectId)',
  'CREATE INDEX FOR (md:MarkdownDoc) ON (md.projectId, md.repoId)',
  'CREATE INDEX FOR (md:MarkdownDoc) ON (md.sourcePath)',
  'CREATE INDEX FOR (ar:AccessRole) ON (ar.projectId)',
  'CREATE INDEX FOR (ar:AccessRole) ON (ar.projectId, ar.repoId)',
  'CREATE INDEX FOR (ar:AccessRole) ON (ar.name)',
  'CREATE INDEX FOR (nr:NestRoute) ON (nr.projectId)',
  'CREATE INDEX FOR (nr:NestRoute) ON (nr.projectId, nr.repoId)',
  'CREATE INDEX FOR (nr:NestRoute) ON (nr.fullPath)',
  'CREATE INDEX FOR (ng:NestGuard) ON (ng.projectId)',
  'CREATE INDEX FOR (ng:NestGuard) ON (ng.projectId, ng.repoId)',
  'CREATE INDEX FOR (ng:NestGuard) ON (ng.name)',
  'CREATE INDEX FOR (ct:StrapiContentType) ON (ct.projectId)',
  'CREATE INDEX FOR (ct:StrapiContentType) ON (ct.projectId, ct.repoId)',
  'CREATE INDEX FOR (ct:StrapiContentType) ON (ct.name)',
  'CREATE INDEX FOR (sa:StaticAsset) ON (sa.projectId)',
  'CREATE INDEX FOR (sa:StaticAsset) ON (sa.projectId, sa.repoId)',
  'CREATE INDEX FOR (sa:StaticAsset) ON (sa.path)',
  'CREATE INDEX FOR (gt:GraphQlType) ON (gt.projectId)',
  'CREATE INDEX FOR (gt:GraphQlType) ON (gt.name)',
];

/**
 * Crea índices FalkorDB si no existen. Ignora errores "already indexed".
 * Invocar al inicio de runFullSync.
 */
export async function ensureFalkorIndexes(client: GraphClient): Promise<void> {
  for (const idx of FALKOR_INDEXES) {
    try {
      await client.query(idx);
    } catch (err) {
      const msg = String(err ?? '');
      if (!/already|exists|indexed|duplicate/i.test(msg)) {
        throw err;
      }
    }
  }
}

/** Etiquetas de nodos que tienen projectId y deben tener repoId (multi-root). */
const REPOID_BACKFILL_LABELS = [
  'File',
  'Component',
  'Function',
  'Route',
  'Model',
  'Enum',
  'NestModule',
  'NestController',
  'NestRoute',
  'NestGuard',
  'NestService',
  'AccessRole',
  'StrapiContentType',
  'StrapiController',
  'StrapiService',
  'StrapiRoute',
  'StrapiUidReference',
  'ApiClientReference',
  'ExternalApiReference',
  'GraphQlClientReference',
  'GraphQlQuery',
  'GraphQlType',
  'OpenApiOperation',
  'DomainConcept',
  'Prop',
  'Hook',
  'Context',
  'Document',
  'StorybookDoc',
  'MarkdownDoc',
  'StaticAsset',
];

/**
 * Backfill repoId en nodos indexados antes de multi-root: SET repoId = projectId donde repoId falte.
 * Idempotente; no toca nodos que ya tengan repoId. Ejecutar al arranque del ingest para que no falle
 * hasta que se reindexe todo.
 */
export async function runFalkorRepoIdBackfill(client: GraphClient): Promise<void> {
  for (const label of REPOID_BACKFILL_LABELS) {
    try {
      await client.query(
        `MATCH (n:${label}) WHERE n.projectId IS NOT NULL AND n.repoId IS NULL SET n.repoId = n.projectId`,
      );
    } catch (err) {
      const msg = String(err ?? '');
      if (!/label|Label|does not exist/i.test(msg)) {
        throw err;
      }
    }
  }
}

/**
 * Build Cypher to remove a file and its contained nodes from the graph (orphan cleanup).
 * Path debe ser relativo al repo. Filtra por projectId y repoId (multi-root).
 */
export function buildCypherDeleteFile(relativePath: string, projectId: string, repoId: string): string[] {
  const path = cypherSafe(relativePath);
  const pid = cypherSafe(projectId);
  const rid = cypherSafe(repoId);
  return [
    `MATCH (dc:DomainConcept {sourcePath: ${path}, projectId: ${pid}, repoId: ${rid}})-[:DEFINED_IN]->(:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) DETACH DELETE dc`,
    `MATCH (d:Document {path: ${path}, projectId: ${pid}, repoId: ${rid}}) DETACH DELETE d`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:HAS_STORYBOOK_DOC]->(sd:StorybookDoc) DETACH DELETE sd`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:HAS_MARKDOWN_DOC]->(md:MarkdownDoc) DETACH DELETE md`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:CONTAINS]->(child) DETACH DELETE child, f`,
  ];
}

/**
 * Build Cypher to purge entities contained in an edited file before re-indexing, preventing zombies.
 * Leaves the File node intact so it can be updated and re-linked.
 */
export function buildCypherPurgeFileEntities(relativePath: string, projectId: string, repoId: string): string[] {
  const path = cypherSafe(relativePath);
  const pid = cypherSafe(projectId);
  const rid = cypherSafe(repoId);
  return [
    `MATCH (dc:DomainConcept {sourcePath: ${path}, projectId: ${pid}, repoId: ${rid}})-[:DEFINED_IN]->(:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) DETACH DELETE dc`,
    `MATCH (d:Document {path: ${path}, projectId: ${pid}, repoId: ${rid}}) DETACH DELETE d`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:HAS_STORYBOOK_DOC]->(sd:StorybookDoc) DETACH DELETE sd`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:HAS_MARKDOWN_DOC]->(md:MarkdownDoc) DETACH DELETE md`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}}) OPTIONAL MATCH (f)-[:CONTAINS]->(child) DETACH DELETE child`,
    `MATCH (f:File {path: ${path}, projectId: ${pid}, repoId: ${rid}})-[r:IMPORTS]->() DELETE r`,
  ];
}

export interface UnwindFileItem {
  path: string;
  extension: string;
  lastScan: string;
  commitSha: string | null;
  fileRole: string | null;
}

export interface UnwindComponentItem {
  name: string;
  path: string;
  type: string;
  isLegacy: boolean;
  propsContract: string | null;
  propsSummary: string | null;
  description: string | null;
}

export interface UnwindFileChildItem {
  path: string;
  name: string;
}

export interface UnwindHookItem {
  name: string;
}

export interface UnwindCompHookItem {
  compName: string;
  path: string;
  hookName: string;
}

export interface UnwindCompRenderItem {
  parentName: string;
  parentPath: string;
  childName: string;
}

export interface UnwindFunctionItem {
  path: string;
  name: string;
  startLine: number | null;
  endLine: number | null;
  loc: number | null;
  complexity: number | null;
  nestingDepth: number | null;
  commitSha: string | null;
  description: string | null;
  endpointCalls: string | null;
}

export interface UnwindImportItem {
  fromPath: string;
  toPath: string;
}

export interface UnwindCallItem {
  callerPath: string;
  callerName: string;
  calleePath: string;
  calleeName: string;
}

export interface UnwindRouteItem {
  path: string;
  componentName: string;
  isPublicEntry: boolean;
  routeSource: string | null;
}

export interface UnwindContextItem {
  path: string;
  name: string;
}

export interface UnwindModelItem {
  path: string;
  name: string;
  source: string | null;
  tableName: string | null;
  embeddable: boolean;
  indexSummary: string | null;
  fieldSummary: string | null;
  description: string | null;
}

export interface UnwindNestControllerItem {
  path: string;
  name: string;
  route: string | null;
  roles: string | null;
}

export interface UnwindNestRouteItem {
  path: string;
  controllerName: string;
  handlerName: string;
  httpMethod: string;
  handlerLine: number;
  routeSegment: string | null;
  fullPath: string;
  httpStatusCode: number | null;
  roles: string | null;
  guards: string | null;
}

export interface UnwindNestNamedItem {
  path: string;
  name: string;
}

/** Relación módulo → controlador/proveedor declarado (`@Module({ controllers, providers })`). */
export interface UnwindNestDeclaresItem {
  path: string;
  moduleName: string;
  childName: string;
}

export interface UnwindIngestPayload {
  files: UnwindFileItem[];
  components: UnwindComponentItem[];
  fileComponents: UnwindFileChildItem[];
  hooks: UnwindHookItem[];
  compHooks: UnwindCompHookItem[];
  compRenders: UnwindCompRenderItem[];
  functions: UnwindFunctionItem[];
  fileFunctions: UnwindFileChildItem[];
  imports: UnwindImportItem[];
  calls: UnwindCallItem[];
  routes: UnwindRouteItem[];
  contexts: UnwindContextItem[];
  models: UnwindModelItem[];
  nestControllers: UnwindNestControllerItem[];
  nestRoutes: UnwindNestRouteItem[];
  nestServices: UnwindNestNamedItem[];
  nestModules: UnwindNestNamedItem[];
  nestModuleControllers: UnwindNestDeclaresItem[];
  nestModuleProviders: UnwindNestDeclaresItem[];
}

/**
 * Agrupa los artefactos de múltiples archivos parseados en un único payload optimizado
 * para inserciones masivas vectorizadas con UNWIND $batch en FalkorDB.
 */
export function buildUnwindIngestPayload(
  parsedFiles: ParsedFile[],
  resolvedImportsMap: Map<string, string[]>,
  allFilePaths: Set<string>,
  resolvedCalls: ResolvedCallInfo[] = [],
  context?: ChunkingContext,
): UnwindIngestPayload {
  const now = new Date().toISOString();
  const files: UnwindFileItem[] = [];
  const components: UnwindComponentItem[] = [];
  const fileComponents: UnwindFileChildItem[] = [];
  const hooksMap = new Map<string, UnwindHookItem>();
  const compHooks: UnwindCompHookItem[] = [];
  const compRenders: UnwindCompRenderItem[] = [];
  const functions: UnwindFunctionItem[] = [];
  const fileFunctions: UnwindFileChildItem[] = [];
  const imports: UnwindImportItem[] = [];
  const calls: UnwindCallItem[] = [];
  const routes: UnwindRouteItem[] = [];
  const contexts: UnwindContextItem[] = [];
  const models: UnwindModelItem[] = [];
  const nestControllers: UnwindNestControllerItem[] = [];
  const nestRoutes: UnwindNestRouteItem[] = [];
  const nestServices: UnwindNestNamedItem[] = [];
  const nestModules: UnwindNestNamedItem[] = [];
  const nestModuleControllers: UnwindNestDeclaresItem[] = [];
  const nestModuleProviders: UnwindNestDeclaresItem[] = [];

  for (const parsed of parsedFiles) {
    const path = parsed.path;
    const ext = path.slice(path.lastIndexOf('.')) || '.js';
    files.push({
      path,
      extension: ext,
      lastScan: now,
      commitSha: context?.commitSha ?? null,
      fileRole: parsed.fileRole ?? null,
    });

    for (const c of parsed.components ?? []) {
      const props = parsed.propsByComponent?.[c.name] ?? [];
      components.push({
        name: c.name,
        path,
        type: c.type,
        isLegacy: Boolean(c.isLegacy),
        propsContract: props.length ? JSON.stringify(props) : null,
        propsSummary: props.length ? JSON.stringify(props.map((p) => p.name)) : null,
        description: c.description && c.description.trim() ? c.description.trim() : null,
      });
      fileComponents.push({ path, name: c.name });

      const hooksToLink = c.hooksUsed && c.hooksUsed.length > 0 ? c.hooksUsed : parsed.hooksUsed.map((h) => h.name);
      for (const hName of hooksToLink) {
        hooksMap.set(hName, { name: hName });
        compHooks.push({ compName: c.name, path, hookName: hName });
      }

      const rendersToLink = c.renders && c.renders.length > 0 ? c.renders : parsed.renders.map((r) => r.componentName);
      for (const rName of rendersToLink) {
        if (rName === c.name) continue;
        compRenders.push({ parentName: c.name, parentPath: path, childName: rName });
      }
    }

    for (const r of parsed.routes ?? []) {
      const parents: string[] = [];
      if (r.enclosingComponent && parsed.components.some((c) => c.name === r.enclosingComponent)) {
        parents.push(r.enclosingComponent);
      } else if (parsed.components.length === 1) {
        parents.push(parsed.components[0]!.name);
      }
      for (const parentName of parents) {
        if (parentName === r.componentName) continue;
        compRenders.push({ parentName, parentPath: path, childName: r.componentName });
      }
      routes.push({
        path: r.path,
        componentName: r.componentName,
        isPublicEntry: Boolean(r.isPublicEntry),
        routeSource: r.routeSource ?? null,
      });
    }

    for (const ctx of parsed.contexts ?? []) {
      contexts.push({ path, name: ctx.name });
    }

    for (const h of parsed.hooksDefined ?? []) {
      hooksMap.set(h.name, { name: h.name });
    }

    for (const fn of parsed.functions ?? []) {
      const loc = fn.lineRange ? fn.lineRange.end - fn.lineRange.start + 1 : null;
      functions.push({
        path,
        name: fn.name,
        startLine: fn.lineRange?.start ?? null,
        endLine: fn.lineRange?.end ?? null,
        loc,
        complexity: fn.complexity ?? null,
        nestingDepth: fn.nestingDepth ?? null,
        commitSha: context?.commitSha ?? null,
        description: fn.description && fn.description.trim() ? fn.description.trim() : null,
        endpointCalls: fn.endpointCalls?.length ? JSON.stringify(fn.endpointCalls) : null,
      });
      fileFunctions.push({ path, name: fn.name });
    }

    for (const call of parsed.calls ?? []) {
      calls.push({
        callerPath: path,
        callerName: call.caller,
        calleePath: path,
        calleeName: call.callee,
      });
    }

    const resolvedImports = resolvedImportsMap.get(path) ?? [];
    for (const targetPath of resolvedImports) {
      if (allFilePaths.has(targetPath) && targetPath !== path) {
        imports.push({ fromPath: path, toPath: targetPath });
      }
    }

    for (const m of parsed.models ?? []) {
      models.push({
        path,
        name: m.name,
        source: m.source ?? null,
        tableName: m.tableName?.trim() ?? null,
        embeddable: Boolean(m.embeddable),
        indexSummary: m.indexSummary?.trim() ?? null,
        fieldSummary: m.entityFields?.length ? JSON.stringify(m.entityFields.slice(0, 120)) : null,
        description: m.description?.trim() ?? null,
      });
    }

    const controllerRouteByName = new Map<string, string | undefined>();
    for (const c of parsed.nestControllers ?? []) {
      controllerRouteByName.set(c.name, c.route);
      nestControllers.push({
        path,
        name: c.name,
        route: c.route ?? null,
        roles: c.roles && c.roles.length > 0 ? JSON.stringify(c.roles) : null,
      });
    }
    for (const rt of parsed.nestHttpRoutes ?? []) {
      nestRoutes.push({
        path,
        controllerName: rt.controllerName,
        handlerName: rt.handlerName,
        httpMethod: rt.httpMethod,
        handlerLine: rt.handlerLine,
        routeSegment: rt.routeSegment ?? null,
        fullPath: nestHttpFullPath(controllerRouteByName.get(rt.controllerName), rt.routeSegment),
        httpStatusCode: rt.httpStatusCode ?? null,
        roles: rt.roles && rt.roles.length > 0 ? JSON.stringify(rt.roles) : null,
        guards: rt.guardNames && rt.guardNames.length > 0 ? JSON.stringify(rt.guardNames) : null,
      });
    }
    for (const s of parsed.nestServices ?? []) {
      nestServices.push({ path, name: s.name });
    }
    for (const mod of parsed.nestModules ?? []) {
      nestModules.push({ path, name: mod.name });
      for (const childName of mod.controllers) {
        nestModuleControllers.push({ path, moduleName: mod.name, childName });
      }
      for (const childName of mod.providers) {
        nestModuleProviders.push({ path, moduleName: mod.name, childName });
      }
    }
  }

  for (const rc of resolvedCalls) {
    calls.push({
      callerPath: rc.callerPath,
      callerName: rc.callerName,
      calleePath: rc.calleePath,
      calleeName: rc.calleeName,
    });
  }

  return {
    files,
    components,
    fileComponents,
    hooks: Array.from(hooksMap.values()),
    compHooks,
    compRenders,
    functions,
    fileFunctions,
    imports,
    calls,
    routes,
    contexts,
    models,
    nestControllers,
    nestRoutes,
    nestServices,
    nestModules,
    nestModuleControllers,
    nestModuleProviders,
  };
}

/**
 * Ejecuta la inserción masiva vectorizada de entidades y relaciones usando UNWIND $batch.
 * Sustituye miles de MERGEs individuales por pocas llamadas por lote parametrizadas,
 * reduciendo el tiempo de sincronización completa en FalkorDB de minutos a segundos.
 */
export async function executeUnwindIngestion(
  client: GraphClient,
  payload: UnwindIngestPayload,
  projectId: string,
  repoId: string,
  batchSize: number = 500,
): Promise<void> {
  const staticParams = { projectId, repoId };

  // 1. Files
  if (payload.files.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS f
       MERGE (file:File {path: f.path, projectId: $projectId, repoId: $repoId})
       ON CREATE SET file.extension = f.extension, file.lastScan = f.lastScan, file.commitSha = f.commitSha, file.fileRole = f.fileRole
       ON MATCH SET file.extension = f.extension, file.lastScan = f.lastScan, file.commitSha = f.commitSha, file.fileRole = f.fileRole`,
      payload.files,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS f
       MATCH (p:Project {projectId: $projectId})
       MATCH (file:File {path: f.path, projectId: $projectId, repoId: $repoId})
       MERGE (p)-[:CONTAINS]->(file)`,
      payload.files,
      batchSize,
      staticParams,
    );
  }

  // 2. Components
  if (payload.components.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS c
       MERGE (comp:Component {name: c.name, path: c.path, projectId: $projectId, repoId: $repoId})
       ON CREATE SET comp.type = c.type, comp.isLegacy = c.isLegacy, comp.propsContract = c.propsContract, comp.propsSummary = c.propsSummary, comp.description = c.description
       ON MATCH SET comp.type = c.type, comp.isLegacy = c.isLegacy, comp.propsContract = c.propsContract, comp.propsSummary = c.propsSummary, comp.description = c.description`,
      payload.components,
      batchSize,
      staticParams,
    );
  }
  if (payload.fileComponents.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS fc
       MATCH (file:File {path: fc.path, projectId: $projectId, repoId: $repoId})
       MATCH (comp:Component {name: fc.name, path: fc.path, projectId: $projectId, repoId: $repoId})
       MERGE (file)-[:CONTAINS]->(comp)`,
      payload.fileComponents,
      batchSize,
      staticParams,
    );
  }

  // 3. Hooks & USES_HOOK
  if (payload.hooks.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS h
       MERGE (hook:Hook {name: h.name, projectId: $projectId, repoId: $repoId})`,
      payload.hooks,
      batchSize,
      staticParams,
    );
  }
  if (payload.compHooks.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS ch
       MATCH (comp:Component {name: ch.compName, path: ch.path, projectId: $projectId, repoId: $repoId})
       MATCH (hook:Hook {name: ch.hookName, projectId: $projectId, repoId: $repoId})
       MERGE (comp)-[:USES_HOOK]->(hook)`,
      payload.compHooks,
      batchSize,
      staticParams,
    );
  }

  // 4. Component RENDERS
  if (payload.compRenders.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS r
       MERGE (child:Component {name: r.childName, projectId: $projectId, repoId: $repoId})`,
      payload.compRenders,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS r
       MATCH (parent:Component {name: r.parentName, path: r.parentPath, projectId: $projectId, repoId: $repoId})
       MATCH (child:Component {name: r.childName, projectId: $projectId, repoId: $repoId})
       MERGE (parent)-[:RENDERS]->(child)`,
      payload.compRenders,
      batchSize,
      staticParams,
    );
  }

  // 5. Functions
  if (payload.functions.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS fn
       MERGE (f:Function {path: fn.path, name: fn.name, projectId: $projectId, repoId: $repoId})
       ON CREATE SET f.startLine = fn.startLine, f.endLine = fn.endLine, f.loc = fn.loc, f.complexity = fn.complexity, f.nestingDepth = fn.nestingDepth, f.commitSha = fn.commitSha, f.description = fn.description, f.endpointCalls = fn.endpointCalls
       ON MATCH SET f.startLine = fn.startLine, f.endLine = fn.endLine, f.loc = fn.loc, f.complexity = fn.complexity, f.nestingDepth = fn.nestingDepth, f.commitSha = fn.commitSha, f.description = fn.description, f.endpointCalls = fn.endpointCalls`,
      payload.functions,
      batchSize,
      staticParams,
    );
  }
  if (payload.fileFunctions.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS ff
       MATCH (file:File {path: ff.path, projectId: $projectId, repoId: $repoId})
       MATCH (f:Function {path: ff.path, name: ff.name, projectId: $projectId, repoId: $repoId})
       MERGE (file)-[:CONTAINS]->(f)`,
      payload.fileFunctions,
      batchSize,
      staticParams,
    );
  }

  // 6. IMPORTS
  if (payload.imports.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS imp
       MATCH (a:File {path: imp.fromPath, projectId: $projectId, repoId: $repoId})
       MATCH (b:File {path: imp.toPath, projectId: $projectId, repoId: $repoId})
       MERGE (a)-[:IMPORTS]->(b)`,
      payload.imports,
      batchSize,
      staticParams,
    );
  }

  // 7. CALLS
  if (payload.calls.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS c
       MATCH (caller:Function {path: c.callerPath, name: c.callerName, projectId: $projectId, repoId: $repoId})
       MATCH (callee:Function {path: c.calleePath, name: c.calleeName, projectId: $projectId, repoId: $repoId})
       MERGE (caller)-[:CALLS]->(callee)`,
      payload.calls,
      batchSize,
      staticParams,
    );
  }

  // 8. Routes
  if (payload.routes.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS rt
       MERGE (r:Route {path: rt.path, projectId: $projectId, repoId: $repoId})
       ON CREATE SET r.componentName = rt.componentName, r.isPublicEntry = rt.isPublicEntry, r.routeSource = rt.routeSource
       ON MATCH SET r.componentName = rt.componentName, r.isPublicEntry = rt.isPublicEntry, r.routeSource = rt.routeSource`,
      payload.routes,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS rt
       MATCH (p:Project {projectId: $projectId})
       MATCH (r:Route {path: rt.path, projectId: $projectId, repoId: $repoId})
       MERGE (p)-[:HAS_ROUTE]->(r)`,
      payload.routes,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS rt
       MERGE (comp:Component {name: rt.componentName, projectId: $projectId, repoId: $repoId})`,
      payload.routes,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS rt
       MATCH (r:Route {path: rt.path, projectId: $projectId, repoId: $repoId})
       MATCH (comp:Component {name: rt.componentName, projectId: $projectId, repoId: $repoId})
       MERGE (r)-[:ROUTE_TO_COMPONENT]->(comp)`,
      payload.routes,
      batchSize,
      staticParams,
    );
  }

  // 9. Contexts
  if (payload.contexts.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS ctx
       MERGE (c:Context {name: ctx.name, projectId: $projectId, repoId: $repoId})`,
      payload.contexts,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS ctx
       MATCH (f:File {path: ctx.path, projectId: $projectId, repoId: $repoId})
       MATCH (c:Context {name: ctx.name, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(c)`,
      payload.contexts,
      batchSize,
      staticParams,
    );
  }

  // 10. Models
  if (payload.models.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS m
       MERGE (model:Model {path: m.path, name: m.name, projectId: $projectId, repoId: $repoId})
       ON CREATE SET model.source = m.source, model.tableName = m.tableName, model.embeddable = m.embeddable, model.indexSummary = m.indexSummary, model.fieldSummary = m.fieldSummary, model.description = m.description
       ON MATCH SET model.source = m.source, model.tableName = m.tableName, model.embeddable = m.embeddable, model.indexSummary = m.indexSummary, model.fieldSummary = m.fieldSummary, model.description = m.description`,
      payload.models,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS m
       MATCH (f:File {path: m.path, projectId: $projectId, repoId: $repoId})
       MATCH (model:Model {path: m.path, name: m.name, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(model)`,
      payload.models,
      batchSize,
      staticParams,
    );
  }

  // 11. NestJS: controladores, rutas HTTP, servicios y módulos (paridad con buildCypherForFile)
  if (payload.nestControllers.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS c
       MERGE (nc:NestController {path: c.path, name: c.name, projectId: $projectId, repoId: $repoId})
       ON CREATE SET nc.route = c.route, nc.roles = c.roles
       ON MATCH SET nc.route = c.route, nc.roles = c.roles`,
      payload.nestControllers,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS c
       MATCH (f:File {path: c.path, projectId: $projectId, repoId: $repoId})
       MATCH (nc:NestController {path: c.path, name: c.name, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(nc)`,
      payload.nestControllers,
      batchSize,
      staticParams,
    );
  }
  if (payload.nestRoutes.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS r
       MERGE (nr:NestRoute {path: r.path, controllerName: r.controllerName, handlerName: r.handlerName, projectId: $projectId, repoId: $repoId})
       ON CREATE SET nr.httpMethod = r.httpMethod, nr.handlerLine = r.handlerLine, nr.routeSegment = r.routeSegment, nr.fullPath = r.fullPath, nr.httpStatusCode = r.httpStatusCode, nr.roles = r.roles, nr.guards = r.guards
       ON MATCH SET nr.httpMethod = r.httpMethod, nr.handlerLine = r.handlerLine, nr.routeSegment = r.routeSegment, nr.fullPath = r.fullPath, nr.httpStatusCode = r.httpStatusCode, nr.roles = r.roles, nr.guards = r.guards`,
      payload.nestRoutes,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS r
       MATCH (f:File {path: r.path, projectId: $projectId, repoId: $repoId})
       MATCH (nr:NestRoute {path: r.path, controllerName: r.controllerName, handlerName: r.handlerName, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(nr)`,
      payload.nestRoutes,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS r
       MATCH (nc:NestController {path: r.path, name: r.controllerName, projectId: $projectId, repoId: $repoId})
       MATCH (nr:NestRoute {path: r.path, controllerName: r.controllerName, handlerName: r.handlerName, projectId: $projectId, repoId: $repoId})
       MERGE (nc)-[:DECLARES_ROUTE]->(nr)`,
      payload.nestRoutes,
      batchSize,
      staticParams,
    );
  }
  if (payload.nestServices.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS s
       MERGE (ns:NestService {path: s.path, name: s.name, projectId: $projectId, repoId: $repoId})`,
      payload.nestServices,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS s
       MATCH (f:File {path: s.path, projectId: $projectId, repoId: $repoId})
       MATCH (ns:NestService {path: s.path, name: s.name, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(ns)`,
      payload.nestServices,
      batchSize,
      staticParams,
    );
  }
  if (payload.nestModules.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS m
       MERGE (nm:NestModule {path: m.path, name: m.name, projectId: $projectId, repoId: $repoId})`,
      payload.nestModules,
      batchSize,
      staticParams,
    );
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS m
       MATCH (f:File {path: m.path, projectId: $projectId, repoId: $repoId})
       MATCH (nm:NestModule {path: m.path, name: m.name, projectId: $projectId, repoId: $repoId})
       MERGE (f)-[:CONTAINS]->(nm)`,
      payload.nestModules,
      batchSize,
      staticParams,
    );
  }
  // DECLARES: el controlador/proveedor casi siempre vive en otro archivo que el módulo (se importa),
  // así que se resuelve por nombre dentro del repo, no por `path`.
  if (payload.nestModuleControllers.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS d
       MATCH (nm:NestModule {path: d.path, name: d.moduleName, projectId: $projectId, repoId: $repoId})
       MATCH (nc:NestController {name: d.childName, projectId: $projectId, repoId: $repoId})
       MERGE (nm)-[:DECLARES]->(nc)`,
      payload.nestModuleControllers,
      batchSize,
      staticParams,
    );
  }
  if (payload.nestModuleProviders.length > 0) {
    await executeUnwindBatch(
      client,
      `UNWIND $batch AS d
       MATCH (nm:NestModule {path: d.path, name: d.moduleName, projectId: $projectId, repoId: $repoId})
       MATCH (ns:NestService {name: d.childName, projectId: $projectId, repoId: $repoId})
       MERGE (nm)-[:DECLARES]->(ns)`,
      payload.nestModuleProviders,
      batchSize,
      staticParams,
    );
  }
}


