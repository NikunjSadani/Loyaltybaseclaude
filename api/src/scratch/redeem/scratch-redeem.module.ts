import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchDrawModule } from '../draw/scratch-draw.module';
import { ScratchRedeemController, ScratchRedeemMiscController } from './scratch-redeem.controller';
import { ScratchRedeemService } from './scratch-redeem.service';
import { ScratchMessengerService } from './scratch-messenger.service';

/**
 * Scratch cards — outlet OTP + redemption submit + resend/rotate + messaging outbox (W5,
 * SCRATCH-CARD-MODULE-DESIGN.md §4.2–4.3, §5.2, §6). PrismaService + NotificationsModule (Msg91Service,
 * NotificationsService) are global. ScratchMessengerService is exported so approvals / payouts (1b) queue + send
 * through the same outbox.
 */
@Module({
  imports: [ScratchDrawModule],
  controllers: [ScratchRedeemController, ScratchRedeemMiscController],
  providers: [ScratchRedeemService, ScratchMessengerService, ScratchFeatureGuard],
  exports: [ScratchMessengerService],
})
export class ScratchRedeemModule {}
