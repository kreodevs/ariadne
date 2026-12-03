import { test } from "node:test";
import assert from "node:assert/strict";
import { runInitProject } from "./init-project-handler.ts";

const projects = [{ id: "P1", name: "Seguros", repositories: [{ id: "R1", projectKey: "kreodevs", repoSlug: "ariadne" }] }];
const repos = [{ id: "R1", projectKey: "kreodevs", repoSlug: "ariadne" }, { id: "S1", projectKey: "x", repoSlug: "suelto" }];

function fakeFetch(calls: string[] = [], fail = false) {
  return (async (url: string) => {
    calls.push(String(url));
    if (fail) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => (String(url).endsWith("/projects") ? projects : repos) };
  }) as unknown as typeof fetch;
}

test("exact: devuelve el contenido de .ariadne-project", async () => {
  const r = await runInitProject({ gitRemote: "git@github.com:kreodevs/ariadne.git" }, "http://ingest:3002/", { fetchFn: fakeFetch() });
  assert.equal(r.isError, undefined);
  assert.match(r.text, /Proyecto encontrado: Seguros/);
  assert.match(r.text, /"projectId": "P1"/);
});

test("repo suelto: usa el id del repo", async () => {
  const r = await runInitProject({ repoName: "x/suelto" }, "http://ingest:3002", { fetchFn: fakeFetch() });
  assert.match(r.text, /"projectId": "S1"/);
});

test("fork (otro propietario): pide confirmar y no da el archivo como definitivo", async () => {
  const r = await runInitProject({ gitRemote: "https://github.com/imjmedia/ariadne.git" }, "http://ingest:3002", { fetchFn: fakeFetch() });
  assert.match(r.text, /Hay que confirmar el proyecto/);
  assert.match(r.text, /no escribas/);
});

test("no indexado", async () => {
  const r = await runInitProject({ repoName: "a/b" }, "http://ingest:3002", { fetchFn: fakeFetch() });
  assert.match(r.text, /Repo no indexado/);
});

test("entrada inválida y error de red", async () => {
  assert.equal((await runInitProject({}, "http://x", { fetchFn: fakeFetch() })).isError, true);
  const e = await runInitProject({ repoName: "a/b" }, "http://x", { fetchFn: fakeFetch([], true) });
  assert.equal(e.isError, true);
  assert.match(e.text, /No se pudo consultar/);
});

test("pasa los headers (Bearer) y consulta /projects y /repositories", async () => {
  const calls: string[] = [];
  let seen: unknown;
  const f = (async (url: string, init: { headers?: unknown }) => { seen = init.headers; return fakeFetch(calls)(url); }) as unknown as typeof fetch;
  await runInitProject({ repoName: "a/b" }, "https://srv/api", { fetchFn: f, headers: { Authorization: "Bearer ari_x" } });
  assert.deepEqual(calls, ["https://srv/api/projects", "https://srv/api/repositories"]);
  assert.deepEqual(seen, { Authorization: "Bearer ari_x" });
});
