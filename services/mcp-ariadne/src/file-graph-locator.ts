/**
 * Localiza el grafo (shard) que realmente contiene un `File`.
 *
 * `getGraph` elige un único grafo por heurística (modo de sharding + primer segmento de la ruta).
 * Si esa heurística no coincide con donde el ingest guardó el archivo, las herramientas por archivo
 * devolvían `NOT_FOUND_IN_GRAPH` aunque el archivo estuviera indexado. Aquí se comprueba el grafo
 * elegido y, si no lo tiene, se recorren los demás shards del proyecto.
 */

/** Mínimo que se necesita de un grafo: ejecutar una consulta con parámetros. */
export interface QueryableGraph {
  query(cypher: string, opts?: { params?: Record<string, string> }): Promise<unknown>;
}

export type ShardWalker<G extends QueryableGraph> = (
  projectId: string,
  fn: (graph: G, ctx: { cypherProjectId: string }) => Promise<boolean | void>,
) => Promise<void>;

const EXISTS_FILE_Q = `MATCH (f:File {path: $path, projectId: $projectId}) RETURN 1 AS x LIMIT 1`;

async function fileExists(graph: QueryableGraph, path: string, projectId: string): Promise<boolean> {
  const res = (await graph.query(EXISTS_FILE_Q, { params: { path, projectId } })) as { data?: unknown[] };
  return (res.data ?? []).length > 0;
}

/**
 * Devuelve el grafo que contiene `path`. Si el grafo preferido lo tiene (o no hay `projectId`
 * contra el que buscar) lo devuelve tal cual; si no, prueba los demás shards del proyecto.
 * Si ninguno lo tiene, devuelve el preferido para que el llamador reporte NOT_FOUND como antes.
 *
 * `projectId` del resultado es el que debe usarse en `$projectId` al consultar ese grafo
 * (puede diferir del solicitado en shards con contexto propio).
 */
export async function locateFileGraph<G extends QueryableGraph>(
  preferred: G,
  path: string,
  projectId: string | null,
  walkShards: ShardWalker<G>,
): Promise<{ graph: G; projectId: string | null }> {
  if (!projectId) return { graph: preferred, projectId };
  if (await fileExists(preferred, path, projectId)) return { graph: preferred, projectId };

  let found: { graph: G; projectId: string } | null = null;
  await walkShards(projectId, async (graph, ctx) => {
    if (graph === preferred) return false;
    if (await fileExists(graph, path, ctx.cypherProjectId)) {
      found = { graph, projectId: ctx.cypherProjectId };
      return true;
    }
    return false;
  });
  return found ?? { graph: preferred, projectId };
}
