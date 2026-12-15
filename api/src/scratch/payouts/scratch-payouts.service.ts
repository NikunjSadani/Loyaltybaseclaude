/**
 * Scratch cards — payments (WP-B2; SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §5.2 *1b*, §5.2a, §5.2b, §6 M9/OQ-17,
 * §8.3, §11.1 OQ-9 / Risk 3). TENANT-SCOPED: every query filters by the JWT clientId; the campaign is loaded by
 * (id, clientId); exports / outlets are loaded by (id, clientId).
 *
 *   GET  /scratch/campaigns/:id/payouts                          payments overview (eligible, unpayable, exports …)
 *   POST /scratch/campaigns/:id/payouts/exports {clubId?,maxRows?} create a numbered payment file (claims the cards)
 *   GET  /scratch/payouts/exports/:exportId.xlsx                 re-download (regenerated from membership, no change)
 *   POST /scratch/campaigns/:id/payouts/import                   result file preview — nothing written
 *   POST /scratch/campaigns/:id/payouts/import/confirm           apply in parts (same file again ⇒ applies only the rest)
 *   GET  /scratch/campaigns/:id/payouts/outlets?code=            outlet lookup for the UPI correction
 *   POST /scratch/campaigns/:id/outlets/:outletId/upi-correction (M5, §5.2b)
 *
 * Who: an ASSUMED GIFSY_ADMIN only (design §5.2 *1b*; MIS / HO / SALES / GIFSY_STAFF never). When: also after
 * switch-off / end date (OQ-9) — no campaign-live check, only the module flag (ScratchFeatureGuard).
 *
 * Concurrency (money path):
 *  - Every payout WRITER of a campaign (export, import confirm, UPI correction) first takes the transaction advisory
 *    lock `scratch:payouts:<campaignId>`, so they run one at a time per campaign: a card's payout fields and the
 *    outlet's UPI can't change under a classification or a claim. Lock order everywhere: advisory → redemptions
 *    (sorted, FOR UPDATE) → cards. Approvals take redemptions → cards (never the advisory lock) ⇒ no cycle.
 *  - Export claim = ONE conditional UPDATE (`payoutStatus IN ('NONE','FAILED') AND approvalStatus='APPROVED' AND
 *    outlet has UPI`) over a `FOR UPDATE OF c SKIP LOCKED` pick, so two exports can never take the same card even
 *    without the advisory lock; the partial unique `(cardId) WHERE outcome IS NULL` on membership is the backstop.
 *  - Import (owner 2026-12-02): one import per campaign at a time (try-lock ⇒ 409); applied in PARTS of ≤ 500 cards
 *    (whole redemptions), each its own transaction: transitions are conditional UPDATEs on the expected old state (a
 *    row that does not match aborts ITS part only), audit, 194R, RECONCILED, CREDITED commit together. A failed part is
 *    listed loudly; applied parts stay. One ScratchPayoutImport per FILE (unique (campaignId, fileSha256)); uploading the
 *    same file again applies only the rows not applied yet (per-row ledger = the import's per-card audit rows).
 *  - CREDITED message: queued in the part transaction under the redemption locks (credited-message.ts).
 *  - B5b hook points (scratch-payout-hook.ts): onPaid / onBankReturn INSIDE each part transaction, afterCommit after.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { buildXlsx } from '../../common/xlsx';
import { formatINR } from '../../common/money';
import { formatDateIST, istDateKey } from '../../common/ist-date';
import { istDayStartInstant } from '../../tds/tds.helpers';
import { isValidScratchUpi, upiKeyOf } from '../public/scratch-upi';
import { queueCreditedMessages } from './credited-message';
import { scratchPayoutsLockKey } from '../redemptions-admin/redemption-admin.rules';
import { ExportsService } from '../../exports/exports.service';
import { ExportRefusedException } from '../../exports/export-kinds';
import { EXPORT_SELF_HEAL_AFTER_MS, EXPORT_SELF_HEAL_MIN_INTERVAL_MS, EXPORT_STALE_HEARTBEAT_MINUTES } from '../../exports/exports-engine.constants';
import { ExportsRunnerService } from '../../exports/exports-runner.service';
import { invalidateOffPortalPresence } from '../../off-portal-payments/off-portal-presence';
import { installScratchApplyStopListener, scratchApplyStopRequested } from './scratch-apply-stop';
import { scratchFlagsOf } from '../campaign-live';
import { SCRATCH_MODULE_OFF_MESSAGE } from '../scratch-feature.guard';
import {
  PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE,
  PAYOUT_APPLY_TICKET_MARK,
  PAYOUT_APPLY_TICKET_MINUTES,
  SCRATCH_PAYOUT_APPLY_KIND,
  type PayoutApplyState,
  type ScratchPayoutApplyParams,
} from './scratch-payout-apply.contract';
import { scratchTdsSummary } from '../tds/scratch-tds-status';
import { noRowToVoidText, recordedResultText, voidedOutsideText, voidedResultText } from '../tds/scratch-tds.rules';
import { ScratchPartProblemError, ScratchPayoutHook, type ScratchPartProblem, type ScratchPayoutHookContext } from './scratch-payout-hook';
import {
  PAYOUT_EXPORT_HELP,
  PAYOUT_EXPORT_MAX_ROWS,
  PAYOUT_IMPORT_MAX_ROWS,
  PAYOUT_IMPORT_PART_CARDS,
  UPI_CORRECTION_REASON_MAX,
  UPI_CORRECTION_REASON_MIN,
  buildPayoutExportRows,
  classifyPayoutRows,
  exportCodeOf,
  normaliseUtr,
  parsePayoutSheet,
  parsePayoutStatus,
  payoutDatesSummary,
  payoutFileName,
  unpayableText,
  type ParsedPayoutFile,
  type PayoutCardInfo,
  type PayoutMembershipInfo,
  type PayoutSkippedRow,
  type PayoutToApply,
  type PayoutUtrInUse,
} from './payouts.rules';
import type { ScratchCreatePayoutExportDto } from './dto/scratch-payouts.dto';
import { outletIdDisplay } from '../outlets/outlet-mapping';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

const EXPORT_TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 120_000, maxWait: 15_000 };
/** One import part (≤ PAYOUT_IMPORT_PART_CARDS cards) = one transaction. */
const PART_TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 120_000, maxWait: 30_000 };
/**
 * The import's try-lock holder (no row locks — "one import per campaign"), held for the WHOLE background run: under the
 * Downloads worker's 60-minute task timeout (a 50,000-row file is estimated at ~7 min on Cloud SQL).
 */
const IMPORT_LOCK_TX_OPTS = { timeout: 55 * 60_000, maxWait: 10_000 };
/** The confirm's per-campaign serialisation (check "already running" → ticket → queue) — includes the worker kick. */
const CONFIRM_TX_OPTS = { timeout: 60_000, maxWait: 15_000 };
const SMALL_TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20_000, maxWait: 10_000 };
const LOOKUP_CHUNK = 5_000;
const UPDATE_CHUNK = 1_000;
const LIST_MAX = 200;
const PREVIEW_APPLY_LIST_MAX = 500;
/**
 * Preview / result on screen: refused / already-done / no-status / correction / return rows listed up to this many each
 * (the counts are always complete; every row is in the background apply's result report on the Downloads page).
 */
const SKIPPED_LIST_MAX = 500;
/** Per-card 194R lines (M8) listed in a result; the rest are counted. */
const NOTES_LIST_MAX = 50;
/** Cap a not-applied list for the screen: refused / part-failed rows first, then "already done", in row order. */
function capRows<T extends { rowNumber: number; kind?: string }>(xs: T[]): { shown: T[]; total: number; truncated: boolean } {
  if (xs.length <= SKIPPED_LIST_MAX) return { shown: xs, total: xs.length, truncated: false };
  const rank = (x: T) => (x.kind === 'REFUSED' ? 0 : x.kind === 'ALREADY_DONE' ? 2 : 1);
  const shown = [...xs].sort((a, b) => rank(a) - rank(b) || a.rowNumber - b.rowNumber).slice(0, SKIPPED_LIST_MAX).sort((a, b) => a.rowNumber - b.rowNumber);
  return { shown, total: xs.length, truncated: true };
}
const capNotes = (xs: string[]) => (xs.length <= NOTES_LIST_MAX ? xs : [...xs.slice(0, NOTES_LIST_MAX), `… and ${xs.length - NOTES_LIST_MAX} more 194R lines.`]);
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const PAYOUTS_ROLE_MESSAGE = 'Only a Gifsy admin working in this brand can manage scratch-card payments.';
export const PAYOUT_IMPORT_RUNNING_MESSAGE =
  'A payment result import is already running for this campaign. Wait for it to finish, then upload your file again — nothing from your file was applied.';
/**
 * Re-check 2026-12-03 (1b): the campaign's latest apply was interrupted (its worker stopped beating) and the Downloads
 * engine may still resume it — until PAYOUT_APPLY_TICKET_MINUTES after it started. A newer file must wait.
 */
export const PAYOUT_IMPORT_INTERRUPTED_MESSAGE =
  'An earlier payment result import for this campaign was interrupted and may still resume (for up to 60 minutes after it started). ' +
  'Wait for it to finish or for that window to pass, then upload your file again — nothing from your file was applied.';
/** Re-check 2026-12-03 (1a): a crashed run reclaimed after a newer confirm / past its window is never resumed. */
export const PAYOUT_APPLY_RESUME_REFUSED_MESSAGE =
  'This apply was interrupted and a newer file was confirmed (or the 60-minute window passed) — nothing more was applied. Upload the file again to apply the rest.';
/** Re-check 2026-12-03 (2): the run would stop before its FIRST part (shutting down / time budget) — nothing applied. */
export const PAYOUT_APPLY_STOPPED_BEFORE_START_MESSAGE = (why: string) =>
  `The background apply did not start (${why}) — nothing was applied. Upload the file again.`;
export const PAYOUT_APPLY_QUEUED_MESSAGE =
  'Applying in the background — progress shows on this page; the full result report (every applied and not-applied row with the reason) will be on Downloads.';
export const PAYOUT_APPLY_TICKET_USED_MESSAGE =
  'This apply was already started (or its one-hour start window passed) — nothing was applied. Upload the file on the Payments page again.';
export const PAYOUT_APPLY_FILE_MISSING_MESSAGE = 'The stored result file could not be read — nothing was applied. Upload the file on the Payments page again.';
export const PAYOUT_APPLY_STOPPED_REASON = (part: number, why = 'it was taken over or stopped') =>
  `Not applied — the background apply stopped before part ${part} (${why}). Upload the same file again to apply the rest; rows already applied show as “already done”.`;
/** A: the run's FIRST start came more than PAYOUT_APPLY_TICKET_MINUTES after the confirm (a newer file may have moved the cards). */
export const PAYOUT_APPLY_TOO_LATE_MESSAGE =
  'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.';
/** C: a takeover attempt found the campaign's import still held by another run of the apply (never "nothing applied"). */
export const PAYOUT_APPLY_OTHER_RUN_MESSAGE =
  'Another run of this apply is still applying this campaign’s result file — its progress shows on the Payments page. This attempt made no further changes.';
/** K: the requester is no longer an active Gifsy admin when the run starts. */
export const PAYOUT_APPLY_REQUESTER_GONE_MESSAGE =
  'The person who started this apply is no longer an active Gifsy admin — nothing more was applied. Another Gifsy admin can upload the file again.';
/** C: DONE but the result workbook could not be written (the money part is complete). */
export const PAYOUT_APPLY_REPORT_FAILED_MESSAGE = 'All parts applied; the report file could not be written — open Payments for the summary.';
/** D: QUEUED past its start window — it will never apply. */
export const PAYOUT_APPLY_DID_NOT_START_MESSAGE =
  'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.';
/** D: RUNNING but its worker stopped beating (crash / kill) — counts as interrupted until a retry resumes it. */
export const PAYOUT_APPLY_INTERRUPTED_MESSAGE = (done: number, total: number | null, applied: number) =>
  `The background apply was interrupted${total != null ? ` after ${done.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} parts` : ''} (${applied.toLocaleString('en-IN')} cards applied — they stay applied). ` +
  'It is restarted automatically and carries on with the rest; if it does not move within a few minutes, upload the same file again — rows already applied show as “already done”.';
/** J: lists kept on the ticket / progress / import record (counts are always complete; full lists in the workbook). */
const PROGRESS_LIST_MAX = 200;
/** B/J: not-applied rows kept for a rebuild of the result workbook (refused / part-failed first). */
const NOT_APPLIED_STORE_MAX = 2_000;
/** E: the Downloads worker's Cloud Run task timeout is 60 min; a run stops cleanly before this budget runs out. */
const RUN_BUDGET_MS = 55 * 60_000;
const RUN_STOP_RESERVE_MS = 3 * 60_000;
/** C: a takeover attempt waits this long for the previous run of the SAME apply to stop between parts. */
const LOCK_WAIT_MS = 3 * 60_000;
const LOCK_POLL_MS = 2_000;
/** Ticket state + values as stored on the IMPORT audit row. */
type TicketValues = Record<string, unknown>;
const ticketState = (v: TicketValues): PayoutApplyState => (typeof v.state === 'string' ? (v.state as PayoutApplyState) : 'QUEUED');
const numOf = (v: TicketValues, k: string) => (typeof v[k] === 'number' ? (v[k] as number) : 0);
/** Running aggregates of one apply (kept on the ticket so a resumed run reports the whole confirm). */
interface ApplyAgg {
  creditedQueued: number;
  tdsRecorded: number;
  tdsRecordedPaise: string;
  tdsVoided: number;
  tdsNoRow: number;
  tdsNotes: string[];
  /** Every 194R note line (tdsNotes keeps the first NOTES_LIST_MAX). */
  tdsNotesTotal?: number;
  reconciled: string[];
}
const emptyAgg = (): ApplyAgg => ({ creditedQueued: 0, tdsRecorded: 0, tdsRecordedPaise: '0', tdsVoided: 0, tdsNoRow: 0, tdsNotes: [], reconciled: [] });
function aggOf(v: TicketValues): ApplyAgg {
  const a = (v.agg && typeof v.agg === 'object' ? v.agg : {}) as Partial<ApplyAgg>;
  const e = emptyAgg();
  return {
    creditedQueued: typeof a.creditedQueued === 'number' ? a.creditedQueued : e.creditedQueued,
    tdsRecorded: typeof a.tdsRecorded === 'number' ? a.tdsRecorded : 0,
    tdsRecordedPaise: typeof a.tdsRecordedPaise === 'string' && /^\d+$/.test(a.tdsRecordedPaise) ? a.tdsRecordedPaise : '0',
    tdsVoided: typeof a.tdsVoided === 'number' ? a.tdsVoided : 0,
    tdsNoRow: typeof a.tdsNoRow === 'number' ? a.tdsNoRow : 0,
    tdsNotes: Array.isArray(a.tdsNotes) ? a.tdsNotes.filter((x): x is string => typeof x === 'string') : [],
    tdsNotesTotal: typeof a.tdsNotesTotal === 'number' ? a.tdsNotesTotal : undefined,
    reconciled: Array.isArray(a.reconciled) ? a.reconciled.filter((x): x is string => typeof x === 'string') : [],
  };
}
/**
 * Re-check 2026-12-03 (1): until when a RUNNING ticket (a run that started) may still be resumed — its start + the
 * ticket window (PAYOUT_APPLY_TICKET_MINUTES); a ticket without a start time falls back to its start window.
 */
function resumeUntil(v: TicketValues, m: Record<string, unknown>): number {
  const started = typeof v.startedAt === 'string' ? Date.parse(v.startedAt) : NaN;
  if (Number.isFinite(started)) return started + PAYOUT_APPLY_TICKET_MINUTES * 60_000;
  const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : NaN;
  return Number.isFinite(exp) ? exp : 0;
}
/** Re-check 2026-12-03 (3/4): the per-part audit row a background part writes in its own transaction. */
const PART_AUDIT_SOURCE = 'payout-import:part';
/** J: a part result for the ticket / progress — its row numbers capped (the total kept). */
const capPart = (p: PayoutImportPartResult): PayoutImportPartResult =>
  p.rowNumbers.length > PROGRESS_LIST_MAX ? { ...p, rowNumbers: p.rowNumbers.slice(0, PROGRESS_LIST_MAX), rowNumbersTotal: p.rowNumbers.length } : p;
/** B/J: bounded not-applied list, refused / part-failed rows first (then already done, then no status), in row order. */
function capNotApplied<T extends { rowNumber: number; kind: string }>(xs: T[], max = NOT_APPLIED_STORE_MAX): T[] {
  if (xs.length <= max) return xs;
  const rank = (x: T) => (x.kind === 'REFUSED' ? 0 : x.kind === 'ALREADY_DONE' ? 2 : x.kind === 'NO_STATUS' ? 3 : 1);
  return [...xs].sort((a, b) => rank(a) - rank(b) || a.rowNumber - b.rowNumber).slice(0, max).sort((a, b) => a.rowNumber - b.rowNumber);
}
/** E: Cloud Run jobs set CLOUD_RUN_JOB; there the task's 60-min timeout counts from the PROCESS start, not the run's. */
function runDeadline(start: number, budgetMs: number): number {
  const byRun = start + budgetMs;
  if (!process.env.CLOUD_RUN_JOB) return byRun;
  return Math.min(byRun, Date.now() - process.uptime() * 1000 + budgetMs);
}
/** One self-heal kick per API instance per minute (same pacing as the Downloads list). */
let lastApplyKickAt = 0;

/** A row of the result report's "Not applied" sheet (and the import record's skippedRows). */
export type PayoutNotAppliedRow =
  | PayoutSkippedRow
  | { rowNumber: number; cardNumber: string; kind: 'NO_STATUS'; reason: string }
  /** B: a rebuilt report's row whose own reason was not kept (beyond the stored, bounded list). */
  | { rowNumber: number; cardNumber: string; kind: 'NOT_LISTED'; reason: string };

/** What one background run hands the export kind: the screen summary + EVERY row for the result workbook. */
export interface PayoutApplyRunResult {
  importId: string;
  fileName: string;
  campaign: { id: string; code: string; name: string };
  stopped: boolean;
  body: ReturnType<ScratchPayoutsService['resultBody']>;
  applied: PayoutToApply[];
  notApplied: PayoutNotAppliedRow[];
  dates: ReturnType<typeof payoutDatesSummary>;
}

