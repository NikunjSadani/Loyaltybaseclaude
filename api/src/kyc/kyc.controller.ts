import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { Response } from 'express';
import { streamObjectResponse } from '../common/stream-object';
import { LimitedFileInterceptor, MEDIA_UPLOAD_MAX_BYTES, SPREADSHEET_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { KycService } from './kyc.service';
import { ExportsService } from '../exports/exports.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Public, Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { StatementQueryDto } from '../wallet/dto/wallet.dto';
import {
  BulkVerifyQueryDto,
  ConsentKycDto,
  CreateKycDto,
  FirstApproveKycDto,
  GstDetailsDto,
  ListKycQueryDto,
  NotInterestedKycDto,
  ParentGstRegistrationTypeDto,
  RejectKycDto,
  ReKycDto,
  SendConsentOtpDto,
  UpdateKycDto,
  UploadKycDocumentDto,
  VerifyKycFieldDto,
} from './dto/kyc.dto';

/**
 * KYC & Enrollment API — re-homed from platform/src/app/api/kyc/* onto /v1.
 * Thin adapter: auth (JWT) + tenant scope come from @CurrentUser(); RBAC via
 * @RequirePermission (flag-gated); GIFSY-only routes via @Roles. Responses are
 * enveloped globally by TransformInterceptor.
 *
 * Static routes (consent, not-interested, sla-metrics) are declared before the
 * :id routes so Nest does not match them as an :id param.
 */
@Controller('kyc')
export class KycController {
  constructor(
    private readonly kyc: KycService,
    private readonly exports: ExportsService,
  ) {}

  /**
   * GET /v1/kyc/documents/view?token=<jwt> — PUBLIC tokenized document view.
   *
   * No JWT auth guard (@Public): the bearer of a valid, unexpired, typ:'docview'
   * token may view exactly ONE document for one tenant. Streams the file inline
   * with its real content-type. ANY failure → bare 404 (no info leak). See
   * KycService.viewDocument for the full security contract. Static path declared
   * before the `:id` route so Nest does not match it as an :id param.
   */
  // @SkipThrottle (audit L3): a reviewer's gallery fires one GET per document through the Next
  // rewrite (one shared IP), so the global 60/min bucket broke images for every reviewer at once.
  // Each request is authorised SOLELY by an HS256-signed, short-lived, single-object token (bad
  // token → bare 404 after one local verify), so — like gift-image — it is exempt.
  @Public()
  @SkipThrottle()
  @Get('documents/view')
  async viewDocument(
    @Query('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, size, contentType, inline } = await this.kyc.viewDocument(token);
    // Only image/PDF are served inline; an unsafe (client-supplied) mime is forced
    // to an octet-stream attachment so the browser downloads — never executes — it.
    const disposition = inline ? 'inline' : 'attachment; filename="document"';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);
    // Stop the browser from MIME-sniffing the body back into an executable type.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Private PII — never let an intermediary cache the document bytes.
    res.setHeader('Cache-Control', 'no-store');
    return streamObjectResponse(res, { stream, size }, { type: contentType, disposition });
  }

  @Get()
  @RequirePermission('kyc:read')
  list(@CurrentUser() user: JwtPayload, @Query() query: ListKycQueryDto) {
    return this.kyc.list(user, query);
  }

  // Initiation is multi-actor (partner self / sales / admin); tenant-scoped + caller-scoped in the service.
  @Post()
  @RequirePermission('kyc:initiate')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateKycDto) {
    return this.kyc.create(user, dto);
  }

  @Post('documents')
  @RequirePermission('kyc:initiate')
  @UseInterceptors(LimitedFileInterceptor('file', MEDIA_UPLOAD_MAX_BYTES))
  uploadDocument(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UploadKycDocumentDto,
  ) {
    return this.kyc.uploadDocument(user, file, dto);
  }

  // Send the outlet-owner consent OTP (real MSG91 in prod; FIXED_OTP on staging).
  @Post('consent-otp')
  @RequirePermission('kyc:initiate')
  sendConsentOtp(@CurrentUser() user: JwtPayload, @Body() dto: SendConsentOtpDto) {
    return this.kyc.sendConsentOtp(user, dto);
  }

  @Post('consent')
  @RequirePermission('kyc:initiate')
  consent(@CurrentUser() user: JwtPayload, @Body() dto: ConsentKycDto) {
    return this.kyc.consent(user, dto);
  }

  @Post('not-interested')
  @RequirePermission('kyc:initiate')
  notInterested(@CurrentUser() user: JwtPayload, @Body() dto: NotInterestedKycDto) {
    return this.kyc.notInterested(user, dto);
  }

  /**
   * GET /v1/kyc/phone-available?phone=<digits>
   *
   * Pre-submit uniqueness probe used by the new-KYC form: is this outlet-owner
   * phone already a SALES EMPLOYEE in THIS tenant? Tenant-scoped via the JWT
   * clientId in the service. Returns ONLY { available, conflictType } — no
   * employee PII. Static route declared before :id so Nest does not match it as
   * an :id param. Same gate as the other enrollment actions (kyc:initiate).
   */
  @Get('phone-available')
  @RequirePermission('kyc:initiate')
  phoneAvailable(@CurrentUser() user: JwtPayload, @Query('phone') phone: string) {
    return this.kyc.checkPhoneAvailable(user, phone ?? '');
  }

  /**
   * GET /v1/kyc/policy?outletId=<outlet id> — the KYC policy the wizard must enforce for this outlet (Sub-Stockist KYC,
   * platform/docs/plans/SUBSTOCKIST-KYC.md §3). Tenant-scoped. Static path declared before `:id`.
   */
  @Get('policy')
  @RequirePermission('kyc:initiate')
  kycPolicy(@CurrentUser() user: JwtPayload, @Query('outletId') outletId: string) {
    return this.kyc.getKycPolicy(user, outletId ?? '');
  }

  @Get('sla-metrics')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:read')
  slaMetrics(@CurrentUser() user: JwtPayload) {
    return this.kyc.slaMetrics(user);
  }

  /**
   * GET /v1/kyc/review-queue
   *
   * Returns all PENDING_GIFSY submissions for this tenant with their 7-field
   * verification state, so the approvals UI can show queue items with n/7 progress
   * and per-field status without a separate detail fetch per row.
   *
   * Gifsy-admin only. Placed BEFORE the :id route to avoid param shadowing.
   */
  @Get('review-queue')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:read')
  reviewQueue(@CurrentUser() user: JwtPayload) {
    return this.kyc.reviewQueue(user);
  }

  @Get('review-dump')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:read')
  reviewDump(@CurrentUser() user: JwtPayload, @Res({ passthrough: true }) res: Response) {
    // The 'kyc-review-dump' export kind — streamed now (200), paged from the DB.
    return this.exports.respond(res, user, 'kyc-review-dump', {});
  }

  /**
   * POST /v1/kyc/bulk-verify?apply=true|false
   *
   * Lane A bulk upload: parse a filled KYC review-dump xlsx and either preview
   * (apply=false, default) or commit (apply=true) field-level verification for
   * all PENDING_GIFSY submissions in this tenant.
   *
   * Gifsy-admin only.  File rides as multipart field `file`.
   * apply=false → dry-run, 0 DB writes, returns { updates, errors, summary }.
   * apply=true  → per-submission $transaction commit, returns { committed, results, errors, summary }.
   */
  /**
   * GET /v1/kyc/rejected-export — "Rejected outlets" xlsx (Gifsy-only).
   *
   * One row per REJECTED submission with the full KYC payload + exactly which fields
   * the admin rejected and the per-field remark. Same tenant scoping as the on-screen
   * Rejected list. Placed BEFORE the :id route to avoid param shadowing.
   */
  @Get('rejected-export')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:read')
  rejectedExport(@CurrentUser() user: JwtPayload, @Res({ passthrough: true }) res: Response) {
    // The 'kyc-rejected' export kind — every rejection ever, so it is prepared in the background (202 → Downloads).
    return this.exports.respond(res, user, 'kyc-rejected', {});
  }

  @Post('bulk-verify')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  bulkVerify(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
    @Query() query: BulkVerifyQueryDto,
  ) {
    return this.kyc.bulkVerify(user, file, query.apply === 'true');
  }

  /**
   * POST /v1/kyc/cleanup-stale-drafts — Cloud-Scheduler-triggered 48h stale-draft cleanup.
   *
   * Reclaims PAN/GST/bank/UPI values reserved by KYC DRAFTs that were started but never
   * completed. Brand-new-outlet drafts delete their throwaway partner; re-KYC drafts (which,
   * under the stage-at-approval model, never overwrote the live partner) are simply deleted.
   * See KycService.cleanupStaleKycDrafts.
   *
   * Cloud Run throttles CPU between requests, so an in-process @Cron/@Interval timer does not
   * fire reliably while the instance is idle; a Cloud Scheduler job pings this endpoint (the
   * request itself un-throttles the CPU). Mirrors the push /drain security pattern.
   *
   * @Public (Cloud Scheduler carries no JWT) but gated by a shared secret in the
   * `x-cleanup-secret` header matched against KYC_CLEANUP_SECRET. FAIL-CLOSED: if the env
   * secret is unset the endpoint refuses, so it is never an open trigger. Constant-time compare.
   * Static path declared before the `:id` route so Nest does not match it as an :id param.
   *
   * NOTE (infra — orchestrator): a Cloud Scheduler job must be created to hit this endpoint
   * daily with the `x-cleanup-secret` header; it does NOT exist yet.
   */
  @Public()
  @Post('cleanup-stale-drafts')
  async cleanupStaleDrafts(
    @Headers('x-cleanup-secret') secret?: string,
  ): Promise<{ deletedDrafts: number; deletedPartners: number }> {
    const expected = process.env.KYC_CLEANUP_SECRET;
    // Fail-closed: no configured secret → never an open trigger.
    if (!expected) throw new ForbiddenException('Cleanup disabled');
    const got = Buffer.from(secret ?? '');
    const want = Buffer.from(expected);
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      throw new ForbiddenException('Invalid cleanup secret');
    }
    return this.kyc.cleanupStaleKycDrafts();
  }

  @Get(':id')
  @RequirePermission('kyc:read')
  getOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.kyc.getOne(user, id);
  }

  // PATCH is a Gifsy-side RAW status writer (PATCH_STATUSES incl. REJECTED etc.; status=APPROVED is
  // REFUSED with 400 by the service — approval must run applyBridgeOutcome via the review flow), so it is
  // gated at the Gifsy-terminal tier `kyc:gifsy_approve` — the same tier as /approve, /verify,
  // /re-kyc — NOT the field-approver `kyc:approve`. This matters once RBAC Option-X makes routes
  // reachable by a GIFSY_STAFF: a field-tier `kyc:approve` grant must not drive a terminal status
  // via this raw writer. (GIFSY_ADMIN has all permissions, so its behavior is unchanged.)
  @Patch(':id')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateKycDto) {
    return this.kyc.update(user, id, dto);
  }

  @Post(':id/first-approve')
  @Roles('SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN')
  @RequirePermission('kyc:approve')
  firstApprove(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: FirstApproveKycDto,
  ) {
    return this.kyc.firstApprove(user, id, dto);
  }

  /**
   * GET /v1/kyc/:id/approver-declaration — the LIVE approver's rendered Sub-Stockist declaration for the step they are
   * at (SUBSTOCKIST-KYC.md §5.2). Same roles/permission as first-approve; the service enforces live-approver-only.
   */
  @Get(':id/approver-declaration')
  @Roles('SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN')
  @RequirePermission('kyc:approve')
  approverDeclaration(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.kyc.getApproverDeclaration(user, id);
  }

  /**
   * POST /v1/kyc/:id/approver-declaration/otp — OTP to the approver's OWN registered phone (SUBSTOCKIST-KYC.md §5.3).
   * Tighter than the global bucket on top of the service's DB send caps.
   */
  @Post(':id/approver-declaration/otp')
  @Roles('SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN')
  @RequirePermission('kyc:approve')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  approverDeclarationOtp(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.kyc.sendApproverDeclarationOtp(user, id);
  }

  /**
   * POST /v1/kyc/:id/verify — per-field portal verification (Lane B, Gifsy-only).
   * Body: { fieldKey, decision: 'APPROVED'|'REJECTED', remark? }
   * REJECTED requires a non-empty remark (validated in VerifyKycFieldDto).
   * Runs the bridge after the upsert; applies side-effects if all 7 are terminal.
   */
  @Post(':id/verify')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  verifyField(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: VerifyKycFieldDto,
  ) {
    return this.kyc.verifyField(user, id, dto);
  }

  @Post(':id/approve')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.kyc.approve(user, id);
  }

  // GIFSY_ADMIN must be able to reject outright at the final (PENDING_GIFSY) stage —
  // the service's reject() already implements the Gifsy branch (exempt from the
  // routed-approver check, may reject at any stage). It was missing from @Roles, so
  // a Gifsy admin was 403'd before reaching that logic.
  @Post(':id/reject')
  @Roles('GIFSY_ADMIN', 'SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN')
  @RequirePermission('kyc:reject')
  reject(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: RejectKycDto) {
    return this.kyc.reject(user, id, dto);
  }

  @Get(':id/ledger')
  @RequirePermission('kyc:read')
  ledger(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.kyc.ledger(user, id);
  }

  // The outlet's points statement (oldest first, stored balances, opening/closing) for an
  // optional IST month range — same shape as GET /v1/wallet/statement; feeds the sales
  // ledger's Excel/PDF download. Same permission + access boundary as :id/ledger.
  @Get(':id/ledger/statement')
  @RequirePermission('kyc:read')
  ledgerStatement(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query() query: StatementQueryDto,
  ) {
    return this.kyc.ledgerStatement(user, id, query);
  }

  /**
   * POST /v1/kyc/:id/re-kyc — manual re-KYC trigger (Task 3.6, Gifsy-only).
   * Body: { reason: string, fieldKeys?: KycFieldKey[] }
   * Transitions APPROVED → RE_KYC_REQUIRED; optionally sets reKycFlags on the
   * primary outlet. Notification enqueued post-tx (B1).
   * Permission: kyc:gifsy_approve (closest existing Gifsy-side gate action).
   */
  @Post(':id/re-kyc')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  reKyc(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ReKycDto,
  ) {
    return this.kyc.reKyc(user, id, dto);
  }

  /**
   * POST /v1/kyc/parents/:parentId/gst-registration-type — Government Registration Document, owner decision
   * 2026-11-28 (parent type). Gifsy sets REGULAR / COMPOSITE on a PARENT whose GSTIN is the group's invoicing GSTIN
   * and that no member holds with a type. Body: { gstRegistrationType: 'REGULAR' | 'COMPOSITE' }. Audit-logged.
   */
  @Post('parents/:parentId/gst-registration-type')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  setParentGstRegistrationType(
    @CurrentUser() user: JwtPayload,
    @Param('parentId') parentId: string,
    @Body() dto: ParentGstRegistrationTypeDto,
  ) {
    return this.kyc.setParentGstRegistrationType(user, parentId, dto);
  }

  /**
   * POST /v1/kyc/:id/gst-details — capture entity/registration type (Task 3.4e, Gifsy-only).
   * Body: { entityType, gstRegistrationType, gstLegalName?, gstStatus? }
   * Sets the two enums on the submission's ChannelPartner (tenant-scoped).
   * Optional gstLegalName/gstStatus are stored in KycVerificationItem.evidence
   * for GST_VALIDATION — the clean seam that P6 lib/invoice will read.
   */
  @Post(':id/gst-details')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('kyc:gifsy_approve')
  gstDetails(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: GstDetailsDto,
  ) {
    return this.kyc.gstDetails(user, id, dto);
  }
}
