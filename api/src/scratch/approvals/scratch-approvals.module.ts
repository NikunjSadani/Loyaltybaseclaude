import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedeemModule } from '../redeem/scratch-redeem.module';
import { ScratchApprovalsController, ScratchCardDecisionController } from './scratch-approvals.controller';
import { ScratchApprovalsService } from './scratch-approvals.service';
import { ScratchApproversController } from './scratch-approvers.controller';
import { ScratchApproversService } from './scratch-approvers.service';

/**
 * Scratch cards — HO per-card approvals + Excel (1b, WP-B1; SCRATCH-CARD-MODULE-DESIGN.md §5.2 *1b*, §6 M9), and the
 * "Approvers" screen (owner 2026-12-07: head office lets a named MIS user approve — approver-grant.ts).
 * The APPROVED outlet message goes through the shared scratch outbox (ScratchMessengerService, exported by the
 * redeem module). PrismaService is global.
 */
@Module({
  imports: [ScratchRedeemModule],
  controllers: [ScratchApprovalsController, ScratchCardDecisionController, ScratchApproversController],
  providers: [ScratchApprovalsService, ScratchApproversService, ScratchFeatureGuard],
})
export class ScratchApprovalsModule {}
