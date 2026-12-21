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
import { BadRequestException, ForbiddenException, Logger, type ExecutionContext } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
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
import { ExportRefusedException, httpErrorText, type ExportAccess, type ExportKindDef, type ExportRunContext } from '../../export-kinds';
import {
  assertNotPaidAgain,
  confirmReleaseReady,
  assertUnfilteredRun,
  deductionFollowUp,
  deductionPairsOf,
  releasedDeductionsExcluded,
  runReleaseOf,
  withoutDeductions,
  deductionsOnlyPreview,
  loadPriorReleases,
  lockReleases,
  recordRelease,
  voidFailedBuildRelease,
} from '../../../points-engine/points-compute-releases';
import type { ReleaseRoute } from '../../../points-engine/points-compute.types';
import type { XlsxStreamWriter } from '../../../common/xlsx-stream';
import { monthWords, parseQueryDto, serviceOf } from './kind-support';
import { parseQuarter, shortMonthLabel } from '../../../points-engine/points-engine.quarter';
import { payoutReportFormat } from '../../../reports/payout-tracker/payout-tracker.compute-switch';
import {
  blockersMessage,
  clientFormatName,
  prepareTrackerPayment,
  sendPaymentNotesHeadsUp,
  payOnceInputOf,
  trackerPayOnceRefusal,
  trackerReleasePreview,
} from '../../../reports/payout-tracker/payout-tracker.payment';
import { noteList } from '../../../reports/payout-tracker/payout-tracker.types';
import { Msg91Service } from '../../../notifications/msg91.service';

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
      // Strict pay-once: a money file is built only from an UNFILTERED run (the route already 400s; a queued build
      // refuses with the same plain words so the Downloads page shows them — never the generic failure).
      if (opts.release) refusedAsExport(() => assertUnfilteredRun(p));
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
      // Recorded PENDING before the file is written (holding the lock + a DB transaction through a minutes-long streamed
      // build is not feasible). It turns LIVE only when the worker marks the file READY (`onReady`); a build the worker
      // records FAILED voids it (`onFailed`) — never from inside run(), so a stop / requeue keeps it PENDING and the
      // retried build completes it (audit MED-2). A re-download of the same run (same key) is always allowed.
      // The preview the FILE is built from — normally the run itself. Credit-upload file of a run whose credits are
      // already in THIS run's in-portal batch (owner 2026-12-21: direct credit never deducts): the deductions-only file.
      let filePreview = preview;
      if (opts.release) {
        const route = opts.release;
        await ctx.prisma.$transaction(async (tx) => {
          await lockReleases(tx, ctx.clientId, preview.period);
          await assertStillOwnBuild(tx, ctx);
          // Re-audit #2: the full credit file is locked by an earlier points release of the period → the DEDUCTIONS-ONLY
          // follow-up (deduction rows no earlier release deducted; never credits), or a plain "nothing left" refusal.
          const ded = route === 'creditUpload' ? deductionPairsOf(preview) : new Set<string>();
          if (ded.size > 0) {
            const priors = await loadPriorReleases(tx, ctx.clientId, preview.period, ctx.user);
            const credits = runReleaseOf(preview, 'creditUpload').amounts ?? new Map<string, number>();
            const fu = deductionFollowUp(priors, preview.sourceKey, ded, preview.period, credits);
            if (fu && 'refusal' in fu) throw new ExportRefusedException(fu.refusal);
            if (fu) filePreview = deductionsOnlyPreview(preview, fu.remaining, fu.after);
            else {
              // Audit 4ae46fa1 #3: a full file after a deductions-only file leaves out the deductions it released.
              const ex = releasedDeductionsExcluded(priors, preview.sourceKey, ded);
              if (ex) filePreview = withoutDeductions(preview, ex.excluded, ex.key);
            }
          }
          await assertNotPaidAgain(tx, ctx.user, filePreview, route, (m) => new ExportRefusedException(m), { lockHeld: true });
          return recordRelease(tx, ctx.user, filePreview, route, { exportRequestId: ctx.requestId ?? null });
        });
      }
      let rowCount: number;
      try {
        rowCount = await opts.write(filePreview, out);
      } catch (e) {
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
    // The file is stored and READY → its PENDING release becomes LIVE (audit H3).
    ...(opts.release
      ? { onReady: (ctx: ExportRunContext) => releaseReady(ctx), onFailed: (ctx: ExportRunContext) => releaseFailed(ctx) }
      : {}),
  };
}

