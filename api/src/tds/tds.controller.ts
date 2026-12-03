/**
 * TDS admin endpoints — P6.5a + P6.5b + P6.5c.
 *
 * P6.5a (aggregation reads):
 *   GET /v1/admin/tds/194r?fy=2025-26  — CLIENT_ADMIN or GIFSY_ADMIN (tenant-scoped)
 *   GET /v1/admin/tds/194c?fy=2025-26  — GIFSY_ADMIN only (platform-wide)
 *
 * P6.5b (uploads + liability tracker):
 *   GET  /v1/admin/tds/off-platform/template          → blank xlsx
 *   POST /v1/admin/tds/off-platform/upload?apply=true → parse + commit off-platform 194R
 *   GET  /v1/admin/tds/deposits/template              → blank xlsx
 *   POST /v1/admin/tds/deposits/upload?section=194R|194C&apply=true → deposit upload
 *   GET  /v1/admin/tds/liability?section=194R|194C&fy=2025-26       → liability tracker
 *
 * P6.5c (CA-ready reference Excel exports):
 *   GET /v1/admin/tds/194r/export?fy=2025-26  — CLIENT_ADMIN or GIFSY_ADMIN (tenant-scoped)
 *   GET /v1/admin/tds/194c/export?fy=2025-26  — GIFSY_ADMIN only (platform-wide)
 */
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import type { Response } from 'express';
import { TdsService } from './tds.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { Roles } from '../common/decorators/roles.decorator';
import { fyOfToday } from './tds.helpers';
import { DepositUploadQueryDto, LiabilityQueryDto, UploadQueryDto } from './dto/tds.dto';
import { HeavyOp } from '../common/heavy-op-limiter';

@Controller('admin/tds')
export class TdsController {
  constructor(private readonly tds: TdsService) {}

  /**
   * 194R summary + rows for the calling client's tenant.
   * GIFSY_ADMIN may pass ?clientId= to view another tenant (defaulting to
   * their own JWT clientId). CLIENT_ADMIN is always scoped to their own tenant.
   */
  @Get('194r')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  async get194R(
    @CurrentUser() user: JwtPayload,
    @Query('fy') fy?: string,
    @Query('clientId') queryClientId?: string,
  ) {
    // CLIENT_ADMIN — and an ASSUMED GIFSY operator — are pinned to their own (assumed)
    // tenant; only an un-assumed GIFSY may cross-scope via ?clientId=.
    const clientId =
      platformWide(user) && queryClientId ? queryClientId : user.clientId;

    const fyLabel = fy ?? fyOfToday().fyLabel;
    // ONE read of the imported-payouts setting + ONE compute (summary derived from the rows).
    const { rows, summary, importedPayoutsCountedFrom } = await this.tds.report194R(clientId, fyLabel);

    return {
      section: '194R',
      fyLabel,
      clientId,
      // Per-tenant setting: imported (vendor) payouts paid on/after this date are counted in THIS
      // FY's base (report/liability only). null = not counted in this FY (OFF, or the date is after
      // the FY's end).
      importedPayoutsCountedFrom,
      summary: { ...serializeSummary194R(summary), ...reversalFlags(rows) },
      rows: rows.map(serializeRow194R),
    };
  }

  /**
   * 194C summary + rows (platform-wide, Gifsy deductor).
   * GIFSY_ADMIN only — returns rows across ALL tenants for the FY.
   */
  @Get('194c')
  @Roles('GIFSY_ADMIN')
  async get194C(
    @CurrentUser() user: JwtPayload,
    @Query('fy') fy?: string,
  ) {
    // 194C is TGSL's platform-wide obligation (aggregated by PAN across ALL tenants). It is a
    // platform view only — an operator who has ASSUMED a tenant must not see it (owner decision:
    // hide 194C when assumed). Un-assumed GIFSY at home sees it.
    if (!platformWide(user)) {
      throw new ForbiddenException('194C is a platform-level view — exit the assumed tenant to access it.');
    }
    const fyLabel = fy ?? fyOfToday().fyLabel;
    const [rows, summary] = await Promise.all([
      this.tds.compute194C(fyLabel),
      this.tds.summary194C(fyLabel),
    ]);

    return {
      section: '194C',
      fyLabel,
      summary: serializeSummary194C(summary),
      rows: rows.map(serializeRow194C),
    };
  }

  // ─── P6.5c: Excel reference exports ──────────────────────────────────────

