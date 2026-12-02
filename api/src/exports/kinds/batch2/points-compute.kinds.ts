/**
 * Points Compute Engine downloads as export kinds (Downloads page design):
 *   points-credit-upload   GET /v1/admin/points-compute/export          (credits-upload file — creditable artefact)
 *   points-preview-report  GET /v1/admin/points-compute/preview-report  (human review report, POINTS)
 *   points-payout-report   GET /v1/admin/points-compute/payout-report   (report-only PAYOUT amounts)
 *
 * Each export used to recompute the whole preview inside the API (every outlet × KPI with its explanation) and then
 * build the workbook in memory. The compute itself is not pageable (rules are evaluated per outlet across all inputs),
 * so these kinds are ALWAYS heavy: the compute runs in the background worker (2 GiB, its own process) and only the
 * finished file is streamed from storage. The workbook is streamed row by row (points-compute-export.helper writers),
 * so the worker holds the preview once, never the preview + a SheetJS copy.
 *
 * Gates that sat on the routes are re-checked when the file is actually built (the request may have queued, and the
 * generic Downloads route has no route guards):
 *   - D-1 SalesMonthClosedGuard (month must be CLOSED when Sales Import is involved) — same guard class, same rules;
 *     a successful build is recorded as the AuditLog EXPORT row the guard writes for the route;
 *   - credit-upload only: the points engine must be enabled (UNCACHED, fail-closed), same message.
 * Pay a period ONCE (owner 2026-12-02 — points-compute-releases.ts): the credit-upload file and the payout report are
 * money RELEASES. Before the file is written, under the per-(tenant, credit month) lock, a release that would pay an
 * (outlet × field) an earlier live release of the period already paid — or withheld for KYC — is refused (409, the
 * message names the earlier file / batch, its date and who); otherwise it is recorded. The identical file (same run
 * key) downloads again freely. The review report is not a release.
 *
 * CLIENT-FORMAT payout report (owner 2026-12-02): for a tenant with a payout-tracker config (Bajaj) a MONTH run's
 * payout report is the client's OWN workbook — the exact file the daily tracker email attaches (payout-tracker.generate,
 * reused, never re-implemented) — kind `points-payout-tracker`; it is the period's PAYOUT release. The engine's standard
 * payout report stays available to such tenants only as the internal WORKING FILE (`points-payout-working`), which is
 * never a release. For every other tenant the standard payout report is unchanged.
 */
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { PreviewComputeDto } from '../../../points-engine/dto/points-compute.dto';
import { PointsComputeService } from '../../../points-engine/points-compute.service';
import {
  writeCreditUploadXlsx,
  writePayoutReportXlsx,
  writePreviewReportXlsx,
} from '../../../points-engine/points-compute-export.helper';
import type { ComputePreview } from '../../../points-engine/points-compute.types';
import { SalesMonthClosedGuard } from '../../../sales-import/months/sales-month-closed.guard';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { ExportRefusedException, type ExportAccess, type ExportKindDef, type ExportRunContext } from '../../export-kinds';
import {
  BUILD_FAILED_VOID_REASON,
  assertNotPaidAgain,
  assertUnfilteredRun,
  lockReleases,
  recordRelease,
  voidRelease,
} from '../../../points-engine/points-compute-releases';
import type { ReleaseRoute } from '../../../points-engine/points-compute.types';
import type { XlsxStreamWriter } from '../../../common/xlsx-stream';
import { monthWords, parseQueryDto, serviceOf } from './kind-support';
import { parseQuarter, shortMonthLabel } from '../../../points-engine/points-engine.quarter';
import { PayoutTrackerDataService } from '../../../reports/payout-tracker/payout-tracker.data.service';
import { generateTrackerPack } from '../../../reports/payout-tracker/payout-tracker.generate';
import { payoutReportFormat } from '../../../reports/payout-tracker/payout-tracker.compute-switch';

