/**
 * @fileoverview ReviewModule — registra el controlador y servicio de review.
 */
import { Module } from '@nestjs/common';
import { ReviewController } from './review.controller';
import { ReviewService } from './review.service';
import { PrImpactService } from './pr-impact.service';

@Module({
  controllers: [ReviewController],
  providers: [ReviewService, PrImpactService],
  exports: [ReviewService],
})
export class ReviewModule {}