/**
 * Round 6 L-1: under the release lock and BEFORE recording, a background build must still OWN its request — RUNNING
 * with this worker's claim token. Withdrawn by a void, failed as stale, or reclaimed by another attempt → refused,
 * nothing recorded. (An instant build has no request — nothing to check.)
 */
async function assertStillOwnBuild(tx: Pick<Prisma.TransactionClient, 'exportRequest'>, ctx: ExportRunContext): Promise<void> {
  if (!ctx.requestId) return;
  const row = await tx.exportRequest.findFirst({
    where: { id: ctx.requestId, clientId: ctx.clientId },
    select: { status: true, claimToken: true },
  });
  if (!row || row.status !== 'RUNNING' || (ctx.claimToken !== undefined && row.claimToken !== ctx.claimToken)) {
    throw new ExportRefusedException('This file request was withdrawn or taken over by another attempt — nothing was recorded. Request it again if needed.');
  }
}

/** Kind `onReady`: the background build's file exists → its PENDING release (if any) is LIVE for good. */
async function releaseReady(ctx: ExportRunContext): Promise<void> {
  if (ctx.requestId) await confirmReleaseReady(ctx.prisma, ctx.clientId, ctx.requestId);
}

/** Kind `onFailed`: the worker recorded the build FAILED → the PENDING release of THIS request is voided (MED-2). */
async function releaseFailed(ctx: ExportRunContext): Promise<void> {
  if (ctx.requestId) await voidFailedBuildRelease((fn) => ctx.prisma.$transaction((tx) => fn(tx as never)), ctx.prisma, ctx.user, ctx.requestId);
}

/** A 400 refusal (plain words) re-thrown as the Downloads page's refusal (409) with the SAME words. */
function refusedAsExport<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof BadRequestException) throw new ExportRefusedException(httpErrorText(e));
    throw e;
  }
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
export const WORKING_FILE_BANNER = 'Internal working file — not a payment file';
export const POINTS_PAYOUT_WORKING_KIND = pointsKind({
  kind: 'points-payout-working',
  label: 'Payout working file (internal)',
  route: 'payoutWorkingFile',
  fileName: (period) => `points-payout-working-file-${period}.xlsx`,
  // First sheet = the banner (money L1), then the standard payout layout.
  write: async (preview, out) => {
    const banner = await out.addSheet('Internal working file', [WORKING_FILE_BANNER]);
    await banner.addRow([`For checking only. It is not ${preview.period}'s payment record and does not lock the month.`]);
    return writePayoutReportXlsx(preview, out);
  },
});

export interface PayoutTrackerDownloadParams extends PointsComputeParams {
  /** The tenant slug (from the requester), only to name the file ("Bajaj payout report - Nov 2026.xlsx"). */
  clientSlug: string;
}

/**
 * CLIENT-FORMAT payout report (Bajaj) — the PAYMENT FILE: the payout-tracker workbook for the chosen FINAL month,
 * built by the tracker's own code (payout-tracker.payment.ts → generateTrackerPack, month-named About wording), written
 * as those bytes. The month's PAYOUT release (strict pay-once): identity = the FILE hash (audit H2); PENDING until the
 * Downloads worker marks it READY (audit H3). Refused (plain, on the Downloads page): filtered run, quarter, no format,
 * the tracker's own refusals, month not CLOSED, ANY outlet held back / on the Exceptions sheet (owner D1), stale key,
 * pending visibility not accepted, period already paid by a different file.
 */