export interface PointsComputeParams {
  period: string;
  program: string | null;
  kpiCode: string | null;
  /** §3a: the pendingKey of the visibility-pending outlet set the admin accepted (money files only). */
  acceptVisibilityPendingKey?: string | null;
  /** The run key the operator reviewed (sourceKey for the credit file, payoutKey for the payout report). */
  expectedKey?: string | null;
  /** preview.importedMonths.confirmKey — a Gifsy admin's confirmation for a run covering imported months. */
  confirmImportedMonthsKey?: string | null;
}

/** Same as every points-compute download route: @Roles('GIFSY_ADMIN','CLIENT_ADMIN') + points_rules:read. */
const POINTS_RULES_READ: ExportAccess = { roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN'], permission: 'points_rules:read' };

export const POINTS_ENGINE_DISABLED_MESSAGE =
  'The points engine is disabled for this tenant — enable it in settings before exporting a credit-upload file.';

function parse(raw: unknown): PointsComputeParams {
  const q = parseQueryDto(PreviewComputeDto, raw);
  return {
    period: q.period,
    program: q.program ?? null,
    kpiCode: q.kpiCode ?? null,
    ...(q.acceptVisibilityPendingKey !== undefined ? { acceptVisibilityPendingKey: q.acceptVisibilityPendingKey } : {}),
    ...(q.expectedKey !== undefined ? { expectedKey: q.expectedKey } : {}),
    ...(q.confirmImportedMonthsKey !== undefined ? { confirmImportedMonthsKey: q.confirmImportedMonthsKey } : {}),
  };
}

/**
 * Run the route's D-1 guard for this request (the guard reads `user` + `period` from the request and the route name
 * from the handler). Throws the guard's 409 / 503 exactly as the route would.
 */
async function assertMonthClosed(guard: SalesMonthClosedGuard, user: JwtPayload, period: string, route: string): Promise<void> {
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ user, query: { period } }), getResponse: () => undefined }),
    getHandler: () => ({ name: route }),
  } as unknown as ExecutionContext;
  await guard.canActivate(context);
}

