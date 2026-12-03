import { describe, expect, it, vi, beforeEach } from 'vitest';

const { queryDependentsByPath } = vi.hoisted(() => ({ queryDependentsByPath: vi.fn() }));
vi.mock('./falkor-review.helper', () => ({ queryDependentsByPath }));

import { PrImpactService } from './pr-impact.service';

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
-export function calc(a: number) {
+export function calc(a: number, b: number) {
+export function nuevo() {
`;

describe('PrImpactService', () => {
  beforeEach(() => queryDependentsByPath.mockReset());

  it('consulta el grafo por ruta+nombre solo para símbolos existentes y arma el comentario', async () => {
    queryDependentsByPath.mockResolvedValue({ indexed: true, count: 12, sample: ['Home', 'Cart'] });
    const svc = new PrImpactService();
    const out = await svc.analyze({ diff: DIFF, projectId: 'p1' });

    expect(queryDependentsByPath).toHaveBeenCalledTimes(1); // "nuevo" no se consulta
    expect(queryDependentsByPath).toHaveBeenCalledWith('calc', 'src/a.ts', 'p1');
    expect(out.result.summary.high).toBe(1);
    expect(out.markdown).toContain('<!-- ariadne-pr-impact -->');
    expect(out.markdown).toContain('Impacto ALTO');
  });

  it('símbolo no indexado: cuenta 0 y avisa', async () => {
    queryDependentsByPath.mockResolvedValue({ indexed: false, count: 0, sample: [] });
    const out = await new PrImpactService().analyze({ diff: DIFF });
    expect(out.result.unindexed).toBe(1);
    expect(out.markdown).toContain('no se encontraron en el grafo');
  });
});
