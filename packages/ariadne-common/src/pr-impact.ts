/**
 * @fileoverview Impacto de un PR sobre el grafo (determinístico, sin LLM) y su render en Markdown
 * para el comentario único que publica el workflow `pr-impact`.
 */
import {
  classifySymbolImpact,
  parseChangedFilesFromDiff,
  parseDiffSymbolsByFile,
  type DetectChangesSummary,
  type SymbolChangeKind,
  type SymbolImpactRow,
} from './diff-impact.js';

export const PR_IMPACT_MARKER = '<!-- ariadne-pr-impact -->';

/** Símbolos máximos analizados por PR (protege al grafo ante diffs enormes). */
export const PR_IMPACT_MAX_SYMBOLS = 60;

export type PrImpactRow = SymbolImpactRow & {
  filePath: string;
  /** false si el símbolo no se encontró en el grafo por (ruta, nombre). */
  indexed: boolean;
  sampleDependents: string[];
};

export type PrImpactResult = {
  changedFiles: string[];
  rows: PrImpactRow[];
  summary: DetectChangesSummary;
  unindexed: number;
  truncated: boolean;
};

export type DependentsLookup = {
  indexed: boolean;
  count: number;
  sample: string[];
};

/** Candidatos (ruta, nombre, tipo de cambio) a consultar en el grafo. */
export function collectPrImpactCandidates(diff: string): {
  candidates: Array<{ filePath: string; name: string; changeType: SymbolChangeKind }>;
  truncated: boolean;
} {
  const all: Array<{ filePath: string; name: string; changeType: SymbolChangeKind }> = [];
  for (const f of parseDiffSymbolsByFile(diff)) {
    for (const name of f.removed) all.push({ filePath: f.path, name, changeType: 'Eliminación' });
    for (const name of f.edited) all.push({ filePath: f.path, name, changeType: 'Modificación' });
    for (const name of f.added) all.push({ filePath: f.path, name, changeType: 'Nuevo' });
  }
  return { candidates: all.slice(0, PR_IMPACT_MAX_SYMBOLS), truncated: all.length > PR_IMPACT_MAX_SYMBOLS };
}

export function buildPrImpactResult(
  diff: string,
  lookups: Map<string, DependentsLookup>,
  truncated = false,
): PrImpactResult {
  const { candidates } = collectPrImpactCandidates(diff);
  const rows: PrImpactRow[] = [];
  const summary: DetectChangesSummary = { high: 0, medium: 0, low: 0 };
  let unindexed = 0;
  for (const c of candidates) {
    const l = lookups.get(prImpactKey(c.filePath, c.name)) ?? { indexed: false, count: 0, sample: [] };
    const { impact, risk } = classifySymbolImpact(c.changeType, l.count);
    if (!l.indexed && c.changeType !== 'Nuevo') unindexed += 1;
    rows.push({
      name: c.name,
      filePath: c.filePath,
      changeType: c.changeType,
      impact,
      risk,
      dependentCount: l.count,
      indexed: l.indexed,
      sampleDependents: l.sample,
    });
    if (risk === 'ALTO') summary.high += 1;
    else if (risk === 'MEDIO') summary.medium += 1;
    else summary.low += 1;
  }
  return { changedFiles: parseChangedFilesFromDiff(diff), rows, summary, unindexed, truncated };
}

export function prImpactKey(filePath: string, name: string): string {
  return `${filePath}\u0000${name}`;
}

const RISK_ICON = { ALTO: '🔴', MEDIO: '🟡', BAJO: '🟢' } as const;

/** Comentario Markdown. Con riesgo BAJO y sin avisos queda en una línea colapsada. */
export function renderPrImpactMarkdown(r: PrImpactResult): string {
  const { high, medium } = r.summary;
  const level = high > 0 ? 'ALTO' : medium > 0 ? 'MEDIO' : 'BAJO';
  const headline =
    level === 'BAJO'
      ? `${RISK_ICON.BAJO} Impacto bajo: ${r.rows.length} símbolo(s) revisados, sin dependientes relevantes.`
      : `${RISK_ICON[level]} Impacto ${level}: ${high} símbolo(s) de riesgo alto, ${medium} de riesgo medio.`;

  const lines = [PR_IMPACT_MARKER, '### Ariadne · impacto del PR', '', headline, ''];
  const relevant = r.rows.filter((x) => x.risk !== 'BAJO');
  if (relevant.length > 0) {
    lines.push('| Riesgo | Símbolo | Archivo | Cambio | Dependientes |', '|---|---|---|---|---|');
    for (const x of relevant.sort((a, b) => b.dependentCount - a.dependentCount).slice(0, 20)) {
      const deps = x.sampleDependents.length
        ? `${x.dependentCount} (${x.sampleDependents.slice(0, 3).join(', ')})`
        : String(x.dependentCount);
      lines.push(`| ${RISK_ICON[x.risk]} ${x.risk} | \`${x.name}\` | \`${x.filePath}\` | ${x.changeType} | ${deps} |`);
    }
    lines.push('');
  }
  if (r.unindexed > 0) {
    lines.push(
      `> ⚠ ${r.unindexed} símbolo(s) modificados o eliminados no se encontraron en el grafo por ruta y nombre; su impacto no está contado (grafo desactualizado o símbolo no indexado).`,
      '',
    );
  }
  if (r.truncated) lines.push('> ⚠ Diff grande: se analizaron solo los primeros símbolos.', '');
  lines.push('<sub>Análisis determinístico sobre el grafo de la rama base. No sustituye la revisión humana.</sub>');
  return lines.join('\n');
}
