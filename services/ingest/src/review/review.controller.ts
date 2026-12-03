/**
 * @fileoverview ReviewController — endpoints HTTP para el Review Engine.
 * Expone POST /api/internal/review/diff para iniciar reviews.
 */
import { BadRequestException, Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { PrImpactService, type PrImpactRequest } from './pr-impact.service';
import { ReviewService } from './review.service';
import { ReviewRequest } from './types';

@Controller('review')
export class ReviewController {
  constructor(
    private readonly reviewService: ReviewService,
    private readonly prImpact: PrImpactService,
  ) {}

  /**
   * Inicia un review de cambios legacy.
   * Acepta diff como texto o URL de PR.
   */
  @Post('diff')
  async startReview(@Body() body: ReviewRequest) {
    return this.reviewService.startReview(body);
  }

  /**
   * Impacto determinístico de un diff sobre el grafo (sin LLM). Usado por el workflow `pr-impact`.
   */
  @Post('impact')
  async impact(@Body() body: PrImpactRequest) {
    if (!body?.diff || typeof body.diff !== 'string') {
      throw new BadRequestException('Se requiere `diff` (texto unificado).');
    }
    return this.prImpact.analyze(body);
  }

  /**
   * Obtiene el estado de un review (para polling).
   */
  @Get(':reviewId/status')
  getStatus(@Param('reviewId') reviewId: string) {
    return this.reviewService.getStatus(reviewId);
  }

  /**
   * Obtiene el reporte renderizado de un review.
   */
  @Get(':reviewId/report')
  getReport(
    @Param('reviewId') reviewId: string,
    @Query('format') format?: string
  ) {
    const fmt = format === 'json' ? 'json' : 'md';
    const report = this.reviewService.getReport(reviewId, fmt);
    if (!report) {
      return { error: 'Review no encontrado o aún no completado' };
    }
    return report;
  }
}
