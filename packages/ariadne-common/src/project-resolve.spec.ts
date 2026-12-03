/**
 * @fileoverview Tests de la resolución de proyecto por remoto git.
 * Importa desde dist/. Run: npm run build && node --test src/project-resolve.spec.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAriadneProjectFile, matchProjectsByRemote, parseGitRemote } from '../dist/project-resolve.js';

describe('parseGitRemote', () => {
  it('SSH scp-like, con y sin .git', () => {
    assert.deepEqual(parseGitRemote('git@github.com:kreodevs/ariadne.git'), { host: 'github.com', owner: 'kreodevs', repo: 'ariadne' });
    assert.deepEqual(parseGitRemote('git@bitbucket.org:desarrollo_imj/mi-repo'), { host: 'bitbucket.org', owner: 'desarrollo_imj', repo: 'mi-repo' });
  });
  it('https con credenciales y barra final: descarta usuario/contraseña', () => {
    const r = parseGitRemote('https://user:secret@github.com/imjmedia/ariadne.git/');
    assert.deepEqual(r, { host: 'github.com', owner: 'imjmedia', repo: 'ariadne' });
  });
  it('ssh:// con puerto y subgrupos de GitLab', () => {
    assert.deepEqual(parseGitRemote('ssh://git@gitlab.com:2222/grupo/sub/app.git'), { host: 'gitlab.com', owner: 'grupo/sub', repo: 'app' });
  });
  it('entradas inválidas', () => {
    assert.equal(parseGitRemote(''), null);
    assert.equal(parseGitRemote('no-es-un-remoto'), null);
    assert.equal(parseGitRemote('https://github.com/solo-owner'), null);
  });
});

const projects = [
  { id: 'P1', name: 'Seguros', repositories: [
    { id: 'R1', projectKey: 'kreodevs', repoSlug: 'ariadne' },
    { id: 'R2', projectKey: 'kreodevs', repoSlug: 'seguros-api' },
  ] },
  { id: 'P2', name: 'Otro', repositories: [{ id: 'R3', projectKey: 'otra-org', repoSlug: 'ariadne' }] },
];

describe('matchProjectsByRemote', () => {
  it('exact: un proyecto coincide en propietario y repo (sin distinguir mayúsculas)', () => {
    const m = matchProjectsByRemote({ owner: 'KreoDevs', repo: 'Ariadne' }, projects);
    assert.equal(m.status, 'exact');
    assert.equal(m.candidates[0].projectId, 'P1');
    assert.equal(m.candidates[0].repoId, 'R1');
  });
  it('candidates: solo coincide el repo (fork u otro workspace)', () => {
    const m = matchProjectsByRemote({ owner: 'imjmedia', repo: 'ariadne' }, projects);
    assert.equal(m.status, 'candidates');
    assert.deepEqual(m.candidates.map((c) => c.projectId).sort(), ['P1', 'P2']);
  });
  it('ambiguous: dos proyectos con el mismo owner/repo', () => {
    const dup = [...projects, { id: 'P3', name: 'Copia', repositories: [{ id: 'R9', projectKey: 'kreodevs', repoSlug: 'ariadne' }] }];
    assert.equal(matchProjectsByRemote({ owner: 'kreodevs', repo: 'ariadne' }, dup).status, 'ambiguous');
  });
  it('un proyecto con varios repos coincidentes cuenta una vez', () => {
    const multi = [{ id: 'PX', repositories: [
      { id: 'A', projectKey: 'o', repoSlug: 'r' }, { id: 'B', projectKey: 'o', repoSlug: 'r' }] }];
    assert.equal(matchProjectsByRemote({ owner: 'o', repo: 'r' }, multi).candidates.length, 1);
  });
  it('repo standalone usa el id del repo como projectId', () => {
    const m = matchProjectsByRemote({ owner: 'x', repo: 'solo' }, [], [{ id: 'S1', projectKey: 'x', repoSlug: 'solo' }]);
    assert.equal(m.status, 'exact');
    assert.equal(m.candidates[0].projectId, 'S1');
    assert.equal(m.candidates[0].standalone, true);
  });
  it('none: repo no indexado', () => {
    assert.deepEqual(matchProjectsByRemote({ owner: 'a', repo: 'b' }, projects), { status: 'none', candidates: [] });
  });
});

describe('buildAriadneProjectFile', () => {
  it('JSON con projectId y salto de línea final', () => {
    assert.equal(buildAriadneProjectFile('P1'), '{\n  "projectId": "P1"\n}\n');
  });
});
