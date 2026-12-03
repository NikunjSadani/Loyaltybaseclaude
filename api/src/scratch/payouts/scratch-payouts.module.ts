import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedeemModule } from '../redeem/scratch-redeem.module';
import { ScratchPayoutFileController, ScratchPayoutsController } from './scratch-payouts.controller';
import { ScratchPayoutsService } from './scratch-payouts.service';
import { ScratchOutletMessagesService } from './scratch-outlet-messages.service';
import { ScratchPayoutHook } from './scratch-payout-hook';
import { ScratchOffPortalRecorder } from '../tds/off-portal-recorder.service';

/**
 * Scratch cards — payments (1b, WP-B2; SCRATCH-CARD-MODULE-DESIGN.md §5.2a export/import state machine, §5.2b UPI
 * correction, §6 CREDITED + "Send now"). PrismaService and StorageService are global; the outlet messages go through
 * the shared scratch outbox (ScratchMessengerService, exported by the redeem module).
 *
 * B5b: `ScratchPayoutHook` is bound to the 194R recorder (ScratchOffPortalRecorder, §6A) — every PAID card is written
 * into Off-portal payments inside the import transaction; a bank return voids its row.
 */
@Module({
  imports: [ScratchRedeemModule],
  controllers: [ScratchPayoutsController, ScratchPayoutFileController],
  providers: [ScratchPayoutsService, ScratchOutletMessagesService, ScratchFeatureGuard, { provide: ScratchPayoutHook, useClass: ScratchOffPortalRecorder }],
  exports: [ScratchPayoutsService],
})
export class ScratchPayoutsModule {}
