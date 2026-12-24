/**
 * Scratch cards — BULK allocation from the campaign pool by Excel (owner 2026-12-07; background run 2026-12-08).
 * TENANT-SCOPED.
 *
 *   GET  /scratch/campaigns/:id/bulk-allocations/template.xlsx              the template (Allocations · How to fill · Clubs)
 *   POST /scratch/campaigns/:id/bulk-allocations/preview                    classify every row; record the preview; NOTHING moves
 *   POST /scratch/campaigns/:id/bulk-allocations/preview/not-applied.xlsx   every rejected row of that file (Excel)
 *   POST /scratch/campaigns/:id/bulk-allocations/confirm                    {previewId, fileSha256, acceptRepeatToken?} → queue the run
 *   GET  /scratch/campaigns/:id/bulk-allocations/runs/latest                the campaign's latest run (last 24 h) or null
 *   GET  /scratch/campaigns/:id/bulk-allocations/runs/:runId                live progress of one run
 *
 * Who: pool operators only — the brand's CLIENT_ADMIN and an ASSUMED GIFSY_ADMIN (MIS, SALES, GIFSY_STAFF refused).
 * Rules: bulk-allocation.rules.ts.
 *
 * BACKGROUND (owner 2026-12-08), the same pattern as the scratch payout "bank result apply": the confirm writes the run
 * TICKET (an AuditLog IMPORT row that also carries the live progress) and queues the Downloads export kind
 * `scratch-bulk-allocation`; the Downloads worker runs {@link runBackground} and writes the result workbook (Summary ·
 * Allocated · Not allocated) to Downloads. No request ever holds a lock for the run, so no size can time a request out.
 *  - Single flight per campaign: confirms are serialised (a short advisory lock held by the transaction that also
 *    WRITES the ticket — a timed-out transaction writes nothing) and refused while any run of the campaign is beating,
 *    queued, or interrupted-but-resumable ("in progress — may already have allocated rows — see Downloads").
 *  - The FILE's identity is the hash of its normalised rows (row · Employee ID · club · count — re-audit S1), so a
 *    re-saved identical file is recognised; the raw-byte SHA only binds a preview to its confirm.
 *  - The run re-classifies the rows stored on the PREVIEW (no file needed) and allocates only rows that were OK at
 *    preview AND are still OK (same person, club, count) — through ScratchAllocationService.allocate, row by row, with
 *    the FILE-stable key `bulk-<fileKey>-g<generation>-r<row>`. Such a key is campaign-wide (any actor): allocate()
 *    takes a per-key advisory lock and replays an existing movement, backed by a partial unique index (re-audit B1).
 *  - Between parts it stops cleanly when the export request lost its claim, the worker is shutting down, the job's time
 *    budget (counted from the PROCESS start in a Cloud Run job) is nearly used, or the requester / brand no longer
 *    qualifies. Every progress / final write lands only while the request is RUNNING with THIS attempt's claim token —
 *    a superseded worker can never mark the run STOPPED under a live one.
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
import { ModuleRef } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { aoaToSheetSafe } from '../../common/xlsx';
import { istDateKey, istDateTimeCell } from '../../common/ist-date';
import { loadSalesHierarchy } from '../../sales/sales-hierarchy.loader';
import { ExportsService } from '../../exports/exports.service';
import { ExportRefusedException } from '../../exports/export-kinds';
import { EXPORT_SELF_HEAL_AFTER_MS, EXPORT_SELF_HEAL_MIN_INTERVAL_MS, EXPORT_STALE_HEARTBEAT_MINUTES } from '../../exports/exports-engine.constants';
import { ExportsRunnerService } from '../../exports/exports-runner.service';
import { allocationClosedState, CAMPAIGN_LIVE_MESSAGES, campaignLiveState, CampaignLiveState, scratchFlagsOf } from '../campaign-live';
import { SCRATCH_MODULE_OFF_MESSAGE } from '../scratch-feature.guard';
import { installScratchApplyStopListener, scratchApplyStopRequested } from '../payouts/scratch-apply-stop';
import { ALLOCATION_CLOSED_PREFIX, ScratchAllocationService } from './scratch-allocation.service';
import {
  BULK_NOT_FROM_PAGE_MESSAGE,
  BULK_ROLE_MESSAGE,
  BULK_RUN_MARK,
  BULK_RUN_WINDOW_MINUTES,
  BulkRunState,
  isBulkOperator,
  SCRATCH_BULK_ALLOCATION_KIND,
  ScratchBulkAllocationParams,
} from './bulk-allocation.contract';
import {
  BULK_ALLOC_HEADERS,
  BULK_ALLOC_MAX_ROWS,
  BULK_ALLOC_SCREEN_MAX,
  BULK_ALLOC_SHEET,
  BulkPerson,
  BulkRowResult,
  asStored,
  bulkFileKey,
  bulkKeyPrefix,
  bulkRowKey,
  classifyBulkRows,
  ClubTotal,
  clubTotals,
  fromStored,
  keyOf,
  NOT_APPLIED_HEADERS,
  NotAppliedRow,
  notAppliedCells,
  OkEntry,
  okEntries,
  okHash,
  ParsedBulkFile,
  ParsedBulkRow,
  parseBulkAllocationSheet,
  parseBulkRowKey,
  PeopleByKey,
  planBulkRun,
  shortageMessage,
  StoredRow,
  toStored,
} from './bulk-allocation.rules';
import { SCRATCH_MOVE_MAX } from './dto/scratch-allocation.dto';

export { BULK_ROLE_MESSAGE };
export const BULK_PREVIEW_ENTITY = 'ScratchBulkAllocationPreview';
export const BULK_RUN_ENTITY = 'ScratchBulkAllocation';
/** A preview can be confirmed for this long (then: preview again — the pool and the team may have changed). */
export const BULK_PREVIEW_VALID_MS = 60 * 60_000;
/** A preview's stored rows are dropped after this long (S6) — only its counts / file identity stay as the record (N2). */
/** ≥ preview validity (1 h) + start window (1 h) + resume window (1 h) + slack. */
export const BULK_PREVIEW_KEEP_ROWS_MS = 3.5 * 60 * 60_000;
export const BULK_RUNNING_MESSAGE = (fileName: string, at: Date) =>
  `A bulk allocation for this campaign is in progress (${fileName || 'a file'}, confirmed ${istDateTimeCell(at)} IST) — it may already have allocated rows. ` +
  'Wait for it to finish (progress shows on this page; the result is on Downloads), then preview your file again. Nothing from your file was allocated.';
export const BULK_INTERRUPTED_MESSAGE = (fileName: string) =>
  `A bulk allocation for this campaign (${fileName || 'a file'}) was interrupted and may still resume — it may already have allocated rows. ` +
  `Wait up to ${BULK_RUN_WINDOW_MINUTES} minutes from its start (progress shows on this page; the result is on Downloads), then preview your file again. Nothing from your file was allocated.`;
export const BULK_QUEUED_MESSAGE =
  'Allocating in the background — progress shows on this page; the full result (every allocated and not-allocated row with the reason) will be on Downloads.';
export const BULK_PREVIEW_EXPIRED_MESSAGE =
  'The preview is more than an hour old — the pool and the team may have changed. Preview the file again before confirming.';
export const BULK_NOT_PREVIEWED_MESSAGE = 'This file was not previewed here (or it changed since). Preview it again before confirming.';
export const BULK_REPEAT_STALE_MESSAGE =
  'This file was allocated again (or continued) by someone since your preview. Preview it again to see where it stands — nothing was allocated.';
export const BULK_DID_NOT_START_MESSAGE = `This bulk allocation did not start within ${BULK_RUN_WINDOW_MINUTES} minutes of confirming — nothing was allocated. Preview the file again.`;
export const BULK_NOT_QUEUED_MESSAGE = 'This bulk allocation could not be queued — nothing was allocated. Preview the file again.';
export const BULK_REQUESTER_GONE_MESSAGE =
  'The person who confirmed this bulk allocation can no longer allocate cards in this brand — nothing more was allocated. Another head-office user can preview the file again.';