  /**
   * GET /v1/admin/tds/194r/export?fy=2025-26
   *
   * CA-ready 194R reference Excel (mirroring the 26Q deductee sheet).
   * Tenant-scoped: CLIENT_ADMIN is always their own tenant; GIFSY_ADMIN may
   * pass ?clientId= to view another tenant's data.
   *
   * Columns: S.No · Deductee Name · PAN · Section (194R) · Amount Paid (₹)
   *          · TDS Rate % · TDS Amount (₹) · Already Deposited (₹) · Outstanding (₹) · FY
   * Plus a Summary sheet (totals).
   * Filename: tds-194r-<fy>.xlsx
   */
  @Get('194r/export')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @HeavyOp()
  async export194R(
    @CurrentUser() user: JwtPayload,
    @Query('fy') fy?: string,
    @Query('clientId') queryClientId?: string,
  ): Promise<StreamableFile> {
    const clientId =
      platformWide(user) && queryClientId ? queryClientId : user.clientId;
    const fyLabel = fy ?? fyOfToday().fyLabel;
    const { buffer, filename } = await this.tds.export194R(clientId, fyLabel);
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${filename}"`,
    });
  }

  /**
   * GET /v1/admin/tds/194c/export?fy=2025-26
   *
   * 194C two-column report Excel (platform-wide, Gifsy deductor).
   * GIFSY_ADMIN only.
   *
   * Columns: S.No · Deductee Name · PAN · Entity Type · Section (194C) · Amount Paid (₹)
   *          · TDS Rate % · TDS — With Threshold (₹) · TDS — No Threshold (₹)
   *          · Threshold Met (Y/N) · Already Deposited (₹) · Outstanding (₹) · FY
   * Filename: tds-194c-<fy>.xlsx
   */
  @Get('194c/export')
  @Roles('GIFSY_ADMIN')
  @HeavyOp()
  async export194C(
    @CurrentUser() user: JwtPayload,
    @Query('fy') fy?: string,
  ): Promise<StreamableFile> {
    // Platform-level 194C export — un-assumed GIFSY only (owner decision: hide 194C when assumed).
    if (!platformWide(user)) {
      throw new ForbiddenException('194C is a platform-level view — exit the assumed tenant to access it.');
    }
    const fyLabel = fy ?? fyOfToday().fyLabel;
    const { buffer, filename } = await this.tds.export194C(fyLabel);
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${filename}"`,
    });
  }

  // ─── P6.5b: Off-platform 194R upload ──────────────────────────────────────

  /**
   * GET /v1/admin/tds/off-platform/template
   * Returns a blank .xlsx with columns: Date · PAN · Outlet Code · Amount (₹)
   * Roles: CLIENT_ADMIN or GIFSY_ADMIN.
   */
  @Get('off-platform/template')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  getOffPlatformTemplate(@Res({ passthrough: true }) res: Response): StreamableFile {
    const buffer = this.tds.offPlatformTemplate();
    res.setHeader('Content-Disposition', 'attachment; filename="tds-off-platform-template.xlsx"');
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }

  /**
   * POST /v1/admin/tds/off-platform/upload?apply=true|false
   * Multipart xlsx. Preview unless apply=true. Commits to TdsOffPlatformEntry.
   * PAN required; amount > 0; date required.
   * Roles: CLIENT_ADMIN or GIFSY_ADMIN.
   */
  @Post('off-platform/upload')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  async uploadOffPlatform(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
    @Query() query: UploadQueryDto,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const apply = query.apply === 'true';
    return this.tds.uploadOffPlatform(user.clientId, user.sub, file, apply);
  }

  // ─── P6.5b: TDS deposit upload ────────────────────────────────────────────

  /**
   * GET /v1/admin/tds/deposits/template[?section=194C]
   * Returns a blank .xlsx with columns: Date · Outlet Code · PAN · Amount (₹); the 194C template
   * adds an optional "Client" column (client slug — disambiguates a no-PAN row's Outlet Code).
   * Roles: CLIENT_ADMIN or GIFSY_ADMIN.
   */
  @Get('deposits/template')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  getDepositTemplate(
    @Res({ passthrough: true }) res: Response,
    @Query('section') section?: string,
  ): StreamableFile {
    const buffer = this.tds.depositTemplate(section === '194C' ? '194C' : '194R');
    res.setHeader('Content-Disposition', 'attachment; filename="tds-deposit-template.xlsx"');
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }

  /**
   * POST /v1/admin/tds/deposits/upload?section=194R|194C&apply=true|false
   * Multipart xlsx. Preview unless apply=true.
   *   section=194R → depositorType=CLIENT, clientId from JWT. Roles: CLIENT_ADMIN or GIFSY_ADMIN.
   *   section=194C → depositorType=GIFSY, clientId=null.   Roles: GIFSY_ADMIN only.
   */
  @Post('deposits/upload')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  async uploadDeposit(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
    @Query() query: DepositUploadQueryDto,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');

    const section = query.section; // '194R' | '194C' — validated by DTO @IsIn
    if (!section) throw new BadRequestException('?section=194R|194C is required');

    // 194C is GIFSY_ADMIN only
    if (section === '194C' && user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException('194C deposits may only be uploaded by GIFSY_ADMIN');
    }

    const apply = query.apply === 'true';
    const clientId = section === '194R' ? user.clientId : null;

    return this.tds.uploadDeposit(section, clientId, user.sub, file, apply);
  }

  // ─── P6.5b: Liability tracker ─────────────────────────────────────────────

  /**
   * GET /v1/admin/tds/liability?section=194R|194C&fy=2025-26
   * Returns per-PAN liability/deposited/outstanding for the section + FY.
   *   194R: tenant-scoped (CLIENT_ADMIN or GIFSY_ADMIN with clientId from JWT).
   *   194C: platform-wide (GIFSY_ADMIN only).
   * Outstanding may be negative (over-deposit) — passed through as-is.
   */
  @Get('liability')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  async getLiability(
    @CurrentUser() user: JwtPayload,
    @Query() query: LiabilityQueryDto,
  ) {
    const section = query.section;
    if (!section) throw new BadRequestException('?section=194R|194C is required');

    // 194C liability is the platform-wide (cross-tenant, PAN-aggregated) figure — un-assumed
    // GIFSY only. An assumed operator (or a tenant admin) gets 403; 194R below stays clientId-scoped.
    if (section === '194C' && !platformWide(user)) {
      throw new ForbiddenException('194C liability is a platform-level view — exit the assumed tenant to access it.');
    }

    const fyLabel = query.fy ?? fyOfToday().fyLabel;
    return this.tds.getLiability(section, fyLabel, user.clientId);
  }
}

