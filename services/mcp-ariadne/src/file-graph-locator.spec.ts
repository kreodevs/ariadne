/**
 * @fileoverview Tests de la localización del shard que contiene un archivo.
 * Usa node:test (nativo) — sin dependencias externas.
 *
 * Ejecutar (desde services/mcp-ariadne):
 *   node --experimental-strip-types --no-warnings --test src/file-graph-locator.spec.ts
 */
import { describe, it } from "node:test";
import * as assert from "node:assert";
import { locateFileGraph, type QueryableGraph, type ShardWalker } from "./file-graph-locator.ts";

interface FakeGraph extends QueryableGraph {
  calls: number;
}

function graphWith(paths: string[], projectId = "p1"): FakeGraph {
  const g: FakeGraph = {
    calls: 0,
    async query(_q, opts) {
      g.calls++;
      const p = opts?.params;
      return { data: p && paths.includes(p.path) && p.projectId === projectId ? [[1]] : [] };
    },
  };
  return g;
}

function walker(graphs: Array<{ g: FakeGraph; cypherProjectId: string }>): ShardWalker<FakeGraph> {
  return async (_pid, fn) => {
    for (const { g, cypherProjectId } of graphs) {
      if ((await fn(g, { cypherProjectId })) === true) return;
    }
  };
}

const noWalk: ShardWalker<FakeGraph> = async () => {
  throw new Error("no debía recorrer shards");
};

describe("locateFileGraph", () => {
  it("devuelve el grafo preferido cuando ya contiene el archivo", async () => {
    const preferred = graphWith(["a/x.ts"]);
    const r = await locateFileGraph(preferred, "a/x.ts", "p1", noWalk);
    assert.strictEqual(r.graph, preferred);
  });

  it("busca en los demás shards cuando el preferido no lo tiene", async () => {
    const preferred = graphWith([]);
    const other = graphWith(["apps/api/x.ts"]);
    const r = await locateFileGraph(
      preferred,
      "apps/api/x.ts",
      "p1",
      walker([
        { g: preferred, cypherProjectId: "p1" },
        { g: other, cypherProjectId: "p1" },
      ]),
    );
    assert.strictEqual(r.graph, other);
    assert.strictEqual(r.projectId, "p1");
    // El preferido solo se consulta una vez (el recorrido lo salta).
    assert.strictEqual(preferred.calls, 1);
  });

  it("usa el cypherProjectId del shard donde lo encontró", async () => {
    const preferred = graphWith([]);
    const other = graphWith(["x.ts"], "ctx-9");
    const r = await locateFileGraph(preferred, "x.ts", "p1", walker([{ g: other, cypherProjectId: "ctx-9" }]));
    assert.strictEqual(r.graph, other);
    assert.strictEqual(r.projectId, "ctx-9");
  });

  it("si ningún shard lo tiene devuelve el preferido (el llamador reporta NOT_FOUND)", async () => {
    const preferred = graphWith([]);
    const other = graphWith([]);
    const r = await locateFileGraph(preferred, "nada.ts", "p1", walker([{ g: other, cypherProjectId: "p1" }]));
    assert.strictEqual(r.graph, preferred);
    assert.strictEqual(r.projectId, "p1");
  });

  it("sin projectId no consulta nada y devuelve el preferido", async () => {
    const preferred = graphWith(["x.ts"]);
    const r = await locateFileGraph(preferred, "x.ts", null, noWalk);
    assert.strictEqual(r.graph, preferred);
    assert.strictEqual(preferred.calls, 0);
  });
});
