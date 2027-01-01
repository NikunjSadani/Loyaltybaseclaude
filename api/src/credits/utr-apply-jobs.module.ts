import { Module, type OnModuleInit } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SalesImportIngestModule } from '../sales-import/ingest/sales-import-ingest.module';
import { SalesImportRunnerService } from '../sales-import/ingest/sales-import-runner.service';
import { CreditsModule } from './credits.module';
import { UtrApplyJobsController } from './utr-apply-jobs.controller';
import { UtrApplyJobsService } from './utr-apply-jobs.service';
import { UTR_APPLY_RETRY_PAUSE_MS } from './utr-apply-job.contract';

/**
 * API side of the background UTR apply (owner 2027-01-01): the start / progress routes, and the hooks that let the
 * sales-import runner find and run these jobs — the inline runner (local / e2e) drains them in-process, and the
 * 10-minute drain endpoint kicks the worker when one is claimable (recovers a job whose worker died).
 */
@Module({
  imports: [PrismaModule, CreditsModule, SalesImportIngestModule],
  controllers: [UtrApplyJobsController],
  providers: [UtrApplyJobsService],
  exports: [UtrApplyJobsService],
})
export class UtrApplyJobsModule implements OnModuleInit {
  constructor(
    private readonly runner: SalesImportRunnerService,
    private readonly jobs: UtrApplyJobsService,
  ) {}

  onModuleInit(): void {
    this.runner.registerDrain(async () => {
      const r = await this.jobs.drain();
      // A job handed back (temporary error / busy lock) is kicked again after a pause — not left for the 10-min drain.
      if (r.released > 0) {
        const t = setTimeout(() => { void this.runner.kick(); }, UTR_APPLY_RETRY_PAUSE_MS);
        (t as { unref?: () => void }).unref?.();
      }
      return r;
    });
    this.runner.registerClaimable(() => this.jobs.hasClaimable());
  }
}

/**
 * WORKER-ONLY (gifsy-sales-import job): UtrApplyJobsService + CreditsService for the background UTR apply, without the
 * HTTP controller or the runner. The run never sends a message: the payout-credited messages are OUTBOX rows written in
 * the apply's transaction; the API's push-drain sends them. Never import this into AppModule.
 */
@Module({
  imports: [PrismaModule, CreditsModule],
  providers: [UtrApplyJobsService],
  exports: [UtrApplyJobsService],
})
export class UtrApplyJobsWorkerModule {}