// ─── BigInt serialisation helpers ────────────────────────────────────────────
// JSON.stringify can't handle BigInt — convert all paise fields to strings
// (the FE/consumer parses as strings; division by 100 gives ₹ for display).

function serializeRow194R(r: import('./tds.service').TdsRow194R) {
  return {
    panNumber: r.panNumber,
    // Per-deductee no-PAN identity (name + outlet codes) — only present on such rows.
    ...(r.noPanDeductee ? { noPanDeductee: r.noPanDeductee } : {}),
    ...(r.unlinkedNoPanDeposit ? { unlinkedNoPanDeposit: true } : {}),
    fyLabel: r.fyLabel,
    baseFyTotalPaise: r.baseFyTotalPaise.toString(),
    liabilityPaise: r.liabilityPaise.toString(),
    depositedPaise: r.depositedPaise.toString(),
    outstandingPaise: r.outstandingPaise.toString(),
    // D10 (owner 2026-11-18): base split + how the year's TDS was worked out.
    methodology: r.methodology,
    ratePct: r.ratePct,
    cashBasePaise: r.cashBasePaise.toString(),
    nonCashBasePaise: r.nonCashBasePaise.toString(),
    deductBasePaise: r.deductBasePaise.toString(),
    clientBorneBasePaise: r.clientBorneBasePaise.toString(),
    deductLiabilityPaise: r.deductLiabilityPaise.toString(),
    clientBorneLiabilityPaise: r.clientBorneLiabilityPaise.toString(),
    deductedPaise: r.deductedPaise.toString(),
    importedVendorDepositPaise: r.importedVendorDepositPaise.toString(),
    excessDeductedPaise: r.excessDeductedPaise.toString(),
    carryForwardDroppedPaise: r.carryForwardDroppedPaise.toString(),
    ...(r.note ? { note: r.note } : {}),
    // "TDS for month" (YYYY-MM) of the deposits counted on the row — only when there are any.
    ...(r.depositForPeriods ? { depositForPeriods: r.depositForPeriods } : {}),
    ...(r.reversal ? { reversal: serializeReversal(r.reversal) } : {}),
    // Audit A4: an open TDS credit (WRE V2 reversal) lowers the row's excess — say how much (only when there is one).
    ...(r.openTdsCreditPaise !== undefined ? { openTdsCreditPaise: r.openTdsCreditPaise.toString() } : {}),
    // Re-audit A1: credit that can never be used — counted as excess, with why.
    ...(r.unusableTdsCreditPaise !== undefined
      ? { unusableTdsCreditPaise: r.unusableTdsCreditPaise.toString(), unusableTdsCreditReasons: r.unusableTdsCreditReasons ?? [] }
      : {}),
    // Off-portal payments register (only on rows that have any).
    ...(r.offPortalPaidPaise !== undefined ? { offPortalPaidPaise: r.offPortalPaidPaise.toString() } : {}),
    ...(r.offPortalNotWithheldPaise !== undefined ? { offPortalNotWithheldPaise: r.offPortalNotWithheldPaise.toString() } : {}),
    ...(r.offPortalShortfallTdsPaise !== undefined ? { offPortalShortfallTdsPaise: r.offPortalShortfallTdsPaise.toString() } : {}),
    // B5a: scratch prizes whose TDS method is not yet recorded on this row — only when there are any.
    ...(r.offPortalMethodPendingPaise !== undefined ? { offPortalMethodPendingPaise: r.offPortalMethodPendingPaise.toString() } : {}),
  };
}

