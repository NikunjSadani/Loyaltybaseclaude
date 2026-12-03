import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchAllocationModule } from '../allocation/scratch-allocation.module';
import { ScratchMeController, ScratchReportsController } from './scratch-reports.controller';
import { ScratchReportsService } from './scratch-reports.service';
import { ScratchHistoryService } from './scratch-history.service';

/**
 * Scratch cards — staff-screen reads (WP-W7): GET /scratch/me, dashboard, transactions + Excel rows, zones
 * (SCRATCH-CARD-MODULE-DESIGN.md §5.2, §6 rule 4, §7.1) + the 1b redemption-history Excel and unclaimed links (B3/B4,
 * scratch-history.service.ts). PrismaService is global; the removed-holders tile (M3) comes from the W4 service.
 */
@Module({
  imports: [ScratchAllocationModule],
  controllers: [ScratchMeController, ScratchReportsController],
  providers: [ScratchReportsService, ScratchHistoryService, ScratchFeatureGuard],
})
export class ScratchReportsModule {}
