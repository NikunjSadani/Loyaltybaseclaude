import { Module } from '@nestjs/common';
import { ScratchOutletsLookupController, ScratchOutletsSetupController } from './scratch-outlets.controller';
import { ScratchOutletsService } from './scratch-outlets.service';
import { ScratchFeatureGuard } from '../scratch-feature.guard';

/**
 * Scratch cards — Outlet-list upload, KYC auto-link, lookup (W2; SCRATCH-CARD-MODULE-DESIGN.md §2.3, §4.1, §5.1).
 * PrismaService comes from its @Global module; ScratchFeatureGuard (tenant flag) guards both controllers.
 */
@Module({
  controllers: [ScratchOutletsSetupController, ScratchOutletsLookupController],
  providers: [ScratchOutletsService, ScratchFeatureGuard],
  exports: [ScratchOutletsService],
})
export class ScratchOutletsModule {}
