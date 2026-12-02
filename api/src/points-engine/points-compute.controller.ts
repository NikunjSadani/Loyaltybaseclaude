/**
 * PointsComputeController — Points Compute Engine, Wave 1 (read-only compute + export route).
 *
 *   POST /v1/admin/points-compute/preview          body  { period, program?, kpiCode? }  → ComputePreview JSON
 *   GET  /v1/admin/points-compute/export           query { period, program?, kpiCode? }  → credits-upload xlsx
 *   GET  /v1/admin/points-compute/preview-report   query { period, program?, kpiCode? }  → full review xlsx (POINTS)
 *   GET  /v1/admin/points-compute/payout-report    query { period, program?, kpiCode? }  → payout report xlsx (report-only)
 *
 * READ-ONLY — computes + previews/exports; NO wallet write, NO CreditBatch create (that is Wave 2). The
 * `export` xlsx is in the EXACT format the existing credits upload accepts, so after offline client
 * approval the operator uploads it unchanged through the existing credits flow; `preview-report` is the
 * full human report to share for that approval.
 *
 * Auth: role floor @Roles (GIFSY_ADMIN + CLIENT_ADMIN — authoring/preview is client self-serve, §12 #5);
 * fine gate @RequirePermission('points_rules:read'). Tenant scope comes from @CurrentUser().clientId.
 */

