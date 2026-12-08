import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchAllocationCampaignsController, ScratchAllocationController } from './scratch-allocation.controller';
import { ScratchAllocationService } from './scratch-allocation.service';
import { ScratchBulkAllocationController } from './bulk-allocation.controller';
import { ScratchBulkAllocationService } from './bulk-allocation.service';

/**
 * Scratch cards — Allocate / retrieve down the hierarchy, derived balances, team view, removed holders (W4,
 * SCRATCH-CARD-MODULE-DESIGN.md §2.3, §4.6, §5.2) + bulk allocation from the pool by Excel (owner 2026-12-07).
 * PrismaService comes from its @Global module.
 */
@Module({
  controllers: [ScratchAllocationController, ScratchAllocationCampaignsController, ScratchBulkAllocationController],
  providers: [ScratchAllocationService, ScratchBulkAllocationService, ScratchFeatureGuard],
  exports: [ScratchAllocationService],
})
export class ScratchAllocationModule {}