export const BULK_RESUME_REFUSED_MESSAGE = `This bulk allocation was interrupted more than ${BULK_RUN_WINDOW_MINUTES} minutes ago — nothing more was allocated. Preview the same file again to allocate the rest (rows already allocated are skipped).`;
export const BULK_STOPPED_REASON = (why: string) =>
  `Not allocated — the background run stopped (${why}). Preview the same file again and confirm: rows already allocated are skipped, the rest are allocated.`;

/** Rows per part (progress written after each part). */
const PART_ROWS = 100;
/** The Downloads worker's Cloud Run task timeout is 60 min; a run stops cleanly before this budget runs out. */
const RUN_BUDGET_MS = 55 * 60_000;
const RUN_STOP_RESERVE_MS = 3 * 60_000;
/** Not-allocated rows kept on the run record (the full list is in the result workbook on Downloads). */
const NOT_APPLIED_STORE_MAX = 2_000;
/** Not-allocated rows shown on the progress panel. */
const PROGRESS_LIST_MAX = 50;
/** A ticket the confirm wrote but never bound to an export request (crash in between) stops counting after this. */
const UNBOUND_TICKET_GRACE_MS = 2 * 60_000;
const CONFIRM_TX_OPTS = { timeout: 60_000, maxWait: 15_000 };
const XLSX_FILE = (code: string, what: string) => `scratch-bulk-allocation-${what}-${code}-${istDateKey(new Date())}.xlsx`;
let lastKickAt = 0;

type CampaignRow = { id: string; name: string; code: string; redemptionOn: boolean; startsAt: Date; endsAt: Date };
type Values = Record<string, unknown>;
type Db = PrismaService | Prisma.TransactionClient;
const stateOf = (v: Values): BulkRunState => (typeof v.state === 'string' ? (v.state as BulkRunState) : 'QUEUED');
const numOf = (v: Values, k: string) => (typeof v[k] === 'number' ? (v[k] as number) : 0);
const plural = (n: number, word: string) => `${n.toLocaleString('en-IN')} ${word}${n === 1 ? '' : 's'}`;
const cap = <T>(xs: T[], max = BULK_ALLOC_SCREEN_MAX) => ({ shown: xs.slice(0, max), total: xs.length, truncated: xs.length > max });
const staleCutoff = () => new Date(Date.now() - EXPORT_STALE_HEARTBEAT_MINUTES * 60_000);

/** N2: in a Cloud Run job the task timeout counts from the PROCESS start, not this run's. */
function runDeadline(start: number, budgetMs: number): number {
  const byRun = start + budgetMs;
  if (!process.env.CLOUD_RUN_JOB) return byRun;
  return Math.min(byRun, Date.now() - process.uptime() * 1000 + budgetMs);
}