import { Body, Controller, ForbiddenException, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { SalesMonthClosedGuard } from '../sales-import/months/sales-month-closed.guard';
import { PointsComputeService } from './points-compute.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { CommitComputeDto, PreviewComputeDto, ReleasesStatusDto, SimulateComputeDto, TrackerPaymentCheckDto, VoidReleaseDto } from './dto/points-compute.dto';
import { PrismaService } from '../prisma/prisma.service';
import { ExportRefusedException } from '../exports/export-kinds';
import {
  clientFormatName,
  prepareTrackerPayment,
  trackerPayOnceRefusal,
  type TrackerPaymentCheck,
} from '../reports/payout-tracker/payout-tracker.payment';
import { assertUnfilteredRun } from './points-compute-releases';
import { ExportsService } from '../exports/exports.service';
import { POINTS_ENGINE_DISABLED_MESSAGE } from '../exports/kinds/batch2/points-compute.kinds';
import { HeavyOp } from '../common/heavy-op-limiter';

@Controller('admin/points-compute')
export class PointsComputeController {
  constructor(
    private readonly compute: PointsComputeService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly exports: ExportsService,
    private readonly prisma: PrismaService,
  ) {}

  /** POST /v1/admin/points-compute/preview — read-only compute preview for a (tenant × period). */
  @Post('preview')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @HeavyOp()
  async preview(@CurrentUser() user: JwtPayload, @Body() dto: PreviewComputeDto) {
    const preview = await this.compute.previewCompute(user, {
      period: dto.period,
      program: dto.program ?? null,
      kpiCode: dto.kpiCode ?? null,
    });
    // Pay a period once (owner 2026-12-02): the period's earlier releases + the exact refusal each money path would
    // get for THIS run — shown before any click. Attached here (not in previewCompute) so internal callers stay lean.
    const [releases, payoutFormat] = await Promise.all([
      this.compute.describeReleases(user, preview),
      this.compute.payoutReportFormat(user.clientId, dto.period),
    ]);
    // Client-format tenants (Bajaj, month runs) get `payoutReportFormat: 'CLIENT_TRACKER'`; others are byte-identical.
    return {
      ...preview,
      ...(releases ? { releases } : {}),
      ...(payoutFormat === 'CLIENT_TRACKER' ? { payoutReportFormat: payoutFormat, payoutReportFormatName: clientFormatName(user.clientId) } : {}),
    };
  }

  /**
   * POST /v1/admin/points-compute/payout-tracker/check — the client-format PAYMENT FILE pre-check for a month, shown on
   * the Compute page BEFORE anyone clicks (owner D1 / UX-H2 / UX-M1): blockers (outlets held back / on the Exceptions
   * sheet — the download is refused while any), the tracker's notes (client + ops), the reconciliation preview ₹ →
   * file ₹, and whether the period is already paid by a different file. Builds the same workbook in memory; records
   * nothing, writes no file.
   */
  @Post('payout-tracker/check')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @HeavyOp()
  async trackerPaymentCheck(@CurrentUser() user: JwtPayload, @Body() dto: TrackerPaymentCheckDto): Promise<TrackerPaymentCheck> {
    const base = { formatName: clientFormatName(user.clientId), period: dto.period, blockers: [], alreadyPaid: null, notes: { client: [], ops: [] } };
    try {
      // Heavy (a whole tracker build): reuse a check of the SAME run (client × month × payoutKey) for ≤ 10 min unless the
      // page asks for a fresh one (after a payout download / a void). "Already paid" is always re-read (cheap).
      const prep = await PointsComputeController.cachedPrep(`${user.clientId}|${dto.period}|${dto.payoutKey ?? ''}`, !!dto.payoutKey && !dto.fresh, () =>
        prepareTrackerPayment({ prisma: this.prisma, compute: this.compute, settings: this.tenantSettings }, user.clientId, dto.period, new Date()),
      );
      return {
        ...base,
        blockers: prep.blockers,
        alreadyPaid: await trackerPayOnceRefusal(this.prisma, user, prep),
        reconciliation: prep.reconciliation,
        fileTotals: prep.fileTotals,
        notes: prep.notes,
      };
    } catch (e) {
      if (e instanceof ExportRefusedException) return { ...base, refusal: (e.getResponse() as { message?: string })?.message ?? e.message };
      throw e;
    }
  }

  /**
   * POST /v1/admin/points-compute/releases/:id/void — GIFSY ADMIN only: void an earlier credit-upload file / payout
   * report of a period that was never uploaded / sent, so the period can be released again. Reason required; audited.
   * An in-portal credit batch is never voided here (reverse it in full in Credits & Payouts).
   */
  /** POST /v1/admin/points-compute/releases/status — the releases panel refreshed after a download / commit (light). */
  @Post('releases/status')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  releasesStatus(@CurrentUser() user: JwtPayload, @Body() dto: ReleasesStatusDto) {
    return this.compute.releasesStatus(user, dto).then((r) => r ?? { items: [], refused: {} });
  }

  /** Per-instance cache of payment-file pre-checks (audit L1): key → { at, prep }; ≤ 50 entries, 10-minute TTL. */
  private static readonly checkCache = new Map<string, { at: number; prep: Awaited<ReturnType<typeof prepareTrackerPayment>> }>();
  static readonly CHECK_CACHE_TTL_MS = 10 * 60_000;

  static async cachedPrep(
    key: string,
    useCache: boolean,
    build: () => ReturnType<typeof prepareTrackerPayment>,
  ): ReturnType<typeof prepareTrackerPayment> {
    const hit = PointsComputeController.checkCache.get(key);
    if (useCache && hit && Date.now() - hit.at < PointsComputeController.CHECK_CACHE_TTL_MS) return hit.prep;
    const prep = await build();
    const cache = PointsComputeController.checkCache;
    const realKey = `${key.split('|').slice(0, 2).join('|')}|${prep.monthly.payoutKey}`;
    cache.set(realKey, { at: Date.now(), prep });
    while (cache.size > 50) cache.delete(cache.keys().next().value as string);
    return prep;
  }

  @Post('releases/:id/void')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('credits:upload')
  voidRelease(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: VoidReleaseDto) {
    return this.compute.voidRelease(user, id, dto.reason);
  }

  /**
   * POST /v1/admin/points-compute/commit — Wave 2 DIRECT-CREDIT: compute the run and create a
   * PENDING_CONFIRM CreditBatch from its OK rows (the operator then confirms it to move money, through
   * the existing credits flow). Double-gated in the service (engine enabled + Gifsy-set directCredit);
   * requires the SAME `credits:upload` entitlement as a manual batch upload. Idempotent per run.
   */
  @Post('commit')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('credits:upload')
  @UseGuards(SalesMonthClosedGuard) // D-1: 409 while the month is OPEN in Sales Import (inert unless features.salesImport)
  @HeavyOp()
  commit(@CurrentUser() user: JwtPayload, @Body() dto: CommitComputeDto) {
    return this.compute.commitCompute(user, {
      period: dto.period,
      program: dto.program ?? null,
      kpiCode: dto.kpiCode ?? null,
      expectedKey: dto.expectedKey ?? null,
      acceptVisibilityPendingKey: dto.acceptVisibilityPendingKey ?? null,
      confirmImportedMonthsKey: dto.confirmImportedMonthsKey ?? null,
    });
  }

  /**
   * POST /v1/admin/points-compute/simulate — PURE live simulation for the rule builder: validate a draft
   * config + evaluate it against one sample context → { valid, errors, outcome(trace) }. No DB/persistence/
   * money; available during authoring regardless of the engine flag. Authoring entitlement (points_rules:read).
   */
  @Post('simulate')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  simulate(@CurrentUser() user: JwtPayload, @Body() dto: SimulateComputeDto) {
    return this.compute.simulate(user, dto);
  }

  /**
   * GET /v1/admin/points-compute/export — OK rows as a credits-upload-format xlsx (→ offline approval → existing upload).
   * The 'points-credit-upload' export kind: the compute runs in the background worker (202 → Downloads page).
   */
  @Get('export')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @UseGuards(SalesMonthClosedGuard) // D-1: 409 while the month is OPEN in Sales Import (inert unless features.salesImport)
  async export(
    @CurrentUser() user: JwtPayload,
    @Query() q: PreviewComputeDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    // The credit-upload file IS the creditable artifact (it uploads through the ordinary credits flow, which
    // knows nothing of the engine toggle), so withhold it when the engine is disabled. Read the flag UNCACHED
    // + fail-closed — same as the commit money-gate. Checked here (immediate 403) AND again when the file is built.
    const flags = await this.tenantSettings.getPointsEngineFlagsUncached(user.clientId);
    if (!flags.enabled) throw new ForbiddenException(POINTS_ENGINE_DISABLED_MESSAGE);
    assertUnfilteredRun(q); // strict pay-once: immediate 400 before anything is queued (re-checked when built)
    return this.exports.respond(res, user, 'points-credit-upload', q);
  }

  /**
   * GET /v1/admin/points-compute/preview-report — full human review xlsx (share with the client offline).
   * The 'points-preview-report' export kind (prepared in the background).
   */
  @Get('preview-report')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @UseGuards(SalesMonthClosedGuard) // D-1: 409 while the month is OPEN in Sales Import (inert unless features.salesImport)
  previewReport(@CurrentUser() user: JwtPayload, @Query() q: PreviewComputeDto, @Res({ passthrough: true }) res: Response) {
    return this.exports.respond(res, user, 'points-preview-report', q);
  }

  /**
   * GET /v1/admin/points-compute/payout-report — the PAYOUT report xlsx (share with the client offline).
   *
   * PAYOUT is COMPUTE-TO-REPORT only (owner directive 2026-10-21): the engine never credits or pays it,
   * so this route — like preview-report — produces a READ-ONLY report and carries NO engine fail-closed
   * gate (it mints no creditable artifact; the preview itself is allowed even when the engine is off).
   * The 'points-payout-report' export kind (prepared in the background).
   */
  @Get('payout-report')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @UseGuards(SalesMonthClosedGuard) // D-1: 409 while the month is OPEN in Sales Import (inert unless features.salesImport)
  async payoutReport(@CurrentUser() user: JwtPayload, @Query() q: PreviewComputeDto, @Res({ passthrough: true }) res: Response) {
    assertUnfilteredRun(q); // strict pay-once: immediate 400 before anything is queued (re-checked when built)
    // A client-format tenant's MONTH payout report is the client's own workbook (the tracker email's attachment).
    const format = await this.compute.payoutReportFormat(user.clientId, q.period);
    return this.exports.respond(res, user, format === 'CLIENT_TRACKER' ? 'points-payout-tracker' : 'points-payout-report', q);
  }

  /**
   * GET /v1/admin/points-compute/payout-working-file — the engine's standard payout layout as an INTERNAL working file
   * (client-format tenants): for checking only — never a payment record, never locks the month.
   */
  @Get('payout-working-file')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('points_rules:read')
  @UseGuards(SalesMonthClosedGuard) // D-1: 409 while the month is OPEN in Sales Import (inert unless features.salesImport)
  payoutWorkingFile(@CurrentUser() user: JwtPayload, @Query() q: PreviewComputeDto, @Res({ passthrough: true }) res: Response) {
    return this.exports.respond(res, user, 'points-payout-working', q);
  }
}