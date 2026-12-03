/**
 * @fileoverview PrImpactService — impacto determinístico (sin LLM) de un diff sobre el grafo.
 * Alimenta el comentario único de PR que publica el workflow `pr-impact`.
 */
import { Injectable } from '@nestjs/common';
import {
  buildPrImpactResult,
  collectPrImpactCandidates,
  prImpactKey,
  renderPrImpactMarkdown,
  type DependentsLookup,
  type PrImpactResult,
} from 'ariadne-common';
import { queryDependentsByPath } from './falkor-review.helper';

export interface PrImpactRequest {
  /** Diff unificado (`git diff base...HEAD`). */
  diff?: string;
  /** Proyecto Ariadne (UUID o `roots[].id`). */
  projectId?: string;
}

export interface PrImpactResponse {
  result: PrImpactResult;
  markdown: string;
}

@Injectable()
export class PrImpactService {
  async analyze(req: PrImpactRequest): Promise<PrImpactResponse> {
    const diff = typeof req.diff === 'string' ? req.diff : '';
    const { candidates, truncated } = collectPrImpactCandidates(diff);
    const lookups = new Map<string, DependentsLookup>();
    for (const c of candidates) {
      // "Nuevo" no tiene dependientes entrantes: no hace falta consultar el grafo.
      if (c.changeType === 'Nuevo') continue;
      lookups.set(
        prImpactKey(c.filePath, c.name),
        await queryDependentsByPath(c.name, c.filePath, req.projectId || undefined),
      );
    }
    const result = buildPrImpactResult(diff, lookups, truncated);
    return { result, markdown: renderPrImpactMarkdown(result) };
  }
}