function xlsxOf(sheets: { name: string; rows: unknown[][]; widths?: number[] }[]): Buffer {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = aoaToSheetSafe(s.rows);
    if (s.widths) ws['!cols'] = s.widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

interface Analysis {
  rows: BulkRowResult[];
  clubs: { id: string; name: string }[];
  inPool: Map<string, number>;
  liveState: CampaignLiveState;
  /** Why pool operators cannot allocate now (null = open, also before launch) — the single-allocation rule. */
  closed: ReturnType<typeof allocationClosedState>;
}

interface RunRef {
  id: string;
  at: Date;
  state: BulkRunState;
  generation: number;
  cardsAllocated: number;
  exportRequestId: string | null;
}

/** Where a FILE stands on a campaign: the highest key generation used and the rows allocated in it. */
interface FileHistory {
  maxGeneration: number | null;
  /** Rows allocated in `maxGeneration` (by anyone). */
  doneRows: Set<number>;
  /** Runs of this file (newest first). */
  runs: RunRef[];
  /** A run of this file is queued / running right now. */
  active: boolean;
}

export interface BulkAppliedRow {
  rowNumber: number;
  employeeCode: string;
  employeeName: string | null;
  clubName: string;
  count: number;
  /** true = allocated by an earlier run of this file (not again now). */
  earlier: boolean;
}

/** What one background run hands the export kind: the summary + the rows for the result workbook. */
export interface BulkRunResult {
  runId: string;
  campaign: { id: string; code: string; name: string };
  fileName: string;
  state: BulkRunState;
  generation: number;
  rowsInFile: number;
  allocatedNow: number;
  cardsAllocatedNow: number;
  alreadyDone: number;
  stoppedReason: string | null;
  applied: BulkAppliedRow[];
  /** The rows listed (complete for a fresh run; the stored, capped list for a rebuilt one). */
  notApplied: NotAppliedRow[];
  /** Every row not allocated (S2 — may be more than `notApplied.length` on a rebuild). */
  notAppliedTotal: number;
}

@Injectable()
export class ScratchBulkAllocationService {
  private readonly logger = new Logger(ScratchBulkAllocationService.name);
  /** Rows per part (a field so a spec can force several parts). */
  partSize = PART_ROWS;
  runBudgetMs = RUN_BUDGET_MS;
  runStopReserveMs = RUN_STOP_RESERVE_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly alloc: ScratchAllocationService,
    /** Queues the background run (the API's ExportsService; absent / a throwing stub inside the exports worker). */
    @Optional() private readonly exports?: ExportsService,
    /** Resolves the Downloads runner (public `kick()`) for the self-heal. */
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  // ── Access / loads ──────────────────────────────────────────────────────────────────────────

  /** Pool operators only (the controller's @Roles says the same — this is the second lock). */
  clientOf(user: JwtPayload): string {
    if (!isBulkOperator(user)) throw new ForbiddenException(BULK_ROLE_MESSAGE);
    return user.clientId!;
  }

  private async campaign(clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await this.prisma.scratchCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true },
    });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private async stateOfCampaign(clientId: string, c: CampaignRow, db: Db = this.prisma): Promise<Pick<Analysis, 'liveState' | 'closed'>> {
    const row = await db.client.findUnique({ where: { id: clientId }, select: { features: true } });
    const features = row?.features ?? null;
    return { liveState: campaignLiveState(c, features), closed: allocationClosedState('POOL', c, features) };
  }

  private async clubs(clientId: string, campaignId: string, db: Db = this.prisma) {
    return db.scratchClub.findMany({ where: { campaignId, clientId }, select: { id: true, name: true }, orderBy: { sortOrder: 'asc' } });
  }

  private async inPool(clientId: string, campaignId: string, db: Db = this.prisma): Promise<Map<string, number>> {
    const rows = await db.scratchCard.groupBy({
      by: ['clubId'],
      where: { campaignId, clientId, status: 'IN_POOL', holderSalesUserId: null },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.clubId, r._count._all]));
  }

  private fileOf(file: Express.Multer.File | undefined): ParsedBulkFile {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the bulk allocation Excel file (.xlsx) to upload.');
    const parsed = parseBulkAllocationSheet(file.buffer);
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  /** Everyone named in the file, case-insensitively (removed included, so the refusal says why — S6 picks). */
  private async peopleFor(clientId: string, codes: string[], db: Db = this.prisma): Promise<PeopleByKey> {
    const uniq = [...new Set(codes.map((c) => c.trim()).filter(Boolean))];
    const out: PeopleByKey = new Map();
    for (let i = 0; i < uniq.length; i += 2_000) {
      const rows = await db.salesUser.findMany({
        where: { clientId, employeeCode: { in: uniq.slice(i, i + 2_000), mode: 'insensitive' } },
        select: { id: true, employeeCode: true, user: { select: { name: true } } },
      });
      for (const r of rows) {
        const p: BulkPerson = { id: r.id, employeeCode: r.employeeCode, name: r.user?.name ?? 'Unknown person' };
        const k = keyOf(r.employeeCode);
        const list = out.get(k);
        if (list) {
          if (!list.some((x) => x.id === p.id)) list.push(p);
        } else out.set(k, [p]);
      }
    }
    return out;
  }

  /** `db` = a transaction when called under the confirm lock (one consistent session — also single-connection safe). */
  private async analyse(clientId: string, c: CampaignRow, rows: ParsedBulkRow[], db: Db = this.prisma): Promise<Analysis> {
    const clubs = await this.clubs(clientId, c.id, db);
    const state = await this.stateOfCampaign(clientId, c, db);
    if (clubs.length === 0) throw new UnprocessableEntityException('This campaign has no clubs yet — there is nothing to allocate.');
    const people = await this.peopleFor(clientId, rows.map((r) => r.employeeCode), db);
    const edges = await loadSalesHierarchy(db, clientId);
    const inPool = await this.inPool(clientId, c.id, db);
    return { rows: classifyBulkRows({ rows, people, edges, clubs }), clubs, inPool, ...state };
  }

  /** Is this export request still open (queued, or running — beating or reclaimable)? */
  private async requestOpen(clientId: string, requestId: string | null, db: Db = this.prisma): Promise<boolean> {
    if (!requestId) return false;
    const r = await db.exportRequest.findFirst({ where: { id: requestId, clientId }, select: { status: true } });
    return r?.status === 'QUEUED' || r?.status === 'RUNNING';
  }

  /**
   * B1: the file's key generations on this campaign (from allocations — anyone's — and run records), by FILE KEY.
   * S6: the run records are read through a narrow SQL select (no stored row lists).
   */
  private async fileHistory(clientId: string, campaignId: string, fileKey: string, db: Db = this.prisma): Promise<FileHistory> {
    const keys = await db.scratchAllocation.findMany({
      where: { clientId, campaignId, idempotencyKey: { startsWith: `bulk-${fileKey}-g` } },
      select: { idempotencyKey: true },
    });
    const raw = await db.$queryRaw<{ id: string; at: Date; state: string | null; generation: string | null; cards: string | null; exportRequestId: string | null }[]>`
      SELECT a.id, a."createdAt" AS "at", a."newValues"->>'state' AS state, a.metadata->>'generation' AS generation,
             a."newValues"->>'cardsAllocatedNow' AS cards, a.metadata->>'exportRequestId' AS "exportRequestId"
      FROM audit_logs a
      WHERE a."entityType" = ${BULK_RUN_ENTITY} AND a."entityId" = ${campaignId} AND a.action = 'IMPORT'
        AND a.metadata->>'clientId' = ${clientId} AND a.metadata->>'fileKey' = ${fileKey}
      ORDER BY a."createdAt" DESC LIMIT 50`;
    const runs: RunRef[] = raw.map((r) => ({
      id: r.id,
      at: r.at,
      state: (r.state ?? 'QUEUED') as BulkRunState,
      generation: Number(r.generation ?? 0) || 0,
      cardsAllocated: Number(r.cards ?? 0) || 0,
      exportRequestId: r.exportRequestId,
    }));
    let maxGeneration: number | null = null;
    const byGen = new Map<number, Set<number>>();
    for (const k of keys) {
      const p = parseBulkRowKey(k.idempotencyKey);
      if (!p || p.sha !== fileKey) continue;
      maxGeneration = Math.max(maxGeneration ?? -1, p.generation);
      const s = byGen.get(p.generation) ?? new Set<number>();
      s.add(p.rowNumber);
      byGen.set(p.generation, s);
    }
    // A run still queued / running counts even before its first row lands — only while its export request is open.
    let activeGeneration: number | null = null;
    for (const r of runs) {
      if (r.state !== 'QUEUED' && r.state !== 'RUNNING') continue;
      if (!(await this.requestOpen(clientId, r.exportRequestId, db))) continue;
      activeGeneration = Math.max(activeGeneration ?? -1, r.generation);
    }
    if (activeGeneration != null) maxGeneration = Math.max(maxGeneration ?? -1, activeGeneration);
    return { maxGeneration, doneRows: maxGeneration == null ? new Set() : (byGen.get(maxGeneration) ?? new Set()), runs, active: activeGeneration != null };
  }

  /**
   * B1 (owner 2026-12-08 "only warn"): the rows about to be allocated whose person + club already received cards from
   * ANY bulk file (`bulk-` keys) in this campaign — except movements of THIS file's current generation (those rows are
   * "already done" and skipped anyway). Per row: cards given before, when (latest), by whom (latest).
   */
  private async priorBulkFor(clientId: string, campaignId: string, rows: BulkRowResult[], ownPrefix: string) {
    const people = [...new Set(rows.map((r) => r.salesUserId!).filter(Boolean))];
    if (!people.length) return { shown: [], total: 0, truncated: false, cards: 0 };
    const prior = await this.prisma.scratchAllocation.findMany({
      where: { clientId, campaignId, kind: 'ALLOCATE', idempotencyKey: { startsWith: 'bulk-' }, toSalesUserId: { in: people } },
      select: { idempotencyKey: true, toSalesUserId: true, clubId: true, count: true, createdAt: true, actorUserId: true },
    });
    const agg = new Map<string, { cards: number; at: Date; by: string }>();
    for (const p of prior) {
      if (p.idempotencyKey.startsWith(ownPrefix)) continue;
      const k = `${p.toSalesUserId}|${p.clubId}`;
      const cur = agg.get(k);
      if (!cur) agg.set(k, { cards: p.count, at: p.createdAt, by: p.actorUserId });
      else {
        cur.cards += p.count;
        if (p.createdAt > cur.at) Object.assign(cur, { at: p.createdAt, by: p.actorUserId });
      }
    }
    const hits = rows.filter((r) => agg.has(`${r.salesUserId}|${r.clubId}`));
    const byIds = [...new Set(hits.map((r) => agg.get(`${r.salesUserId}|${r.clubId}`)!.by))];
    const names = new Map(
      byIds.length ? (await this.prisma.user.findMany({ where: { id: { in: byIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]) : [],
    );
    const list = hits.map((r) => {
      const g = agg.get(`${r.salesUserId}|${r.clubId}`)!;
      return { rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count, cardsBefore: g.cards, lastAt: g.at, lastBy: names.get(g.by) ?? null };
    });
    const shown = cap(list);
    return { shown: shown.shown, total: shown.total, truncated: shown.truncated, cards: list.reduce((n, x) => n + x.cardsBefore, 0) };
  }

  // ── Template ────────────────────────────────────────────────────────────────────────────────

  async template(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const clubs = await this.clubs(clientId, c.id);
    if (clubs.length === 0) throw new UnprocessableEntityException('This campaign has no clubs yet — there is nothing to allocate.');
    const pool = await this.inPool(clientId, c.id);
    // Plain ASCII punctuation only (no em dash / curly apostrophe / arrow): the template is opened in many viewers
    // (phone previewers, re-saved copies) and some showed these as "�" (training-video UAT 2026-12-10). Locked by a test.
    const help = [
      ['How to fill the "Allocations" sheet'],
      ["1. One row per person and club. Employee ID = the person's ERP / employee code in the sales team, typed exactly as on record."],
      ['2. Employee name is optional - it is only checked against the record (a different name is shown as a warning).'],
      [`3. Club must be one of this campaign's clubs (see the "Clubs" sheet): ${clubs.map((x) => x.name).join(', ')}.`],
      [`4. Number of cards: a whole number from 1 to ${SCRATCH_MOVE_MAX.toLocaleString('en-IN')}.`],
      ['5. You can name ANYONE live and active in the sales team - a zonal admin (e.g. a ZTMSE) too: their cards go into their own stock, to give out in their zone. The cards leave the campaign pool and pass down through every level above that person - exactly like allocating from the screen.'],
      ['6. The same person + club on two rows is refused (all such rows) - put one row with the total. Hidden or filtered rows are refused - unhide or delete them.'],
      ['7. Delete the example row before uploading. Upload -> check the preview -> confirm within an hour. Nothing moves until you confirm.'],
      [`8. If a club asks for more cards than the pool has, the file cannot be confirmed until it fits. At most ${BULK_ALLOC_MAX_ROWS.toLocaleString('en-IN')} filled rows per file.`],
      ['9. The allocation runs in the background; the result (every row allocated / not allocated, with the reason) appears on Downloads.'],
      ['10. The same file uploaded again is recognised (even re-saved): rows it already allocated are skipped, never allocated twice unless you tick "Allocate this file again".'],
      ['11. If you change the file, upload only the rows still to allocate: rows whose person and club already received cards from any bulk file are listed as a warning before you confirm - and are allocated again if you leave them in.'],
    ];
    const buffer = xlsxOf([
      { name: BULK_ALLOC_SHEET, rows: [[...BULK_ALLOC_HEADERS], ['EXAMPLE-DELETE-ME', 'Example - delete this row', clubs[0].name, 10]], widths: [22, 32, 18, 18] },
      { name: 'How to fill', rows: help, widths: [120] },
      { name: 'Clubs', rows: [['Club', 'Cards in the pool now'], ...clubs.map((x) => [x.name, pool.get(x.id) ?? 0])], widths: [24, 22] },
    ]);
    return { buffer, filename: XLSX_FILE(c.code, 'template') };
  }

  // ── Preview ─────────────────────────────────────────────────────────────────────────────────

  private static blockers(toAllocate: BulkRowResult[], totals: ClubTotal[], closed: Analysis['closed']): string[] {
    const out: string[] = [];
    if (closed) out.push(`${ALLOCATION_CLOSED_PREFIX}: ${CAMPAIGN_LIVE_MESSAGES[closed]}`);
    const short = shortageMessage(totals);
    if (short) out.push(short);
    if (toAllocate.length === 0) {
      out.push(
        'No row of this file is left to allocate. To add rows that were rejected, upload a file with only those remaining rows (rows whose person and club ' +
          'already received cards from a bulk file are warned about) — or tick "Allocate this file again" to allocate it again on purpose.',
      );
    }
    return out;
  }

  /** N1: the "this file ran before" sentence, worded by what actually happened to it. */
  private static earlierWarning(hist: FileHistory, remaining: number): string | null {
    if (hist.maxGeneration == null) return null;
    const latest = hist.runs.find((r) => r.generation === hist.maxGeneration);
    const when = latest ? ` (${istDateTimeCell(latest.at)} IST)` : '';
    const done = hist.doneRows.size;
    if (hist.active) return 'A run of this exact file is queued or running right now — wait for it to finish (progress on this page, result on Downloads), then preview again.';
    const again = 'To allocate the WHOLE file again on purpose, tick "Allocate this file again".';
    if (remaining === 0) return `This exact file was already allocated to this campaign${when} — ${plural(done, 'row')} allocated. Confirming allocates nothing more. ${again}`;
    if (latest?.state === 'STOPPED' || latest?.state === 'RUNNING') {
      return `An earlier run of this exact file stopped part-way${when}: ${plural(done, 'row')} already allocated. Confirming continues it — only the ${plural(remaining, 'row')} not yet allocated are allocated. ${again}`;
    }
    return (
      `This exact file was allocated before${when}: ${plural(done, 'row')} allocated then; ${plural(remaining, 'row')} were not (refused then, or fixed since). ` +
      `Confirming allocates only those ${plural(remaining, 'row')}. ${again}`
    );
  }

  async preview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const parsed = this.fileOf(file);
    // S1: classify + key the rows exactly as they will be stored, so the confirm / run see what this preview saw.
    const rows = asStored(parsed.rows);
    const fileKey = bulkFileKey(rows);
    const a = await this.analyse(clientId, c, rows);
    const okRows = a.rows.filter((r) => r.status === 'OK');
    const hist = await this.fileHistory(clientId, c.id, fileKey);
    const generation = hist.maxGeneration ?? 0;
    // Continue mode (default): rows this file already allocated in its latest generation are skipped.
    const remaining = okRows.filter((r) => !hist.doneRows.has(r.rowNumber));
    const totals = clubTotals(remaining, a.clubs, a.inPool);
    const blockers = ScratchBulkAllocationService.blockers(remaining, totals, a.closed);
    if (hist.active) blockers.unshift('A run of this exact file is queued or running right now — wait for it to finish, then preview again.');
    // Re-apply mode (explicit token): a NEW generation — every OK row allocated again.
    let repeat: { token: string; clubTotals: ClubTotal[]; canConfirm: boolean; blockers: string[]; cards: number } | null = null;
    if (hist.maxGeneration != null && hist.doneRows.size > 0 && !hist.active) {
      const rt = clubTotals(okRows, a.clubs, a.inPool);
      const rb = ScratchBulkAllocationService.blockers(okRows, rt, a.closed);
      repeat = { token: `g${hist.maxGeneration + 1}.${randomBytes(8).toString('hex')}`, clubTotals: rt, canConfirm: rb.length === 0, blockers: rb, cards: okRows.reduce((n, r) => n + r.count!, 0) };
    }
    const earlierRunsWarning = ScratchBulkAllocationService.earlierWarning(hist, remaining.length);
    // B1 (owner: "only warn"): rows to allocate whose person + club already received cards from ANY bulk file.
    const priorBulk = await this.priorBulkFor(clientId, c.id, remaining, bulkKeyPrefix(fileKey, generation));
    const fileName = (file!.originalname || 'bulk-allocation.xlsx').slice(0, 200);
    const counts = {
      ok: okRows.length,
      rejected: a.rows.length - okRows.length,
      warnings: okRows.filter((r) => r.warning).length,
      cards: remaining.reduce((n, r) => n + r.count!, 0),
      toAllocate: remaining.length,
      alreadyDone: okRows.length - remaining.length,
    };
    const ok = okEntries(a.rows);
    await this.trimOldPreviews(c.id);
    const preview = await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'CREATE',
        entityType: BULK_PREVIEW_ENTITY,
        entityId: c.id,
        newValues: { counts, blockers, priorBulkRows: priorBulk.total, rows: toStored(rows), ok, okHash: okHash(ok) } as unknown as Prisma.InputJsonValue,
        metadata: {
          clientId,
          campaignId: c.id,
          fileSha256: parsed.sha256,
          fileKey,
          fileName,
          rowsInFile: parsed.rowsInFile,
          generation,
          repeatToken: repeat?.token ?? null,
          actorRole: user.role,
          assumed: user.assumed === true,
        },
      },
      select: { id: true },
    });
    const rejected = cap(a.rows.filter((r) => r.status === 'REJECTED'));
    const warned = cap(okRows.filter((r) => r.warning));
    const toApply = cap(remaining);
    return {
      campaign: { id: c.id, code: c.code, name: c.name, live: a.liveState === 'LIVE' },
      previewId: preview.id,
      previewValidMinutes: BULK_PREVIEW_VALID_MS / 60_000,
      fileName,
      fileSha256: parsed.sha256,
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      counts,
      clubTotals: totals,
      canConfirm: blockers.length === 0,
      blockers,
      earlierRunsWarning,
      priorBulk: { rows: priorBulk.shown, total: priorBulk.total, truncated: priorBulk.truncated, cards: priorBulk.cards },
      priorBulkWarning: priorBulk.total
        ? `${plural(priorBulk.total, 'row')} of this file name someone who ALREADY received cards of that club from a bulk file in this campaign ` +
          `(${plural(priorBulk.cards, 'card')} given before — listed below). They WILL be allocated again if you confirm. ` +
          'If they were already done, remove those rows from the file and upload only the remaining rows.'
        : null,
      repeat,
      toApply: toApply.shown.map(({ rowNumber, employeeCode, employeeName, clubName, count }) => ({ rowNumber, employeeCode, employeeName, clubName, count })),
      toApplyTotal: toApply.total,
      toApplyTruncated: toApply.truncated,
      rejected: rejected.shown.map(({ rowNumber, employeeCode, employeeName, clubName, count, reason }) => ({ rowNumber, employeeCode, employeeName, clubName, count, reason })),
      rejectedTotal: rejected.total,
      rejectedTruncated: rejected.truncated,
      warnings: warned.shown.map(({ rowNumber, employeeCode, warning }) => ({ rowNumber, employeeCode, warning: warning! })),
      warningsTotal: warned.total,
      warningsTruncated: warned.truncated,
    };
  }

  /** S6: previews older than the keep window lose their stored rows (only counts + identity stay as the record). */
  private async trimOldPreviews(campaignId: string): Promise<void> {
    const before = new Date(Date.now() - BULK_PREVIEW_KEEP_ROWS_MS);
    await this.prisma.$executeRaw`
      UPDATE audit_logs SET "newValues" = ("newValues"::jsonb - 'rows' - 'ok')
      WHERE "entityType" = ${BULK_PREVIEW_ENTITY} AND "entityId" = ${campaignId} AND "createdAt" < ${before}
        AND ("newValues"::jsonb -> 'rows') IS NOT NULL`.catch((e: unknown) => this.logger.warn(`[scratch-bulk-allocation] preview trim failed: ${String(e)}`));
  }

  /** Preview step: every rejected row of THIS file (the full list) as Excel. */
  async previewNotAppliedXlsx(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const parsed = this.fileOf(file);
    const a = await this.analyse(clientId, c, asStored(parsed.rows));
    const rows: NotAppliedRow[] = a.rows
      .filter((r) => r.status === 'REJECTED')
      .map((r) => ({ rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count, reason: r.reason ?? '' }));
    const cells = notAppliedCells(rows);
    return {
      buffer: xlsxOf([{ name: 'Rejected rows', rows: [[...NOT_APPLIED_HEADERS], ...(cells.length ? cells : [['Every row of the file can be allocated.']])], widths: [8, 18, 26, 16, 16, 100] }]),
      filename: XLSX_FILE(c.code, 'rejected'),
    };
  }

  // ── Confirm (queues the background run) ─────────────────────────────────────────────────────

  /** The preview must exist, be this user's, for this tenant + campaign + file, and be recent. Returns its stored data. */
  private async loadPreview(user: JwtPayload, clientId: string, campaignId: string, previewId: string, sha256: string) {
    const p = await this.prisma.auditLog.findFirst({
      where: { id: previewId, entityType: BULK_PREVIEW_ENTITY, entityId: campaignId, actorId: user.sub },
      select: { metadata: true, newValues: true, createdAt: true },
    });
    const md = (p?.metadata ?? {}) as Values;
    if (!p || md.clientId !== clientId || md.fileSha256 !== sha256 || typeof md.fileKey !== 'string') throw new ConflictException(BULK_NOT_PREVIEWED_MESSAGE);
    if (Date.now() - p.createdAt.getTime() > BULK_PREVIEW_VALID_MS) throw new ConflictException(BULK_PREVIEW_EXPIRED_MESSAGE);
    return { md, v: (p.newValues ?? {}) as Values, fileKey: md.fileKey };
  }

  /** Re-classify the preview's stored rows NOW and decide each row (shared by the confirm check and the run). */
  private async planFor(clientId: string, c: CampaignRow, stored: Values, fileKey: string, generation: number, db: Db = this.prisma) {
    const rows = fromStored((Array.isArray(stored.rows) ? stored.rows : []) as StoredRow[]);
    const ok = (Array.isArray(stored.ok) ? stored.ok : []) as OkEntry[];
    if (!rows.length || okHash(ok) !== stored.okHash || bulkFileKey(rows) !== fileKey) throw new ConflictException(BULK_NOT_PREVIEWED_MESSAGE);
    const a = await this.analyse(clientId, c, rows, db);
    const done = await db.scratchAllocation.findMany({
      where: { clientId, campaignId: c.id, idempotencyKey: { startsWith: bulkKeyPrefix(fileKey, generation) } },
      select: { idempotencyKey: true, createdAt: true },
    });
    const doneAt = new Map<number, Date>();
    for (const d of done) {
      const n = parseBulkRowKey(d.idempotencyKey)?.rowNumber;
      if (n != null) doneAt.set(n, d.createdAt);
    }
    return { a, rowsInFile: rows.length, doneAt, ...planBulkRun({ now: a.rows, okAtPreview: ok, doneRows: new Set(doneAt.keys()) }) };
  }

  async confirm(user: JwtPayload, campaignId: string, dto: { previewId: string; fileSha256: string; acceptRepeatToken?: string }) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const { md, v, fileKey } = await this.loadPreview(user, clientId, c.id, dto.previewId, dto.fileSha256);
    let generation = typeof md.generation === 'number' ? md.generation : 0;
    const repeat = !!dto.acceptRepeatToken;
    if (repeat) {
      if (typeof md.repeatToken !== 'string' || md.repeatToken !== dto.acceptRepeatToken) throw new ConflictException(BULK_REPEAT_STALE_MESSAGE);
      generation = Number(/^g(\d+)\./.exec(md.repeatToken)?.[1] ?? NaN);
      if (!Number.isSafeInteger(generation)) throw new ConflictException(BULK_REPEAT_STALE_MESSAGE);
    }
    if (!this.exports) throw new ServiceUnavailableException("Background allocation isn't available on this server. Please contact Gifsy support.");
    const exportsSvc = this.exports;
    const fileName = typeof md.fileName === 'string' ? md.fileName : 'bulk-allocation.xlsx';
    // Phase 1 — ONE transaction holds the campaign's confirm lock AND writes the ticket (through `tx`): if it times out,
    // its writes roll back with the lock, so no second confirm can slip in beside a half-done one.
    const { ticketId, rowsToAllocate } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('scratch_bulk_allocation_confirm'), hashtext(${c.id}))`;
      const active = await this.activeRun(clientId, c.id, tx);
      if (active) throw new ConflictException(active.interrupted ? BULK_INTERRUPTED_MESSAGE(active.fileName) : BULK_RUNNING_MESSAGE(active.fileName, active.at));
      // The file's generations may have moved since the preview (another confirm of the same file) — never guess.
      const hist = await this.fileHistory(clientId, c.id, fileKey, tx);
      const cur = hist.maxGeneration;
      if (repeat ? cur !== generation - 1 : cur != null && cur !== generation) throw new ConflictException(BULK_REPEAT_STALE_MESSAGE);
      const plan = await this.planFor(clientId, c, v, fileKey, generation, tx);
      if (plan.a.closed) throw new ConflictException(`${ALLOCATION_CLOSED_PREFIX}: ${CAMPAIGN_LIVE_MESSAGES[plan.a.closed]} Nothing was allocated.`);
      const short = shortageMessage(clubTotals(plan.apply, plan.a.clubs, plan.a.inPool));
      if (short) throw new ConflictException(short);
      if (plan.apply.length === 0) {
        throw new ConflictException(
          plan.done.length
            ? 'Every row of this file that can be allocated was already allocated by an earlier run — nothing more to do. Tick "Allocate this file again" to allocate it again on purpose.'
            : 'No row of this file can be allocated now — preview it again to see why.',
        );
      }
      const now = new Date();
      const ticket = await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'IMPORT',
          entityType: BULK_RUN_ENTITY,
          entityId: c.id,
          newValues: { state: 'QUEUED' satisfies BulkRunState, rowsInFile: plan.rowsInFile, rowsToAllocate: plan.apply.length } as Prisma.InputJsonValue,
          metadata: {
            clientId,
            campaignId: c.id,
            previewId: dto.previewId,
            fileSha256: dto.fileSha256,
            fileKey,
            fileName,
            generation,
            repeat,
            background: BULK_RUN_MARK,
            ticketExpiresAt: new Date(now.getTime() + BULK_RUN_WINDOW_MINUTES * 60_000).toISOString(),
            exportRequestId: null,
            actorRole: user.role,
            assumed: user.assumed === true,
          } as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return { ticketId: ticket.id, rowsToAllocate: plan.apply.length };
    }, CONFIRM_TX_OPTS);
    // Phase 2 — queue the run (the ticket is committed, so the worker always finds it). While unbound the ticket blocks
    // the campaign for UNBOUND_TICKET_GRACE_MS only (a crash here never blocks it for long).
    const params: ScratchBulkAllocationParams = { campaignId: c.id, previewId: dto.previewId, ticketId, fileSha256: dto.fileSha256, campaignCode: c.code, fileName };
    let queued: { exportRequestId: string };
    try {
      queued = await exportsSvc.request(user, SCRATCH_BULK_ALLOCATION_KIND, params);
    } catch (e) {
      const why = e instanceof HttpException ? e.message : BULK_NOT_QUEUED_MESSAGE;
      await this.mergeValues(ticketId, { state: 'NOT_STARTED', error: why }).catch(() => undefined);
      throw e;
    }
    await this.prisma.$executeRaw`
      UPDATE audit_logs SET metadata = jsonb_set(metadata::jsonb, '{exportRequestId}', to_jsonb(${queued.exportRequestId}::text))
      WHERE id = ${ticketId} AND (metadata->>'exportRequestId') IS NULL`;
    return { runId: ticketId, exportRequestId: queued.exportRequestId, rowsToAllocate, background: true as const, message: BULK_QUEUED_MESSAGE };
  }

  /** Unconditional merge — only for tickets no worker holds (queueing failed / refused before start). */
  private async mergeValues(ticketId: string, values: Values): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE audit_logs SET "newValues" = COALESCE("newValues"::jsonb, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb
      WHERE id = ${ticketId} AND "entityType" = ${BULK_RUN_ENTITY}`;
  }

  /** A worker's write: lands ONLY while its export request is RUNNING with THIS attempt's claim token. true = written. */
  private async mergeIfMine(ticketId: string, values: Values, requestId: string, token: string | null): Promise<boolean> {
    if (!token) return false;
    const n = await this.prisma.$executeRaw`
      UPDATE audit_logs SET "newValues" = COALESCE("newValues"::jsonb, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb
      WHERE id = ${ticketId} AND "entityType" = ${BULK_RUN_ENTITY}
        AND EXISTS (SELECT 1 FROM export_requests e WHERE e.id = ${requestId} AND e.status = 'RUNNING' AND e."claimToken" = ${token})`;
    return Number(n) > 0;
  }

  /**
   * S1: the campaign's run that may still allocate (anyone's in the tenant). FIRST any export request of this kind for
   * the campaign that is RUNNING with a fresh heartbeat (whatever its ticket says, no age limit); then tickets that are
   * QUEUED and can still start (bound to an open request, or unbound for a short grace), or RUNNING on a request that
   * is not beating but may still resume (within the window of its start).
   */
  async activeRun(clientId: string, campaignId: string, db: Db = this.prisma): Promise<{ runId: string; fileName: string; at: Date; interrupted: boolean } | null> {
    const beating = await db.exportRequest.findFirst({
      where: { clientId, kind: SCRATCH_BULK_ALLOCATION_KIND, status: 'RUNNING', heartbeatAt: { gte: staleCutoff() }, params: { path: ['campaignId'], equals: campaignId } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true, params: true },
    });
    // N1: a QUEUED request of this kind for the campaign is active too (it may start — and allocate — any moment).
    const live =
      beating ??
      (await db.exportRequest.findFirst({
        where: { clientId, kind: SCRATCH_BULK_ALLOCATION_KIND, status: 'QUEUED', params: { path: ['campaignId'], equals: campaignId } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, createdAt: true, params: true },
      }));
    if (live) {
      const p = (live.params ?? {}) as Values;
      return { runId: typeof p.ticketId === 'string' ? p.ticketId : live.id, fileName: typeof p.fileName === 'string' ? p.fileName : '', at: live.createdAt, interrupted: false };
    }
    const since = new Date(Date.now() - 2 * BULK_RUN_WINDOW_MINUTES * 60_000);
    const tickets = await db.auditLog.findMany({
      where: { entityType: BULK_RUN_ENTITY, entityId: campaignId, action: 'IMPORT', createdAt: { gte: since }, metadata: { path: ['clientId'], equals: clientId } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true, createdAt: true, newValues: true, metadata: true },
    });
    const now = Date.now();
    for (const t of tickets) {
      const v = (t.newValues ?? {}) as Values;
      const m = (t.metadata ?? {}) as Values;
      const st = stateOf(v);
      if (st !== 'QUEUED' && st !== 'RUNNING') continue;
      const fileName = typeof m.fileName === 'string' ? m.fileName : '';
      const reqId = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
      if (!reqId) {
        if (st === 'QUEUED' && now - t.createdAt.getTime() < UNBOUND_TICKET_GRACE_MS) return { runId: t.id, fileName, at: t.createdAt, interrupted: false };
        continue;
      }
      const req = await db.exportRequest.findFirst({ where: { id: reqId, clientId }, select: { status: true } });
      if (!(req?.status === 'QUEUED' || req?.status === 'RUNNING')) continue; // ended — it will never allocate more
      if (st === 'QUEUED') {
        const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : t.createdAt.getTime() + BULK_RUN_WINDOW_MINUTES * 60_000;
        if (exp > now) return { runId: t.id, fileName, at: t.createdAt, interrupted: false };
        continue;
      }
      const started = typeof v.startedAt === 'string' ? Date.parse(v.startedAt) : t.createdAt.getTime();
      if (started + BULK_RUN_WINDOW_MINUTES * 60_000 > now) return { runId: t.id, fileName, at: t.createdAt, interrupted: true };
    }
    return null;
  }

  // ── The background run (Downloads worker) ───────────────────────────────────────────────────

  /** N3: the requester may still allocate in this brand (active, same role, CLIENT_ADMIN still of this brand) and the brand still has the module. */
  private async requesterStillOk(user: JwtPayload, clientId: string): Promise<boolean> {
    const who = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { status: true, role: true, clientId: true } });
    if (!who || who.status !== 'ACTIVE' || who.role !== user.role) return false;
    if (user.role === 'CLIENT_ADMIN' && who.clientId !== clientId) return false;
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    return !!client && client.status !== 'INACTIVE' && scratchFlagsOf(client.features).scratchCards;
  }

  /**
   * `claimToken` = THIS worker attempt's claim (ExportRunContext.claimToken) — every write is guarded by it, so an
   * attempt that was superseded (reclaimed after a stale heartbeat) can never write over the live one.
   */
  async runBackground(user: JwtPayload, clientId: string, params: ScratchBulkAllocationParams, requestId: string | undefined, claimToken?: string): Promise<BulkRunResult> {
    if (!requestId) throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);
    if (!isBulkOperator(user) || user.clientId !== clientId) throw new ExportRefusedException(BULK_ROLE_MESSAGE);
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    if (!client || client.status === 'INACTIVE' || !scratchFlagsOf(client.features).scratchCards) throw new ExportRefusedException(SCRATCH_MODULE_OFF_MESSAGE);
    const c = await this.prisma.scratchCampaign.findFirst({
      where: { id: params.campaignId, clientId },
      select: { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true },
    });
    if (!c) throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);
    const own = await this.prisma.exportRequest.findFirst({ where: { id: requestId, clientId, kind: SCRATCH_BULK_ALLOCATION_KIND }, select: { claimToken: true } });
    if (!own) throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);
    const token = claimToken ?? own.claimToken;

    // The ticket: this user + tenant + campaign + preview + file, bound to THIS export request (a retry of it may resume).
    const t = await this.prisma.auditLog.findFirst({
      where: { id: params.ticketId, entityType: BULK_RUN_ENTITY, entityId: c.id, action: 'IMPORT', actorId: user.sub },
      select: { id: true, createdAt: true, newValues: true, metadata: true },
    });
    const m = (t?.metadata ?? {}) as Values;
    if (!t || m.background !== BULK_RUN_MARK || m.clientId !== clientId || m.previewId !== params.previewId || m.fileSha256 !== params.fileSha256 || typeof m.fileKey !== 'string') {
      throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);
    }
    const fileKey = m.fileKey;
    await this.prisma.$executeRaw`
      UPDATE audit_logs SET metadata = jsonb_set(metadata::jsonb, '{exportRequestId}', to_jsonb(${requestId}::text))
      WHERE id = ${t.id} AND (metadata->>'exportRequestId') IS NULL`;
    const bound = await this.prisma.auditLog.findUnique({ where: { id: t.id }, select: { metadata: true, newValues: true } });
    if (((bound?.metadata ?? {}) as Values).exportRequestId !== requestId) throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);
    const v = (bound?.newValues ?? {}) as Values;
    const generation = typeof m.generation === 'number' ? m.generation : 0;
    const fileName = typeof m.fileName === 'string' ? m.fileName : params.fileName;
    const st = stateOf(v);
    if (st === 'NOT_STARTED') throw new ExportRefusedException(typeof v.error === 'string' ? v.error : BULK_DID_NOT_START_MESSAGE);
    if (st === 'DONE' || st === 'STOPPED') return this.rebuild(t.id, clientId, c, fileName, generation, fileKey, v);
    const now = Date.now();
    if (st === 'QUEUED') {
      const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : 0;
      if (!(exp > now)) {
        await this.mergeIfMine(t.id, { state: 'NOT_STARTED', error: BULK_DID_NOT_START_MESSAGE }, requestId, token);
        throw new ExportRefusedException(BULK_DID_NOT_START_MESSAGE);
      }
    } else {
      const started = typeof v.startedAt === 'string' ? Date.parse(v.startedAt) : 0;
      if (!(started + BULK_RUN_WINDOW_MINUTES * 60_000 > now)) {
        await this.mergeIfMine(t.id, { state: 'STOPPED', stoppedReason: BULK_RESUME_REFUSED_MESSAGE, finishedAt: new Date().toISOString() }, requestId, token);
        throw new ExportRefusedException(BULK_RESUME_REFUSED_MESSAGE);
      }
    }
    // The requester must still be an active pool operator of this brand (from the database, not the stored token).
    if (!(await this.requesterStillOk(user, clientId))) {
      await this.mergeIfMine(t.id, { state: st === 'QUEUED' ? 'NOT_STARTED' : 'STOPPED', error: BULK_REQUESTER_GONE_MESSAGE, stoppedReason: BULK_REQUESTER_GONE_MESSAGE }, requestId, token);
      throw new ExportRefusedException(BULK_REQUESTER_GONE_MESSAGE);
    }
    const preview = await this.prisma.auditLog.findFirst({
      where: { id: params.previewId, entityType: BULK_PREVIEW_ENTITY, entityId: c.id, actorId: user.sub },
      select: { newValues: true, metadata: true },
    });
    const pm = (preview?.metadata ?? {}) as Values;
    if (!preview || pm.clientId !== clientId || pm.fileSha256 !== params.fileSha256 || pm.fileKey !== fileKey) throw new ExportRefusedException(BULK_NOT_FROM_PAGE_MESSAGE);

    installScratchApplyStopListener();
    const runStartedAt = Date.now();
    const deadline = runDeadline(runStartedAt, this.runBudgetMs);
    const shouldStop = async (): Promise<string | null> => {
      if (scratchApplyStopRequested(runStartedAt)) return 'the background worker is shutting down';
      if (deadline - Date.now() < this.runStopReserveMs) return 'the background job’s time limit was near';
      const r = await this.prisma.exportRequest.findUnique({ where: { id: requestId }, select: { status: true, claimToken: true } }).catch(() => null);
      if (!(r?.status === 'RUNNING' && r.claimToken === token)) return 'it was taken over or stopped';
      if (!(await this.requesterStillOk(user, clientId).catch(() => false))) return 'the person who confirmed it can no longer allocate cards in this brand';
      return null;
    };
    // The run's FIRST start (kept on resume): rows of this file allocated at/after it are THIS run's, before it "earlier".
    const runStart = st === 'RUNNING' && typeof v.startedAt === 'string' ? new Date(v.startedAt) : new Date();
    if (st === 'QUEUED' && !(await this.mergeIfMine(t.id, { state: 'RUNNING' satisfies BulkRunState, startedAt: runStart.toISOString() }, requestId, token))) {
      throw new ExportRefusedException('Another run of this bulk allocation took over — this attempt made no changes.');
    }

    const plan = await this.planFor(clientId, c, (preview.newValues ?? {}) as Values, fileKey, generation);
    const notApplied: NotAppliedRow[] = [...plan.notApplied];
    const na = (r: BulkRowResult, reason: string) =>
      notApplied.push({ rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count, reason });
    let stoppedReason: string | null = plan.a.closed ? `${ALLOCATION_CLOSED_PREFIX}: ${CAMPAIGN_LIVE_MESSAGES[plan.a.closed]}` : null;
    let allocatedNow = 0;
    let cardsAllocatedNow = 0;
    let mine = true;
    const byClub = new Map<string, { clubName: string; cards: number; rows: number }>();
    const countNow = (r: BulkRowResult) => {
      allocatedNow++;
      cardsAllocatedNow += r.count!;
      const b = byClub.get(r.clubId!) ?? { clubName: r.clubName, cards: 0, rows: 0 };
      b.cards += r.count!;
      b.rows++;
      byClub.set(r.clubId!, b);
    };
    // S2: a row already allocated under this file's key counts as THIS run's when it was written after the run first
    // started (an earlier attempt of the same run, resumed) — only older ones are "earlier".
    const applied: BulkAppliedRow[] = plan.done.map((r) => {
      const earlier = (plan.doneAt.get(r.rowNumber) ?? runStart) < runStart;
      if (!earlier) countNow(r);
      return { rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count ?? 0, earlier };
    });
    const queue = plan.apply;
    for (let i = 0; i < queue.length && !stoppedReason; i += this.partSize) {
      const why = await shouldStop();
      if (why) {
        stoppedReason = BULK_STOPPED_REASON(why);
        break;
      }
      for (const r of queue.slice(i, i + this.partSize)) {
        if (stoppedReason) {
          na(r, stoppedReason);
          continue;
        }
        try {
          const res = await this.alloc.allocate(user, c.id, { idempotencyKey: bulkRowKey(fileKey, generation, r.rowNumber), clubId: r.clubId!, toSalesUserId: r.salesUserId!, count: r.count! });
          applied.push({ rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count!, earlier: res.replayed });
          if (!res.replayed) countNow(r);
        } catch (e) {
          const msg = e instanceof HttpException ? e.message : null;
          if (!msg) this.logger.error(`[scratch-bulk-allocation] run ${t.id} row ${r.rowNumber} failed: ${String((e as Error)?.message ?? e)}`);
          if (msg?.startsWith(ALLOCATION_CLOSED_PREFIX)) {
            stoppedReason = `Stopped — ${msg}`;
            na(r, `Not allocated — ${msg}`);
            continue;
          }
          na(r, msg ? `Not allocated — ${msg}` : 'Not allocated — the database did not accept it. Preview the same file again and confirm: rows already allocated are skipped.');
        }
      }
      mine = await this.mergeIfMine(
        t.id,
        { rowsDone: Math.min(i + this.partSize, queue.length), allocatedNow, cardsAllocatedNow, notAppliedSoFar: notApplied.length, heartbeatAt: new Date().toISOString() },
        requestId,
        token,
      ).catch(() => false);
      if (!mine && !stoppedReason) stoppedReason = BULK_STOPPED_REASON('it was taken over or stopped');
    }
    // Rows never reached (stopped / closed before their part) are listed with the stop reason.
    if (stoppedReason) {
      const listed = new Set([...applied.map((x) => x.rowNumber), ...notApplied.map((x) => x.rowNumber)]);
      for (const r of queue) if (!listed.has(r.rowNumber)) na(r, stoppedReason.startsWith('Not allocated') ? stoppedReason : `Not allocated — ${stoppedReason}`);
    }
    notApplied.sort((a, b) => a.rowNumber - b.rowNumber);
    const state: BulkRunState = stoppedReason ? 'STOPPED' : 'DONE';
    const alreadyDone = applied.filter((x) => x.earlier).length;
    // Final write — only while this attempt still holds the claim (a superseded worker never marks a live run STOPPED).
    await this.mergeIfMine(
      t.id,
      {
        state,
        finishedAt: new Date().toISOString(),
        rowsDone: queue.length,
        allocatedNow,
        cardsAllocatedNow,
        alreadyDone,
        notApplied: notApplied.length,
        stoppedReason,
        byClub: [...byClub.entries()].map(([clubId, b]) => ({ clubId, ...b })),
        notAppliedRows: notApplied.slice(0, NOT_APPLIED_STORE_MAX),
      },
      requestId,
      token,
    ).catch(() => false);
    return {
      runId: t.id,
      campaign: { id: c.id, code: c.code, name: c.name },
      fileName,
      state,
      generation,
      rowsInFile: plan.rowsInFile,
      allocatedNow,
      cardsAllocatedNow,
      alreadyDone,
      stoppedReason,
      applied: applied.sort((a, b) => a.rowNumber - b.rowNumber),
      notApplied,
      notAppliedTotal: notApplied.length,
    };
  }

  /** A retry of a FINISHED run never allocates again: the workbook is rebuilt from the record + the file's allocations. */
  private async rebuild(runId: string, clientId: string, c: CampaignRow, fileName: string, generation: number, fileKey: string, v: Values): Promise<BulkRunResult> {
    const startedAt = typeof v.startedAt === 'string' ? new Date(v.startedAt) : null;
    const allocs = await this.prisma.scratchAllocation.findMany({
      where: { clientId, campaignId: c.id, idempotencyKey: { startsWith: bulkKeyPrefix(fileKey, generation) } },
      select: { idempotencyKey: true, count: true, createdAt: true, club: { select: { name: true } }, toSalesUserId: true },
    });
    const ids = [...new Set(allocs.map((a) => a.toSalesUserId).filter((x): x is string => !!x))];
    const people = new Map(
      (await this.prisma.salesUser.findMany({ where: { clientId, id: { in: ids } }, select: { id: true, employeeCode: true, user: { select: { name: true } } } })).map((p) => [p.id, p]),
    );
    const applied: BulkAppliedRow[] = allocs
      .map((a) => {
        const p = a.toSalesUserId ? people.get(a.toSalesUserId) : undefined;
        return {
          rowNumber: parseBulkRowKey(a.idempotencyKey)?.rowNumber ?? 0,
          employeeCode: p?.employeeCode ?? '',
          employeeName: p?.user?.name ?? null,
          clubName: a.club.name,
          count: a.count,
          // S2: allocated before this run started ⇒ by an earlier run of this file.
          earlier: !startedAt || a.createdAt < startedAt,
        };
      })
      .sort((a, b) => a.rowNumber - b.rowNumber);
    const notApplied = (Array.isArray(v.notAppliedRows) ? v.notAppliedRows : []) as NotAppliedRow[];
    return {
      runId,
      campaign: { id: c.id, code: c.code, name: c.name },
      fileName,
      state: stateOf(v),
      generation,
      rowsInFile: numOf(v, 'rowsInFile'),
      allocatedNow: numOf(v, 'allocatedNow'),
      cardsAllocatedNow: numOf(v, 'cardsAllocatedNow'),
      alreadyDone: numOf(v, 'alreadyDone'),
      stoppedReason: typeof v.stoppedReason === 'string' ? v.stoppedReason : null,
      applied,
      notApplied,
      notAppliedTotal: typeof v.notApplied === 'number' ? v.notApplied : notApplied.length,
    };
  }

  // ── Progress ────────────────────────────────────────────────────────────────────────────────

  private async view(user: JwtPayload, clientId: string, t: { id: string; createdAt: Date; newValues: unknown; metadata: unknown; actorId: string | null }) {
    const v = (t.newValues ?? {}) as Values;
    const m = (t.metadata ?? {}) as Values;
    const reqId = typeof m.exportRequestId === 'string' ? m.exportRequestId : null;
    const req = reqId ? await this.prisma.exportRequest.findFirst({ where: { id: reqId, clientId }, select: { status: true, heartbeatAt: true, createdAt: true, error: true } }) : null;
    let state = stateOf(v);
    const now = Date.now();
    const stale = req?.status === 'RUNNING' && (!req.heartbeatAt || now - req.heartbeatAt.getTime() > EXPORT_STALE_HEARTBEAT_MINUTES * 60_000);
    const waiting = req?.status === 'QUEUED' && now - req.createdAt.getTime() > EXPORT_SELF_HEAL_AFTER_MS;
    let error: string | null = typeof v.error === 'string' ? v.error : null;
    let stoppedReason: string | null = typeof v.stoppedReason === 'string' ? v.stoppedReason : null;
    // S5: the same start / resume rules the run applies, so the screen never says "running" for a run that cannot.
    if (state === 'QUEUED') {
      const exp = typeof m.ticketExpiresAt === 'string' ? Date.parse(m.ticketExpiresAt) : t.createdAt.getTime() + BULK_RUN_WINDOW_MINUTES * 60_000;
      if (!reqId && now - t.createdAt.getTime() > UNBOUND_TICKET_GRACE_MS) [state, error] = ['NOT_STARTED', BULK_NOT_QUEUED_MESSAGE];
      // N1: while its request is still QUEUED / RUNNING it is waiting / starting — never "nothing was allocated" yet.
      else if (!(exp > now) && !(req?.status === 'RUNNING' || req?.status === 'QUEUED')) [state, error] = ['NOT_STARTED', BULK_DID_NOT_START_MESSAGE];
    } else if (state === 'RUNNING' && (stale || req?.status === 'QUEUED')) {
      const started = typeof v.startedAt === 'string' ? Date.parse(v.startedAt) : t.createdAt.getTime();
      if (!(started + BULK_RUN_WINDOW_MINUTES * 60_000 > now)) [state, stoppedReason] = ['STOPPED', BULK_RESUME_REFUSED_MESSAGE];
    }
    // The export request ended without the run finishing its ticket (refused / failed) ⇒ say so, never "running".
    if ((state === 'QUEUED' || state === 'RUNNING') && req && (req.status === 'FAILED' || req.status === 'EXPIRED' || req.status === 'READY')) {
      error = req.error ?? 'The background run stopped on an error. Preview the same file again — rows already allocated are skipped.';
      state = state === 'QUEUED' ? 'NOT_STARTED' : 'STOPPED';
    }
    if ((stale || waiting) && (state === 'QUEUED' || state === 'RUNNING')) await this.kickWorker();
    const notAppliedRows = (Array.isArray(v.notAppliedRows) ? v.notAppliedRows : []) as NotAppliedRow[];
    const by = t.actorId ? await this.prisma.user.findUnique({ where: { id: t.actorId }, select: { name: true } }).catch(() => null) : null;
    return {
      runId: t.id,
      fileName: typeof m.fileName === 'string' ? m.fileName : '',
      confirmedAt: t.createdAt,
      confirmedBy: by?.name ?? null,
      mine: t.actorId === user.sub,
      state,
      interrupted: state === 'RUNNING' && !!stale,
      repeat: m.repeat === true,
      rowsToAllocate: numOf(v, 'rowsToAllocate'),
      rowsDone: numOf(v, 'rowsDone'),
      allocatedNow: numOf(v, 'allocatedNow'),
      cardsAllocatedNow: numOf(v, 'cardsAllocatedNow'),
      alreadyDone: numOf(v, 'alreadyDone'),
      notAppliedTotal: typeof v.notApplied === 'number' ? v.notApplied : numOf(v, 'notAppliedSoFar'),
      notApplied: notAppliedRows.slice(0, PROGRESS_LIST_MAX),
      byClub: Array.isArray(v.byClub) ? v.byClub : [],
      stoppedReason,
      error,
      exportRequestId: reqId,
      downloadReady: req?.status === 'READY',
    };
  }

  private static readonly RUN_SELECT = { id: true, createdAt: true, newValues: true, metadata: true, actorId: true } as const;

  async progress(user: JwtPayload, campaignId: string, runId: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const t = await this.prisma.auditLog.findFirst({
      where: { id: runId, entityType: BULK_RUN_ENTITY, entityId: c.id, action: 'IMPORT', metadata: { path: ['clientId'], equals: clientId } },
      select: ScratchBulkAllocationService.RUN_SELECT,
    });
    if (!t) throw new NotFoundException('That bulk allocation was not found for this campaign.');
    return this.view(user, clientId, t);
  }

  /** The campaign's latest run (anyone's in the brand, last 24 h) — the screen shows it after a reload. */
  async latest(user: JwtPayload, campaignId: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const t = await this.prisma.auditLog.findFirst({
      where: {
        entityType: BULK_RUN_ENTITY,
        entityId: c.id,
        action: 'IMPORT',
        createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) },
        metadata: { path: ['clientId'], equals: clientId },
      },
      orderBy: { createdAt: 'desc' },
      select: ScratchBulkAllocationService.RUN_SELECT,
    });
    return { run: t ? await this.view(user, clientId, t) : null };
  }

  /** Start the Downloads worker (the runner's public kick) — at most once a minute per instance; never throws. */
  private async kickWorker(): Promise<void> {
    const now = Date.now();
    if (now - lastKickAt < EXPORT_SELF_HEAL_MIN_INTERVAL_MS) return;
    lastKickAt = now;
    try {
      const runner = this.moduleRef?.get(ExportsRunnerService, { strict: false });
      if (runner?.isConfigured()) await runner.kick();
    } catch (e) {
      this.logger.warn(`[scratch-bulk-allocation] worker kick failed: ${String(e)}`);
    }
  }
}
