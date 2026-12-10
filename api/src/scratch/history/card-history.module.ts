import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchAllocationModule } from '../allocation/scratch-allocation.module';
import { ScratchReportsService } from '../reports/scratch-reports.service';
import { ScratchCardHistoryController } from './card-history.controller';
import { ScratchCardHistoryService } from './card-history.service';

/**
 * Scratch cards — Card History (read-only). Reuses the reports service's `viewer` (role → SALES / HO / GIFSY / MIS +
 * the SALES team incl. removed reps) and `campaign` (tenant-scoped load) — a stateless provider, so this module holds
 * its own instance (ScratchReportsModule does not export it). PrismaService is global.
 */
@Module({
  imports: [ScratchAllocationModule],
  controllers: [ScratchCardHistoryController],
  providers: [ScratchCardHistoryService, ScratchReportsService, ScratchFeatureGuard],
})
export class ScratchCardHistoryModule {}