/** One part of an import confirm (stored on the confirm's IMPORT audit row). */
export interface PayoutImportPartResult {
  part: number;
  redemptions: number;
  rows: number;
  applied: number;
  ok: boolean;
  error: string | null;
  /** Failed part only: its row numbers (not applied) — capped at 200 on the screen / ticket (J); the workbook lists every row. */
  rowNumbers: number[];
  /** Set when `rowNumbers` was capped: the part's full row count. */
  rowNumbersTotal?: number;
  /**
   * Failed part only (owner 2026-12-03, Q6): the card(s) that stopped the part, with their row number and the exact
   * reason — empty when the failure did not name a card (e.g. a database error).
   */
  problems: { rowNumber: number | null; cardNumber: string; reason: string }[];
}

/** The plain line shown when the post-import "voided outside scratch" check could not run (Q10 — never log-only). */
export function voidedOutsideCheckFailedText(reason: string): string {
  return `The 194R voided-outside check could not run — ${reason}. Open Payments to re-check.`;
}

const CAMPAIGN_SELECT = { id: true, code: true, name: true, settings: true } satisfies Prisma.ScratchCampaignSelect;
type CampaignRow = Prisma.ScratchCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0).split('.')[0] || '0'));
const plural = (n: number, w: string) => `${n.toLocaleString('en-IN')} ${w}${n === 1 ? '' : 's'}`;
/** The payouts writer lock — ONE definition, shared with Gifsy redemption edit / delete (redemptions-admin). */
const lockKey = scratchPayoutsLockKey;
const utrLockKey = (clientId: string) => `scratch:utr:${clientId}`;

