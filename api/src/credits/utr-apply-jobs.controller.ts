import { Controller, Get, HttpCode, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { SalesImportRunnerService } from '../sales-import/ingest/sales-import-runner.service';
import { UtrApplyJobsService } from './utr-apply-jobs.service';
import type { UtrApplyJobDto, UtrApplyStarted } from './utr-apply-job.contract';

/**
 * Background "Apply UTR Results" (owner 2027-01-01). Same gates as POST payout-downloads/:id/utr (GIFSY_ADMIN +
 * credits:mark_paid); every lookup is scoped by the caller's clientId (cross-tenant id → 404).
 *   POST admin/credits/payout-downloads/:id/utr-apply-jobs        (multipart `file`) → 202 UtrApplyStarted
 *   GET  admin/credits/payout-downloads/:id/utr-apply-jobs/latest → { job: UtrApplyJobDto | null } (resume after reload)
 *   GET  admin/credits/utr-apply-jobs/:jobId                      → UtrApplyJobDto (progress / result / error)
 */
@Controller('admin/credits')
@Roles('GIFSY_ADMIN')
@RequirePermission('credits:mark_paid')
export class UtrApplyJobsController {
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
  ): Promise<UtrApplyStarted> {
    const out = await this.jobs.start(user, id, file);
    // Start the worker (Cloud Run Job, full CPU). Never throws; when it cannot start, the 10-min drain picks the job up.
    if (out.job.status === 'QUEUED') await this.runner.kick();
    return out;
  }

  @Get('payout-downloads/:id/utr-apply-jobs/latest')
  async latest(@CurrentUser() user: JwtPayload, @Param('id') id: string): Promise<{ job: UtrApplyJobDto | null }> {
    return { job: await this.jobs.latestForDownload(user.clientId, id) };
  }

  @Get('utr-apply-jobs/:jobId')
  getJob(@CurrentUser() user: JwtPayload, @Param('jobId') jobId: string): Promise<UtrApplyJobDto> {
    return this.jobs.getJob(user.clientId, jobId);
  }
}
