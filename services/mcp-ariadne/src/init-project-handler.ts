/**
 * @fileoverview init_project: resuelve el proyecto Ariadne de un repo a partir de su remoto git
 * y devuelve el contenido de `.ariadne-project`. Solo lectura: el MCP nunca escribe en disco
 * (el asistente crea el archivo; `ariadne link` lo crea localmente).
 */
import {
  buildAriadneProjectFile,
  matchProjectsByRemote,
  parseGitRemote,
  type KnownProject,
  type KnownRepo,
  type ProjectMatch,
} from 'ariadne-common';

export type InitProjectArgs = {
  /** Salida de `git remote get-url origin`. */
  gitRemote?: string;
  /** Alternativa: `propietario/repo`. */
  repoName?: string;
};

export type KnownRepos = { projects: KnownProject[]; standalone: KnownRepo[] };

type FetchFn = typeof fetch;

/** `GET /projects` + `GET /repositories` del ingest (o de `/api` con Bearer). */
export async function fetchKnownRepos(
  base: string,
  opts: { headers?: Record<string, string>; fetchFn?: FetchFn } = {},
): Promise<KnownRepos> {
  const f = opts.fetchFn ?? fetch;
  const root = base.replace(/\/+$/, '');
  const get = async <T>(path: string): Promise<T> => {
    const res = await f(`${root}${path}`, { headers: opts.headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} en ${path}`);
    return (await res.json()) as T;
  };
  const projects = await get<KnownProject[]>('/projects');
  const repos = await get<KnownRepo[]>('/repositories');
  const inProjects = new Set(projects.flatMap((p) => (p.repositories ?? []).map((r) => r.id)));
  return { projects, standalone: repos.filter((r) => !inProjects.has(r.id)) };
}

function refFromArgs(args: InitProjectArgs): { owner: string; repo: string } | null {
  if (args.gitRemote?.trim()) return parseGitRemote(args.gitRemote);
  const name = args.repoName?.trim().replace(/\.git$/i, '');
  if (!name) return null;
  const i = name.lastIndexOf('/');
  if (i <= 0 || i === name.length - 1) return null;
  return { owner: name.slice(0, i), repo: name.slice(i + 1) };
}

export function renderInitProject(match: ProjectMatch, ref: { owner: string; repo: string }): string {
  const name = `${ref.owner}/${ref.repo}`;
  if (match.status === 'none') {
    return [
      `## Repo no indexado: \`${name}\``,
      '',
      'Ariadne no tiene ningún repositorio con ese nombre. No crees `.ariadne-project` ni inventes un `projectId`.',
      '- Pide a un admin que lo registre en Ariadne (Repositorios → Nuevo) y lo sincronice.',
      '- Si crees que ya está indexado con otro nombre, usa `list_known_projects` y pregunta al usuario cuál es.',
    ].join('\n');
  }
  const list = match.candidates
    .map((c) => `- **${c.projectName}** — proyecto \`${c.projectId}\`, repo \`${c.repoName}\` (roots[].id \`${c.repoId}\`)${c.standalone ? ' · repo suelto' : ''}`)
    .join('\n');
  if (match.status === 'exact') {
    const c = match.candidates[0];
    return [
      `## Proyecto encontrado: ${c.projectName}`,
      '',
      list,
      '',
      'Crea `.ariadne-project` en la **raíz del repo** (si no existe) con exactamente este contenido:',
      '',
      '```json',
      buildAriadneProjectFile(c.projectId).trim(),
      '```',
      '',
      `Después usa ese \`projectId\` en todas las llamadas. En multi-root, para \`get_modification_plan\` usa el \`roots[].id\` del repo (\`${c.repoId}\`).`,
    ].join('\n');
  }
  const why =
    match.status === 'ambiguous'
      ? `Varios proyectos coinciden con \`${name}\`.`
      : `No hay coincidencia exacta de propietario para \`${name}\` (fork u otro workspace), pero sí repos con el mismo nombre.`;
  return [
    `## Hay que confirmar el proyecto`,
    '',
    why,
    '',
    list,
    '',
    '**Pregunta al usuario cuál es y no escribas `.ariadne-project` hasta que lo confirme.** El contenido sería `{ "projectId": "<proyecto elegido>" }`.',
  ].join('\n');
}

/** Núcleo de la herramienta: `base` es la URL del ingest (o `<servidor>/api`). */
export async function runInitProject(
  args: InitProjectArgs,
  base: string,
  opts: { headers?: Record<string, string>; fetchFn?: FetchFn } = {},
): Promise<{ text: string; isError?: boolean }> {
  const ref = refFromArgs(args);
  if (!ref) {
    return {
      isError: true,
      text: 'Indica `gitRemote` (salida de `git remote get-url origin`) o `repoName` (`propietario/repo`) válidos.',
    };
  }
  try {
    const known = await fetchKnownRepos(base, opts);
    return { text: renderInitProject(matchProjectsByRemote(ref, known.projects, known.standalone), ref) };
  } catch (e) {
    return { isError: true, text: `No se pudo consultar los repos indexados: ${e instanceof Error ? e.message : String(e)}` };
  }
}