function pointsKind(opts: {
  kind: string;
  label: string;
  /** The controller handler name — what the D-1 guard records as the route. */
  route: 'export' | 'previewReport' | 'payoutReport' | 'payoutWorkingFile';
  fileName: (period: string) => string;
  write: (preview: ComputePreview, out: XlsxStreamWriter) => Promise<number>;
  requiresEngineEnabled?: boolean;
  /**
   * §3a: a MONEY file (credit-upload / payout report) — refused while visibility is pending unless the admin accepted
   * the pending outlet count; the acceptance is written to the audit log. The review report is not gated.
   */
  requiresVisibilityAcceptance?: boolean;
  /** Which preview key `expectedKey` is checked against (a money file must match the run the operator reviewed). */
  expectedKeyOf?: (preview: ComputePreview) => string;
  /** A money RELEASE (pay a period once): checked + recorded before the file is written. */
  release?: ReleaseRoute;
  /** The standard payout report: refused for a tenant whose payout report is its OWN format (client-tracker tenants). */
  standardPayoutOnly?: boolean;
}): ExportKindDef<PointsComputeParams> {
  return {
    kind: opts.kind,
    label: opts.label,
    access: POINTS_RULES_READ,
    parseParams: (raw: unknown) => parse(raw),
    // The whole-tenant compute runs on every download → always in the background worker.
    isHeavy: () => true,
    describeParams: (p) =>
      [parseQuarter(p.period)?.label ?? monthWords(p.period), ...(p.program ? [p.program] : []), ...(p.kpiCode ? [p.kpiCode] : [])].join(' · '),
    fileName: (p) => opts.fileName(p.period),
    async run(ctx: ExportRunContext, p: PointsComputeParams, out: XlsxStreamWriter) {
      // Strict pay-once: a money file is built only from an UNFILTERED run (400, before any compute).
      if (opts.release) assertUnfilteredRun(p);
      if (opts.standardPayoutOnly && (await payoutReportFormat(ctx.prisma, ctx.clientId, p.period)) === 'CLIENT_TRACKER') {
        throw new ExportRefusedException(CLIENT_FORMAT_ONLY_MESSAGE);
      }
      const guard = new SalesMonthClosedGuard(ctx.prisma);
      await assertMonthClosed(guard, ctx.user, p.period, opts.route);
      if (opts.requiresEngineEnabled) {
        // The credit-upload file IS the creditable artefact: withhold it when the engine is disabled. Read UNCACHED +
        // fail-closed (same as the route and the commit money-gate).
        const flags = await serviceOf(ctx, TenantSettingsService).getPointsEngineFlagsUncached(ctx.clientId);
        if (!flags.enabled) throw new ForbiddenException(POINTS_ENGINE_DISABLED_MESSAGE);
      }
      const preview = await serviceOf(ctx, PointsComputeService).previewCompute(ctx.user, {
        period: p.period,
        program: p.program,
        kpiCode: p.kpiCode,
      });
      const importedEntity = ctx.requestId ?? `${ctx.clientId}:${p.period}`;
      let confirmationId: string | null = null;
      if (opts.expectedKeyOf) PointsComputeService.assertExpectedKey(opts.expectedKeyOf(preview), p.expectedKey, opts.label.toLowerCase());
      if (opts.requiresVisibilityAcceptance) {
        // Money files: quarter must be over; imported months need the Gifsy confirmation (uncached first-live month).
        await serviceOf(ctx, PointsComputeService).refreshImportedMonths(ctx.clientId, preview);
        PointsComputeService.assertMoneyRunAllowed(preview, ctx.user, p.confirmImportedMonthsKey ?? null);
        PointsComputeService.assertVisibilityPendingAccepted(preview, p.acceptVisibilityPendingKey ?? null);
        confirmationId = await PointsComputeService.recordImportedMonthsConfirmation(ctx.prisma, ctx.user, preview, {
          route: opts.route,
          entityId: importedEntity,
        });
      }
      // Authoritative check + record under the same lock createBatch takes for the credit month (all paths serialise).
      // Recorded BEFORE the file is written (holding the lock + a DB transaction through a minutes-long streamed build
      // is not feasible); a build that then FAILS voids its own record automatically (no file reached anyone), and a
      // re-download of the same run (same key) is always allowed — so the record never outlives a file that does not exist.
      let releaseId: string | null = null;
      if (opts.release) {
        const route = opts.release;
        releaseId = await ctx.prisma.$transaction(async (tx) => {
          await lockReleases(tx, ctx.clientId, preview.period);
          await assertNotPaidAgain(tx, ctx.user, preview, route, (m) => new ExportRefusedException(m));
          return recordRelease(tx, ctx.user, preview, route, { exportRequestId: ctx.requestId ?? null });
        });
      }
      let rowCount: number;
      try {
        rowCount = await opts.write(preview, out);
      } catch (e) {
        if (releaseId) {
          const id = releaseId;
          await voidRelease((fn) => ctx.prisma.$transaction((tx) => fn(tx as never)), ctx.user, id, BUILD_FAILED_VOID_REASON, { automatic: true }).catch(
            () => undefined, // never mask the build error; a leftover record is voidable by a Gifsy admin
          );
        }
        if (opts.requiresVisibilityAcceptance) {
          await PointsComputeService.recordImportedMonthsOutcome(ctx.prisma, ctx.user, preview, confirmationId, {
            route: opts.route, entityId: importedEntity, released: false, detail: { error: (e as Error)?.message ?? String(e) },
          });
        }
        throw e;
      }
      if (opts.requiresVisibilityAcceptance) {
        await PointsComputeService.recordImportedMonthsOutcome(ctx.prisma, ctx.user, preview, confirmationId, {
          route: opts.route, entityId: importedEntity, released: true,
          detail: { exportRequestId: ctx.requestId ?? null, rowCount, sourceKey: preview.sourceKey, payoutKey: preview.payoutKey },
        });
      }
      if (opts.requiresVisibilityAcceptance) {
        await PointsComputeService.recordVisibilityAcceptance(ctx.prisma, ctx.user, preview, {
          route: opts.route,
          entityId: ctx.requestId ?? `${ctx.clientId}:${p.period}`,
          exportRequestId: ctx.requestId ?? null,
        });
      }
      // Recorded once the file has been built (the guard records a route download on a 2xx response).
      await guard.recordExport(ctx.clientId, p.period, ctx.user.sub, opts.route);
      return { rowCount };
    },
  };
}