/** Fix round B: a row's reversed-base flag (only on rows that have one). */
function serializeReversal(v: import('./tds.service').TdsRowReversal) {
  return {
    reversedPaise: v.reversedPaise.toString(),
    items: v.items.map((i) => ({
      amountPaise: i.amountPaise.toString(),
      reversedAt: i.reversedAt.toISOString(),
      period: i.period,
      outletCode: i.outletCode,
      retroactive: i.retroactive,
    })),
    belowThresholdAfterReversal: v.belowThresholdAfterReversal,
    notes: v.notes,
  };
}

function serializeRow194C(r: import('./tds.service').TdsRow194C) {
  return {
    panNumber: r.panNumber,
    ...(r.noPanDeductee ? { noPanDeductee: r.noPanDeductee } : {}),
    ...(r.unlinkedNoPanDeposit ? { unlinkedNoPanDeposit: true } : {}),
    entityType: r.entityType,
    fyLabel: r.fyLabel,
    baseFyTotalPaise: r.baseFyTotalPaise.toString(),
    maxSinglePaise: r.maxSinglePaise.toString(),
    thresholdMet: r.thresholdMet,
    liabilityPaise: r.liabilityPaise.toString(),
    liabilityNoThresholdPaise: r.liabilityNoThresholdPaise.toString(),
    depositedPaise: r.depositedPaise.toString(),
    outstandingPaise: r.outstandingPaise.toString(),
    // "TDS for month" (YYYY-MM) of the deposits counted on the row — only when there are any.
    ...(r.depositForPeriods ? { depositForPeriods: r.depositForPeriods } : {}),
    // Off-portal payments register (only on rows that have any).
    ...(r.offPortalPaidPaise !== undefined ? { offPortalPaidPaise: r.offPortalPaidPaise.toString() } : {}),
    ...(r.offPortalNotWithheldPaise !== undefined ? { offPortalNotWithheldPaise: r.offPortalNotWithheldPaise.toString() } : {}),
    ...(r.offPortalShortfallTdsPaise !== undefined ? { offPortalShortfallTdsPaise: r.offPortalShortfallTdsPaise.toString() } : {}),
    ...(r.note ? { note: r.note } : {}),
  };
}

/** Fix round B: count of rows flagged by a reversal — added to the summary only when non-zero (else unchanged). */
function reversalFlags(rows: Array<{ reversal?: unknown }>): { reversalFlags?: number } {
  const n = rows.filter((r) => r.reversal).length;
  return n > 0 ? { reversalFlags: n } : {};
}

function serializeSummary194R(s: import('./tds.service').TdsSummary194R) {
  return {
    fyLabel: s.fyLabel,
    clientId: s.clientId,
    totalBasePaise: s.totalBasePaise.toString(),
    totalLiabilityPaise: s.totalLiabilityPaise.toString(),
    totalDepositedPaise: s.totalDepositedPaise.toString(),
    totalOutstandingPaise: s.totalOutstandingPaise.toString(),
    rowCount: s.rowCount,
    totalExcessDeductedPaise: (s.totalExcessDeductedPaise ?? 0n).toString(),
    excessRetailerCount: s.excessRetailerCount ?? 0,
    ...(s.totalOffPortalPaidPaise !== undefined
      ? {
          totalOffPortalPaidPaise: s.totalOffPortalPaidPaise.toString(),
          totalOffPortalNotWithheldPaise: (s.totalOffPortalNotWithheldPaise ?? 0n).toString(),
          totalOffPortalShortfallTdsPaise: (s.totalOffPortalShortfallTdsPaise ?? 0n).toString(),
          offPortalNotWithheldRetailerCount: s.offPortalNotWithheldRetailerCount ?? 0,
        }
      : {}),
    // B5a: scratch prizes whose TDS method is not yet recorded — only when there are any.
    ...(s.totalOffPortalMethodPendingPaise !== undefined
      ? {
          totalOffPortalMethodPendingPaise: s.totalOffPortalMethodPendingPaise.toString(),
          offPortalMethodPendingRetailerCount: s.offPortalMethodPendingRetailerCount ?? 0,
        }
      : {}),
  };
}

function serializeSummary194C(s: import('./tds.service').TdsSummary194C) {
  return {
    fyLabel: s.fyLabel,
    totalBasePaise: s.totalBasePaise.toString(),
    totalLiabilityPaise: s.totalLiabilityPaise.toString(),
    totalLiabilityNoThresholdPaise: s.totalLiabilityNoThresholdPaise.toString(),
    totalDepositedPaise: s.totalDepositedPaise.toString(),
    totalOutstandingPaise: s.totalOutstandingPaise.toString(),
    rowCount: s.rowCount,
  };
}