export const POINTS_PAYOUT_TRACKER_KIND: ExportKindDef<PayoutTrackerDownloadParams> = {
  kind: 'points-payout-tracker',
  label: 'Payout report (client format)',
  access: POINTS_RULES_READ,
  parseParams: (raw: unknown, user: JwtPayload) => ({ ...parse(raw), clientSlug: user.clientId }),
  isHeavy: () => true,
  describeParams: (p) => monthWords(p.period),
  fileName: (p) => trackerFileName(p.clientSlug, p.period),
  async run(ctx: ExportRunContext, p: PayoutTrackerDownloadParams, out: XlsxStreamWriter) {
    refusedAsExport(() => assertUnfilteredRun(p));
    if (!out.writeWorkbook) throw new Error('points-payout-tracker: the file writer cannot take a prebuilt workbook');
    const route = 'payoutReport';
    const guard = new SalesMonthClosedGuard(ctx.prisma);
    await assertMonthClosed(guard, ctx.user, p.period, route);

    const compute = serviceOf(ctx, PointsComputeService);
    const prep = await prepareTrackerPayment({ prisma: ctx.prisma, compute, settings: serviceOf(ctx, TenantSettingsService) }, ctx.clientId, p.period, ctx.now);
    if (prep.blockers.length) throw new ExportRefusedException(blockersMessage(prep.input.monthLabel, prep.blockers));
    const { monthly } = prep;
    PointsComputeService.assertExpectedKey(monthly.payoutKey, p.expectedKey, 'payout report');
    await compute.refreshImportedMonths(ctx.clientId, monthly);
    PointsComputeService.assertMoneyRunAllowed(monthly, ctx.user, p.confirmImportedMonthsKey ?? null);
    PointsComputeService.assertVisibilityPendingAccepted(monthly, p.acceptVisibilityPendingKey ?? null);

    // Recorded PENDING; LIVE on READY (onReady), voided when the worker records the build FAILED (onFailed) — MED-2.
    await ctx.prisma.$transaction(async (tx) => {
      await lockReleases(tx, ctx.clientId, prep.release.period);
      await assertStillOwnBuild(tx, ctx);
      const refusal = await trackerPayOnceRefusal(tx, ctx.user, payOnceInputOf(prep), { lockHeld: true });
      if (refusal) throw new ExportRefusedException(refusal);
      return recordRelease(tx, ctx.user, prep.release, 'payoutReport', {
        exportRequestId: ctx.requestId ?? null,
        key: prep.fileKey,
        formatName: prep.formatName,
        detail: { payoutKey: monthly.payoutKey, fileTotals: prep.fileTotals, reconciliation: { ...prep.reconciliation, notOnFile: prep.reconciliation.notOnFile.slice(0, 200) } },
      });
    });
    const rowCount = prep.pack.rows.retail.length + prep.pack.rows.ws.length;
    await out.writeWorkbook(prep.pack.workbook, rowCount);
    await PointsComputeService.recordVisibilityAcceptance(ctx.prisma, ctx.user, monthly, {
      route,
      entityId: ctx.requestId ?? `${ctx.clientId}:${p.period}`,
      exportRequestId: ctx.requestId ?? null,
    });
    await guard.recordExport(ctx.clientId, p.period, ctx.user.sub, route);
    // Ops heads-up with the file's data notes (best-effort; never fails the file). The daily tracker's own notes email
    // was removed 2026-12-14; this payment-file one is kept pending a separate owner decision.
    const notes = noteList(prep.input.notes);
    if (notes.length) {
      let msg91: Msg91Service | null = null;
      try {
        msg91 = ctx.moduleRef.get(Msg91Service, { strict: false });
      } catch {
        msg91 = null;
      }
      const err = msg91
        ? await sendPaymentNotesHeadsUp(ctx.prisma, msg91, {
            clientLabel: prep.input.clientName,
            clientId: ctx.clientId,
            month: p.period,
            notes,
            requestedBy: ctx.user.name || ctx.user.sub,
          })
        : 'data-notes heads-up not sent: email service unavailable in this process';
      if (err) TRACKER_KIND_LOGGER.warn(`points-payout-tracker ${ctx.clientId} ${p.period}: ${err}`);
    }
    return { rowCount };
  },
  onReady: (ctx: ExportRunContext) => releaseReady(ctx),
  onFailed: (ctx: ExportRunContext) => releaseFailed(ctx),
};

const TRACKER_KIND_LOGGER = new Logger('PointsPayoutTrackerKind');

/** "Bajaj payout report - Nov 2026.xlsx" — the same name the page shows (format name from the client slug). */
export function trackerFileName(clientSlug: string, period: string): string {
  return `${clientFormatName(clientSlug)} payout report - ${shortMonthLabel(period)}.xlsx`;
}

export { trackerReleasePreview };

export const POINTS_COMPUTE_KINDS = [
  POINTS_CREDIT_UPLOAD_KIND,
  POINTS_PREVIEW_REPORT_KIND,
  POINTS_PAYOUT_REPORT_KIND,
  POINTS_PAYOUT_WORKING_KIND,
  POINTS_PAYOUT_TRACKER_KIND,
];