export const POINTS_CREDIT_UPLOAD_KIND = pointsKind({
  kind: 'points-credit-upload',
  label: 'Points credit-upload file',
  route: 'export',
  fileName: (period) => `points-credit-upload-${period}.xlsx`,
  write: writeCreditUploadXlsx,
  requiresEngineEnabled: true,
  requiresVisibilityAcceptance: true,
  expectedKeyOf: (p) => p.sourceKey,
  release: 'creditUpload',
});

export const POINTS_PREVIEW_REPORT_KIND = pointsKind({
  kind: 'points-preview-report',
  label: 'Points preview report',
  route: 'previewReport',
  fileName: (period) => `points-preview-${period}.xlsx`,
  write: writePreviewReportXlsx,
});

export const POINTS_PAYOUT_REPORT_KIND = pointsKind({
  kind: 'points-payout-report',
  label: 'Points payout report',
  route: 'payoutReport',
  fileName: (period) => `points-payout-report-${period}.xlsx`,
  write: writePayoutReportXlsx,
  requiresVisibilityAcceptance: true,
  expectedKeyOf: (p) => p.payoutKey,
  release: 'payoutReport',
  standardPayoutOnly: true,
});

/** For a client-format tenant's month, the standard payout report is not the payment file. */
export const CLIENT_FORMAT_ONLY_MESSAGE =
  "For this client the month's payout report is the client's own format — use \"Download payout report\" on the Compute page. The standard layout is available as the internal working file (it is not a payment record).";

/**
 * The engine's standard payout report as an INTERNAL WORKING FILE (client-format tenants): for checking only — never a
 * release, never locks the month; no money gates (it pays nobody). Same layout as the standard payout report.
 */
export const POINTS_PAYOUT_WORKING_KIND = pointsKind({
  kind: 'points-payout-working',
  label: 'Payout working file (internal)',
  route: 'payoutWorkingFile',
  fileName: (period) => `points-payout-working-file-${period}.xlsx`,
  write: writePayoutReportXlsx,
});

export interface PayoutTrackerDownloadParams extends PointsComputeParams {
  /** The tenant slug (from the requester), only to name the file ("Bajaj payout report - Nov 2026.xlsx"). */
  clientSlug: string;
}

const titleCase = (slug: string) => slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim() || 'Client';

/**
 * CLIENT-FORMAT payout report (Bajaj) — the exact workbook the daily tracker email attaches, for the chosen MONTH,
 * built by the tracker's own code (PayoutTrackerDataService.buildInputWithEngine → generateTrackerPack), written as
 * those bytes. It is the month's PAYOUT RELEASE (strict pay-once): the recorded paid pairs = the engine's OK payout
 * rows (> ₹0) of the outlets ON the file (the tracker leaves off non-KYC outlets and held-back ones), withheld pairs =
 * the engine's KYC-withheld payout rows. Same gates as the standard payout report: unfiltered run, month CLOSED in
 * Sales Import (D-1 guard), expectedKey (payoutKey), pending-visibility acceptance, pay-once refusal.
 */
