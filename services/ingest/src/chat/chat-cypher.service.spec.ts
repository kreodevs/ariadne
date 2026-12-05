/**
 * @fileoverview Unit tests for ChatCypherService.executeCypher (shard params & LIMIT guard).
 */
import { describe, it, expect, vi } from 'vitest';
import { ChatCypherService } from './chat-cypher.service';

function createService(shards: Array<{ graphName: string; cypherProjectId: string }>) {
  const queries: Array<{ graphName: string; query: string; params: Record<string, unknown> }> = [];

  const falkor = {
    getClient: vi.fn(async () => ({
      selectGraph: (graphName: string) => ({
        query: vi.fn(async (query: string, opts?: { params?: Record<string, unknown> }) => {
          queries.push({ graphName, query, params: opts?.params ?? {} });
          return { data: [{ path: `from-${graphName}` }] };
        }),
      }),
    })),
    reset: vi.fn(async () => undefined),
  };

  const projects = {
    getCypherShardContexts: vi.fn(async () => shards),
  };

  const repos = {
    findOne: vi.fn(),
    getProjectIdsForRepo: vi.fn(),
  };

  const svc = new ChatCypherService(repos as never, projects as never, falkor as never);
  return { svc, queries };
}

describe('ChatCypherService.executeCypher', () => {
  it('uses each shard cypherProjectId without being overwritten by guarded.params or extraParams', async () => {
    const { svc, queries } = createService([
      { graphName: 'AriadneSpecs:proj-1', cypherProjectId: 'proj-1' },
      { graphName: 'AriadneSpecs:repo-1', cypherProjectId: 'repo-1' },
    ]);

    const rows = await svc.executeCypher(
      'proj-1',
      'MATCH (f:File) WHERE f.projectId = $projectId RETURN f.path AS path',
      { projectId: 'stale-override', repoId: 'repo-1' },
    );

    expect(rows).toHaveLength(2);
    expect(queries).toHaveLength(2);
    expect(queries[0]?.graphName).toBe('AriadneSpecs:proj-1');
    expect(queries[0]?.params.projectId).toBe('proj-1');
    expect(queries[1]?.graphName).toBe('AriadneSpecs:repo-1');
    expect(queries[1]?.params.projectId).toBe('repo-1');
    expect(queries[1]?.params.repoId).toBe('repo-1');
  });

  it('appends LIMIT 50 by default and omits LIMIT when appendLimit is false', async () => {
    const { svc, queries } = createService([
      { graphName: 'AriadneSpecs:proj-1', cypherProjectId: 'proj-1' },
    ]);

    await svc.executeCypher(
      'proj-1',
      'MATCH (f:File) WHERE f.projectId = $projectId RETURN f.path AS path',
    );
    await svc.executeCypher(
      'proj-1',
      'MATCH (f:File) WHERE f.projectId = $projectId RETURN f.path AS path',
      {},
      { appendLimit: false },
    );

    expect(queries[0]?.query).toMatch(/\bLIMIT 50\b/);
    expect(queries[1]?.query).not.toMatch(/\bLIMIT\b/i);
  });
});
