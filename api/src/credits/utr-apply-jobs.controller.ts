import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { SalesImportRunnerService } from '../sales-import/ingest/sales-import-runner.service';
import { UtrApplyJobsService, cleanRequestId } from './utr-apply-jobs.service';
import {
  UTR_WORKER_UNAVAILABLE_MESSAGE,
  type UtrApplyJobDto,
  type UtrApplyNotifications,
  type UtrApplyStarted,
} from './utr-apply-job.contract';

/**
 * Background "Apply UTR Results" (owner 2027-01-01). Same gates as POST payout-downloads/:id/utr (GIFSY_ADMIN +
 * credits:mark_paid); every lookup is scoped by the caller's clientId (cross-tenant id → 404).
 *   POST admin/credits/payout-downloads/:id/utr-apply-jobs        (multipart `file` + `requestId`) → 202 UtrApplyStarted;
 *                                                                  503 (nothing recorded) when no worker can be started
 *   GET  admin/credits/payout-downloads/:id/utr-apply-jobs/latest → { job | null, recentDone | null } (resume / last results)
 *   GET  admin/credits/utr-apply-jobs?requestId=…&downloadId=…    → { job | null } (a lost start answer — my click only)
 *   GET  admin/credits/utr-apply-jobs/:jobId                      → UtrApplyJobDto (progress / result / error)
 *   GET  admin/credits/utr-apply-jobs/:jobId/notifications        → the job's payout-credited messages (outbox counts)
 *   POST admin/credits/utr-apply-jobs/:jobId/notifications/resend → re-queue ONLY the certainly-not-sent ones (audited)
 */
@Controller('admin/credits')
@Roles('GIFSY_ADMIN')
@RequirePermission('credits:mark_paid')
export class UtrApplyJobsController {
  private readonly log = new Logger(UtrApplyJobsController.name);

  constructor(
    private readonly jobs: UtrApplyJobsService,
    private readonly runner: SalesImportRunnerService,
  ) {}

  @Post('payout-downloads/:id/utr-apply-jobs')
  @HttpCode(202)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  async start(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { requestId?: string } = {},
  ): Promise<UtrApplyStarted> {
    // A resent start of the same click finds its own job FIRST — even when the worker is unavailable now.
    const resent = await this.jobs.findResent(user, id, file, body?.requestId);
    if (resent) return resent;
    // No worker could ever start here → refuse BEFORE anything is recorded (never a silent "queued forever").
    if (!this.runner.isConfigured()) {
      this.log.error('UTR apply refused: SALES_IMPORT_RUNNER is not configured (inline | job) — no background worker');
      throw new ServiceUnavailableException(UTR_WORKER_UNAVAILABLE_MESSAGE);
    }
    const out = await this.jobs.start(user, id, file, cleanRequestId(body?.requestId));
    if (out.job.status !== 'QUEUED') return out;
    // Start the worker (Cloud Run Job, full CPU). kick() never throws; 'none' = it could not be started.
    const kicked = await this.runner.kick();
    if (kicked === 'none' && !out.alreadyRunning) {
      // This start's own job: cancel it (still unclaimed) and say so — nothing was applied.
      if (await this.jobs.abandonUnstarted(user, out.job.id)) {
        this.log.error(`UTR apply ${out.job.id} refused: the background worker could not be started`);
        throw new ServiceUnavailableException(UTR_WORKER_UNAVAILABLE_MESSAGE);
      }
      // Claimed meanwhile (a worker was already running) → it is being applied; follow it.
      return { ...out, job: await this.jobs.getJob(user.clientId, out.job.id), kicked };
    }
    return { ...out, kicked };
  }

  @Get('payout-downloads/:id/utr-apply-jobs/latest')
  latest(@CurrentUser() user: JwtPayload, @Param('id') id: string): Promise<{ job: UtrApplyJobDto | null; recentDone: UtrApplyJobDto | null }> {
    return this.jobs.latestForDownload(user.clientId, id);
  }

  @Get('utr-apply-jobs')
  async byRequest(
    @CurrentUser() user: JwtPayload,
    @Query('requestId') requestId?: string,
    @Query('downloadId') downloadId?: string,
  ): Promise<{ job: UtrApplyJobDto | null }> {
    const rid = cleanRequestId(requestId);
    // Only MY click for THIS payout file.
    return { job: rid && downloadId ? await this.jobs.findByRequestId(user.clientId, rid, user.sub, downloadId) : null };
  }

  @Get('utr-apply-jobs/:jobId')
  getJob(@CurrentUser() user: JwtPayload, @Param('jobId') jobId: string): Promise<UtrApplyJobDto> {
    return this.jobs.getJob(user.clientId, jobId);
  }

  @Get('utr-apply-jobs/:jobId/notifications')
  notifications(@CurrentUser() user: JwtPayload, @Param('jobId') jobId: string): Promise<UtrApplyNotifications> {
    return this.jobs.notifications(user.clientId, jobId);
  }

  @Post('utr-apply-jobs/:jobId/notifications/resend')
  resend(@CurrentUser() user: JwtPayload, @Param('jobId') jobId: string): Promise<{ requeued: number }> {
    return this.jobs.resendNotifications(user, jobId);
  }
}