export const POINTS_PAYOUT_TRACKER_KIND: ExportKindDef<PayoutTrackerDownloadParams> = {
  kind: 'points-payout-tracker',
  label: 'Payout report (client format)',
  access: POINTS_RULES_READ,
  parseParams: (raw: unknown, user: JwtPayload) => ({ ...parse(raw), clientSlug: user.clientId }),
  isHeavy: () => true,
  describeParams: (p) => monthWords(p.period),
  fileName: (p) => `${titleCase(p.clientSlug)} payout report - ${shortMonthLabel(p.period)}.xlsx`,
  async run(ctx: ExportRunContext, p: PayoutTrackerDownloadParams, out: XlsxStreamWriter) {
    assertUnfilteredRun(p);
    if (parseQuarter(p.period)) throw new ExportRefusedException('The client-format payout report is a month report — pick a month.');
    if ((await payoutReportFormat(ctx.prisma, ctx.clientId, p.period)) !== 'CLIENT_TRACKER') {
      throw new ExportRefusedException('This client has no payout report format of its own — use the payout report.');
    }
    if (!out.writeWorkbook) throw new Error('points-payout-tracker: the file writer cannot take a prebuilt workbook');
    const route = 'payoutReport';
    const guard = new SalesMonthClosedGuard(ctx.prisma);
    await assertMonthClosed(guard, ctx.user, p.period, route);

    const compute = serviceOf(ctx, PointsComputeService);
    const data = new PayoutTrackerDataService(ctx.prisma, compute, serviceOf(ctx, TenantSettingsService));
    // EXACTLY the chosen month (the tracker refuses imported / future months and a switched-off engine on its own).
    const { input, monthly } = await data.buildInputWithEngine(ctx.clientId, p.period, ctx.now);
    PointsComputeService.assertExpectedKey(monthly.payoutKey, p.expectedKey, 'payout report');
    await compute.refreshImportedMonths(ctx.clientId, monthly);
    PointsComputeService.assertMoneyRunAllowed(monthly, ctx.user, p.confirmImportedMonthsKey ?? null);
    PointsComputeService.assertVisibilityPendingAccepted(monthly, p.acceptVisibilityPendingKey ?? null);
    // The SAME builder the email uses — built before anything is recorded (a build failure records nothing).
    const pack = await generateTrackerPack(input, ctx.now);
    const release = trackerReleasePreview(monthly, pack.rows.retail.map((r) => String(r.cells['Customer Code'] ?? '')));

    const releaseId = await ctx.prisma.$transaction(async (tx) => {
      await lockReleases(tx, ctx.clientId, release.period);
      await assertNotPaidAgain(tx, ctx.user, release, 'payoutReport', (m) => new ExportRefusedException(m));
      return recordRelease(tx, ctx.user, release, 'payoutReport', { exportRequestId: ctx.requestId ?? null });
    });
    const rowCount = pack.rows.retail.length + pack.rows.ws.length;
    try {
      await out.writeWorkbook(pack.workbook, rowCount);
    } catch (e) {
      if (releaseId) {
        await voidRelease((fn) => ctx.prisma.$transaction((tx) => fn(tx as never)), ctx.user, releaseId, BUILD_FAILED_VOID_REASON, { automatic: true }).catch(
          () => undefined,
        );
      }
      throw e;
    }
    await PointsComputeService.recordVisibilityAcceptance(ctx.prisma, ctx.user, monthly, {
      route,
      entityId: ctx.requestId ?? `${ctx.clientId}:${p.period}`,
      exportRequestId: ctx.requestId ?? null,
    });
    await guard.recordExport(ctx.clientId, p.period, ctx.user.sub, route);
    return { rowCount };
  },
};

/**
 * The engine preview restricted to what the client-format file PAYS: OK payout rows only for the outlets on its retail
 * sheet (non-KYC outlets and held-back outlets are not on it); KYC-withheld payout rows kept (recorded as withheld).
 */
export function trackerReleasePreview(monthly: ComputePreview, retailCodes: string[]): ComputePreview {
  const onFile = new Set(retailCodes.filter(Boolean));
  return {
    ...monthly,
    rows: monthly.rows.filter((r) => !(r.awardType === 'PAYOUT' && r.status === 'OK' && !onFile.has(r.outletCode))),
  };
}

export const POINTS_COMPUTE_KINDS = [
  POINTS_CREDIT_UPLOAD_KIND,
  POINTS_PREVIEW_REPORT_KIND,
  POINTS_PAYOUT_REPORT_KIND,
  POINTS_PAYOUT_WORKING_KIND,
  POINTS_PAYOUT_TRACKER_KIND,
];
