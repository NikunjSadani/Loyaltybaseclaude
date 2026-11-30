import { Module } from '@nestjs/common';
import { ScratchOutletsLookupController, ScratchOutletsSetupController } from './scratch-outlets.controller';
import { ScratchOutletsService } from './scratch-outlets.service';

/**
 * Scratch cards — Outlet-list upload, KYC auto-link, lookup (W2; SCRATCH-CARD-MODULE-DESIGN.md §2.3, §4.1, §5.1).
 * PrismaService / TenantService come from their @Global modules.
 */
@Module({
  controllers: [ScratchOutletsSetupController, ScratchOutletsLookupController],
  providers: [ScratchOutletsService],
  exports: [ScratchOutletsService],
})
export class ScratchOutletsModule {}
