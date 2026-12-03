import { Module } from '@nestjs/common';
import { ScratchPayoutsService } from './scratch-payouts.service';
import { ScratchPayoutHook } from './scratch-payout-hook';
import { ScratchOffPortalRecorder } from '../tds/off-portal-recorder.service';

/**
 * WORKER-ONLY (gifsy-exports job): provides ScratchPayoutsService for the `scratch-payout-apply` export kind WITHOUT
 * ScratchPayoutsModule — that module declares HTTP controllers and pulls in the redeem module (messenger, notifications,
 * MSG91). The apply path never sends a message: CREDITED is only QUEUED (outbox row) inside each part; the API's
 * messenger drain sends it. PrismaService and StorageService come from the worker's @Global modules; ExportsService
 * from its throwing stub (the run never queues anything). Never import this into AppModule.
 */
@Module({
  providers: [ScratchPayoutsService, { provide: ScratchPayoutHook, useClass: ScratchOffPortalRecorder }],
  exports: [ScratchPayoutsService],
})
export class ScratchPayoutsWorkerModule {}
