/**
 * @fileoverview Resolución del proyecto Ariadne a partir del remoto git de un repo
 * (`init_project` del MCP y `ariadne link`). Función pura: sin red ni disco.
 */

export type GitRemoteRef = { host: string; owner: string; repo: string };

export type KnownRepo = { id: string; projectKey: string; repoSlug: string };

export type KnownProject = { id: string; name?: string | null; repositories: KnownRepo[] };

export type ProjectCandidate = {
  /** UUID del proyecto Ariadne (o del repo si no pertenece a ningún proyecto). Es el valor de `.ariadne-project`. */
  projectId: string;
  projectName: string;
  /** Repo que coincidió (`roots[].id`). */
  repoId: string;
  /** `projectKey/repoSlug`. */
  repoName: string;
  /** true si el repo no pertenece a ningún proyecto y `projectId` es el id del repo. */
  standalone: boolean;
};

export type ProjectMatch = {
  /**
   * - `exact`: un único proyecto coincide en propietario y repo.
   * - `ambiguous`: varios proyectos coinciden en propietario y repo.
   * - `candidates`: solo coincide el nombre del repo (propietario distinto: fork u otro workspace); confirmar con el usuario.
   * - `none`: el repo no está indexado.
   */
  status: 'exact' | 'ambiguous' | 'candidates' | 'none';
  candidates: ProjectCandidate[];
};

/**
 * Normaliza un remoto git (SSH scp-like, ssh://, https://, con o sin credenciales y `.git`).
 * Devuelve `null` si no es reconocible. Descarta usuario y contraseña.
 */
export function parseGitRemote(input: string): GitRemoteRef | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;

  let host = '';
  let path = '';
  const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(?!\/\/)(.+)$/.exec(raw);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const u = new URL(raw);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }

  const parts = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (parts.length < 2 || !host) return null;
  // GitLab con subgrupos: owner = todo salvo el último segmento.
  const repo = parts[parts.length - 1];
  const owner = parts.slice(0, -1).join('/');
  return { host: host.toLowerCase(), owner, repo };
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Busca el proyecto Ariadne de un remoto git entre los repos indexados.
 * `standalone` son los repos que no pertenecen a ningún proyecto (`GET /repositories` menos los de proyectos).
 */
export function matchProjectsByRemote(
  ref: Pick<GitRemoteRef, 'owner' | 'repo'>,
  projects: KnownProject[],
  standalone: KnownRepo[] = [],
): ProjectMatch {
  const owner = norm(ref.owner);
  const repo = norm(ref.repo);
  const exact = new Map<string, ProjectCandidate>();
  const loose = new Map<string, ProjectCandidate>();

  const consider = (c: ProjectCandidate, r: KnownRepo) => {
    if (norm(r.repoSlug) !== repo) return;
    const bucket = norm(r.projectKey) === owner || owner.endsWith('/' + norm(r.projectKey)) ? exact : loose;
    if (!bucket.has(c.projectId)) bucket.set(c.projectId, c);
  };

  for (const p of projects) {
    for (const r of p.repositories ?? []) {
      consider(
        {
          projectId: p.id,
          projectName: p.name?.trim() || `${r.projectKey}/${r.repoSlug}`,
          repoId: r.id,
          repoName: `${r.projectKey}/${r.repoSlug}`,
          standalone: false,
        },
        r,
      );
    }
  }
  for (const r of standalone) {
    consider(
      {
        projectId: r.id,
        projectName: `${r.projectKey}/${r.repoSlug}`,
        repoId: r.id,
        repoName: `${r.projectKey}/${r.repoSlug}`,
        standalone: true,
      },
      r,
    );
  }

  if (exact.size === 1) return { status: 'exact', candidates: [...exact.values()] };
  if (exact.size > 1) return { status: 'ambiguous', candidates: [...exact.values()] };
  if (loose.size > 0) return { status: 'candidates', candidates: [...loose.values()] };
  return { status: 'none', candidates: [] };
}

/** Contenido del archivo `.ariadne-project`. */
export function buildAriadneProjectFile(projectId: string): string {
  return JSON.stringify({ projectId }, null, 2) + '\n';
}
