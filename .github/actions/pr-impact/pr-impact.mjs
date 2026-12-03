#!/usr/bin/env node
/**
 * Comentario único de impacto de Ariadne en un PR (determinístico, sin LLM).
 * Fail-open: ante cualquier error avisa y sale con código 0 para no bloquear el merge.
 *
 * Entorno: ARIADNE_URL, ARIADNE_TOKEN (Secret MCP `ari_…` del bot), GITHUB_TOKEN, GITHUB_REPOSITORY,
 * PR_NUMBER, BASE_REF; opcionales ARIADNE_PROJECT_ID (si no, se lee `.ariadne-project`), DRY_RUN=1.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const MARKER = '<!-- ariadne-pr-impact -->';
const MAX_DIFF_BYTES = 1_500_000;
const env = process.env;

function warn(msg) {
  console.log(`::warning::ariadne pr-impact: ${msg}`);
}

function projectId() {
  if (env.ARIADNE_PROJECT_ID) return env.ARIADNE_PROJECT_ID;
  if (!existsSync('.ariadne-project')) return undefined;
  try {
    return JSON.parse(readFileSync('.ariadne-project', 'utf8')).projectId;
  } catch {
    return undefined;
  }
}

function getDiff(base) {
  const out = execFileSync(
    'git',
    ['diff', '-U0', `origin/${base}...HEAD`, '--', '*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out.length > MAX_DIFF_BYTES ? out.slice(0, MAX_DIFF_BYTES) : out;
}

async function gh(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path} → HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function findExistingComment(repo, pr) {
  for (let page = 1; page <= 10; page++) {
    const items = await gh(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    const hit = items.find((c) => typeof c.body === 'string' && c.body.includes(MARKER));
    if (hit) return hit;
    if (items.length < 100) break;
  }
  return null;
}

async function main() {
  const { ARIADNE_URL: url, ARIADNE_TOKEN: token, GITHUB_REPOSITORY: repo, PR_NUMBER: pr, BASE_REF: base } = env;
  if (!url || !token) {
    console.log('ARIADNE_URL/ARIADNE_TOKEN no disponibles (¿PR desde fork?). Se omite.');
    return;
  }
  if (!repo || !pr || !base) return warn('faltan GITHUB_REPOSITORY, PR_NUMBER o BASE_REF.');

  const diff = getDiff(base);
  if (!diff.trim()) return console.log('Sin cambios en archivos de código. Se omite.');

  const res = await fetch(`${url.replace(/\/+$/, '')}/api/review/impact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ diff, projectId: projectId() }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) return warn(`Ariadne respondió HTTP ${res.status}.`);
  const { result, markdown } = await res.json();
  if (typeof markdown !== 'string' || !markdown.includes(MARKER)) return warn('respuesta inesperada de Ariadne.');

  if (env.DRY_RUN === '1') return console.log(markdown);
  if (!env.GITHUB_TOKEN) return warn('falta GITHUB_TOKEN.');

  const existing = await findExistingComment(repo, pr);
  const quiet = result.summary.high === 0 && result.summary.medium === 0 && result.unindexed === 0 && !result.truncated;
  if (existing) {
    await gh(`/repos/${repo}/issues/comments/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ body: markdown }) });
    console.log('Comentario de impacto actualizado.');
  } else if (quiet) {
    console.log('Impacto bajo y sin avisos: no se publica comentario.');
  } else {
    await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: JSON.stringify({ body: markdown }) });
    console.log('Comentario de impacto publicado.');
  }
}

main().catch((e) => warn(e instanceof Error ? e.message : String(e)));