@Injectable()
export class ScratchPayoutsService {
  private readonly logger = new Logger(ScratchPayoutsService.name);
  /** Cards per import part (a field so the real-PG test can force several parts with a small file). */
  importPartSize = PAYOUT_IMPORT_PART_CARDS;
  /** E: the run's time budget + the reserve kept before it (fields so the real-PG test can force a budget stop). */
  runBudgetMs = RUN_BUDGET_MS;
  runStopReserveMs = RUN_STOP_RESERVE_MS;
  /** C: how long a takeover attempt waits for the previous run of the same apply to let go of the import lock. */
  lockWaitMs = LOCK_WAIT_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly hook: ScratchPayoutHook,
    /** Queues the background apply (the API's ExportsService; a throwing stub inside the exports worker). */
    @Optional() private readonly exports?: ExportsService,
    /** D: resolves the Downloads runner (public `kick()`) for the self-heal — never modifies the engine. */
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  // ── access ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** An ASSUMED GIFSY_ADMIN only; tenant = JWT clientId. */
  clientOf(user: JwtPayload): string {
    if (user.role !== 'GIFSY_ADMIN' || user.assumed !== true || !user.clientId) throw new ForbiddenException(PAYOUTS_ROLE_MESSAGE);
    return user.clientId;
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  private async lock(tx: Tx, campaignId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(campaignId)}))`;
  }

  private async names(clientId: string, ids: (string | null)[]): Promise<Map<string, string>> {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    if (!uniq.length) return new Map();
    // Only this tenant's users or Gifsy admins — never another tenant's staff name.
    const users = await this.prisma.user.findMany({
      where: { id: { in: uniq }, OR: [{ clientId }, { role: 'GIFSY_ADMIN' }] },
      select: { id: true, name: true, clientId: true },
    });
    return new Map(users.map((u) => [u.id, u.clientId === clientId ? u.name || 'Head office' : `Gifsy (${u.name || 'admin'})`]));
  }

  // ── GET overview ────────────────────────────────────────────────────────────────────────────────────────────────

  async overview(user: JwtPayload, campaignId: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const clubs = await this.prisma.scratchClub.findMany({ where: { clientId, campaignId }, select: { id: true, name: true, sortOrder: true }, orderBy: { sortOrder: 'asc' } });

    const groups = await this.prisma.$queryRaw<{ clubId: string; approval: string | null; payout: string; hasUpi: boolean; hasAmount: boolean; cards: number; paise: bigint | null }[]>`
      SELECT c."clubId" AS "clubId", c."approvalStatus"::text AS approval, c."payoutStatus"::text AS payout,
        (o."upiId" IS NOT NULL) AS "hasUpi", (c."amountPaise" IS NOT NULL) AS "hasAmount", COUNT(*)::int AS cards, SUM(c."amountPaise") AS paise
      FROM scratch_cards c
      JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED'
      GROUP BY 1, 2, 3, 4, 5`;
    const tile = () => ({ cards: 0, amountPaise: 0 });
    // Q9 (owner 2026-12-03): "ready to pay" = exactly what a payment file takes (APPROVED + NONE/FAILED + amount + UPI);
    // APPROVED cards with no amount are their own (red) tile + list — they can't be paid.
    const t = {
      eligible: tile(),
      eligibleReExport: tile(),
      unpayable: tile(),
      noAmount: tile(),
      pendingApproval: tile(),
      rejected: tile(),
      exported: tile(),
      paid: tile(),
      failed: tile(),
    };
    const byClub = new Map(clubs.map((k) => [k.id, { clubId: k.id, name: k.name, eligible: tile(), unpayable: tile() }]));
    const add = (x: { cards: number; amountPaise: number }, g: { cards: number; paise: bigint | null }) => {
      x.cards += num(g.cards);
      x.amountPaise += num(g.paise);
    };
    for (const g of groups) {
      if (g.approval === 'PENDING') add(t.pendingApproval, g);
      else if (g.approval === 'REJECTED') add(t.rejected, g);
      else if (g.approval === 'APPROVED') {
        if (g.payout === 'NONE' || g.payout === 'FAILED') {
          const k = byClub.get(g.clubId);
          if (!g.hasAmount) {
            add(t.noAmount, g);
          } else if (g.hasUpi) {
            add(t.eligible, g);
            if (g.payout === 'FAILED') add(t.eligibleReExport, g);
            if (k) add(k.eligible, g);
          } else {
            add(t.unpayable, g);
            if (k) add(k.unpayable, g);
          }
        }
        if (g.payout === 'EXPORTED') add(t.exported, g);
        if (g.payout === 'PAID') add(t.paid, g);
        if (g.payout === 'FAILED') add(t.failed, g);
      }
    }

    const [unpayableRows, failedRows, exportsRows, lateRows, noAmountRows] = await Promise.all([
      this.prisma.$queryRaw<{ cardId: string; cardNumber: string; ref: string; outletId: string; outletCode: string; outletName: string | null; amountPaise: bigint | null; outletProgress: string; payout: string }[]>`
        SELECT c.id AS "cardId", c."cardNumber", r.ref, o.id AS "outletId", o."outletCode", o.name AS "outletName", c."amountPaise",
          r."outletProgress"::text AS "outletProgress", c."payoutStatus"::text AS payout
        FROM scratch_cards c
        JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
        JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED' AND c."approvalStatus" = 'APPROVED'
          AND c."payoutStatus" IN ('NONE', 'FAILED') AND c."amountPaise" IS NOT NULL AND o."upiId" IS NULL
        ORDER BY r.ref, c.slot
        LIMIT ${LIST_MAX}`,
      this.prisma.$queryRaw<{ cardId: string; cardNumber: string; ref: string; outletCode: string; outletName: string | null; amountPaise: bigint | null; reason: string | null; seq: number | null; hasUpi: boolean; updatedAt: Date }[]>`
        SELECT c.id AS "cardId", c."cardNumber", r.ref, o."outletCode", o.name AS "outletName", c."amountPaise", c."payoutFailureReason" AS reason,
          e.seq, (o."upiId" IS NOT NULL) AS "hasUpi", c."updatedAt"
        FROM scratch_cards c
        JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
        JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
        LEFT JOIN scratch_payout_exports e ON e.id = c."currentExportId" AND e."clientId" = ${clientId}
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c."payoutStatus" = 'FAILED'
        ORDER BY c."updatedAt" DESC
        LIMIT ${LIST_MAX}`,
      this.prisma.$queryRaw<{ id: string; seq: number; status: string; cardCount: number; totalPaise: bigint; createdAt: Date; createdById: string; open: number; paid: number; failed: number; openPaise: bigint | null }[]>`
        SELECT e.id, e.seq, e.status::text AS status, e."cardCount", e."totalPaise", e."createdAt", e."createdById",
          COUNT(m.id) FILTER (WHERE m.outcome IS NULL)::int AS open,
          COUNT(m.id) FILTER (WHERE m.outcome = 'PAID')::int AS paid,
          COUNT(m.id) FILTER (WHERE m.outcome = 'FAILED')::int AS failed,
          SUM(m."amountPaise") FILTER (WHERE m.outcome IS NULL) AS "openPaise"
        FROM scratch_payout_exports e
        LEFT JOIN scratch_payout_export_cards m ON m."exportId" = e.id AND m."clientId" = ${clientId}
        WHERE e."clientId" = ${clientId} AND e."campaignId" = ${campaignId}
        GROUP BY e.id
        ORDER BY e.seq DESC`,
      // OQ-17: cards paid AFTER the redemption's one CREDITED message — no second message, listed here. Measured
      // against the message's actual SENT time (owner 2026-12-03, Q8): a card paid while the message was still queued
      // is inside the message's total (read at send time), so it is NOT listed.
      this.prisma.$queryRaw<{ cardId: string; cardNumber: string; ref: string; outletCode: string; amountPaise: bigint | null; paidAt: Date | null; creditedAt: Date }[]>`
        SELECT c.id AS "cardId", c."cardNumber", r.ref, o."outletCode", c."amountPaise", c."paidAt", s."sentAt" AS "creditedAt"
        FROM scratch_cards c
        JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
        JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
        JOIN LATERAL (
          SELECT MIN(x."sentAt") AS "sentAt" FROM scratch_messages x
          WHERE x."redemptionId" = r.id AND x."clientId" = ${clientId} AND x.kind = 'CREDITED' AND x.status = 'SENT' AND x."sentAt" IS NOT NULL
        ) s ON s."sentAt" IS NOT NULL
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c."payoutStatus" = 'PAID'
          AND EXISTS (SELECT 1 FROM scratch_payout_export_cards m WHERE m."cardId" = c.id AND m."clientId" = ${clientId}
                      AND m.outcome = 'PAID' AND m."outcomeAt" > s."sentAt")
        ORDER BY r.ref, c.slot
        LIMIT ${LIST_MAX}`,
      // Q9: APPROVED cards with no amount — never in a payment file; listed in red with their card numbers.
      this.prisma.$queryRaw<{ cardId: string; cardNumber: string; ref: string; outletCode: string; outletName: string | null }[]>`
        SELECT c.id AS "cardId", c."cardNumber", r.ref, o."outletCode", o.name AS "outletName"
        FROM scratch_cards c
        JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
        JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED' AND c."approvalStatus" = 'APPROVED'
          AND c."payoutStatus" IN ('NONE', 'FAILED') AND c."amountPaise" IS NULL
        ORDER BY r.ref, c.slot
        LIMIT ${LIST_MAX}`,
    ]);
    const creators = await this.names(clientId, exportsRows.map((e) => e.createdById));
    // B5b: per-card 194R state (recorded / voided / already voided / voided outside / not yet paid), read-time join.
    const tds194R = await scratchTdsSummary(this.prisma, clientId, campaignId);
    // Background apply (owner 2026-12-03): a result file of this campaign still being applied — the page re-attaches.
    const running = await this.activeImport(clientId, campaignId);
    // D: the latest apply of this campaign that did not start in time / was interrupted — shown loudly + self-heal kick.
    const applyIssue = await this.latestApplyIssue(clientId, campaignId);

    return {
      campaign: { id: c.id, code: c.code, name: c.name },
      totals: t,
      clubs: [...byClub.values()],
      unpayableNote: unpayableText(t.unpayable.cards, t.unpayable.amountPaise),
      unpayable: unpayableRows.map((r) => ({ ...r, amountPaise: num(r.amountPaise), wasFailed: r.payout === 'FAILED' })),
      unpayableTruncated: t.unpayable.cards > unpayableRows.length,
      /** Q9: approved but no amount — cannot be paid (never in a payment file). */
      noAmountNote: t.noAmount.cards ? `Approved but no amount — cannot be paid: ${plural(t.noAmount.cards, 'card')}.` : '',
      noAmount: noAmountRows,
      noAmountTruncated: t.noAmount.cards > noAmountRows.length,
      failed: failedRows.map((r) => ({
        cardId: r.cardId,
        cardNumber: r.cardNumber,
        ref: r.ref,
        outletCode: r.outletCode,
        outletName: r.outletName,
        amountPaise: num(r.amountPaise),
        reason: r.reason,
        lastExportCode: r.seq != null ? exportCodeOf(c.code, num(r.seq)) : null,
        hasUpi: r.hasUpi,
        updatedAt: r.updatedAt,
      })),
      failedTruncated: t.failed.cards > failedRows.length,
      exports: exportsRows.map((e) => ({
        id: e.id,
        code: exportCodeOf(c.code, num(e.seq)),
        status: e.status as 'OPEN' | 'RECONCILED',
        cardCount: num(e.cardCount),
        totalPaise: num(e.totalPaise),
        open: num(e.open),
        openPaise: num(e.openPaise),
        paid: num(e.paid),
        failed: num(e.failed),
        createdAt: e.createdAt,
        createdBy: creators.get(e.createdById) ?? 'Unknown person',
      })),
      paidAfterCredited: lateRows.map((r) => ({ ...r, amountPaise: num(r.amountPaise) })),
      tds194R,
      activeImport: running ? { ...running, createdAt: running.createdAt.toISOString() } : null,
      applyIssue,
    };
  }

  // ── POST create export ──────────────────────────────────────────────────────────────────────────────────────────

  async createExport(user: JwtPayload, campaignId: string, dto: ScratchCreatePayoutExportDto) {
    const clientId = this.clientOf(user);
    const maxRows = Math.min(dto.maxRows ?? PAYOUT_EXPORT_MAX_ROWS, PAYOUT_EXPORT_MAX_ROWS);
    const now = new Date();
    const out = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, campaignId);
      const c = await this.campaign(tx, clientId, campaignId);
      let clubName: string | null = null;
      if (dto.clubId) {
        const club = await tx.scratchClub.findFirst({ where: { id: dto.clubId, clientId, campaignId }, select: { name: true } });
        if (!club) throw new NotFoundException('Club not found in this campaign');
        clubName = club.name;
      }
      const clubSql = dto.clubId ? Prisma.sql`AND c."clubId" = ${dto.clubId}` : Prisma.empty;
      const unpayable = await this.unpayableCount(tx, clientId, campaignId, clubSql);

      const last = await tx.scratchPayoutExport.aggregate({ where: { campaignId, clientId }, _max: { seq: true } });
      const seq = (last._max.seq ?? 0) + 1;
      const code = exportCodeOf(c.code, seq);
      const exp = await tx.scratchPayoutExport.create({
        data: { clientId, campaignId, seq, cardCount: 0, totalPaise: 0n, createdById: user.sub, fileName: payoutFileName(code), fileSha256: '', status: 'OPEN' },
        select: { id: true },
      });

      // §5.2a conditional claim: APPROVED + payout NONE/FAILED + outlet has UPI. SKIP LOCKED pick + re-checked WHERE.
      const claimed = await tx.$queryRaw<{ id: string; amountPaise: bigint; upi: string; was: string }[]>`
        WITH pick AS (
          SELECT c.id, o."upiId" AS upi, c."payoutStatus"::text AS was
          FROM scratch_cards c
          JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
          JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
          WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED'
            AND c."approvalStatus" = 'APPROVED' AND c."payoutStatus" IN ('NONE', 'FAILED')
            AND c."amountPaise" IS NOT NULL AND o."upiId" IS NOT NULL
            ${clubSql}
          ORDER BY c."drawnAt" ASC NULLS LAST, c."redemptionId", c.slot, c.id
          LIMIT ${maxRows}
          FOR UPDATE OF c SKIP LOCKED
        )
        UPDATE scratch_cards AS c
        SET "payoutStatus" = 'EXPORTED', "currentExportId" = ${exp.id}, "payoutFailureReason" = NULL,
            "payoutUpdatedById" = ${user.sub}, "updatedAt" = ${now}
        FROM pick
        WHERE c.id = pick.id AND c."clientId" = ${clientId} AND c."payoutStatus" IN ('NONE', 'FAILED') AND c."approvalStatus" = 'APPROVED'
        RETURNING c.id, c."amountPaise", pick.upi, pick.was`;
      if (!claimed.length) {
        const why = unpayable.cards
          ? ` ${unpayableText(unpayable.cards, unpayable.paise)}`
          : ' Cards become payable once head office approves them and the outlet has given a UPI ID.';
        throw new UnprocessableEntityException(`No card is ready to pay${clubName ? ` in ${clubName}` : ''} — no payment file was created.${why}`);
      }
      for (let i = 0; i < claimed.length; i += UPDATE_CHUNK) {
        // Partial unique (cardId) WHERE outcome IS NULL is the backstop: a second open membership aborts the export.
        await tx.scratchPayoutExportCard.createMany({
          data: claimed.slice(i, i + UPDATE_CHUNK).map((k) => ({ clientId, exportId: exp.id, cardId: k.id, amountPaise: big(k.amountPaise), upiSnapshot: k.upi })),
        });
      }
      const totalPaise = claimed.reduce((s, k) => s + big(k.amountPaise), 0n);
      const file = await this.buildExportFile(tx, clientId, exp.id, code);
      await tx.scratchPayoutExport.update({ where: { id: exp.id }, data: { cardCount: claimed.length, totalPaise, fileSha256: file.sha256 } });
      const reExported = claimed.filter((k) => k.was === 'FAILED').length;
      const remaining = await this.eligibleCount(tx, clientId, campaignId, clubSql);
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'EXPORT',
          entityType: 'ScratchPayoutExport',
          entityId: exp.id,
          newValues: { code, cards: claimed.length, totalPaise: totalPaise.toString(), reExported, fileSha256: file.sha256 },
          metadata: { clientId, campaignId, clubId: dto.clubId ?? null, maxRows, unpayableCards: unpayable.cards, remainingEligible: remaining } as Prisma.InputJsonValue,
        },
      });
      return { id: exp.id, code, cards: claimed.length, totalPaise, reExported, unpayable, remaining };
    }, EXPORT_TX_OPTS);

    const lines = [
      `${out.code} created: ${plural(out.cards, 'card')} (${formatINR(out.totalPaise)})${out.reExported ? `, of which ${out.reExported} failed earlier and are being paid again` : ''}. Download the file and send it to the bank.`,
    ];
    if (out.remaining > 0) lines.push(`${plural(out.remaining, 'more card')} ready to pay did not fit in this file — create another file for them.`);
    return {
      export: { id: out.id, code: out.code, cardCount: out.cards, totalPaise: num(out.totalPaise), reExported: out.reExported, fileName: payoutFileName(out.code) },
      unpayable: { cards: out.unpayable.cards, amountPaise: num(out.unpayable.paise), note: unpayableText(out.unpayable.cards, out.unpayable.paise) },
      remainingEligible: out.remaining,
      message: lines.join(' '),
    };
  }

  private async unpayableCount(db: Db, clientId: string, campaignId: string, clubSql: Prisma.Sql): Promise<{ cards: number; paise: bigint }> {
    const [r] = await db.$queryRaw<{ cards: number; paise: bigint | null }[]>`
      SELECT COUNT(*)::int AS cards, SUM(c."amountPaise") AS paise
      FROM scratch_cards c
      JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED' AND c."approvalStatus" = 'APPROVED'
        AND c."payoutStatus" IN ('NONE', 'FAILED') AND c."amountPaise" IS NOT NULL AND o."upiId" IS NULL ${clubSql}`;
    return { cards: num(r?.cards), paise: big(r?.paise) };
  }

  private async eligibleCount(db: Db, clientId: string, campaignId: string, clubSql: Prisma.Sql): Promise<number> {
    const [r] = await db.$queryRaw<{ cards: number }[]>`
      SELECT COUNT(*)::int AS cards
      FROM scratch_cards c
      JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED' AND c."approvalStatus" = 'APPROVED'
        AND c."payoutStatus" IN ('NONE', 'FAILED') AND c."amountPaise" IS NOT NULL AND o."upiId" IS NOT NULL ${clubSql}`;
    return num(r?.cards);
  }

  /** The payment file, regenerated from the export's membership rows (amount + UPI snapshots). */
  private async buildExportFile(db: Db, clientId: string, exportId: string, code: string): Promise<{ buffer: Buffer; sha256: string }> {
    const lines = await db.scratchPayoutExportCard.findMany({
      where: { exportId, clientId },
      select: {
        amountPaise: true,
        upiSnapshot: true,
        card: {
          select: {
            cardNumber: true,
            slot: true,
            club: { select: { name: true } },
            redemption: { select: { ref: true, outlet: { select: { outletCode: true, name: true } } } },
          },
        },
      },
    });
    lines.sort((a, b) => (a.card.redemption?.ref ?? '').localeCompare(b.card.redemption?.ref ?? '') || (a.card.slot ?? 0) - (b.card.slot ?? 0));
    const rows = buildPayoutExportRows(
      lines.map((l) => ({
        exportCode: code,
        cardNumber: l.card.cardNumber,
        ref: l.card.redemption?.ref ?? '',
        outletCode: l.card.redemption?.outlet.outletCode ?? '',
        outletName: l.card.redemption?.outlet.name ?? null,
        upi: l.upiSnapshot,
        amountPaise: l.amountPaise,
        club: l.card.club.name,
      })),
    );
    const buffer = buildXlsx([
      { name: 'Payments', rows },
      { name: 'How to fill', rows: PAYOUT_EXPORT_HELP.map((line) => ({ 'How to use this file': line })) },
    ]);
    return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
  }

  // ── GET export xlsx (re-download — no state change) ─────────────────────────────────────────────────────────────

  async exportXlsx(user: JwtPayload, exportId: string): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
    const clientId = this.clientOf(user);
    const exp = await this.prisma.scratchPayoutExport.findFirst({
      where: { id: exportId, clientId },
      select: { id: true, seq: true, campaignId: true, campaign: { select: { code: true } } },
    });
    if (!exp) throw new NotFoundException('Payment file not found');
    const code = exportCodeOf(exp.campaign.code, exp.seq);
    const file = await this.buildExportFile(this.prisma, clientId, exp.id, code);
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchPayoutExportDownload',
        entityId: exp.id,
        metadata: { clientId, campaignId: exp.campaignId, code, fileSha256: file.sha256 } as Prisma.InputJsonValue,
      },
    });
    return { buffer: file.buffer, filename: payoutFileName(code), contentType: XLSX_TYPE };
  }

  // ── import (UTR / status file) ──────────────────────────────────────────────────────────────────────────────────

  private fileOf(file: Express.Multer.File | undefined): ParsedPayoutFile {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the payment result Excel file (.xlsx) to upload.');
    const parsed = parsePayoutSheet(file.buffer);
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  private async cardsFor(db: Db, clientId: string, campaignId: string, campaignCode: string, keys: string[]): Promise<Map<string, PayoutCardInfo>> {
    const uniq = [...new Set(keys.filter(Boolean))];
    const out = new Map<string, PayoutCardInfo>();
    for (let i = 0; i < uniq.length; i += LOOKUP_CHUNK) {
      const rows = await db.scratchCard.findMany({
        where: { clientId, campaignId, cardNumber: { in: uniq.slice(i, i + LOOKUP_CHUNK) } },
        select: {
          id: true,
          cardNumber: true,
          redemptionId: true,
          payoutStatus: true,
          currentExportId: true,
          amountPaise: true,
          utr: true,
          payoutFailureReason: true,
          offPortalPaymentId: true,
          redemption: { select: { ref: true } },
          exportLines: {
            where: { clientId },
            select: {
              exportId: true,
              outcome: true,
              outcomeAt: true,
              importId: true,
              amountPaise: true,
              upiSnapshot: true,
              utr: true,
              export: { select: { seq: true, createdAt: true } },
            },
          },
        },
      });
      // Q8: the CREDITED message's actual SENT time per redemption (not the queue time).
      const redIds = [...new Set(rows.map((r) => r.redemptionId).filter((x): x is string => !!x))];
      const sentAt = new Map<string, Date>();
      if (redIds.length) {
        const sent = await db.scratchMessage.groupBy({
          by: ['redemptionId'],
          where: { clientId, redemptionId: { in: redIds }, kind: 'CREDITED', status: 'SENT', sentAt: { not: null } },
          _min: { sentAt: true },
        });
        for (const x of sent) if (x.redemptionId && x._min.sentAt) sentAt.set(x.redemptionId, x._min.sentAt);
      }
      // Audit 2026-12-03: every UTR the bank RETURNED for these cards, from their audit history (a later FAILED → PAID
      // correction overwrites the membership's UTR, so the membership alone can forget a returned UTR).
      const returnedUtrs = new Map<string, string[]>();
      const ids = rows.map((r) => r.id);
      if (ids.length) {
        const hist = await db.$queryRaw<{ id: string; utr: string | null }[]>`
          SELECT a."entityId" AS id, a."oldValues"->>'returnedUtr' AS utr FROM audit_logs a
          WHERE a."entityType" = 'ScratchCard' AND a."entityId" = ANY(${ids}::text[])
            AND a.metadata->>'source' = 'payout-import:bank-return' AND a.metadata->>'clientId' = ${clientId}
            AND a."oldValues"->>'returnedUtr' IS NOT NULL`;
        for (const h of hist) if (h.utr) returnedUtrs.set(h.id, [...(returnedUtrs.get(h.id) ?? []), h.utr]);
      }
      for (const r of rows) {
        const memberships: PayoutMembershipInfo[] = r.exportLines
          .map((m) => ({
            exportId: m.exportId,
            seq: m.export.seq,
            code: exportCodeOf(campaignCode, m.export.seq),
            outcome: m.outcome,
            outcomeAt: m.outcomeAt,
            importId: m.importId,
            amountPaise: m.amountPaise,
            upiSnapshot: m.upiSnapshot,
            utr: m.utr,
            exportCreatedAt: m.export.createdAt,
          }))
          .sort((a, b) => a.seq - b.seq);
        out.set(r.cardNumber.toUpperCase(), {
          id: r.id,
          cardNumber: r.cardNumber,
          redemptionId: r.redemptionId,
          ref: r.redemption?.ref ?? null,
          payoutStatus: r.payoutStatus,
          currentExportId: r.currentExportId,
          amountPaise: r.amountPaise,
          utr: r.utr,
          payoutFailureReason: r.payoutFailureReason,
          offPortalPaymentId: r.offPortalPaymentId,
          creditedSentAt: r.redemptionId ? (sentAt.get(r.redemptionId) ?? null) : null,
          memberships,
          returnedUtrs: returnedUtrs.get(r.id) ?? [],
        });
      }
    }
    return out;
  }

  /**
   * Per-row idempotency (owner 2026-12-02): the cards an earlier upload of THIS same file (= this import record) already
   * changed. Source = the per-card audit rows every applied row writes in its part transaction (exact: written with the
   * transition or not at all), so a card this file changed reads "already done" even if a later file moved it on.
   */
  private async appliedFromFile(db: Db, importId: string | null, cardIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!importId || !cardIds.length) return out;
    const uniq = [...new Set(cardIds)];
    for (let i = 0; i < uniq.length; i += LOOKUP_CHUNK) {
      const rows = await db.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT a."entityId" AS id FROM audit_logs a
        WHERE a."entityType" = 'ScratchCard' AND a."entityId" = ANY(${uniq.slice(i, i + LOOKUP_CHUNK)}::text[])
          AND a.metadata->>'importId' = ${importId} AND a.metadata->>'source' LIKE 'payout-import%'`;
      for (const r of rows) out.add(r.id);
    }
    return out;
  }

  /**
   * Q4 (owner 2026-12-03): for the UTRs of the file's PAID rows, the cards of THIS tenant (any campaign) they are already
   * recorded on as a LIVE payment — a PAID card's `utr`, or a membership whose outcome is PAID (`utr` on the membership,
   * index (clientId, utr)). Compared upper-case with spaces removed: every writer stores the normalised UTR (normaliseUtr),
   * so `c.utr` is compared directly (G, audit 2026-12-03) — the partial index scratch_cards_clientId_utr_paid_idx
   * (clientId, utr) WHERE payoutStatus = 'PAID' answers it without scanning the tenant's cards under the client lock.
   */
  private async utrInUse(db: Db, clientId: string, rows: ParsedPayoutFile['rows']): Promise<PayoutUtrInUse> {
    const keys = [...new Set(rows.filter((r) => parsePayoutStatus(r.statusRaw) === 'PAID').map((r) => normaliseUtr(r.utr)).filter(Boolean))];
    const out: PayoutUtrInUse = new Map();
    for (let i = 0; i < keys.length; i += LOOKUP_CHUNK) {
      const part = keys.slice(i, i + LOOKUP_CHUNK);
      const hits = await db.$queryRaw<{ cardId: string; cardNumber: string; utr: string }[]>`
        SELECT c.id AS "cardId", c."cardNumber", c.utr
        FROM scratch_cards c
        WHERE c."clientId" = ${clientId} AND c."payoutStatus" = 'PAID' AND c.utr = ANY(${part}::text[])
        UNION
        SELECT c.id AS "cardId", c."cardNumber", m.utr
        FROM scratch_payout_export_cards m
        JOIN scratch_cards c ON c.id = m."cardId" AND c."clientId" = ${clientId}
        WHERE m."clientId" = ${clientId} AND m.outcome = 'PAID' AND m.utr = ANY(${part}::text[])`;
      for (const h of hits) {
        const list = out.get(h.utr) ?? [];
        if (!list.some((x) => x.cardId === h.cardId)) list.push({ cardId: h.cardId, cardNumber: h.cardNumber });
        out.set(h.utr, list);
      }
    }
    return out;
  }

  private applyView(a: PayoutToApply) {
    return {
      rowNumber: a.rowNumber,
      action: a.action,
      cardNumber: a.cardNumber,
      ref: a.ref,
      exportCode: a.exportCode,
      amountPaise: num(a.amountPaise),
      utr: a.utr,
      paidDay: a.paidDay,
      reason: a.reason,
      paidAfterCredited: a.paidAfterCredited,
      notes: a.notes,
    };
  }

  /** paid = every card that becomes PAID (incl. FAILED → PAID corrections); corrected = the corrections alone. */
  private counts(apply: PayoutToApply[]) {
    const of = (...k: PayoutToApply['action'][]) => apply.filter((a) => k.includes(a.action));
    const sum = (xs: PayoutToApply[]) => num(xs.reduce((s, x) => s + x.amountPaise, 0n));
    const pay = of('PAY', 'CORRECT');
    const corr = of('CORRECT');
    const fail = of('FAIL');
    const ret = of('RETURN');
    return {
      paid: pay.length,
      failed: fail.length,
      returned: ret.length,
      corrected: corr.length,
      paidPaise: sum(pay),
      failedPaise: sum(fail),
      returnedPaise: sum(ret),
      correctedPaise: sum(corr),
    };
  }

  async importPreview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const parsed = this.fileOf(file);
    const prior = await this.prisma.scratchPayoutImport.findFirst({
      where: { clientId, campaignId, fileSha256: parsed.sha256 },
      select: { id: true, createdAt: true, applied: true, actorUserId: true },
    });
    const cards = await this.cardsFor(this.prisma, clientId, campaignId, c.code, parsed.rows.map((r) => r.cardKey));
    const ledger = await this.appliedFromFile(this.prisma, prior?.id ?? null, [...cards.values()].map((k) => k.id));
    const utrInUse = await this.utrInUse(this.prisma, clientId, parsed.rows);
    const todayKey = istDateKey(new Date());
    const cls = classifyPayoutRows(parsed.rows, cards, { campaignCode: c.code, todayKey, appliedFromThisFile: ledger, utrInUse });
    const tdsNotes = await this.hook.previewNotes(this.prisma, {
      clientId,
      campaign: { id: c.id, code: c.code },
      paid: cls.apply.filter((a) => a.action === 'PAY' || a.action === 'CORRECT').map((a) => ({ cardId: a.cardId, amountPaise: a.amountPaise })),
      returned: cls.apply.filter((a) => a.action === 'RETURN').map((a) => ({ cardId: a.cardId, amountPaise: a.amountPaise, offPortalPaymentId: a.offPortalPaymentId })),
    });
    const by = prior ? await this.names(clientId, [prior.actorUserId]) : new Map<string, string>();
    const parts = this.partition(cls.apply).length;
    const corrections = cls.apply.filter((a) => a.action === 'CORRECT');
    const returns = cls.apply.filter((a) => a.action === 'RETURN');
    return {
      campaign: { id: c.id, code: c.code, name: c.name },
      fileName: (file!.originalname || 'payout-result.xlsx').slice(0, 200),
      fileSha256: parsed.sha256,
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      maxRows: PAYOUT_IMPORT_MAX_ROWS,
      alreadyImported: prior
        ? {
            importId: prior.id,
            at: prior.createdAt,
            by: by.get(prior.actorUserId) ?? 'Unknown person',
            applied: prior.applied,
            text:
              `This file was uploaded before (first on ${formatDateIST(prior.createdAt)} by ${by.get(prior.actorUserId) ?? 'Unknown person'}; ${plural(prior.applied, 'card')} updated from it so far). ` +
              'Rows applied then show as “already done”; applying it again applies only the rows that were not applied yet.',
          }
        : null,
      counts: {
        ...this.counts(cls.apply),
        alreadyDone: cls.skipped.filter((s) => s.kind === 'ALREADY_DONE').length,
        refused: cls.skipped.filter((s) => s.kind === 'REFUSED').length,
        twoExports: cls.skipped.filter((s) => s.code === 'TWO_EXPORTS').length,
        noStatus: cls.noStatus.length,
        paidAfterCredited: cls.apply.filter((a) => a.paidAfterCredited).length,
      },
      /** How many parts (transactions of ≤ importPartSize cards) applying will take. */
      parts,
      partSize: this.importPartSize,
      toApply: cls.apply.slice(0, PREVIEW_APPLY_LIST_MAX).map((a) => this.applyView(a)),
      toApplyTruncated: cls.apply.length > PREVIEW_APPLY_LIST_MAX,
      /** FAILED → PAID corrections (each needs a human look) — first SKIPPED_LIST_MAX; the count is complete. */
      corrections: corrections.slice(0, SKIPPED_LIST_MAX).map((a) => this.applyView(a)),
      correctionsTruncated: corrections.length > SKIPPED_LIST_MAX,
      /** Bank returns (RETURNED, PAID → FAILED; owner 2026-12-03, Q3) — first SKIPPED_LIST_MAX; the count is complete. */
      returns: returns.slice(0, SKIPPED_LIST_MAX).map((a) => this.applyView(a)),
      returnsTruncated: returns.length > SKIPPED_LIST_MAX,
      /** Q5: "Paid on" per day / per FY (IST) + warnings (before the file's creation day, or in the future). */
      dates: payoutDatesSummary(cls.apply, todayKey),
      skipped: capRows(cls.skipped).shown,
      skippedTotal: cls.skipped.length,
      skippedTruncated: cls.skipped.length > SKIPPED_LIST_MAX,
      noStatus: cls.noStatus.slice(0, SKIPPED_LIST_MAX),
      noStatusTruncated: cls.noStatus.length > SKIPPED_LIST_MAX,
      tdsNotes,
    };
  }

  /** Whole redemptions per part, ≤ importPartSize cards (a redemption bigger than that is a part of its own). */
  private partition(apply: PayoutToApply[]): PayoutToApply[][] {
    const byRed = new Map<string, PayoutToApply[]>();
    for (const a of apply) byRed.set(a.redemptionId, [...(byRed.get(a.redemptionId) ?? []), a]);
    const parts: PayoutToApply[][] = [];
    let cur: PayoutToApply[] = [];
    for (const id of [...byRed.keys()].sort()) {
      const rows = byRed.get(id)!;
      if (cur.length && cur.length + rows.length > this.importPartSize) {
        parts.push(cur);
        cur = [];
      }
      cur.push(...rows);
    }
    if (cur.length) parts.push(cur);
    return parts;
  }

  /**
   * Apply a result file — IN THE BACKGROUND (owner 2026-12-03) through the Downloads (exports) pipeline: the confirm
   * stores the file + its import record (one per FILE), writes the apply TICKET (= this confirm's IMPORT audit row, which
   * also carries the live progress) and queues the export kind `scratch-payout-apply`; the worker run
   * ({@link runBackgroundApply}) applies the parts exactly as before and writes the result workbook. 202 here.
   *
   * One import per campaign at a time: confirms of a campaign are serialised (advisory lock) and refused with a plain
   * 409 while an apply of the campaign is queued / running (export request) or holds the import try-lock; the run takes
   * the same try-lock for its whole duration (a run that cannot get it is refused, nothing applied).
   */
  async importConfirm(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined, fileSha256: string) {
    const clientId = this.clientOf(user);
    const parsed = this.fileOf(file);
    if (parsed.sha256 !== fileSha256) {
      throw new ConflictException('This is not the file you previewed (it changed since). Preview it again before applying.');
    }
    if (!this.exports) throw new ServiceUnavailableException("Background apply isn't available on this server. Please contact Gifsy support.");
    const exportsSvc = this.exports;
    const fileName = (file!.originalname || 'payout-result.xlsx').slice(0, 200);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    return this.prisma.$transaction(async (cTx) => {
      await cTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('scratch_payout_import_confirm'), hashtext(${c.id}))`;
      const active = await this.activeImport(clientId, c.id);
      if (active) throw new ConflictException(active.interrupted ? PAYOUT_IMPORT_INTERRUPTED_MESSAGE : PAYOUT_IMPORT_RUNNING_MESSAGE);
      // An older in-request import (or a run whose queue row is gone) still holding the try-lock ⇒ also "running".
      const probe = await this.prisma.$transaction(
        (t) => t.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('scratch_payout_import'), hashtext(${c.id})) AS locked`,
      );
      if (!probe[0]?.locked) throw new ConflictException(PAYOUT_IMPORT_RUNNING_MESSAGE);

      const { importId, rerun } = await this.importRecord(user, clientId, c.id, parsed, fileName, file!.buffer);
      // The TICKET = this confirm's IMPORT audit row (committed BEFORE the queue, so the worker always finds it).
      const now = new Date();
      const ticket = await this.prisma.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'IMPORT',
          entityType: 'ScratchPayoutImport',
          entityId: importId,
          newValues: { state: 'QUEUED' satisfies PayoutApplyState, rowsInFile: parsed.rowsInFile } as Prisma.InputJsonValue,
          metadata: {
            clientId,
            campaignId: c.id,
            fileSha256: parsed.sha256,
            fileName,
            rowsInFile: parsed.rowsInFile,
            reUpload: rerun,
            background: PAYOUT_APPLY_TICKET_MARK,
            ticketExpiresAt: new Date(now.getTime() + PAYOUT_APPLY_TICKET_MINUTES * 60_000).toISOString(),
            exportRequestId: null,
          } as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      const params: ScratchPayoutApplyParams = { campaignId: c.id, importId, fileSha256: parsed.sha256, ticketId: ticket.id, campaignCode: c.code, fileName };
      let queued: { exportRequestId: string };
      try {
        queued = await exportsSvc.request(user, SCRATCH_PAYOUT_APPLY_KIND, params);
      } catch (e) {
        const why = e instanceof HttpException ? e.message : 'the background apply could not be queued';
        await this.setTicketState(ticket.id, { state: 'NOT_STARTED', error: why }).catch(() => undefined);
        throw e;
      }
      await this.prisma.$executeRaw`
        UPDATE audit_logs SET metadata = jsonb_set(metadata::jsonb, '{exportRequestId}', to_jsonb(${queued.exportRequestId}::text))
        WHERE id = ${ticket.id} AND (metadata->>'exportRequestId') IS NULL`;
      return { importId, exportRequestId: queued.exportRequestId, background: true as const, message: PAYOUT_APPLY_QUEUED_MESSAGE };
    }, CONFIRM_TX_OPTS);
  }

  /** One ScratchPayoutImport per FILE (unique (campaignId, fileSha256)); the file kept in OUR storage. */
  private async importRecord(user: JwtPayload, clientId: string, campaignId: string, parsed: ParsedPayoutFile, fileName: string, buffer: Buffer) {
    const imp = await this.prisma.scratchPayoutImport.findFirst({ where: { clientId, campaignId, fileSha256: parsed.sha256 }, select: { id: true, fileKey: true } });
    if (imp?.fileKey) return { importId: imp.id, rerun: true };
    // The result file is kept in OUR storage (vendor/bank links expire; the worker reads it from there).
    const fileKey = this.storage.generateKey(`scratch-payouts/${clientId}`, fileName);
    try {
      await this.storage.uploadFile(buffer, fileKey, XLSX_TYPE);
    } catch (e) {
      this.logger.error(`[scratch-payouts] result file could not be stored: ${String(e)}`);
      throw new UnprocessableEntityException('The file could not be stored — nothing was applied. Please try again.');
    }
    try {
      if (imp) {
        await this.prisma.scratchPayoutImport.update({ where: { id: imp.id }, data: { fileKey } });
        return { importId: imp.id, rerun: true };
      }
      const created = await this.prisma.scratchPayoutImport.create({
        data: { clientId, campaignId, fileName, fileKey, fileSha256: parsed.sha256, rows: parsed.rowsInFile, applied: 0, skipped: 0, totalPaise: 0n, actorUserId: user.sub },
        select: { id: true },
      });
      return { importId: created.id, rerun: false };
    } catch (e) {
      await this.storage.deleteFile(fileKey).catch(() => undefined);
      throw e;
    }
  }

  /**
   * The campaign's background apply that is still queued / running (any admin's). A (audit 2026-12-03): a QUEUED request
   * counts for as long as its apply TICKET can still start (PAYOUT_APPLY_TICKET_MINUTES after the confirm) — so a second
   * confirm can never overlap a still-startable one — or, released back to the queue part-way (ticket RUNNING), while it
   * was touched within that window. A RUNNING request counts while its heartbeat is fresh. A request whose ticket is
   * missing / ended (forged, refused, DONE …) never counts — it can never apply anything.
   * Re-check 2026-12-03 (1b): a ticket RUNNING (the run started) counts — as `interrupted` — whenever its request is not
   * beating (released to the queue, or RUNNING with a stale heartbeat: the engine reclaims those with no age limit) while
   * the run may still RESUME (within PAYOUT_APPLY_TICKET_MINUTES of its start — after that a resume is refused, see
   * bindTicket); a ticket QUEUED on a stale RUNNING request counts while it can still start.
   */
  async activeImport(
    clientId: string,
    campaignId: string,
  ): Promise<{ importId: string; exportRequestId: string; fileName: string; createdAt: Date; interrupted: boolean } | null> {
    const rows = await this.prisma.exportRequest.findMany({
      where: { clientId, kind: SCRATCH_PAYOUT_APPLY_KIND, status: { in: ['QUEUED', 'RUNNING'] }, params: { path: ['campaignId'], equals: campaignId } },
      select: { id: true, status: true, params: true, createdAt: true, updatedAt: true, heartbeatAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    if (!rows.length) return null;
    const pOf = (r: (typeof rows)[number]) => (r.params ?? {}) as Record<string, unknown>;
    const ids = rows.map((r) => pOf(r).ticketId).filter((x): x is string => typeof x === 'string');
    const tickets = ids.length
      ? await this.prisma.auditLog.findMany({ where: { id: { in: ids }, entityType: 'ScratchPayoutImport', action: 'IMPORT' }, select: { id: true, newValues: true, metadata: true } })
      : [];
    const byId = new Map(tickets.map((t) => [t.id, t]));
    const now = Date.now();
    const windowMs = PAYOUT_APPLY_TICKET_MINUTES * 60_000;
    let interrupted = false;
    const live = rows.find((r) => {
      if (r.status === 'RUNNING' && !!r.heartbeatAt && now - r.heartbeatAt.getTime() < EXPORT_STALE_HEARTBEAT_MINUTES * 60_000) return true;
      // Not beating (QUEUED, or RUNNING with a stale heartbeat = reclaimable): decided by its ticket.
      const t = byId.get(String(pOf(r).ticketId ?? ''));
      if (!t) return false;
      const m = (t.metadata ?? {}) as Record<string, unknown>;
      if (m.campaignId !== campaignId || m.clientId !== clientId) return false;
      const bound = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
      if (bound !== null && bound !== r.id) return false;
      const v = (t.newValues ?? {}) as TicketValues;
      const st = ticketState(v);
      if (st === 'RUNNING') {
        if (bound !== r.id || !(resumeUntil(v, m) > now)) return false;
        interrupted = true;
        return true;
      }
      if (st !== 'QUEUED') return false;
      const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : r.createdAt.getTime() + windowMs;
      return exp > now;
    });
    if (!live) return null;
    const p = pOf(live);
    const importId = typeof p.importId === 'string' ? p.importId : '';
    const imp = importId ? await this.prisma.scratchPayoutImport.findFirst({ where: { id: importId, clientId, campaignId }, select: { fileName: true } }) : null;
    return { importId, exportRequestId: live.id, fileName: imp?.fileName ?? (typeof p.fileName === 'string' ? p.fileName : ''), createdAt: live.createdAt, interrupted };
  }

  private async setTicketState(ticketId: string, values: Record<string, unknown>): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE audit_logs SET "newValues" = COALESCE("newValues"::jsonb, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb
      WHERE id = ${ticketId} AND "entityType" = 'ScratchPayoutImport'`;
  }

  private async ticketValues(ticketId: string): Promise<TicketValues> {
    const t = await this.prisma.auditLog.findUnique({ where: { id: ticketId }, select: { newValues: true } });
    return (t?.newValues ?? {}) as TicketValues;
  }

  /**
   * D: what is wrong with an apply that is not moving — "did not start" (still QUEUED past its ticket window: it will be
   * refused when it starts, nothing applied) or "interrupted" (ticket RUNNING but its worker stopped beating / its request
   * ended). Kicks the Downloads worker (the runner's public kick(), the same self-heal the Downloads list does) when a
   * request has waited too long or its heartbeat is stale. Never throws.
   */
  private async applyIssueOf(
    clientId: string,
    importId: string,
    v: TicketValues,
    m: Record<string, unknown>,
  ): Promise<{ kind: 'DID_NOT_START' | 'INTERRUPTED'; importId: string; restartable: boolean; text: string } | null> {
    try {
      const st = ticketState(v);
      if (st !== 'QUEUED' && st !== 'RUNNING') return null;
      const reqId = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
      const er = reqId
        ? await this.prisma.exportRequest.findFirst({ where: { id: reqId, clientId }, select: { status: true, createdAt: true, updatedAt: true, heartbeatAt: true } })
        : null;
      const now = Date.now();
      const waiting = (at: Date) => now - at.getTime() > EXPORT_SELF_HEAL_AFTER_MS;
      const beatStale = (at: Date | null) => !at || now - at.getTime() > EXPORT_STALE_HEARTBEAT_MINUTES * 60_000;
      if (st === 'QUEUED') {
        const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : NaN;
        if (!(exp > now)) return { kind: 'DID_NOT_START', importId, restartable: false, text: PAYOUT_APPLY_DID_NOT_START_MESSAGE };
        if (er && ((er.status === 'QUEUED' && waiting(er.createdAt)) || (er.status === 'RUNNING' && beatStale(er.heartbeatAt)))) await this.kickWorker();
        return null;
      }
      const queuedOrRunning = !!er && (er.status === 'QUEUED' || er.status === 'RUNNING');
      const stale = !queuedOrRunning || (er!.status === 'RUNNING' ? beatStale(er!.heartbeatAt) : waiting(er!.updatedAt));
      if (!stale) return null;
      // Re-check 2026-12-03 (1): past its resume window a reclaimed run is refused (STOPPED) — say so, never "it restarts".
      const pastWindow = !(resumeUntil(v, m) > now);
      const restartable = queuedOrRunning && !pastWindow;
      if (queuedOrRunning) await this.kickWorker(); // a reclaim past the window ends the ticket STOPPED (honest final state)
      const total = typeof v.partsTotal === 'number' ? v.partsTotal : null;
      const text = restartable
        ? PAYOUT_APPLY_INTERRUPTED_MESSAGE(numOf(v, 'partsDone'), total, numOf(v, 'applied'))
        : `The background apply was interrupted${total != null ? ` after ${numOf(v, 'partsDone').toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} parts` : ''} ` +
          `(${numOf(v, 'applied').toLocaleString('en-IN')} cards applied — they stay applied) and ` +
          `${pastWindow ? 'can no longer resume (more than 60 minutes since it started)' : 'could not be restarted'}. ` +
          'Upload the same file again to apply the rest — rows already applied show as “already done”.';
      return { kind: 'INTERRUPTED', importId, restartable, text };
    } catch (e) {
      this.logger.warn(`[scratch-payouts] apply-issue check failed: ${String(e)}`);
      return null;
    }
  }

  /** D: the campaign's LATEST background apply, when it did not start in time or was interrupted (last 7 days). */
  private async latestApplyIssue(clientId: string, campaignId: string) {
    const [t] = await this.prisma.$queryRaw<{ entityId: string; newValues: unknown; metadata: unknown }[]>`
      SELECT a."entityId", a."newValues", a.metadata FROM audit_logs a
      WHERE a."entityType" = 'ScratchPayoutImport' AND a.action = 'IMPORT'
        AND a."entityId" IN (SELECT i.id FROM scratch_payout_imports i WHERE i."clientId" = ${clientId} AND i."campaignId" = ${campaignId})
        AND a.metadata->>'background' = ${PAYOUT_APPLY_TICKET_MARK} AND a.metadata->>'clientId' = ${clientId}
        AND a."createdAt" > ${new Date(Date.now() - 7 * 86_400_000)}
      ORDER BY a."createdAt" DESC
      LIMIT 1`;
    if (!t) return null;
    const issue = await this.applyIssueOf(clientId, t.entityId, (t.newValues ?? {}) as TicketValues, (t.metadata ?? {}) as Record<string, unknown>);
    if (!issue) return null;
    const imp = await this.prisma.scratchPayoutImport.findFirst({ where: { id: t.entityId, clientId, campaignId }, select: { fileName: true } });
    return { ...issue, fileName: imp?.fileName ?? '' };
  }

  /** D: start the Downloads worker (the runner's public kick) — at most once a minute per instance; never throws. */
  private async kickWorker(): Promise<void> {
    const now = Date.now();
    if (now - lastApplyKickAt < EXPORT_SELF_HEAL_MIN_INTERVAL_MS) return;
    lastApplyKickAt = now;
    try {
      const runner = this.moduleRef?.get(ExportsRunnerService, { strict: false });
      if (runner?.isConfigured()) {
        this.logger.warn('[scratch-payouts] a background apply is waiting too long / stopped beating; starting the Downloads worker');
        await runner.kick();
      }
    } catch (e) {
      this.logger.warn(`[scratch-payouts] worker kick failed: ${String(e)}`);
    }
  }

  /**
   * The worker run of `scratch-payout-apply` (also EXPORTS_RUNNER=inline locally). Re-checks the module flag, the
   * assumed GIFSY_ADMIN and the tenant; takes the campaign's import try-lock for the WHOLE run; checks + binds the
   * ticket (this user + campaign + file, single-use: bound to THIS export request, which may be retried); reads the
   * stored file; applies the parts exactly as the in-request confirm did; between parts stops cleanly (STOPPED) when its
   * export request lost the claim, the worker is shutting down (F) or the job's time budget is nearly used (E).
   * Deliberate refusals throw ExportRefusedException (shown as written on Downloads + the progress panel).
   *
   * Audit 2026-12-03:
   *  A — the FIRST start (ticket QUEUED) must be within the ticket window, else refused (ticket NOT_STARTED, nothing
   *      applied); a NOT_STARTED / DONE / STOPPED / RUNNING ticket is never bound to a NEW request.
   *  B — a retry of a request whose ticket is DONE / STOPPED never re-applies: the workbook is rebuilt from what this
   *      ticket applied (per-card audit rows carry the ticket id) + the stored not-applied list; a ticket still RUNNING
   *      (crashed run) RESUMES, and the rows it applied before count as "applied by this confirm".
   *  C — an error after a saved part ends STOPPED (never NOT_STARTED); a takeover that finds the lock still held waits
   *      for the other run, then refuses with "another run is still applying" (never "nothing was applied").
   *  E — the lock transaction disables idle / statement timeouts; its commit error is ignored once the ticket is final.
   *  K — the requester must still be an ACTIVE GIFSY_ADMIN (read from the database) before anything is applied.
   */
  async runBackgroundApply(user: JwtPayload, clientId: string, params: ScratchPayoutApplyParams, requestId: string | undefined): Promise<PayoutApplyRunResult> {
    if (!requestId) throw new ExportRefusedException(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
    let tenant: string;
    try {
      tenant = this.clientOf(user);
    } catch {
      throw new ExportRefusedException(PAYOUTS_ROLE_MESSAGE);
    }
    if (tenant !== clientId) throw new ExportRefusedException(PAYOUTS_ROLE_MESSAGE);
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    if (!client || client.status === 'INACTIVE' || !scratchFlagsOf(client.features).scratchCards) throw new ExportRefusedException(SCRATCH_MODULE_OFF_MESSAGE);
    const c = await this.prisma.scratchCampaign.findFirst({ where: { id: params.campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new ExportRefusedException(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
    const own = await this.prisma.exportRequest.findFirst({ where: { id: requestId, clientId, kind: SCRATCH_PAYOUT_APPLY_KIND }, select: { claimToken: true } });
    if (!own) throw new ExportRefusedException(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
    installScratchApplyStopListener();
    const token = own.claimToken;
    const runStartedAt = Date.now();
    const deadline = runDeadline(runStartedAt, this.runBudgetMs);
    const stillMine = async () => {
      const r = await this.prisma.exportRequest.findUnique({ where: { id: requestId }, select: { status: true, claimToken: true } });
      return r?.status === 'RUNNING' && r.claimToken === token;
    };
    // Checked before EVERY part (re-check 2: the first too): null = carry on; else the plain reason the run stops.
    const shouldStop = async (): Promise<string | null> => {
      if (scratchApplyStopRequested(runStartedAt)) return 'the background worker is shutting down';
      if (deadline - Date.now() < this.runStopReserveMs) return 'the background job’s time limit was near';
      if (!(await stillMine().catch(() => false))) return 'it was taken over or stopped';
      return null;
    };

    const box: { out: PayoutApplyRunResult | null; ticketId: string | null } = { out: null, ticketId: null };
    try {
      await this.prisma.$transaction(async (lockTx) => {
        // E: this transaction only HOLDS the import try-lock for the whole run (no row locks, idle between statements) —
        // a server-side idle-in-transaction / statement timeout must never end it mid-run.
        await lockTx.$executeRawUnsafe('SET LOCAL idle_in_transaction_session_timeout = 0');
        await lockTx.$executeRawUnsafe('SET LOCAL statement_timeout = 0');
        if (!(await this.takeImportLock(lockTx, c.id))) await this.refuseLockHeld(user, clientId, params, requestId);
        const ticket = await this.bindTicket(user, clientId, params, requestId);
        box.ticketId = ticket.id;
        try {
          const imp = await this.prisma.scratchPayoutImport.findFirst({
            where: { id: params.importId, clientId, campaignId: c.id, fileSha256: params.fileSha256 },
            select: { id: true, fileKey: true, fileName: true },
          });
          if (!imp?.fileKey) throw new ExportRefusedException(PAYOUT_APPLY_FILE_MISSING_MESSAGE);
          const buf = await this.storage.downloadObject(imp.fileKey).catch(() => null);
          const parsed = buf ? parsePayoutSheet(buf) : null;
          if (!parsed || parsed.fileError || parsed.sha256 !== params.fileSha256) throw new ExportRefusedException(PAYOUT_APPLY_FILE_MISSING_MESSAGE);
          const fileName = ticket.fileName || imp.fileName;
          // B: a finished apply is never applied again — the retry rebuilds the same report.
          if (ticket.state === 'DONE' || ticket.state === 'STOPPED') {
            box.out = await this.rebuildRun(clientId, c, parsed, fileName, ticket, ticket.resumeRefused ? PAYOUT_APPLY_RESUME_REFUSED_MESSAGE : null);
            return;
          }
          // K: the requester must still be an active Gifsy admin (from the database, not the stored token).
          const who = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { status: true, role: true } });
          if (!who || who.status !== 'ACTIVE' || who.role !== 'GIFSY_ADMIN') throw new ExportRefusedException(PAYOUT_APPLY_REQUESTER_GONE_MESSAGE);
          if (ticket.state === 'QUEUED') await this.setTicketState(ticket.id, { state: 'RUNNING' satisfies PayoutApplyState, startedAt: new Date().toISOString() });
          box.out = await this.applyImport(user, clientId, c, parsed, fileName, {
            importId: imp.id,
            fileKey: imp.fileKey,
            rerun: ticket.reUpload,
            ticketId: ticket.id,
            resume: ticket.state === 'RUNNING' ? ticket.values : null,
            shouldStop,
          });
        } catch (e) {
          await this.endTicketOnError(ticket.id, e).catch(() => undefined);
          throw e;
        }
      }, IMPORT_LOCK_TX_OPTS);
    } catch (e) {
      // E: once the ticket is final the money work is committed (every part is its own transaction) — an error ending the
      // lock-holding transaction itself (commit / timeout; nothing was written in it) must not fail a finished apply.
      const st = box.out && box.ticketId ? ticketState(await this.ticketValues(box.ticketId).catch(() => ({}))) : null;
      if (!box.out || (st !== 'DONE' && st !== 'STOPPED')) throw e;
      this.logger.warn(`[scratch-payouts] import ${box.out.importId}: the lock transaction ended with an error after the apply finished (ignored): ${String(e)}`);
    }
    const out = box.out!;
    try {
      await this.hook.afterCommit(clientId);
    } catch (e) {
      this.logger.error(`[scratch-payouts] after-commit hook failed (import ${out.importId}): ${String(e)}`);
    }
    return out;
  }

  /** The campaign's import try-lock, polled for up to `lockWaitMs` (C: a takeover waits for the run it replaces to stop). */
  private async takeImportLock(lockTx: Tx, campaignId: string): Promise<boolean> {
    const until = Date.now() + this.lockWaitMs;
    for (;;) {
      const got = await lockTx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext('scratch_payout_import'), hashtext(${campaignId})) AS locked`;
      if (got[0]?.locked) return true;
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise((r) => setTimeout(r, Math.min(LOCK_POLL_MS, left)));
    }
  }

  /**
   * C: the import lock is still held by another run. A ticket that never started (QUEUED, bound to this request) is ended
   * NOT_STARTED — truly nothing from the file was applied; anything else (a takeover of a run that already applied parts)
   * is refused with "another run is still applying" and the ticket is left to the run that holds the lock.
   */
  private async refuseLockHeld(user: JwtPayload, clientId: string, p: ScratchPayoutApplyParams, requestId: string): Promise<never> {
    const t = await this.prisma.auditLog.findFirst({
      where: { id: p.ticketId, action: 'IMPORT', entityType: 'ScratchPayoutImport', entityId: p.importId, actorId: user.sub },
      select: { id: true, metadata: true, newValues: true, createdAt: true },
    });
    const m = (t?.metadata ?? {}) as Record<string, unknown>;
    const v = (t?.newValues ?? {}) as TicketValues;
    const mine = !!t && m.background === PAYOUT_APPLY_TICKET_MARK && m.clientId === clientId && m.campaignId === p.campaignId && m.fileSha256 === p.fileSha256;
    const bound = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
    if (mine && ticketState(v) === 'QUEUED' && (bound === null || bound === requestId)) {
      await this.setTicketState(t!.id, { state: 'NOT_STARTED' satisfies PayoutApplyState, error: PAYOUT_IMPORT_RUNNING_MESSAGE, finishedAt: new Date().toISOString() }).catch(() => undefined);
      throw new ExportRefusedException(PAYOUT_IMPORT_RUNNING_MESSAGE);
    }
    // Re-check 1a: a crashed run reclaimed while ANOTHER file's apply holds the lock — it may never resume afterwards.
    if (mine && ticketState(v) === 'RUNNING' && bound === requestId && (await this.resumeRefused(t!, v, m, clientId, p.campaignId))) {
      await this.endResumeRefused(t!.id);
      throw new ExportRefusedException(PAYOUT_APPLY_RESUME_REFUSED_MESSAGE);
    }
    throw new ExportRefusedException(PAYOUT_APPLY_OTHER_RUN_MESSAGE);
  }

  /**
   * Re-check 2026-12-03 (1a): a crashed RUNNING run must not be resumed when a NEWER apply ticket exists for the same
   * campaign (a newer file was confirmed — its outcome must never be overwritten by the older file's remaining parts) or
   * its start is older than the ticket window (PAYOUT_APPLY_TICKET_MINUTES).
   */
  private async resumeRefused(t: { id: string; createdAt: Date }, v: TicketValues, m: Record<string, unknown>, clientId: string, campaignId: string): Promise<boolean> {
    if (!(resumeUntil(v, m) > Date.now())) return true;
    const newer = await this.prisma.auditLog.findFirst({
      where: {
        action: 'IMPORT',
        entityType: 'ScratchPayoutImport',
        id: { not: t.id },
        createdAt: { gt: t.createdAt },
        AND: [
          { metadata: { path: ['background'], equals: PAYOUT_APPLY_TICKET_MARK } },
          { metadata: { path: ['clientId'], equals: clientId } },
          { metadata: { path: ['campaignId'], equals: campaignId } },
        ],
      },
      select: { id: true },
    });
    return !!newer;
  }

  /** 1a: the refused resume ends the ticket STOPPED (the parts already saved stay applied) with the plain reason. */
  private async endResumeRefused(ticketId: string): Promise<void> {
    await this.setTicketState(ticketId, { state: 'STOPPED' satisfies PayoutApplyState, error: PAYOUT_APPLY_RESUME_REFUSED_MESSAGE, finishedAt: new Date().toISOString() });
  }

  /**
   * C: a run that ended on an error — STOPPED when any part was saved (the parts stay applied; the reason never says
   * "nothing was applied"), NOT_STARTED when nothing was. Only a QUEUED / RUNNING ticket changes (a DONE / STOPPED one
   * being rebuilt keeps its result).
   */
  private async endTicketOnError(ticketId: string, e: unknown): Promise<void> {
    const v = await this.ticketValues(ticketId);
    const st = ticketState(v);
    if (st !== 'QUEUED' && st !== 'RUNNING') return;
    const msg = e instanceof HttpException ? e.message : '';
    const finishedAt = new Date().toISOString();
    const applied = numOf(v, 'applied');
    if (numOf(v, 'partsDone') > 0 || applied > 0) {
      const why = msg && !/nothing/i.test(msg) ? msg.replace(/[.\s]+$/, '') : 'it stopped on an error';
      await this.setTicketState(ticketId, {
        state: 'STOPPED' satisfies PayoutApplyState,
        finishedAt,
        error:
          `The background apply stopped part-way (${why}). ${plural(applied, 'card')} already applied stay applied — ` +
          'upload the same file again to apply the rest; rows already applied show as “already done”.',
      });
      return;
    }
    await this.setTicketState(ticketId, {
      state: 'NOT_STARTED' satisfies PayoutApplyState,
      finishedAt,
      error: msg || 'The background apply stopped on an error before applying anything — nothing was applied. Upload the file again.',
    });
  }

  /**
   * The ticket = the confirm's IMPORT audit row for THIS user + tenant + campaign + import + file, marked as a background
   * apply. Single-use: bound (conditional UPDATE, under the campaign's import lock) to ONE export request; only that
   * request (a retried attempt) may run it again.
   *  - A NEW request (ticket not bound to it): only a QUEUED ticket, and only within its start window.
   *  - The bound request: QUEUED ⇒ first start, again only within the window (A — the confirm binds the request, so the
   *    window must be checked here too); RUNNING ⇒ resume; DONE / STOPPED ⇒ rebuild (B); NOT_STARTED ⇒ refused.
   * Past the window the ticket is ended NOT_STARTED with PAYOUT_APPLY_TOO_LATE_MESSAGE (nothing applied).
   * Re-check 2026-12-03 (1a): RUNNING ⇒ resume ONLY while no newer ticket exists for the campaign and the run started
   * within the window; else the ticket ends STOPPED (PAYOUT_APPLY_RESUME_REFUSED_MESSAGE) and the report is rebuilt from
   * what this ticket applied — nothing more is applied (the engine reclaims a stale RUNNING request with no age limit).
   */
  private async bindTicket(user: JwtPayload, clientId: string, p: ScratchPayoutApplyParams, requestId: string) {
    const t = await this.prisma.auditLog.findFirst({
      where: { id: p.ticketId, action: 'IMPORT', entityType: 'ScratchPayoutImport', entityId: p.importId, actorId: user.sub },
      select: { id: true, metadata: true, newValues: true, createdAt: true },
    });
    const m = (t?.metadata ?? {}) as Record<string, unknown>;
    if (!t || m.background !== PAYOUT_APPLY_TICKET_MARK || m.clientId !== clientId || m.campaignId !== p.campaignId || m.fileSha256 !== p.fileSha256) {
      throw new ExportRefusedException(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
    }
    const v = (t.newValues ?? {}) as TicketValues;
    const state = ticketState(v);
    const out = { id: t.id, reUpload: m.reUpload === true, fileName: typeof m.fileName === 'string' ? m.fileName : '', state, values: v, resumeRefused: false };
    const bound = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
    if (bound !== null && bound !== requestId) throw new ExportRefusedException(PAYOUT_APPLY_TICKET_USED_MESSAGE);
    if (bound === null && state !== 'QUEUED') throw new ExportRefusedException(PAYOUT_APPLY_TICKET_USED_MESSAGE);
    if (state === 'QUEUED') {
      const expires = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : NaN;
      if (!(expires > Date.now())) {
        await this.setTicketState(t.id, { state: 'NOT_STARTED' satisfies PayoutApplyState, error: PAYOUT_APPLY_TOO_LATE_MESSAGE, finishedAt: new Date().toISOString() });
        throw new ExportRefusedException(PAYOUT_APPLY_TOO_LATE_MESSAGE);
      }
      if (bound === null) {
        const n = await this.prisma.$executeRaw`
          UPDATE audit_logs SET metadata = jsonb_set(metadata::jsonb, '{exportRequestId}', to_jsonb(${requestId}::text))
          WHERE id = ${t.id} AND ((metadata->>'exportRequestId') IS NULL OR (metadata->>'exportRequestId') = ${requestId})`;
        if (n !== 1) throw new ExportRefusedException(PAYOUT_APPLY_TICKET_USED_MESSAGE);
      }
      return out;
    }
    if (state === 'NOT_STARTED') throw new ExportRefusedException(typeof v.error === 'string' && v.error ? v.error : PAYOUT_APPLY_TICKET_USED_MESSAGE);
    if (state === 'RUNNING' && (await this.resumeRefused(t, v, m, clientId, p.campaignId))) {
      await this.endResumeRefused(t.id);
      this.logger.warn(`[scratch-payouts] import ${p.importId}: a crashed apply was reclaimed after a newer confirm / its window — not resumed, ended STOPPED`);
      return { ...out, state: 'STOPPED' as PayoutApplyState, values: { ...v, state: 'STOPPED', error: PAYOUT_APPLY_RESUME_REFUSED_MESSAGE }, resumeRefused: true };
    }
    return out;
  }

  /**
   * B: the cards THIS ticket (= one confirm) changed, rebuilt from their per-card audit rows (written in the part
   * transaction with the change, carrying the ticket id) — looked up by card id (indexed), never a scan.
   */
  private async appliedByTicket(ticketId: string, cardIds: string[]): Promise<PayoutToApply[]> {
    const out: PayoutToApply[] = [];
    const uniq = [...new Set(cardIds)];
    const s = (x: unknown) => (typeof x === 'string' ? x : null);
    for (let i = 0; i < uniq.length; i += LOOKUP_CHUNK) {
      const rows = await this.prisma.$queryRaw<{ cardId: string; oldValues: unknown; newValues: unknown; metadata: unknown }[]>`
        SELECT a."entityId" AS "cardId", a."oldValues", a."newValues", a.metadata FROM audit_logs a
        WHERE a."entityType" = 'ScratchCard' AND a."entityId" = ANY(${uniq.slice(i, i + LOOKUP_CHUNK)}::text[])
          AND a.metadata->>'ticketId' = ${ticketId} AND a.metadata->>'source' LIKE 'payout-import%'`;
      for (const r of rows) {
        const m = (r.metadata ?? {}) as Record<string, unknown>;
        const nv = (r.newValues ?? {}) as Record<string, unknown>;
        const ov = (r.oldValues ?? {}) as Record<string, unknown>;
        const source = s(m.source) ?? '';
        const action: PayoutToApply['action'] =
          source === 'payout-import:bank-return' ? 'RETURN' : source === 'payout-import:failed-to-paid-correction' ? 'CORRECT' : nv.payoutStatus === 'PAID' ? 'PAY' : 'FAIL';
        out.push({
          rowNumber: typeof m.rowNumber === 'number' ? m.rowNumber : 0,
          action,
          cardId: r.cardId,
          cardNumber: s(m.cardNumber) ?? '',
          redemptionId: '',
          ref: s(m.ref) ?? '',
          amountPaise: big(m.amountPaise),
          exportId: '',
          exportCode: s(m.exportCode) ?? '',
          upiSnapshot: '',
          utr: action === 'RETURN' ? s(ov.returnedUtr) : s(nv.utr),
          paidDay: s(nv.paidDay),
          reason: action === 'CORRECT' ? s(nv.correctionReason) : s(nv.reason),
          offPortalPaymentId: null,
          paidAfterCredited: m.paidAfterCredited === true,
          exportCreatedDay: s(m.exportCreatedDay),
          notes: Array.isArray(m.notes) ? m.notes.filter((x): x is string => typeof x === 'string') : [],
        });
      }
    }
    return out.sort((a, b) => a.rowNumber - b.rowNumber);
  }

  /**
   * Re-check 2026-12-03 (3/4): the parts THIS ticket saved, with their aggregates (CREDITED queued, 194R recorded /
   * voided / no row / notes, RECONCILED exports) — from the per-part audit rows each part writes IN ITS OWN transaction
   * (so they exist exactly when the part committed, even if the run crashed before writing its progress). `maxPart` =
   * the highest part number used so far (saved parts, and failed parts from the stored progress) — a resumed run numbers
   * its parts from maxPart + 1. A ticket from before these rows existed falls back to its stored progress.
   */
  private async savedParts(ticketId: string, importId: string, v: TicketValues): Promise<{ parts: PayoutImportPartResult[]; agg: ApplyAgg; maxPart: number }> {
    const rows = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'ScratchPayoutImport',
        entityId: importId,
        action: 'UPDATE',
        AND: [{ metadata: { path: ['ticketId'], equals: ticketId } }, { metadata: { path: ['source'], equals: PART_AUDIT_SOURCE } }],
      },
      select: { newValues: true },
    });
    const stored = Array.isArray(v.parts) ? (v.parts as PayoutImportPartResult[]) : [];
    const storedMax = stored.reduce((mx, p) => Math.max(mx, typeof p.part === 'number' ? p.part : 0), 0);
    if (!rows.length) {
      const parts = stored.filter((p) => p.ok);
      return { parts, agg: aggOf(v), maxPart: Math.max(storedMax, parts.length) };
    }
    const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const agg = emptyAgg();
    const reconciled = new Set<string>();
    const byPart = new Map<number, PayoutImportPartResult>();
    let notesTotal = 0;
    const list = rows
      .map((r) => (r.newValues ?? {}) as Record<string, unknown>)
      .filter((x) => typeof x.part === 'number')
      .sort((a, b) => n(a.part) - n(b.part));
    for (const x of list) {
      if (byPart.has(n(x.part))) continue; // one row per part (defensive)
      const tds = (x.tds && typeof x.tds === 'object' ? x.tds : {}) as Record<string, unknown>;
      agg.creditedQueued += n(x.credited);
      agg.tdsRecorded += n(tds.recorded);
      agg.tdsRecordedPaise = (BigInt(agg.tdsRecordedPaise) + (typeof tds.recordedPaise === 'string' && /^\d+$/.test(tds.recordedPaise) ? BigInt(tds.recordedPaise) : 0n)).toString();
      agg.tdsVoided += n(tds.voided);
      agg.tdsNoRow += n(tds.noRow);
      const notes = Array.isArray(tds.notes) ? tds.notes.filter((s): s is string => typeof s === 'string') : [];
      notesTotal += typeof tds.notesTotal === 'number' ? tds.notesTotal : notes.length;
      agg.tdsNotes.push(...notes.slice(0, Math.max(0, NOTES_LIST_MAX - agg.tdsNotes.length)));
      for (const code of Array.isArray(x.reconciled) ? x.reconciled : []) if (typeof code === 'string') reconciled.add(code);
      byPart.set(n(x.part), { part: n(x.part), redemptions: n(x.redemptions), rows: n(x.rows), applied: n(x.applied), ok: true, error: null, rowNumbers: [], problems: [] });
    }
    agg.tdsNotesTotal = notesTotal;
    agg.reconciled = [...reconciled].sort();
    const parts = [...byPart.values()];
    return { parts, agg, maxPart: Math.max(storedMax, ...parts.map((p) => p.part)) };
  }

  /**
   * B: the result of a request whose ticket is already DONE / STOPPED (a retry after the money work finished — e.g. the
   * workbook write was cut by a stop / crash) — NOTHING is applied: the applied rows come from this ticket's audit rows,
   * the summary from the ticket, the not-applied rows from the ticket's stored (bounded) list plus every other row of the
   * file that this ticket did not apply.
   */
  private async rebuildRun(
    clientId: string,
    c: CampaignRow,
    parsed: ParsedPayoutFile,
    fileName: string,
    ticket: { id: string; reUpload: boolean; state: PayoutApplyState; values: TicketValues },
    /** Re-check 1a: the plain reason a crashed run was not resumed (shown first in the rebuilt report). */
    reason: string | null = null,
  ): Promise<PayoutApplyRunResult> {
    const v = ticket.values;
    const importId = (await this.prisma.auditLog.findUnique({ where: { id: ticket.id }, select: { entityId: true } }))?.entityId ?? '';
    const cards = await this.cardsFor(this.prisma, clientId, c.id, c.code, [...new Set(parsed.rows.map((r) => r.cardKey).filter(Boolean))]);
    const cardIds = [...cards.values()].map((k) => k.id);
    const applied = await this.appliedByTicket(ticket.id, cardIds);
    const stored = Array.isArray(v.notAppliedRows) ? (v.notAppliedRows as PayoutNotAppliedRow[]) : null;
    const listed = new Set((stored ?? []).map((x) => x.rowNumber));
    const done = new Set(applied.map((a) => a.rowNumber));
    const stoppedText =
      'Not applied — the background apply stopped part-way before this row. Upload the same file again to apply it; rows already applied show as “already done”.';
    let rest: PayoutNotAppliedRow[] = [];
    if (!stored) {
      // Re-check 5: no stored list (the run ended without its final write) — every row this ticket did not apply is
      // labelled by what it is NOW (already done / refused with its reason / no status); only a row that would still
      // apply keeps "stopped part-way before this row".
      const ledger = await this.appliedFromFile(this.prisma, importId, cardIds);
      const utr = await this.utrInUse(this.prisma, clientId, parsed.rows);
      const cls = classifyPayoutRows(parsed.rows, cards, { campaignCode: c.code, todayKey: istDateKey(new Date()), appliedFromThisFile: ledger, utrInUse: utr });
      const seen = new Set<number>();
      for (const s of cls.skipped) {
        if (done.has(s.rowNumber) || seen.has(s.rowNumber)) continue;
        seen.add(s.rowNumber);
        rest.push(s);
      }
      for (const n of cls.noStatus) {
        if (done.has(n.rowNumber) || seen.has(n.rowNumber)) continue;
        seen.add(n.rowNumber);
        rest.push({ rowNumber: n.rowNumber, cardNumber: n.cardNumber, kind: 'NO_STATUS', reason: 'No status entered — the card was left as it is.' });
      }
      for (const r of parsed.rows) {
        if (done.has(r.rowNumber) || seen.has(r.rowNumber)) continue;
        seen.add(r.rowNumber);
        rest.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber, kind: 'NOT_LISTED', reason: stoppedText });
      }
    } else if (v.notAppliedTruncated === true) {
      rest = parsed.rows
        .filter((r) => !done.has(r.rowNumber) && !listed.has(r.rowNumber))
        .map((r) => ({
          rowNumber: r.rowNumber,
          cardNumber: r.cardNumber,
          kind: 'NOT_LISTED' as const,
          reason: `Not applied by this upload — the reason is kept only for the first ${NOT_APPLIED_STORE_MAX.toLocaleString('en-IN')} not-applied rows; preview the file again to see it.`,
        }));
    }
    const notApplied = [...(stored ?? []), ...rest].sort((a, b) => a.rowNumber - b.rowNumber);
    let body: PayoutApplyRunResult['body'];
    if (v.result && typeof v.result === 'object') {
      body = { ...(v.result as Omit<PayoutApplyRunResult['body'], 'skipped' | 'applied'>), skipped: [], applied: [] } as PayoutApplyRunResult['body'];
    } else {
      // Re-check 3: the aggregates + parts come from this ticket's per-part audit rows (committed with each part), so a
      // part saved just before a crash is counted even though the crash lost its progress write.
      const saved = await this.savedParts(ticket.id, importId, v);
      const agg = saved.agg;
      const parts = saved.parts;
      const late = applied.filter((a) => a.paidAfterCredited).map((a) => a.cardNumber);
      const skippedRows = notApplied.filter((x): x is PayoutSkippedRow => x.kind === 'REFUSED' || x.kind === 'ALREADY_DONE');
      // Rows NOT applied because the run stopped / a part failed (the rest are refused / already done / no status).
      const unapplied = notApplied.filter((x) => x.kind === 'NOT_LISTED' || (x.kind === 'REFUSED' && x.code === 'PART_FAILED')).length;
      body = this.resultBody(
        importId,
        ticket.reUpload,
        parsed.rowsInFile,
        {
          ...this.counts(applied),
          alreadyDone: skippedRows.filter((s) => s.kind === 'ALREADY_DONE').length,
          refused: skippedRows.filter((s) => s.kind === 'REFUSED' && s.code !== 'PART_FAILED').length,
          twoExports: skippedRows.filter((s) => s.code === 'TWO_EXPORTS').length,
          noStatus: notApplied.filter((x) => x.kind === 'NO_STATUS').length,
          notApplied: unapplied,
          creditedQueued: agg.creditedQueued,
          reconciled: agg.reconciled,
          paidAfterCredited: late.slice(0, PROGRESS_LIST_MAX),
          paidAfterCreditedTotal: late.length,
          tdsNotes: this.tdsLines(agg, 0, null),
          voidedOutsideFlagged: 0,
          voidedOutsideError: null,
          parts,
          partsFailed: parts.filter((p) => !p.ok).length,
          stopped: true,
          partsTotal: Math.max(typeof v.partsTotal === 'number' ? v.partsTotal : 0, saved.maxPart, parts.length),
        },
        [],
        [],
        unapplied,
      );
      if (reason) {
        body = { ...body, partsNote: body.partsNote ? `${reason} ${body.partsNote}` : reason, message: `${reason} ${body.message}` };
      }
      // The ticket keeps the rebuilt summary (Payments progress shows it; a later retry rebuilds the same report).
      const { skipped: _s, applied: _a, ...screen } = body;
      void _s;
      void _a;
      await this.setTicketState(ticket.id, {
        applied: applied.length,
        partsDone: parts.filter((x) => x.ok).length,
        parts: parts.map(capPart),
        agg: { ...agg, tdsNotes: agg.tdsNotes.slice(0, NOTES_LIST_MAX) },
        result: { ...screen, parts: screen.parts.map(capPart) },
      }).catch((e) => this.logger.warn(`[scratch-payouts] import ${importId}: rebuilt summary not kept: ${String(e)}`));
    }
    this.logger.warn(`[scratch-payouts] import ${importId}: retry of a finished apply (${ticket.state}) — report rebuilt, nothing applied again`);
    return {
      importId,
      fileName,
      campaign: { id: c.id, code: c.code, name: c.name },
      stopped: ticket.state === 'STOPPED',
      body,
      applied,
      notApplied,
      dates: payoutDatesSummary(applied, istDateKey(new Date())),
    };
  }

  /** The 194R lines of a result (recorded / voided / per-card notes / no row / voided outside). */
  private tdsLines(agg: ApplyAgg, voidedOutside: number, voidedOutsideError: string | null): string[] {
    const out: string[] = [];
    const recordedPaise = BigInt(agg.tdsRecordedPaise);
    if (agg.tdsRecorded) out.push(recordedResultText(agg.tdsRecorded, recordedPaise));
    if (agg.tdsVoided) out.push(voidedResultText(agg.tdsVoided));
    out.push(...agg.tdsNotes.slice(0, NOTES_LIST_MAX));
    const more = (agg.tdsNotesTotal ?? agg.tdsNotes.length) - Math.min(agg.tdsNotes.length, NOTES_LIST_MAX);
    if (more > 0) out.push(`… and ${more} more 194R lines.`);
    if (agg.tdsNoRow) out.push(noRowToVoidText(agg.tdsNoRow));
    if (voidedOutside) out.push(`${voidedOutsideText(voidedOutside)} — flagged now for a manual fix (these cards are still PAID; see the 194R list on this page).`);
    if (voidedOutsideError) out.push(voidedOutsideError);
    return out;
  }

  /**
   * GET …/payouts/imports/:importId/progress — the latest background apply of this file (any admin's).
   * C: once the run has classified the file (`partsTotal` set) the ticket's own state + counts + reason win over the
   * export request's error; DONE with a FAILED request = "all parts applied, the report file could not be written".
   * D: "did not start" / "interrupted" are surfaced (`issue`) and the worker is kicked. H: when the apply is seen
   * finished, this API instance's Off-portal presence cache is cleared for the tenant (the worker only clears its own).
   */
  async importProgress(user: JwtPayload, campaignId: string, importId: string) {
    const clientId = this.clientOf(user);
    const imp = await this.prisma.scratchPayoutImport.findFirst({ where: { id: importId, clientId, campaignId }, select: { id: true, fileName: true, rows: true } });
    if (!imp) throw new NotFoundException('Import not found');
    const t = await this.prisma.auditLog.findFirst({
      where: {
        action: 'IMPORT',
        entityType: 'ScratchPayoutImport',
        entityId: imp.id,
        AND: [{ metadata: { path: ['clientId'], equals: clientId } }, { metadata: { path: ['background'], equals: PAYOUT_APPLY_TICKET_MARK } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { newValues: true, metadata: true },
    });
    if (!t) throw new NotFoundException('This file has not been applied in the background yet.');
    const v = (t.newValues ?? {}) as TicketValues;
    const m = (t.metadata ?? {}) as Record<string, unknown>;
    const exportRequestId = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
    const er = exportRequestId
      ? await this.prisma.exportRequest.findFirst({ where: { id: exportRequestId, clientId }, select: { status: true, error: true } })
      : null;
    const state = ticketState(v);
    const status = (er?.status ?? null) as 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED' | null;
    const issue = await this.applyIssueOf(clientId, imp.id, v, m);
    const ended = state === 'DONE' || state === 'STOPPED' || state === 'NOT_STARTED';
    const finished = ended || status === 'FAILED' || status === 'READY' || status === 'EXPIRED' || issue?.kind === 'DID_NOT_START';
    const partsTotal = typeof v.partsTotal === 'number' ? v.partsTotal : null;
    const ticketError = typeof v.error === 'string' && v.error ? v.error : null;
    let error: string | null;
    if (state === 'DONE') error = status === 'FAILED' ? PAYOUT_APPLY_REPORT_FAILED_MESSAGE : null;
    else if (partsTotal != null) error = ticketError ?? issue?.text ?? null;
    else error = ticketError ?? issue?.text ?? (status === 'FAILED' ? (er?.error ?? null) : null);
    if (finished && (state === 'DONE' || state === 'STOPPED')) invalidateOffPortalPresence(clientId); // H
    return {
      importId: imp.id,
      exportRequestId,
      fileName: imp.fileName,
      status,
      state,
      finished,
      partsTotal,
      partsDone: numOf(v, 'partsDone'),
      partsFailed: numOf(v, 'partsFailed'),
      rowsInFile: typeof v.rowsInFile === 'number' ? v.rowsInFile : imp.rows,
      applied: numOf(v, 'applied'),
      error,
      /** D: 'DID_NOT_START' (queued past its start window) / 'INTERRUPTED' (worker stopped beating), else null. */
      issue: issue?.kind ?? null,
      result: state === 'DONE' || state === 'STOPPED' ? ((v.result as Record<string, unknown> | undefined) ?? null) : null,
    };
  }

  private async applyImport(
    user: JwtPayload,
    clientId: string,
    c: CampaignRow,
    parsed: ParsedPayoutFile,
    fileName: string,
    run: {
      importId: string;
      fileKey: string | null;
      rerun: boolean;
      ticketId: string;
      /** B: the ticket's values when RESUMING a run that crashed part-way (ticket RUNNING), else null. */
      resume?: TicketValues | null;
      /** Between parts: null = carry on, else the plain reason to stop (claim lost / shutting down / time budget). */
      shouldStop?: () => Promise<string | null>;
    },
  ): Promise<PayoutApplyRunResult> {
    const campaignId = c.id;
    const { importId, fileKey, rerun } = run;
    const resume = run.resume ?? null;

    // Full classification (no lock) — decides the parts and lists every row that is not applied. Each part
    // re-classifies its own rows under its locks, so a card that changed since is reported, never mis-applied.
    const keys = [...new Set(parsed.rows.map((r) => r.cardKey).filter(Boolean))];
    const cards0 = await this.cardsFor(this.prisma, clientId, campaignId, c.code, keys);
    const ledger0 = rerun || resume ? await this.appliedFromFile(this.prisma, importId, [...cards0.values()].map((k) => k.id)) : new Set<string>();
    const utr0 = await this.utrInUse(this.prisma, clientId, parsed.rows);
    const cls0 = classifyPayoutRows(parsed.rows, cards0, { campaignCode: c.code, todayKey: istDateKey(new Date()), appliedFromThisFile: ledger0, utrInUse: utr0 });
    const rowByNumber = new Map(parsed.rows.map((r) => [r.rowNumber, r]));
    const partRows = this.partition(cls0.apply);

    // B: resuming — the rows THIS confirm applied before the crash are "applied by this confirm", not "already done".
    const prior = resume ? await this.appliedByTicket(run.ticketId, [...cards0.values()].map((k) => k.id)) : [];
    const priorCards = new Set(prior.map((a) => a.cardNumber.toUpperCase()));
    const applied: PayoutToApply[] = [...prior];
    const skipped: PayoutSkippedRow[] = cls0.skipped.filter((s) => !(s.kind === 'ALREADY_DONE' && priorCards.has(s.cardNumber.toUpperCase())));
    const notApplied: PayoutSkippedRow[] = [];
    // A resumed run keeps the parts saved before the crash (failed ones are retried now — their rows are re-classified).
    // Re-check 3/4: the saved parts + their aggregates come from the per-part audit rows (committed with each part — a
    // part saved just before the crash counts even though its progress write was lost); new parts are numbered after the
    // highest part number used so far (never a repeated "part 3").
    const saved = resume ? await this.savedParts(run.ticketId, importId, resume) : null;
    const parts: PayoutImportPartResult[] = saved ? [...saved.parts] : [];
    const offset = saved ? saved.maxPart : 0;
    const partsTotal = offset + partRows.length;
    const agg: ApplyAgg = saved ? saved.agg : emptyAgg();
    const reconciled = new Set<string>(agg.reconciled);
    let stopped = false;
    // Live progress on the ticket row (best effort — a progress write never stops the apply).
    const progress = async () => {
      try {
        agg.reconciled = [...reconciled].sort();
        await this.setTicketState(run.ticketId, {
          state: 'RUNNING' satisfies PayoutApplyState,
          partsTotal,
          partsDone: parts.filter((x) => x.ok).length,
          partsFailed: parts.filter((x) => !x.ok).length,
          applied: applied.length,
          rowsInFile: parsed.rowsInFile,
          parts: parts.map(capPart),
          agg: { ...agg, tdsNotes: agg.tdsNotes.slice(0, NOTES_LIST_MAX) },
        });
      } catch (e) {
        this.logger.warn(`[scratch-payouts] import ${importId}: progress not recorded: ${String(e)}`);
      }
    };
    await progress();
    for (const [i, rows] of partRows.entries()) {
      // Before EVERY part (re-check 2: the first too): stop cleanly when the export request is no longer OURS (claim taken
      // over / stopped), the worker is shutting down (F) or the job's time budget is nearly used (E) — the rest is listed
      // as not applied; the same file uploaded again applies only what is left (per-row idempotency).
      const why = run.shouldStop ? await run.shouldStop().catch(() => 'the progress check failed') : null;
      if (why && i === 0 && !parts.length && !applied.length) {
        // Nothing from this confirm was ever applied: the apply did not start (ticket NOT_STARTED via endTicketOnError).
        this.logger.warn(`[scratch-payouts] import ${importId}: background apply not started (${why}) — nothing applied`);
        throw new ExportRefusedException(PAYOUT_APPLY_STOPPED_BEFORE_START_MESSAGE(why));
      }
      if (why) {
        stopped = true;
        for (const [j, rest] of partRows.slice(i).entries()) {
          for (const a of rest) {
            notApplied.push({
              rowNumber: a.rowNumber,
              cardNumber: a.cardNumber,
              ref: a.ref,
              status: rowByNumber.get(a.rowNumber)?.statusRaw ?? '',
              kind: 'REFUSED',
              code: 'PART_FAILED',
              part: offset + i + j + 1,
              problemCard: false,
              reason: PAYOUT_APPLY_STOPPED_REASON(offset + i + 1, why),
            });
          }
        }
        this.logger.warn(`[scratch-payouts] import ${importId}: background apply stopped before part ${offset + i + 1} of ${partsTotal} (${why})`);
        break;
      }
      const index = offset + i + 1;
      const label = `part ${index} of ${partsTotal}`;
      const redemptions = new Set(rows.map((a) => a.redemptionId)).size;
      try {
        const r = await this.prisma.$transaction(
          (tx) =>
            this.applyPart(tx, {
              user,
              clientId,
              campaignId,
              importId,
              ticketId: run.ticketId,
              part: { index, of: partsTotal },
              redemptions,
              file: { fileName, fileKey, fileSha256: parsed.sha256, rowsInFile: parsed.rowsInFile },
              rows: rows.map((a) => rowByNumber.get(a.rowNumber)!),
            }),
          PART_TX_OPTS,
        );
        applied.push(...r.apply);
        skipped.push(...r.skipped);
        for (const code of r.reconciled) reconciled.add(code);
        agg.creditedQueued += r.credited;
        agg.tdsRecorded += r.tds.recorded;
        agg.tdsRecordedPaise = (BigInt(agg.tdsRecordedPaise) + r.tds.recordedPaise).toString();
        agg.tdsVoided += r.tds.voided;
        agg.tdsNoRow += r.tds.noRow;
        agg.tdsNotesTotal = (agg.tdsNotesTotal ?? agg.tdsNotes.length) + r.tds.notes.length;
        agg.tdsNotes.push(...r.tds.notes.slice(0, Math.max(0, NOTES_LIST_MAX - agg.tdsNotes.length)));
        parts.push({ part: index, redemptions, rows: rows.length, applied: r.apply.length, ok: true, error: null, rowNumbers: [], problems: [] });
      } catch (e) {
        const why = e instanceof HttpException ? e.message : 'the database did not accept it';
        this.logger.error(`[scratch-payouts] import ${importId} ${label} failed: ${String((e as Error)?.message ?? e)}`);
        // Q6 (owner 2026-12-03): the WHOLE part still fails, but the error report names the problem card(s) + reason.
        const rowOfCard = new Map(rows.map((a) => [a.cardNumber.toUpperCase(), a.rowNumber]));
        const problemList: ScratchPartProblem[] = e instanceof ScratchPartProblemError ? e.problems : [];
        const problems = problemList.map((x) => ({ rowNumber: rowOfCard.get(x.cardNumber.toUpperCase()) ?? null, cardNumber: x.cardNumber, reason: x.reason }));
        const byCard = new Map(problems.map((x) => [x.cardNumber.toUpperCase(), x]));
        const named = problems.map((x) => `${x.cardNumber}${x.rowNumber != null ? ` (row ${x.rowNumber})` : ''}: ${x.reason.replace(/[.\s]+$/, '')}`).join('; ');
        for (const a of rows) {
          const mine = byCard.get(a.cardNumber.toUpperCase());
          notApplied.push({
            rowNumber: a.rowNumber,
            cardNumber: a.cardNumber,
            ref: a.ref,
            status: rowByNumber.get(a.rowNumber)?.statusRaw ?? '',
            kind: 'REFUSED',
            code: 'PART_FAILED',
            part: index,
            problemCard: !!mine,
            reason: mine
              ? `Not applied — THIS card stopped ${label}: ${mine.reason.replace(/[.\s]+$/, '')}. Fix it, then upload the same file again; rows already applied show as “already done”.`
              : problems.length
                ? `Not applied — ${label} of this file could not be saved because of ${named}. This row itself is fine: upload the same file again after the fix.`
                : `Not applied — ${label} of this file could not be saved (${why}). Upload the same file again to apply it; rows already applied show as “already done”.`,
          });
        }
        parts.push({
          part: index,
          redemptions,
          rows: rows.length,
          applied: 0,
          ok: false,
          error: why,
          rowNumbers: rows.map((a) => a.rowNumber).sort((x, y) => x - y),
          problems,
        });
      }
      await progress();
    }

    // B5b audit follow-up: a card of this file still PAID whose register row was voided outside scratch ⇒ one
    // VOIDED_OUTSIDE event per (card, register row) — written here (a confirm), never on a read path.
    let voidedOutside = 0;
    let voidedOutsideError: string | null = null;
    try {
      voidedOutside = await this.flagVoidedOutside(clientId, campaignId, importId, user.sub, [...cards0.values()].map((k) => k.id));
    } catch (e) {
      // Q10 (owner 2026-12-03): shown in the import result, never log-only.
      this.logger.error(`[scratch-payouts] import ${importId}: voided-outside flagging failed: ${String(e)}`);
      voidedOutsideError = voidedOutsideCheckFailedText(String((e as Error)?.message ?? e).slice(0, 300) || 'unknown error');
    }

    agg.reconciled = [...reconciled].sort();
    const partsFailed = parts.filter((p) => !p.ok).length;
    const k = this.counts(applied);
    const allSkipped = [...skipped, ...notApplied].sort((a, b) => a.rowNumber - b.rowNumber);
    const skippedRows: PayoutNotAppliedRow[] = [
      ...allSkipped,
      ...cls0.noStatus.map((n) => ({ rowNumber: n.rowNumber, cardNumber: n.cardNumber, kind: 'NO_STATUS' as const, reason: 'No status entered — the card was left as it is.' })),
    ].sort((a, b) => a.rowNumber - b.rowNumber);
    const late = applied.filter((a) => a.paidAfterCredited).map((a) => a.cardNumber);
    const summary = {
      ...k,
      alreadyDone: allSkipped.filter((s) => s.kind === 'ALREADY_DONE').length,
      refused: allSkipped.filter((s) => s.kind === 'REFUSED' && s.code !== 'PART_FAILED').length,
      twoExports: allSkipped.filter((s) => s.code === 'TWO_EXPORTS').length,
      noStatus: cls0.noStatus.length,
      notApplied: notApplied.length,
      creditedQueued: agg.creditedQueued,
      reconciled: agg.reconciled,
      // J: the list is capped (the count is complete; every card is in the result workbook).
      paidAfterCredited: late.slice(0, PROGRESS_LIST_MAX),
      paidAfterCreditedTotal: late.length,
      tdsNotes: this.tdsLines(agg, voidedOutside, voidedOutsideError),
      voidedOutsideFlagged: voidedOutside,
      voidedOutsideError,
      parts,
      partsFailed,
      stopped,
      partsTotal,
    };
    // J: the stored not-applied list is bounded (refused / part-failed first) — the counts are complete and every row is
    // in the result workbook; a rebuild (B) lists the rest of the file's rows from the file itself.
    const storedRows = capNotApplied(skippedRows);
    // The import record = the FILE: `applied` / `totalPaise` are cumulative over every upload of it (incremented by each
    // part); `skipped` / `skippedRows` = what THIS upload did not apply (the list bounded). Per-upload totals + per-part
    // outcomes are on its IMPORT audit row (one per confirm).
    await this.prisma.scratchPayoutImport.update({
      where: { id: importId },
      data: { skipped: skippedRows.length, skippedRows: storedRows as unknown as Prisma.InputJsonValue },
    });
    const body = this.resultBody(importId, rerun, parsed.rowsInFile, summary, skippedRows, applied.slice(0, PREVIEW_APPLY_LIST_MAX).map((a) => this.applyView(a)), notApplied.length);
    // This confirm's IMPORT audit row (the ticket) gets the final per-upload totals + per-part outcomes (lists capped —
    // every row is in the result workbook) + the bounded not-applied list a retry rebuilds the report from (B).
    const { skipped: _s, applied: _a, ...screen } = body;
    void _s;
    void _a;
    await this.setTicketState(run.ticketId, {
      state: (stopped ? 'STOPPED' : 'DONE') satisfies PayoutApplyState,
      partsTotal,
      partsDone: parts.filter((x) => x.ok).length,
      partsFailed,
      applied: applied.length,
      rowsInFile: parsed.rowsInFile,
      finishedAt: new Date().toISOString(),
      parts: parts.map(capPart),
      agg: { ...agg, tdsNotes: agg.tdsNotes.slice(0, NOTES_LIST_MAX) },
      notAppliedRows: storedRows,
      notAppliedTotal: skippedRows.length,
      notAppliedTruncated: storedRows.length < skippedRows.length,
      result: { ...screen, parts: screen.parts.map(capPart) },
    });
    return {
      importId,
      fileName,
      campaign: { id: c.id, code: c.code, name: c.name },
      stopped,
      body,
      applied,
      notApplied: skippedRows,
      dates: payoutDatesSummary(applied, istDateKey(new Date())),
    };
  }

  /** ONE part = one transaction: fresh classification under the locks, transitions, audit, 194R, RECONCILED, CREDITED. */
  private async applyPart(
    tx: Tx,
    p: {
      user: JwtPayload;
      clientId: string;
      campaignId: string;
      importId: string;
      /** The confirm's apply ticket — written on every per-card audit row (B: rebuild / resume by ticket). */
      ticketId?: string | null;
      part: { index: number; of: number };
      /** Redemptions in this part (for the per-part audit row). */
      redemptions?: number;
      file: ScratchPayoutHookContext['file'];
      rows: ParsedPayoutFile['rows'];
    },
  ) {
    const { user, clientId, campaignId, importId } = p;
    await this.lock(tx, campaignId);
    const c = await this.campaign(tx, clientId, campaignId);
    const now = new Date();
    const keys = [...new Set(p.rows.map((r) => r.cardKey))];
    // Redemptions first (sorted, FOR UPDATE): the CREDITED rule and concurrent approvals serialise on them.
    const redIds = new Set<string>();
    const rs = await tx.scratchCard.findMany({ where: { clientId, campaignId, cardNumber: { in: keys }, redemptionId: { not: null } }, select: { redemptionId: true } });
    for (const r of rs) if (r.redemptionId) redIds.add(r.redemptionId);
    const sortedReds = [...redIds].sort();
    if (sortedReds.length) {
      await tx.$queryRaw`
        SELECT id FROM scratch_redemptions
        WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND id = ANY(${sortedReds}::text[])
        ORDER BY id FOR UPDATE`;
    }
    const cards = await this.cardsFor(tx, clientId, campaignId, c.code, keys);
    const ledger = await this.appliedFromFile(tx, importId, [...cards.values()].map((k) => k.id));
    // Audit 2026-12-03: the tenant-wide UTR uniqueness check + the write are ATOMIC across campaigns — a per-client lock
    // held to this part's commit (lock order: campaign payouts lock → redemptions → UTR lock → register lock).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${utrLockKey(clientId)}))`;
    const utrInUse = await this.utrInUse(tx, clientId, p.rows);
    const cls = classifyPayoutRows(p.rows, cards, { campaignCode: c.code, todayKey: istDateKey(now), appliedFromThisFile: ledger, utrInUse });

    const pay = cls.apply.filter((a) => a.action === 'PAY');
    const corr = cls.apply.filter((a) => a.action === 'CORRECT');
    const fail = cls.apply.filter((a) => a.action === 'FAIL');
    const ret = cls.apply.filter((a) => a.action === 'RETURN');
    await this.applyPaid(tx, clientId, campaignId, user.sub, importId, now, pay);
    await this.applyCorrected(tx, clientId, campaignId, user.sub, importId, now, corr);
    await this.applyFailed(tx, clientId, campaignId, user.sub, importId, now, fail, 'FAIL');
    await this.applyFailed(tx, clientId, campaignId, user.sub, importId, now, ret, 'RETURN');

    for (let i = 0; i < cls.apply.length; i += UPDATE_CHUNK) {
      await tx.auditLog.createMany({
        data: cls.apply.slice(i, i + UPDATE_CHUNK).map((a) => {
          const card = cards.get(a.cardNumber.toUpperCase());
          const m = card?.memberships.find((x) => x.exportId === a.exportId);
          const oldValues =
            a.action === 'RETURN'
              ? { payoutStatus: 'PAID', utr: card?.utr ?? null, returnedUtr: a.utr }
              : a.action === 'CORRECT'
                ? {
                    payoutStatus: 'FAILED',
                    payoutFailureReason: a.previousFailureReason ?? null,
                    exportOutcome: 'FAILED',
                    exportOutcomeAt: m?.outcomeAt?.toISOString() ?? null,
                    exportOutcomeImportId: m?.importId ?? null,
                  }
                : { payoutStatus: 'EXPORTED' };
          const newValues =
            a.action === 'CORRECT'
              ? { payoutStatus: 'PAID', utr: a.utr, paidDay: a.paidDay, exportOutcome: 'PAID', correction: 'FAILED_TO_PAID', correctionReason: a.reason }
              : a.action === 'RETURN'
                ? { payoutStatus: 'FAILED', utr: null, reason: a.reason, bankReturn: true }
                : { payoutStatus: a.action === 'PAY' ? 'PAID' : 'FAILED', utr: a.utr, paidDay: a.paidDay, reason: a.reason };
          return {
            actorId: user.sub,
            action: 'UPDATE' as const,
            entityType: 'ScratchCard',
            entityId: a.cardId,
            oldValues,
            newValues,
            metadata: {
              clientId,
              campaignId,
              importId,
              part: p.part.index,
              exportCode: a.exportCode,
              cardNumber: a.cardNumber,
              ref: a.ref,
              amountPaise: a.amountPaise.toString(),
              rowNumber: a.rowNumber,
              // B: what a rebuilt / resumed report needs for this row (bounded).
              ticketId: p.ticketId ?? null,
              paidAfterCredited: a.paidAfterCredited,
              exportCreatedDay: a.exportCreatedDay ?? null,
              notes: a.notes.slice(0, 5).map((x) => x.slice(0, 300)),
              source:
                a.action === 'RETURN' ? 'payout-import:bank-return' : a.action === 'CORRECT' ? 'payout-import:failed-to-paid-correction' : 'payout-import',
            },
          };
        }),
      });
    }

    // B5b hook points — INSIDE this part's transaction (a throw rolls back this part only).
    const cur = await tx.scratchPayoutImport.findUniqueOrThrow({ where: { id: importId }, select: { offPortalUploadId: true } });
    const hookCtx: ScratchPayoutHookContext = {
      tx,
      clientId,
      campaign: { id: c.id, code: c.code },
      importId,
      file: p.file,
      actorUserId: user.sub,
      offPortalUploadId: cur.offPortalUploadId,
      part: p.part,
    };
    const tds = { recorded: 0, recordedPaise: 0n, voided: 0, noRow: 0, notes: [] as string[] };
    const paidAll = [...pay, ...corr];
    if (paidAll.length) {
      const r = await this.hook.onPaid(
        hookCtx,
        paidAll.map((a) => ({
          cardId: a.cardId,
          cardNumber: a.cardNumber,
          redemptionId: a.redemptionId,
          ref: a.ref,
          exportId: a.exportId,
          exportCode: a.exportCode,
          amountPaise: a.amountPaise,
          upi: a.upiSnapshot,
          utr: a.utr!,
          paidDay: a.paidDay!,
          rowNumber: a.rowNumber,
          correctionReason: a.action === 'CORRECT' ? a.reason : null,
        })),
      );
      if (r?.offPortalUploadId && r.offPortalUploadId !== cur.offPortalUploadId) {
        const n = await tx.scratchPayoutImport.updateMany({ where: { id: importId, offPortalUploadId: null }, data: { offPortalUploadId: r.offPortalUploadId } });
        if (n.count !== 1) throw new ConflictException('194R: this file already has a different Off-portal payments upload — nothing in this part was applied.');
      }
      if (r?.recorded) {
        tds.recorded += r.recorded.cards;
        tds.recordedPaise += r.recorded.paise;
      }
      if (r?.notes) tds.notes.push(...r.notes);
    }
    if (ret.length) {
      const r = await this.hook.onBankReturn(
        hookCtx,
        ret.map((a) => ({
          cardId: a.cardId,
          cardNumber: a.cardNumber,
          redemptionId: a.redemptionId,
          ref: a.ref,
          exportId: a.exportId,
          exportCode: a.exportCode,
          amountPaise: a.amountPaise,
          reason: a.reason!,
          rowNumber: a.rowNumber,
          offPortalPaymentId: a.offPortalPaymentId,
        })),
      );
      tds.voided += r?.voided ?? 0;
      tds.noRow += r?.noRow ?? 0;
      if (r?.notes) tds.notes.push(...r.notes);
    }

    // Export status: RECONCILED once none of its membership rows is still open.
    const touchedExports = [...new Set(cls.apply.map((a) => a.exportId))];
    let reconciled: string[] = [];
    if (touchedExports.length) {
      const rows = await tx.$queryRaw<{ seq: number }[]>`
        UPDATE scratch_payout_exports AS e SET status = 'RECONCILED', "updatedAt" = ${now}
        WHERE e."clientId" = ${clientId} AND e."campaignId" = ${campaignId} AND e.id = ANY(${touchedExports}::text[]) AND e.status = 'OPEN'
          AND NOT EXISTS (SELECT 1 FROM scratch_payout_export_cards m WHERE m."exportId" = e.id AND m.outcome IS NULL)
        RETURNING e.seq`;
      reconciled = rows.map((r) => exportCodeOf(c.code, num(r.seq)));
    }

    // CREDITED (M9 / OQ-17) — the redemptions are locked above; once per redemption across parts and uploads.
    const credited = await queueCreditedMessages(tx, {
      clientId,
      campaignId,
      settings: c.settings,
      redemptionIds: [...new Set(cls.apply.map((a) => a.redemptionId))],
      actorUserId: user.sub,
      now,
    });

    if (cls.apply.length) {
      const paidPaise = paidAll.reduce((s, a) => s + a.amountPaise, 0n);
      await tx.scratchPayoutImport.update({ where: { id: importId }, data: { applied: { increment: cls.apply.length }, totalPaise: { increment: paidPaise } } });
    }
    // Re-check 2026-12-03 (3/4): one audit row per saved part of a background apply, IN this part's transaction — it
    // exists exactly when the part committed, so a resumed / rebuilt run counts CREDITED + 194R + RECONCILED + its
    // part number even when a crash lost the progress write.
    if (p.ticketId) {
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'UPDATE',
          entityType: 'ScratchPayoutImport',
          entityId: importId,
          newValues: {
            part: p.part.index,
            of: p.part.of,
            rows: p.rows.length,
            redemptions: p.redemptions ?? 0,
            applied: cls.apply.length,
            credited: credited.length,
            reconciled,
            tds: {
              recorded: tds.recorded,
              recordedPaise: tds.recordedPaise.toString(),
              voided: tds.voided,
              noRow: tds.noRow,
              notes: tds.notes.slice(0, NOTES_LIST_MAX).map((x) => x.slice(0, 300)),
              notesTotal: tds.notes.length,
            },
          } as Prisma.InputJsonValue,
          metadata: { clientId, campaignId, importId, ticketId: p.ticketId, part: p.part.index, source: PART_AUDIT_SOURCE } as Prisma.InputJsonValue,
        },
      });
    }
    return { apply: cls.apply, skipped: [...cls.skipped], reconciled, credited: credited.length, tds };
  }

  /** B5b audit follow-up: VOIDED_OUTSIDE once per (card, register row) for PAID cards whose register row is voided. */
  private async flagVoidedOutside(clientId: string, campaignId: string, importId: string, actorUserId: string, cardIds: string[]): Promise<number> {
    if (!cardIds.length) return 0;
    let n = 0;
    for (let i = 0; i < cardIds.length; i += LOOKUP_CHUNK) {
      const part = cardIds.slice(i, i + LOOKUP_CHUNK);
      n += await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, campaignId);
        const rows = await tx.$queryRaw<{ id: string; pid: string; cardNumber: string; voidedAt: Date; voidReason: string | null }[]>`
          SELECT c.id, c."offPortalPaymentId" AS pid, c."cardNumber", p."voidedAt", p."voidReason"
          FROM scratch_cards c
          JOIN off_portal_payments p ON p.id = c."offPortalPaymentId" AND p."clientId" = ${clientId}
          WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.id = ANY(${part}::text[])
            AND c."payoutStatus" = 'PAID' AND p."voidedAt" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM scratch_tds_events e WHERE e."cardId" = c.id AND e."clientId" = ${clientId}
                            AND e.kind = 'VOIDED_OUTSIDE' AND e."offPortalPaymentId" = c."offPortalPaymentId")`;
        if (!rows.length) return 0;
        await tx.scratchTdsEvent.createMany({
          data: rows.map((r) => ({
            clientId,
            cardId: r.id,
            kind: 'VOIDED_OUTSIDE' as const,
            offPortalPaymentId: r.pid,
            importId,
            actorUserId,
            note: `194R row voided in Off-portal payments outside scratch on ${formatDateIST(r.voidedAt)} (${r.voidReason?.trim() || 'no reason given'}) — the card is still PAID; flagged for a manual fix.`.slice(0, 1000),
          })),
        });
        await tx.auditLog.create({
          data: {
            actorId: actorUserId,
            action: 'UPDATE',
            entityType: 'ScratchPayoutImport',
            entityId: importId,
            newValues: { tds: 'VOIDED_OUTSIDE', cards: rows.map((r) => r.cardNumber).slice(0, 500), count: rows.length },
            metadata: { clientId, campaignId, source: 'scratch-194r-voided-outside' } as Prisma.InputJsonValue,
          },
        });
        return rows.length;
      }, SMALL_TX_OPTS);
    }
    return n;
  }

  private resultBody(
    importId: string,
    reUpload: boolean,
    rowsInFile: number,
    s: {
      paid: number;
      failed: number;
      returned: number;
      corrected: number;
      paidPaise: number;
      failedPaise: number;
      returnedPaise: number;
      correctedPaise: number;
      alreadyDone: number;
      refused: number;
      twoExports: number;
      noStatus: number;
      notApplied: number;
      creditedQueued: number;
      reconciled: string[];
      paidAfterCredited: string[];
      /** J: every card paid after the credited message (`paidAfterCredited` is capped at 200). */
      paidAfterCreditedTotal?: number;
      /** B5b: the 194R lines (recorded / voided / M8 already voided / voided outside). */
      tdsNotes: string[];
      voidedOutsideFlagged: number;
      voidedOutsideError: string | null;
      parts: PayoutImportPartResult[];
      partsFailed: number;
      /** The background run stopped between parts (claim taken over / stopped) — the rest was not applied. */
      stopped?: boolean;
      partsTotal?: number;
    },
    skipped: PayoutNotAppliedRow[],
    applied: ReturnType<ScratchPayoutsService['applyView']>[],
    notAppliedRows: number,
  ) {
    const shown = capRows(skipped);
    const lines = [
      `${reUpload ? 'This file was uploaded before — rows applied then show as “already done”. ' : ''}Applied${reUpload ? ' now' : ''}: ` +
        `${plural(s.paid, 'card')} paid (${formatINR(s.paidPaise)}), ${plural(s.failed, 'card')} failed (${formatINR(s.failedPaise)})` +
        `${s.returned ? `, ${plural(s.returned, 'bank return')} (${formatINR(s.returnedPaise)})` : ''}` +
        `${s.corrected ? `; of the paid, ${plural(s.corrected, 'correction')} failed → paid (${formatINR(s.correctedPaise)})` : ''}.`,
    ];
    if (s.reconciled.length) lines.push(`Fully reconciled now: ${s.reconciled.join(', ')}.`);
    lines.push(...s.tdsNotes);
    if (s.creditedQueued) lines.push(`${plural(s.creditedQueued, 'outlet')} will get the "credited" WhatsApp within a few minutes — any failure shows under "Outlet messages not sent".`);
    const lateTotal = s.paidAfterCreditedTotal ?? s.paidAfterCredited.length;
    if (lateTotal) lines.push(`${plural(lateTotal, 'card')} paid after the outlet’s "credited" message — no second message is sent (listed on this page).`);
    const total = s.partsTotal ?? s.parts.length;
    const notes: string[] = [];
    if (s.stopped) notes.push(`The background apply stopped after ${plural(s.parts.length, 'part')} of ${total} — the rest was NOT applied.`);
    if (s.partsFailed) notes.push(`${plural(s.partsFailed, 'part')} of ${total} could not be saved.`);
    const partsNote = notes.length
      ? `${notes.join(' ')} ${plural(notAppliedRows, 'row')} were NOT applied (each listed with the reason in the result report on Downloads). ` +
        'Parts already applied stay applied. Upload the same file again to apply the rest — rows already applied show as “already done”.'
      : null;
    if (partsNote) lines.unshift(partsNote);
    return {
      importId,
      alreadyImported: reUpload,
      rowsInFile,
      ...s,
      partsNote,
      /** Not applied (refused / part not saved / already done / no status) — capped for the screen; the import record keeps all. */
      skipped: shown.shown,
      skippedTotal: shown.total,
      skippedTruncated: shown.truncated,
      applied,
      message: lines.join(' '),
    };
  }

  /** EXPORTED → PAID (conditional on the open membership); a row that does not match aborts its part. */
  private async applyPaid(tx: Tx, clientId: string, campaignId: string, actor: string, importId: string, now: Date, items: PayoutToApply[]) {
    for (let i = 0; i < items.length; i += UPDATE_CHUNK) {
      const part = items.slice(i, i + UPDATE_CHUNK);
      const values = Prisma.join(
        part.map((a) => Prisma.sql`(${a.cardId}::text, ${a.exportId}::text, ${a.utr}::text, ${istDayStartInstant(a.paidDay!).toISOString()}::text)`),
      );
      const cardsDone = await tx.$queryRaw<{ id: string }[]>`
        UPDATE scratch_cards AS c
        SET "payoutStatus" = 'PAID', utr = v.utr, "paidAt" = (v.paid::timestamptz AT TIME ZONE 'UTC'), "payoutFailureReason" = NULL,
            "payoutUpdatedById" = ${actor}, "updatedAt" = ${now}
        FROM (VALUES ${values}) AS v(id, eid, utr, paid)
        WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."campaignId" = ${campaignId}
          AND c."payoutStatus" = 'EXPORTED' AND c."currentExportId" = v.eid AND c."offPortalPaymentId" IS NULL
        RETURNING c.id`;
      const membersDone = await this.setOutcome(tx, clientId, importId, now, part, 'PAID', null);
      this.assertAll(part, cardsDone, membersDone);
    }
  }

  /**
   * FAILED → PAID correction (owner 2026-12-02): conditional on the card still FAILED + APPROVED, no 194R row, and NO open
   * membership in any export; the export it FAILED in gets outcome PAID (conditional on outcome FAILED).
   */
  private async applyCorrected(tx: Tx, clientId: string, campaignId: string, actor: string, importId: string, now: Date, items: PayoutToApply[]) {
    for (let i = 0; i < items.length; i += UPDATE_CHUNK) {
      const part = items.slice(i, i + UPDATE_CHUNK);
      const values = Prisma.join(
        part.map((a) => Prisma.sql`(${a.cardId}::text, ${a.exportId}::text, ${a.utr}::text, ${istDayStartInstant(a.paidDay!).toISOString()}::text)`),
      );
      const cardsDone = await tx.$queryRaw<{ id: string }[]>`
        UPDATE scratch_cards AS c
        SET "payoutStatus" = 'PAID', utr = v.utr, "paidAt" = (v.paid::timestamptz AT TIME ZONE 'UTC'), "payoutFailureReason" = NULL,
            "currentExportId" = v.eid, "payoutUpdatedById" = ${actor}, "updatedAt" = ${now}
        FROM (VALUES ${values}) AS v(id, eid, utr, paid)
        WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."campaignId" = ${campaignId}
          AND c."payoutStatus" = 'FAILED' AND c."approvalStatus" = 'APPROVED' AND c."offPortalPaymentId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM scratch_payout_export_cards m WHERE m."cardId" = c.id AND m.outcome IS NULL)
        RETURNING c.id`;
      const membersDone = await this.setOutcome(tx, clientId, importId, now, part, 'PAID', 'FAILED');
      this.assertAll(part, cardsDone, membersDone);
    }
  }

  /** EXPORTED → FAILED ('FAIL') or PAID → FAILED bank return ('RETURN'), conditional; all-or-nothing per part. */
  private async applyFailed(tx: Tx, clientId: string, campaignId: string, actor: string, importId: string, now: Date, items: PayoutToApply[], kind: 'FAIL' | 'RETURN') {
    for (let i = 0; i < items.length; i += UPDATE_CHUNK) {
      const part = items.slice(i, i + UPDATE_CHUNK);
      const values = Prisma.join(part.map((a) => Prisma.sql`(${a.cardId}::text, ${a.exportId}::text, ${a.reason}::text)`));
      const cardsDone =
        kind === 'FAIL'
          ? await tx.$queryRaw<{ id: string }[]>`
              UPDATE scratch_cards AS c
              SET "payoutStatus" = 'FAILED', "payoutFailureReason" = v.reason, "payoutUpdatedById" = ${actor}, "updatedAt" = ${now}
              FROM (VALUES ${values}) AS v(id, eid, reason)
              WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."campaignId" = ${campaignId}
                AND c."payoutStatus" = 'EXPORTED' AND c."currentExportId" = v.eid
              RETURNING c.id`
          : await tx.$queryRaw<{ id: string }[]>`
              UPDATE scratch_cards AS c
              SET "payoutStatus" = 'FAILED', "payoutFailureReason" = v.reason, utr = NULL, "paidAt" = NULL,
                  "payoutUpdatedById" = ${actor}, "updatedAt" = ${now}
              FROM (VALUES ${values}) AS v(id, eid, reason)
              WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c."payoutStatus" = 'PAID'
              RETURNING c.id`;
      const membersDone = await this.setOutcome(tx, clientId, importId, now, part, 'FAILED', kind === 'RETURN' ? 'PAID' : null);
      this.assertAll(part, cardsDone, membersDone);
    }
  }

  /**
   * The membership outcome + its UTR (Q4, owner 2026-12-03): PAID (and a FAILED → PAID correction) keeps the paid UTR;
   * a bank RETURN (PAID → FAILED) keeps the RETURNED UTR on that membership (the one already there, else the card's);
   * EXPORTED → FAILED leaves it empty. Returns the card ids whose membership changed.
   */
  private async setOutcome(
    tx: Tx,
    clientId: string,
    importId: string,
    now: Date,
    part: PayoutToApply[],
    outcome: 'PAID' | 'FAILED',
    prev: 'PAID' | 'FAILED' | null,
  ): Promise<{ id: string }[]> {
    const values = Prisma.join(part.map((a) => Prisma.sql`(${a.exportId}::text, ${a.cardId}::text, ${a.utr ? normaliseUtr(a.utr) : null}::text)`));
    const prevSql = prev ? Prisma.sql`m.outcome = ${prev}::"ScratchPayoutOutcome"` : Prisma.sql`m.outcome IS NULL`;
    const utrSql = outcome === 'PAID' ? Prisma.sql`v.utr` : prev === 'PAID' ? Prisma.sql`COALESCE(m.utr, v.utr)` : Prisma.sql`m.utr`;
    return tx.$queryRaw<{ id: string }[]>`
      UPDATE scratch_payout_export_cards AS m
      SET outcome = ${outcome}::"ScratchPayoutOutcome", "outcomeAt" = ${now}, "importId" = ${importId}, utr = ${utrSql}
      FROM (VALUES ${values}) AS v(eid, cid, utr)
      WHERE m."exportId" = v.eid AND m."cardId" = v.cid AND m."clientId" = ${clientId} AND ${prevSql}
      RETURNING m."cardId" AS id`;
  }

  /** Every card of the chunk changed (card row + membership) — else the part fails, naming the cards that didn't (Q6). */
  private assertAll(part: PayoutToApply[], cardsDone: { id: string }[], membersDone: { id: string }[]): void {
    const c = new Set(cardsDone.map((x) => x.id));
    const m = new Set(membersDone.map((x) => x.id));
    const missed = part.filter((a) => !c.has(a.cardId) || !m.has(a.cardId));
    if (!missed.length) return;
    throw new ScratchPartProblemError(
      `The payment state of ${plural(missed.length, 'card')} changed while this part was being applied — nothing in this part was applied. Preview the file again.`,
      missed.map((a) => ({ cardNumber: a.cardNumber, reason: 'its payment state changed since the preview (another file or a payment-file change) — preview the file again.' })),
    );
  }

  // ── UPI correction (M5, §5.2b) ──────────────────────────────────────────────────────────────────────────────────

  async outletLookup(user: JwtPayload, campaignId: string, code: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const key = code.trim().toUpperCase();
    if (!key) throw new BadRequestException('Enter the outlet ID.');
    // A rep-added outlet with no ID yet is found by its reference NOID-<id> (the 194R register) or its raw "New outlet
    // ref" (the outlet list) — audit 2026-12-08. Anything else is an Outlet ID, as before.
    const raw = code.trim();
    const noId = /^NOID-/i.test(raw) ? raw.slice(5).toLowerCase() : /^c[a-z0-9]{20,30}$/.test(raw) ? raw : null;
    const byRef = noId ? await this.prisma.scratchOutlet.findFirst({ where: { clientId, campaignId, id: noId, outletCode: '' }, select: { id: true } }) : null;
    const o = await this.prisma.scratchOutlet.findFirst({
      where: byRef ? { clientId, campaignId, id: byRef.id } : { clientId, campaignId, outletCodeKey: key },
      select: {
        id: true,
        outletCode: true,
        name: true,
        upiId: true,
        upiCaptureMethod: true,
        upiCapturedAt: true,
        upiCorrectedAt: true,
        upiCorrectionReason: true,
        upiPrevious: true,
        upiCorrectedById: true,
      },
    });
    if (!o) throw new NotFoundException(`No outlet with ID ${code.trim()} in this campaign.`);
    const blocking = await this.blockingExports(this.prisma, clientId, campaignId, o.id, c.code);
    const counts = await this.prisma.$queryRaw<{ payout: string; cards: number }[]>`
      SELECT c."payoutStatus"::text AS payout, COUNT(*)::int AS cards
      FROM scratch_cards c JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND r."outletId" = ${o.id}
      GROUP BY 1`;
    const by = await this.names(clientId, [o.upiCorrectedById]);
    return {
      outlet: {
        id: o.id,
        outletCode: o.outletCode,
        name: o.name,
        upiId: o.upiId,
        upiCaptureMethod: o.upiCaptureMethod,
        upiCapturedAt: o.upiCapturedAt,
        lastCorrection: o.upiCorrectedAt
          ? { at: o.upiCorrectedAt, reason: o.upiCorrectionReason, previous: o.upiPrevious, by: o.upiCorrectedById ? (by.get(o.upiCorrectedById) ?? 'Unknown person') : null }
          : null,
      },
      cards: Object.fromEntries(counts.map((r) => [r.payout, num(r.cards)])) as Record<string, number>,
      blockingExports: blocking,
      canCorrect: !!o.upiId && blocking.length === 0,
      blockedReason: !o.upiId
        ? 'This outlet has not given a UPI ID yet — only the outlet can add it from its link. A Gifsy correction changes an existing UPI ID only.'
        : blocking.length
          ? `In payment file ${blocking.join(', ')} — import its result first.`
          : null,
    };
  }

  private async blockingExports(db: Db, clientId: string, campaignId: string, outletId: string, campaignCode: string): Promise<string[]> {
    const rows = await db.$queryRaw<{ seq: number }[]>`
      SELECT DISTINCT e.seq
      FROM scratch_cards c
      JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      JOIN scratch_payout_exports e ON e.id = c."currentExportId" AND e."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND r."outletId" = ${outletId} AND c."payoutStatus" = 'EXPORTED'
      ORDER BY e.seq`;
    return rows.map((r) => exportCodeOf(campaignCode, num(r.seq)));
  }

  async correctUpi(user: JwtPayload, campaignId: string, outletId: string, body: { newUpiId?: unknown; reason?: unknown }) {
    const clientId = this.clientOf(user);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < UPI_CORRECTION_REASON_MIN) throw new BadRequestException(`Write the reason for the correction (at least ${UPI_CORRECTION_REASON_MIN} characters).`);
    if (reason.length > UPI_CORRECTION_REASON_MAX) throw new BadRequestException(`The reason is longer than ${UPI_CORRECTION_REASON_MAX} characters.`);
    const newUpi = typeof body.newUpiId === 'string' ? body.newUpiId.trim() : '';
    if (!isValidScratchUpi(newUpi)) throw new BadRequestException('That is not a valid UPI ID (for example name@bank).');
    const newKey = upiKeyOf(newUpi);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, campaignId);
        const c = await this.campaign(tx, clientId, campaignId);
        // Lock order redemption(s) → outlet — the SAME order as the outlet page's UPI capture (redemption row first, then
        // the outlet) and Gifsy redemption edit / delete, so a correction and a capture can never deadlock (audit
        // 2026-12-15). The outlet's redemptions are locked sorted, before the outlet row.
        await tx.$queryRaw`
          SELECT id FROM scratch_redemptions WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND "outletId" = ${outletId}
          ORDER BY id FOR UPDATE`;
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM scratch_outlets WHERE id = ${outletId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId} FOR UPDATE`;
        if (!locked.length) throw new NotFoundException('Outlet not found in this campaign');
        const o = await tx.scratchOutlet.findUniqueOrThrow({ where: { id: outletId }, select: { id: true, outletCode: true, upiId: true, upiKey: true, upiCaptureMethod: true } });
        if (!o.upiId) {
          throw new ConflictException('This outlet has not given a UPI ID yet — only the outlet can add it from its link. A Gifsy correction changes an existing UPI ID only.');
        }
        const blocking = await this.blockingExports(tx, clientId, campaignId, o.id, c.code);
        if (blocking.length) throw new ConflictException(`This outlet has cards in payment file ${blocking.join(', ')} — import its result first, then correct the UPI ID.`);
        if (o.upiKey === newKey) throw new BadRequestException('That is already this outlet’s UPI ID — nothing to change.');
        const clash = await tx.scratchOutlet.findFirst({ where: { campaignId, clientId, upiKey: newKey, NOT: { id: o.id } }, select: { outletCode: true } });
        if (clash) throw new ConflictException(`This UPI ID belongs to another outlet of this campaign (${outletIdDisplay(clash.outletCode)}) — one UPI ID per outlet.`);
        const now = new Date();
        await tx.scratchOutlet.update({
          where: { id: o.id },
          data: {
            upiId: newUpi,
            upiKey: newKey,
            upiCaptureMethod: 'GIFSY_CORRECTION',
            upiCorrectedAt: now,
            upiCorrectedById: user.sub,
            upiCorrectionReason: reason,
            upiPrevious: o.upiId,
          },
        });
        // Refresh the snapshot on the outlet's redemptions that have no PAID card (PAID cards keep the UPI they were
        // paid to — on their membership row). EXPORTED is impossible here (refused above).
        const refreshed = await tx.$executeRaw`
          UPDATE scratch_redemptions AS r SET "upiIdSnapshot" = ${newUpi}, "updatedAt" = ${now}
          WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId} AND r."outletId" = ${o.id}
            AND NOT EXISTS (SELECT 1 FROM scratch_cards c WHERE c."redemptionId" = r.id AND c."payoutStatus" IN ('PAID', 'EXPORTED'))`;
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'UPDATE',
            entityType: 'ScratchOutlet',
            entityId: o.id,
            oldValues: { upiId: o.upiId, upiCaptureMethod: o.upiCaptureMethod },
            newValues: { upiId: newUpi, upiCaptureMethod: 'GIFSY_CORRECTION', reason },
            metadata: { clientId, campaignId, outletCode: o.outletCode, source: 'gifsy-upi-correction', redemptionsRefreshed: refreshed } as Prisma.InputJsonValue,
          },
        });
        return {
          outletId: o.id,
          outletCode: o.outletCode,
          previousUpiId: o.upiId,
          upiId: newUpi,
          redemptionsRefreshed: refreshed,
          message: `UPI ID of outlet ${outletIdDisplay(o.outletCode)} changed from ${o.upiId} to ${newUpi}. Unpaid and failed cards will be paid to the new UPI ID in the next payment file.`,
        };
      }, SMALL_TX_OPTS);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This UPI ID belongs to another outlet of this campaign — one UPI ID per outlet.');
      }
      throw e;
    }
  }
}
