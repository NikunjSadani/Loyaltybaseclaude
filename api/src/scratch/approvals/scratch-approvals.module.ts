import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedeemModule } from '../redeem/scratch-redeem.module';
import { ScratchApprovalsController, ScratchCardDecisionController } from './scratch-approvals.controller';
import { ScratchApprovalsService } from './scratch-approvals.service';

/**
 * Scratch cards — HO per-card approvals + Excel (1b, WP-B1; SCRATCH-CARD-MODULE-DESIGN.md §5.2 *1b*, §6 M9).
 * The APPROVED outlet message goes through the shared scratch outbox (ScratchMessengerService, exported by the
 * redeem module). PrismaService is global.
 */
@Module({
  imports: [ScratchRedeemModule],
  controllers: [ScratchApprovalsController, ScratchCardDecisionController],
  providers: [ScratchApprovalsService, ScratchFeatureGuard],
})
export class ScratchApprovalsModule {}
