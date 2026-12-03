/**
 * @fileoverview Tests del impacto por archivo y del render del comentario de PR.
 * Importa desde dist/ (los módulos se enlazan con extensión .js). Run:
 *   npm run build && node --test src/pr-impact.spec.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiffSymbolsByFile } from '../dist/diff-impact.js';
import {
  PR_IMPACT_MARKER,
  buildPrImpactResult,
  collectPrImpactCandidates,
  prImpactKey,
  renderPrImpactMarkdown,
} from '../dist/pr-impact.js';

const DIFF = `diff --git a/src/a.service.ts b/src/a.service.ts
--- a/src/a.service.ts
+++ b/src/a.service.ts
@@ -1,5 +1,5 @@
-export function calc(a: number) {
+export function calc(a: number, b: number) {
   return a;
 }
-  async create(dto: Dto): Promise<X> {
+  async create(dto: Dto, tenant: string): Promise<X> {
+export function nuevo() {
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1 +1 @@
-function ignorada() {
+function ignorada2() {
`;

describe('parseDiffSymbolsByFile', () => {
  it('agrupa por archivo, detecta métodos y omite no-código', () => {
    const files = parseDiffSymbolsByFile(DIFF);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/a.service.ts');
    assert.deepEqual(files[0].edited.sort(), ['calc', 'create']);
    assert.deepEqual(files[0].added, ['nuevo']);
  });

  it('no confunde if/for con métodos', () => {
    const d = `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n+  if (a) {\n+  for (const x of y) {\n`;
    assert.deepEqual(parseDiffSymbolsByFile(d), []);
  });

  it('archivo eliminado: todo es Eliminación', () => {
    const d = `diff --git a/x.ts b/x.ts\ndeleted file mode 100644\n--- a/x.ts\n+++ /dev/null\n-export function viejo() {\n`;
    assert.deepEqual(parseDiffSymbolsByFile(d)[0].removed, ['viejo']);
  });
});

describe('buildPrImpactResult / render', () => {
  it('clasifica por dependientes y avisa de símbolos no indexados', () => {
    const lookups = new Map([
      [prImpactKey('src/a.service.ts', 'calc'), { indexed: true, count: 12, sample: ['X', 'Y'] }],
    ]);
    const r = buildPrImpactResult(DIFF, lookups);
    assert.equal(r.summary.high, 1);
    assert.equal(r.unindexed, 1); // create no está en el grafo
    const md = renderPrImpactMarkdown(r);
    assert.ok(md.startsWith(PR_IMPACT_MARKER));
    assert.match(md, /Impacto ALTO/);
    assert.match(md, /`calc`/);
    assert.match(md, /no se encontraron en el grafo/);
  });

  it('riesgo bajo: una línea y sin tabla', () => {
    const md = renderPrImpactMarkdown(buildPrImpactResult(DIFF, new Map()));
    assert.match(md, /Impacto bajo/);
    assert.doesNotMatch(md, /\| Riesgo \|/);
  });

  it('trunca diffs enormes', () => {
    const many = Array.from({ length: 80 }, (_, i) => `+export function f${i}() {`).join('\n');
    const d = `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n${many}\n`;
    const c = collectPrImpactCandidates(d);
    assert.equal(c.candidates.length, 60);
    assert.equal(c.truncated, true);
  });
});
