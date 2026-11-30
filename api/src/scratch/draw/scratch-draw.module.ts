import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchCardsController } from './cards.controller';
import { ScratchCardsService } from './cards.service';
import { ScratchDrawService } from './draw.service';

/**
 * Scratch cards — card creation (M7) + server-side value draw (W3, SCRATCH-CARD-MODULE-DESIGN.md §3 / §5.1).
 * Exports ScratchDrawService for the redemption transaction (W5): `drawValues` / `assignValuesToCards` /
 * `resolveZoneKey`, each taking the caller's Prisma transaction client.
 */
@Module({
  controllers: [ScratchCardsController],
  providers: [ScratchCardsService, ScratchDrawService, ScratchFeatureGuard],
  exports: [ScratchDrawService],
})
export class ScratchDrawModule {}
