import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedeemModule } from '../redeem/scratch-redeem.module';
import { ScratchRedemptionAdminController } from './redemption-admin.controller';
import { ScratchRedemptionAdminService } from './redemption-admin.service';

/** Gifsy "Edit / Delete an unpaid redemption" (owner 2026-12-15). The link messages go through the redeem outbox. */
@Module({
  imports: [ScratchRedeemModule],
  controllers: [ScratchRedemptionAdminController],
  providers: [ScratchRedemptionAdminService, ScratchFeatureGuard],
})
export class ScratchRedemptionAdminModule {}
