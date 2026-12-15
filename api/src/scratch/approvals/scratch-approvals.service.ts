/**
 * Scratch cards — HO per-card approvals (WP-B1; SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §4.5, §5.2 *1b*, §6 M9,
 * §8.3). TENANT-SCOPED: every query filters by the JWT clientId; the campaign is loaded by (id, clientId).
 *
 *   GET  /scratch/campaigns/:id/approvals                    list (cursor paging), one row per ISSUED card
 *   GET  /scratch/campaigns/:id/approvals/export.xlsx        Excel download (AuditLog EXPORT) incl. "not in list"
 *   POST /scratch/campaigns/:id/approvals/import             preview — classifies the file, records a PREVIEW (AuditLog
 *                                                            row = the preview id); no card is touched
 *   POST /scratch/campaigns/:id/approvals/import/not-applied.xlsx   every row of that file that would not be applied
 *   POST /scratch/campaigns/:id/approvals/import/confirm     apply (same file: SHA-256 + the preview id must match)
 *   GET  /scratch/campaigns/:id/approvals/imports/:importId/not-applied.xlsx   every row an import did not apply
 *   POST /scratch/cards/:cardId/approve {remark?}            one card
 *   POST /scratch/cards/:cardId/reject  {remark}             one card (remark required)
 *
 * Who: CLIENT_ADMIN (HO, D9), an ASSUMED GIFSY_ADMIN, and an MIS_USER that head office has given "Can approve scratch
 * cards" (owner 2026-12-07 — a live row in scratch_approver_grants for this tenant, re-read on every call: approver-grant.ts).
 * SALES never; an MIS user without the grant never (MIS stays read-only everywhere else — OQ-10). A granted MIS user's
 * decisions are recorded exactly like head office's (approvedById, AuditLog actor, the outlet's "approved" message).
 * When: any time after the link was shared (D11b), and ALSO after switch-off / end date (OQ-9) — the campaign-live
 * predicate is deliberately NOT used here; only the tenant module flag (ScratchFeatureGuard).
 *
 * Concurrency (§4.5 "approval vs approval"): every decision is a conditional UPDATE `WHERE approvalStatus='PENDING'`,
 * so two people deciding the same card at once ⇒ exactly one wins (the other gets a clear 409 / a listed row). The
 * redemption rows are locked FOR UPDATE first (sorted by id) so that two decisions on DIFFERENT cards of the SAME
 * redemption serialise and the last one sees "no card pending" — otherwise both could miss the APPROVED message.
 *
 * Excel import (audit 2026-12-02): applied in PARTS of at most IMPORT_PART_REDEMPTIONS redemptions, each its own short
 * transaction (lock those redemptions sorted → update → queue their APPROVED messages), so the redemption row locks
 * are held for one part only — an outlet scratching or a rep resending is never blocked behind a whole file. Every
 * card of a redemption is in the same part. One import per campaign at a time: a transaction-level advisory lock
 * (held on its own connection, no row locks) — a second import gets a plain 409. The classification is done ONCE at
 * confirm time against the live DB; a card decided by someone else meanwhile loses the conditional UPDATE and is
 * listed. A part that fails is listed loudly (its rows, why) and the others still apply.
 *
 * APPROVED message (M9, OQ-6): once per redemption, queued in the SAME transaction as the decision that leaves the
 * redemption with no PENDING card and ≥ 1 APPROVED card. The guard is `approvalNotifiedAt` (conditional UPDATE … WHERE
 * IS NULL) — it is stamped when the message is QUEUED, so it can never be queued twice. The body total is read from
 * the DB by the messenger (Σ APPROVED amounts — never from a sheet). A single decision sends at once and returns the
 * real outcome; an Excel import leaves the messages to the messenger's 30-second drain. Every outcome lands on the
 * ScratchMessage row and on this screen — with the §10A delivery receipt applied (a SENT-but-not-delivered message is
 * red) and the never-sent rule (claimed > 2 min ago, still QUEUED).
 * Rejected cards stay used (D12) — nothing is returned to stock.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PassThrough } from 'node:stream';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { createXlsxStreamWriter, type XlsxStreamWriter } from '../../common/xlsx-stream';
import { formatINR } from '../../common/money';
import { formatDateIST, istDateKey } from '../../common/ist-date';
import { ScratchMessageOutcome, ScratchMessengerService } from '../redeem/scratch-messenger.service';
import { maskMobile, phoneHashOf } from '../redeem/redeem.rules';
import { effectiveDelivery, loadReceiptStates, persistDeliveryFailures, ScratchReceiptState } from '../redeem/scratch-delivery-status';
import type { ScratchCampaignSettings } from '../scratch.types';
import { queueCreditedMessages } from '../payouts/credited-message';
import {
  APPROVAL_EXPORT_HEADERS,
  approvalExportHeaders,
  APPROVAL_EXPORT_HELP,
  APPROVAL_EXPORT_MAX_ROWS,
  APPROVED_RESEND_HINT,
  approvalExportCells,
  approvalMessageDue,
  approvedMessageView,
  ApprovalCardInfo,
  ApprovalDecision,
  ApprovalSkippedRow,
  ApprovalToApply,
  capForScreen,
  checkDecision,
  classifyApprovalRows,
  NO_DECISION_REASON,
  NOT_APPLIED_HEADERS,
  notAppliedCells,
  ParsedApprovalFile,
  parseApprovalSheet,
} from './approvals.rules';
import type { ScratchApprovalFiltersDto, ScratchApprovalListQueryDto } from './dto/scratch-approvals.dto';
import {
  APPROVALS_MIS_NO_GRANT_MESSAGE,
  APPROVER_GRANT_ROLE,
  ApproverGrantMissingException,
  approverActorMeta,
  hasActiveApproverGrant,
  lockApproverGrant,
} from './approver-grant';
import { outletMappingEnabled } from '../outlets/outlet-mapping';
import { mappedIsrLabels, mappedIsrText } from '../outlets/isr-labels';

export { APPROVALS_MIS_NO_GRANT_MESSAGE };

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 };
/** The import's advisory-lock holder: no row locks, just "one import per campaign" — long enough for 50k rows. */
const IMPORT_LOCK_TX_OPTS = { timeout: 15 * 60_000, maxWait: 10_000 };
const UPDATE_CHUNK = 1_000;
const LOOKUP_CHUNK = 5_000;
/** Redemptions per import part (each part = one short transaction). */
export const IMPORT_PART_REDEMPTIONS = 500;
/** Preview: rows that WILL be applied are listed up to this many (the counts + totals are always complete). */
const PREVIEW_APPLY_LIST_MAX = 500;
/** A preview can be applied for this long (then: preview again — cards may have been decided since). */
export const PREVIEW_VALID_MS = 60 * 60_000;
export const PREVIEW_ENTITY = 'ScratchApprovalImportPreview';

export const APPROVALS_ROLE_MESSAGE =
  'Only head office (client admin), Gifsy, or an MIS user head office has allowed to approve can approve or reject scratch cards.';
export const IMPORT_RUNNING_MESSAGE =
  'An approvals import is already running for this campaign. Wait for it to finish, then preview your file again — nothing from your file was applied.';

const CAMPAIGN_SELECT = { id: true, code: true, name: true, settings: true } satisfies Prisma.ScratchCampaignSelect;
type CampaignRow = Prisma.ScratchCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

const ROW_SELECT = {
  id: true,
  cardNumber: true,
  slot: true,
  amountPaise: true,
  revealedAt: true,
  drawnAt: true,
  approvalStatus: true,
  approvalRemark: true,
  approvedAt: true,
  approvedById: true,
  payoutStatus: true,
  club: { select: { id: true, name: true } },
  redemption: {
    select: {
      id: true,
      ref: true,
      createdAt: true,
      cardCount: true,
      outletProgress: true,
      upiCapturedAt: true,
      approvalNotifiedAt: true,
      redeemedBySalesUser: { select: { employeeCode: true, deletedAt: true, user: { select: { name: true } } } },
      outlet: { select: { outletCode: true, name: true, inList: true, upiId: true, beatName: true, mappedSalesUserId: true } },
      messages: {
        where: { kind: 'APPROVED' as const },
        select: { id: true, channel: true, status: true, error: true, createdAt: true, sentAt: true, attemptedAt: true, receiptId: true },
        orderBy: { createdAt: 'desc' as const },
        take: 1,
      },
    },
  },
} satisfies Prisma.ScratchCardSelect;
type RowIn = Prisma.ScratchCardGetPayload<{ select: typeof ROW_SELECT }>;

interface DecisionIn {
  cardId: string;
  redemptionId: string;
  decision: ApprovalDecision;
  remark: string | null;
}

interface ApplyResult {
  /** Cards actually changed (conditional update won). */
  applied: { cardId: string; redemptionId: string; decision: ApprovalDecision; amountPaise: bigint; cardNumber: string }[];
  /** Cards that were no longer PENDING when the update ran (someone else decided them) — or re-issued (below). */
  lost: string[];
  /** Of `lost`: cards no longer under the redemption the decision was made for (deleted by Gifsy, then given again). */
  reissued: Set<string>;
  /** APPROVED messages queued (one per redemption that just became fully decided with ≥ 1 approval). */
  queued: { messageId: string; redemptionId: string; ref: string; approvedCards: number; approvedPaise: bigint }[];
  /** Per touched redemption: what happens next with its outlet message. */
  redemptions: Map<string, { ref: string; pending: number; approved: number; rejected: number; approvedPaise: bigint; notified: boolean }>;
}

export interface ImportPartResult {
  part: number;
  redemptions: number;
  rows: number;
  applied: number;
  messagesQueued: number;
  ok: boolean;
  error: string | null;
}

const settingsOf = (s: unknown): ScratchCampaignSettings => (s && typeof s === 'object' && !Array.isArray(s) ? (s as ScratchCampaignSettings) : {});
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0).split('.')[0] || '0'));
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** Build an .xlsx with the streaming writer (rows go out as they are made; only the zipped bytes are held). */
async function xlsxBuffer(build: (xw: XlsxStreamWriter) => Promise<void>): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (b: Buffer) => chunks.push(b));
  const ended = new Promise<void>((resolve, reject) => {
    sink.on('end', () => resolve());
    sink.on('error', reject);
  });
  const xw = createXlsxStreamWriter(sink);
  await build(xw);
  await xw.finish();
  await ended;
  return Buffer.concat(chunks);
}

/** A decision for a card that Gifsy deleted and that was given again under another redemption (audit 2026-12-15). */
export const CARD_REISSUED_MESSAGE = 'This card was re-issued after a delete — reload approvals.';

@Injectable()
export class ScratchApprovalsService {
  private readonly logger = new Logger(ScratchApprovalsService.name);
  /** Redemptions per import part (a field so the real-PG test can force several parts with a small file). */
  importPartSize = IMPORT_PART_REDEMPTIONS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly messenger: ScratchMessengerService,
  ) {}

  // ── access ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * HO (CLIENT_ADMIN), an ASSUMED GIFSY_ADMIN, or an MIS_USER with a LIVE approver grant in this tenant (owner
   * 2026-12-07 — re-read on every call, so a revoke stops the next request); tenant = JWT clientId only.
   */
  private async clientOf(user: JwtPayload, db: Db = this.prisma): Promise<string> {
    if (!user.clientId) throw new ForbiddenException(APPROVALS_ROLE_MESSAGE);
    if (user.role === 'CLIENT_ADMIN') return user.clientId;
    if (user.role === 'GIFSY_ADMIN' && user.assumed === true) return user.clientId;
    if (user.role === APPROVER_GRANT_ROLE) {
      if (await hasActiveApproverGrant(db, user.clientId, user.sub)) return user.clientId;
      throw new ApproverGrantMissingException();
    }
    throw new ForbiddenException(APPROVALS_ROLE_MESSAGE);
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  private where(clientId: string, campaignId: string, q: ScratchApprovalFiltersDto, defaultStatus: 'PENDING' | 'ALL'): Prisma.ScratchCardWhereInput {
    const status = q.status ?? defaultStatus;
    const search = q.q?.trim();
    const and: Prisma.ScratchCardWhereInput[] = [];
    if (q.inList) and.push({ redemption: { outlet: { inList: q.inList === 'true' } } });
    if (search) {
      and.push({
        OR: [
          { cardNumber: { contains: search, mode: 'insensitive' } },
          { redemption: { ref: { contains: search, mode: 'insensitive' } } },
          { redemption: { outlet: { outletCode: { contains: search, mode: 'insensitive' } } } },
          { redemption: { outlet: { name: { contains: search, mode: 'insensitive' } } } },
        ],
      });
    }
    return {
      clientId,
      campaignId,
      status: 'ISSUED',
      ...(status !== 'ALL' ? { approvalStatus: status } : {}),
      ...(q.clubId ? { clubId: q.clubId } : {}),
      ...(and.length ? { AND: and } : {}),
    };
  }

  private async deciderNames(clientId: string, ids: (string | null)[]): Promise<Map<string, string>> {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    if (!uniq.length) return new Map();
    // Deciders are this tenant's HO / granted MIS user or a Gifsy admin (whose user row is NOT in this tenant) — only
    // those users are read, so no other tenant's staff name can ever leak.
    const users = await this.prisma.user.findMany({
      where: { id: { in: uniq }, OR: [{ clientId }, { role: 'GIFSY_ADMIN' }] },
      select: { id: true, name: true, clientId: true, role: true },
    });
    const label = (u: { name: string | null; clientId: string; role: string }) =>
      u.clientId !== clientId ? `Gifsy (${u.name || 'admin'})` : u.role === APPROVER_GRANT_ROLE ? `${u.name || 'MIS user'} (MIS)` : u.name || 'Head office';
    return new Map(users.map((u) => [u.id, label(u)]));
  }

  /** §10A receipts for the rows' APPROVED messages (one tenant-scoped batch) + persist terminal "not delivered". */
  private async receiptsOf(clientId: string, rows: RowIn[]): Promise<Map<string, ScratchReceiptState>> {
    const messages = rows.flatMap((r) => r.redemption?.messages ?? []);
    const receipts = await loadReceiptStates(this.prisma, clientId, messages.map((m) => m.receiptId));
    await persistDeliveryFailures(this.prisma, clientId, messages, receipts);
    return receipts;
  }

  private toRow(r: RowIn, names: Map<string, string>, receipts: Map<string, ScratchReceiptState>, now: number) {
    const red = r.redemption!;
    const by = red.redeemedBySalesUser;
    const msg = red.messages[0] ?? null;
    return {
      cardId: r.id,
      cardNumber: r.cardNumber,
      slot: r.slot,
      cardCount: red.cardCount,
      redemptionId: red.id,
      ref: red.ref,
      redeemedAt: red.createdAt,
      outletCode: red.outlet.outletCode,
      outletName: red.outlet.name,
      inList: red.outlet.inList,
      notInList: !red.outlet.inList,
      rep: { name: by.user?.name ?? 'Unknown person', employeeCode: by.employeeCode, removed: by.deletedAt != null },
      club: r.club,
      amountPaise: r.amountPaise == null ? null : num(r.amountPaise),
      revealed: r.revealedAt != null,
      outletProgress: red.outletProgress,
      upiCaptured: red.outlet.upiId != null,
      approvalStatus: r.approvalStatus,
      approvalRemark: r.approvalRemark,
      decidedAt: r.approvedAt,
      decidedBy: r.approvedById ? (names.get(r.approvedById) ?? 'Unknown person') : null,
      payoutStatus: r.payoutStatus,
      approvedMessage: msg
        ? approvedMessageView(msg, effectiveDelivery(msg, msg.receiptId ? receipts.get(msg.receiptId) : null, now), now)
        : red.approvalNotifiedAt
          ? // Stamped but no message row on record (should not happen — the row is written in the same transaction).
            { status: 'NEVER_SENT', error: 'No message on record for this redemption.', createdAt: red.approvalNotifiedAt, sentAt: null, problem: true, hint: APPROVED_RESEND_HINT }
          : null,
    };
  }

  private async rowsOut(clientId: string, rows: RowIn[]) {
    const now = Date.now();
    const [names, receipts] = await Promise.all([this.deciderNames(clientId, rows.map((r) => r.approvedById)), this.receiptsOf(clientId, rows)]);
    return rows.map((r) => this.toRow(r, names, receipts, now));
  }

  // ── GET list ────────────────────────────────────────────────────────────────────────────────────────────────────

  async list(user: JwtPayload, campaignId: string, q: ScratchApprovalListQueryDto) {
    const clientId = await this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const where = this.where(clientId, campaignId, q, 'PENDING');
    const limit = q.limit ?? 50;
    if (q.cursor) {
      const anchor = await this.prisma.scratchCard.findFirst({ where: { id: q.cursor, clientId, campaignId }, select: { id: true } });
      if (!anchor) throw new BadRequestException('The page marker is no longer valid — reload the list.');
    }
    const [rows, total, summary] = await Promise.all([
      this.prisma.scratchCard.findMany({
        where,
        // Oldest first: the approval queue is worked from the top; cards of one redemption stay together.
        orderBy: [{ drawnAt: 'asc' }, { redemptionId: 'asc' }, { slot: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        select: ROW_SELECT,
      }),
      this.prisma.scratchCard.count({ where }),
      // "Show more" (a cursor page) keeps the first page's tiles — the whole-campaign SQL is not re-run.
      q.cursor ? Promise.resolve(null) : this.summary(clientId, campaignId),
    ]);
    const page = rows.slice(0, limit);
    return {
      campaign: { id: c.id, code: c.code, name: c.name },
      summary,
      total,
      items: await this.rowsOut(clientId, page),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  /** Whole-campaign counts (unfiltered) for the header tiles. */
  private async summary(clientId: string, campaignId: string) {
    const rows = await this.prisma.$queryRaw<{ status: string; inList: boolean; cards: number; paise: bigint | null }[]>`
      SELECT c."approvalStatus"::text AS status, o."inList" AS "inList", COUNT(*)::int AS cards, SUM(c."amountPaise") AS paise
      FROM scratch_cards c
      JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.status = 'ISSUED'
      GROUP BY 1, 2`;
    const s = {
      pending: { cards: 0, amountPaise: 0 },
      approved: { cards: 0, amountPaise: 0 },
      rejected: { cards: 0, amountPaise: 0 },
      pendingNotInList: 0,
    };
    for (const r of rows) {
      const k = r.status === 'PENDING' ? 'pending' : r.status === 'APPROVED' ? 'approved' : r.status === 'REJECTED' ? 'rejected' : null;
      if (!k) continue;
      s[k].cards += num(r.cards);
      s[k].amountPaise += num(r.paise);
      if (k === 'pending' && !r.inList) s.pendingNotInList += num(r.cards);
    }
    return s;
  }

  // ── GET export.xlsx ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Streamed: cards are read LOOKUP_CHUNK at a time and written row by row (never all rows in memory). */
  async exportXlsx(user: JwtPayload, campaignId: string, q: ScratchApprovalFiltersDto): Promise<{ buffer: Buffer; filename: string; rows: number }> {
    const clientId = await this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const where = this.where(clientId, campaignId, q, 'ALL');
    const total = await this.prisma.scratchCard.count({ where });
    if (total > APPROVAL_EXPORT_MAX_ROWS) {
      throw new UnprocessableEntityException(
        `This download would have ${total.toLocaleString('en-IN')} cards — the most in one file is ${APPROVAL_EXPORT_MAX_ROWS.toLocaleString('en-IN')}. ` +
          'Choose a status or a club first.',
      );
    }
    let written = 0;
    // "Outlet beats + ISR mapping" ON (owner 2026-12-08): Beat name + Mapped ISR columns; OFF ⇒ the file as before.
    const mapping = await outletMappingEnabled(this.prisma, clientId);
    const headers = approvalExportHeaders(mapping);
    const buffer = await xlsxBuffer(async (xw) => {
      const sheet = await xw.addSheet('Approvals', headers, {
        widths: headers.map((h) => Math.min(Math.max(h.length + 2, 12), 40)),
      });
      let cursor: string | null = null;
      for (;;) {
        const batch: RowIn[] = await this.prisma.scratchCard.findMany({
          where,
          orderBy: [{ drawnAt: 'asc' }, { redemptionId: 'asc' }, { slot: 'asc' }, { id: 'asc' }],
          take: LOOKUP_CHUNK,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          select: ROW_SELECT,
        });
        if (!batch.length) break;
        const names = await this.deciderNames(clientId, batch.map((r) => r.approvedById));
        const isrLabels = mapping ? await mappedIsrLabels(this.prisma, clientId, batch.map((r) => r.redemption?.outlet.mappedSalesUserId)) : null;
        for (const r of batch) {
          const red = r.redemption!;
          const by = red.redeemedBySalesUser;
          await sheet.addRow(
            approvalExportCells({
              cardNumber: r.cardNumber,
              ref: red.ref,
              redeemedAt: red.createdAt,
              outletCode: red.outlet.outletCode,
              outletName: red.outlet.name,
              inList: red.outlet.inList,
              repName: (by.user?.name ?? 'Unknown person') + (by.deletedAt != null ? ' (removed)' : ''),
              repCode: by.employeeCode,
              club: r.club.name,
              amountPaise: r.amountPaise,
              revealed: r.revealedAt != null,
              upiCaptured: red.outlet.upiId != null,
              approvalStatus: r.approvalStatus,
              approvalRemark: r.approvalRemark,
              decidedBy: r.approvedById ? (names.get(r.approvedById) ?? 'Unknown person') : null,
              decidedAt: r.approvedAt,
              ...(isrLabels ? { beatName: red.outlet.beatName, mappedIsr: mappedIsrText(red.outlet.mappedSalesUserId, isrLabels) } : {}),
            }, mapping),
          );
          written++;
        }
        if (batch.length < LOOKUP_CHUNK) break;
        cursor = batch[batch.length - 1].id;
      }
      // An empty sheet still has the header row, so it can be filled and uploaded.
      const help = await xw.addSheet('How to fill', ['How to use this file'], { widths: [120] });
      for (const line of APPROVAL_EXPORT_HELP) await help.addRow([line]);
    });
    // Audited once the file is actually built.
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchApprovals',
        entityId: c.id,
        metadata: { clientId, campaignId: c.id, rows: written, filters: { ...q }, ...approverActorMeta(user) } as Prisma.InputJsonValue,
      },
    });
    return { buffer, filename: `scratch-approvals-${c.code}-${istDateKey(new Date())}.xlsx`, rows: written };
  }

  // ── POST one card ───────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * `expectedRedemptionId` = the redemption the approver was looking at (the screen sends it). A card Gifsy deleted and
   * that was then given again is under ANOTHER redemption — an old screen's decision must never land on it (audit
   * 2026-12-15). Internal callers may omit it (the redemption read here is used — still checked in the UPDATE).
   */
  async decideOne(user: JwtPayload, cardId: string, decision: ApprovalDecision, rawRemark: string | undefined, expectedRedemptionId?: string) {
    const clientId = await this.clientOf(user);
    const checked = checkDecision(decision, rawRemark ?? '');
    if ('error' in checked) throw new BadRequestException(checked.error);
    const result = await this.prisma.$transaction(async (tx) => {
      // Granted MIS: the grant row is read FOR SHARE, so a concurrent revoke waits for this decision (audit #1).
      if (user.role === APPROVER_GRANT_ROLE) await lockApproverGrant(tx, clientId, user.sub);
      const card = await tx.scratchCard.findFirst({
        where: { id: cardId, clientId },
        select: { id: true, campaignId: true, cardNumber: true, status: true, redemptionId: true, approvalStatus: true, approvedAt: true, approvedById: true },
      });
      if (!card) throw new NotFoundException('Card not found');
      if (expectedRedemptionId !== undefined && card.redemptionId !== expectedRedemptionId) throw new ConflictException(CARD_REISSUED_MESSAGE);
      if (card.status !== 'ISSUED' || !card.redemptionId) {
        throw new ConflictException(`Card ${card.cardNumber} has not been given to an outlet yet — only cards sent to an outlet can be approved or rejected.`);
      }
      const c = await this.campaign(tx, clientId, card.campaignId);
      if (card.approvalStatus !== 'PENDING') throw new ConflictException(await this.alreadyDecidedMessage(clientId, card));
      const r = await this.applyDecisions(tx, user, clientId, c, [{ cardId: card.id, redemptionId: card.redemptionId, decision, remark: checked.remark }], {
        source: 'single',
      });
      if (r.reissued.size) throw new ConflictException(CARD_REISSUED_MESSAGE);
      if (r.lost.length) {
        throw new ConflictException(`Someone else decided card ${card.cardNumber} just now — reload to see their decision.`);
      }
      return { r, campaignId: c.id };
    }, TX_OPTS);

    let outcomes: ScratchMessageOutcome[] = [];
    try {
      outcomes = await this.messenger.sendQueuedMessages(result.r.queued.map((q) => q.messageId));
    } catch (e) {
      // Never reached in practice (the messenger never throws) — the drain sends the queued row within ~30 s.
      this.logger.error(`[scratch-approvals] approved message could not be sent at once: ${String(e)}`);
    }
    const row = await this.prisma.scratchCard.findFirst({ where: { id: cardId, clientId }, select: ROW_SELECT });
    const [card] = await this.rowsOut(clientId, [row!]);
    const red = result.r.redemptions.get(row!.redemption!.id)!;
    const message = this.messageNote(red, result.r.queued[0] ?? null, outcomes);
    return { card, message };
  }

  private async alreadyDecidedMessage(clientId: string, card: { cardNumber: string; approvalStatus: string | null; approvedAt: Date | null; approvedById: string | null }) {
    const names = await this.deciderNames(clientId, [card.approvedById]);
    const who = card.approvedById ? ` by ${names.get(card.approvedById) ?? 'someone'}` : '';
    const when = card.approvedAt ? ` on ${formatDateIST(card.approvedAt)}` : '';
    const what = card.approvalStatus === 'APPROVED' ? 'approved' : 'rejected';
    return `Card ${card.cardNumber} was already ${what}${who}${when} — a decision can’t be changed.`;
  }

  /** Plain-words line about the outlet's "approved" message after a single decision. */
  private messageNote(
    red: { ref: string; pending: number; approved: number; rejected: number; approvedPaise: bigint; notified: boolean },
    queued: { approvedCards: number; approvedPaise: bigint } | null,
    outcomes: ScratchMessageOutcome[],
  ): { state: 'WAITING' | 'NONE' | 'SENT' | 'FAILED' | 'QUEUED' | 'ALREADY_SENT'; text: string; outcomes: ScratchMessageOutcome[] } {
    if (red.pending > 0) {
      return {
        state: 'WAITING',
        text: `The outlet gets one "approved" message once every card of ${red.ref} is decided — ${red.pending} card${red.pending === 1 ? '' : 's'} still waiting.`,
        outcomes,
      };
    }
    if (red.approved === 0) return { state: 'NONE', text: `Every card of ${red.ref} is rejected — no message goes to the outlet.`, outcomes };
    if (!queued) return { state: 'ALREADY_SENT', text: `The "approved" message for ${red.ref} was already queued earlier (sent once only).`, outcomes };
    const what = `${formatINR(queued.approvedPaise)} for ${queued.approvedCards} card${queued.approvedCards === 1 ? '' : 's'}`;
    const o = outcomes[0];
    if (!o || o.status === 'QUEUED') {
      return { state: 'QUEUED', text: `The "approved" message (${what}) is queued and goes out within a minute. Check its status on this page.`, outcomes };
    }
    if (o.status === 'SENT') {
      // Only promise a delivery report when receipts are on (same gate as the messenger) — on staging they are off and
      // no report ever arrives (staging screen pass 2026-12-04).
      const tracked = process.env.DELIVERY_RECEIPTS_ENABLED === 'true';
      return {
        state: 'SENT',
        text: tracked
          ? `"Approved" WhatsApp handed to the provider for the outlet (${what}) — delivery shows on this page when the report arrives.`
          : `"Approved" WhatsApp handed to the provider for the outlet (${what}). Delivery reports are switched off, so delivery can't be confirmed here.`,
        outcomes,
      };
    }
    // One reason, said once (the messenger's error already starts with its own words — never "NOT sent: Not sent — …").
    const reason = (o.error ?? '').trim() || `status ${o.status.toLowerCase().replace(/_/g, ' ')}`;
    return { state: 'FAILED', text: `The "approved" WhatsApp (${what}) did not go out. Reason: ${reason} ${APPROVED_RESEND_HINT}`, outcomes };
  }

  // ── the one writer ──────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Apply decisions inside the caller's transaction: lock the redemptions (sorted), conditional UPDATE from PENDING,
   * one AuditLog row per changed card, then queue the APPROVED message for every redemption that just became fully
   * decided with ≥ 1 approval (guarded by `approvalNotifiedAt IS NULL`).
   */
  private async applyDecisions(
    tx: Tx,
    user: JwtPayload,
    clientId: string,
    c: CampaignRow,
    decisions: DecisionIn[],
    meta: { source: 'single' | 'import'; importId?: string },
  ): Promise<ApplyResult> {
    const redemptionIds = [...new Set(decisions.map((d) => d.redemptionId))].sort();
    const now = new Date();
    if (redemptionIds.length) {
      await tx.$queryRaw`
        SELECT id FROM scratch_redemptions
        WHERE "clientId" = ${clientId} AND "campaignId" = ${c.id} AND id = ANY(${redemptionIds}::text[])
        ORDER BY id FOR UPDATE`;
    }
    const applied: ApplyResult['applied'] = [];
    for (let i = 0; i < decisions.length; i += UPDATE_CHUNK) {
      const part = decisions.slice(i, i + UPDATE_CHUNK);
      const values = Prisma.join(part.map((d) => Prisma.sql`(${d.cardId}::text, ${d.decision}::text, ${d.remark}::text, ${d.redemptionId}::text)`));
      const rows = await tx.$queryRaw<{ id: string; redemptionId: string; approvalStatus: ApprovalDecision; amountPaise: bigint | null; cardNumber: string }[]>`
        UPDATE scratch_cards AS c
        SET "approvalStatus" = v.d::"ScratchApprovalStatus", "approvalRemark" = v.r, "approvedById" = ${user.sub},
            "approvedAt" = ${now}, "updatedAt" = ${now}
        FROM (VALUES ${values}) AS v(id, d, r, red)
        WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."campaignId" = ${c.id}
          AND c.status = 'ISSUED' AND c."approvalStatus" = 'PENDING'
          -- The card must still be under the redemption the decision was made for (and whose row is locked above): a
          -- card Gifsy deleted and then gave again is NEVER decided by an old screen / file (audit 2026-12-15).
          AND c."redemptionId" = v.red
        RETURNING c.id, c."redemptionId", c."approvalStatus"::text AS "approvalStatus", c."amountPaise", c."cardNumber"`;
      for (const r of rows) applied.push({ cardId: r.id, redemptionId: r.redemptionId, decision: r.approvalStatus, amountPaise: big(r.amountPaise), cardNumber: r.cardNumber });
    }
    const won = new Set(applied.map((a) => a.cardId));
    const lost = decisions.filter((d) => !won.has(d.cardId)).map((d) => d.cardId);
    const reissued = new Set<string>();
    if (lost.length) {
      const expected = new Map(decisions.map((d) => [d.cardId, d.redemptionId]));
      const now2 = await tx.scratchCard.findMany({ where: { id: { in: lost }, clientId }, select: { id: true, redemptionId: true } });
      for (const k of now2) if (k.redemptionId !== expected.get(k.id)) reissued.add(k.id);
    }
    const remarkOf = new Map(decisions.map((d) => [d.cardId, d.remark]));

    if (applied.length) {
      await tx.auditLog.createMany({
        data: applied.map((a) => ({
          actorId: user.sub,
          action: a.decision === 'APPROVED' ? ('APPROVE' as const) : ('REJECT' as const),
          entityType: 'ScratchCard',
          entityId: a.cardId,
          oldValues: { approvalStatus: 'PENDING' },
          newValues: { approvalStatus: a.decision, approvalRemark: remarkOf.get(a.cardId) ?? null },
          metadata: {
            clientId,
            campaignId: c.id,
            redemptionId: a.redemptionId,
            cardNumber: a.cardNumber,
            amountPaise: a.amountPaise.toString(),
            source: meta.source,
            ...approverActorMeta(user),
            ...(meta.importId ? { importId: meta.importId } : {}),
          },
        })),
      });
    }

    // Redemption state after the decisions (the locks above make this the committed truth for these redemptions).
    const touched = [...new Set(applied.map((a) => a.redemptionId))].sort();
    const redemptions: ApplyResult['redemptions'] = new Map();
    const queued: ApplyResult['queued'] = [];
    if (touched.length) {
      const states = await tx.$queryRaw<
        { id: string; ref: string; outletMobile: string; notified: boolean; pending: number; approved: number; rejected: number; approvedPaise: bigint | null }[]
      >`
        SELECT r.id, r.ref, r."outletMobile", (r."approvalNotifiedAt" IS NOT NULL) AS notified,
          COUNT(*) FILTER (WHERE c."approvalStatus" = 'PENDING')::int AS pending,
          COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED')::int AS approved,
          COUNT(*) FILTER (WHERE c."approvalStatus" = 'REJECTED')::int AS rejected,
          SUM(c."amountPaise") FILTER (WHERE c."approvalStatus" = 'APPROVED') AS "approvedPaise"
        FROM scratch_redemptions r
        JOIN scratch_cards c ON c."redemptionId" = r.id AND c."clientId" = ${clientId}
        WHERE r."clientId" = ${clientId} AND r.id = ANY(${touched}::text[])
        GROUP BY r.id`;
      const tpl = settingsOf(c.settings).whatsapp?.approved?.templateName ?? null;
      for (const s of states) {
        const st = { ref: s.ref, pending: num(s.pending), approved: num(s.approved), rejected: num(s.rejected), approvedPaise: big(s.approvedPaise), notified: s.notified };
        redemptions.set(s.id, st);
        if (!approvalMessageDue(st)) continue;
        const claimed = await tx.scratchRedemption.updateMany({
          where: { id: s.id, clientId, approvalNotifiedAt: null },
          data: { approvalNotifiedAt: now },
        });
        if (claimed.count !== 1) continue;
        const m = await tx.scratchMessage.create({
          data: {
            clientId,
            campaignId: c.id,
            redemptionId: s.id,
            kind: 'APPROVED',
            channel: 'WHATSAPP',
            phoneMasked: maskMobile(s.outletMobile),
            phoneHash: phoneHashOf(s.outletMobile),
            templateRef: tpl,
            bodyVarsRef: { redemptionId: s.id, kind: 'approved', approvedCards: st.approved, approvedTotalPaise: st.approvedPaise.toString() },
            status: 'QUEUED',
            triggeredByUserId: user.sub,
          },
          select: { id: true },
        });
        queued.push({ messageId: m.id, redemptionId: s.id, ref: s.ref, approvedCards: st.approved, approvedPaise: st.approvedPaise });
      }
    }
    // B2 (§6 M9): deciding the LAST pending card can make the CREDITED message due when the approved cards are already
    // paid / failed (e.g. one card paid, the other rejected later). Same outbox + once-only guard as the payout import;
    // the redemptions are locked above. Sent by the messenger's drain (or "Send now" on the Payments page).
    if (touched.length) {
      await queueCreditedMessages(tx, { clientId, campaignId: c.id, settings: c.settings, redemptionIds: touched, actorUserId: user.sub, now });
    }
    return { applied, lost, reissued, queued, redemptions };
  }

  // ── Excel import ────────────────────────────────────────────────────────────────────────────────────────────────

  private fileOf(file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the approvals Excel file (.xlsx) to upload.');
    const parsed = parseApprovalSheet(file.buffer);
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  private async cardsFor(db: Db, clientId: string, campaignId: string, keys: string[]): Promise<Map<string, ApprovalCardInfo>> {
    const uniq = [...new Set(keys.filter(Boolean))];
    const out = new Map<string, ApprovalCardInfo>();
    for (let i = 0; i < uniq.length; i += LOOKUP_CHUNK) {
      const rows = await db.scratchCard.findMany({
        where: { clientId, campaignId, cardNumber: { in: uniq.slice(i, i + LOOKUP_CHUNK) } },
        select: { id: true, cardNumber: true, status: true, redemptionId: true, approvalStatus: true, approvedAt: true, amountPaise: true, redemption: { select: { ref: true } } },
      });
      for (const r of rows) {
        out.set(r.cardNumber.toUpperCase(), {
          id: r.id,
          cardNumber: r.cardNumber,
          status: r.status,
          redemptionId: r.redemptionId,
          ref: r.redemption?.ref ?? null,
          approvalStatus: r.approvalStatus,
          approvedAt: r.approvedAt,
          amountPaise: r.amountPaise,
        });
      }
    }
    return out;
  }

  private async classify(clientId: string, campaignId: string, parsed: ParsedApprovalFile) {
    const cards = await this.cardsFor(this.prisma, clientId, campaignId, parsed.rows.map((r) => r.cardKey));
    return classifyApprovalRows(parsed.rows, cards);
  }

  private static notAppliedBuffer(skipped: ApprovalSkippedRow[], noDecision: { rowNumber: number; cardNumber: string }[]): Promise<Buffer> {
    return xlsxBuffer(async (xw) => {
      const sheet = await xw.addSheet('Not applied', NOT_APPLIED_HEADERS, { widths: [12, 18, 20, 12, 14, 90] });
      const rows = notAppliedCells(skipped, noDecision);
      for (const r of rows) await sheet.addRow(r);
      if (!rows.length) await sheet.addRow(['Every row of the file was applied.']);
    });
  }

  /**
   * Preview — classifies the file against the live DB and records the preview (AuditLog row; its id is the preview id
   * the confirm must send). No card is touched. Lists sent to the screen are capped (counts complete).
   */
  async importPreview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const parsed = this.fileOf(file);
    const cls = await this.classify(clientId, campaignId, parsed);
    const approve = cls.apply.filter((a) => a.decision === 'APPROVED');
    const reject = cls.apply.filter((a) => a.decision === 'REJECTED');
    const sum = (xs: { amountPaise: bigint }[]) => num(xs.reduce((s, x) => s + x.amountPaise, 0n));
    const fileName = (file!.originalname || 'approvals.xlsx').slice(0, 200);
    const counts = {
      approve: approve.length,
      reject: reject.length,
      alreadyDone: cls.skipped.filter((s) => s.kind === 'ALREADY_DONE').length,
      refused: cls.skipped.filter((s) => s.kind === 'REFUSED').length,
      noDecision: cls.noDecision.length,
    };
    const preview = await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'CREATE',
        entityType: PREVIEW_ENTITY,
        entityId: c.id,
        newValues: counts,
        metadata: { clientId, campaignId: c.id, fileSha256: parsed.sha256, fileName, rowsInFile: parsed.rowsInFile, ...approverActorMeta(user) },
      },
      select: { id: true },
    });
    const skipped = capForScreen(cls.skipped);
    const noDecision = capForScreen(cls.noDecision);
    return {
      campaign: { id: c.id, code: c.code, name: c.name },
      previewId: preview.id,
      fileName,
      fileSha256: parsed.sha256,
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      counts,
      totals: { approvePaise: sum(approve), rejectPaise: sum(reject) },
      toApply: cls.apply.slice(0, PREVIEW_APPLY_LIST_MAX).map((a) => ({
        rowNumber: a.rowNumber,
        cardNumber: a.cardNumber,
        ref: a.ref,
        decision: a.decision,
        remark: a.remark,
        amountPaise: num(a.amountPaise),
      })),
      toApplyTruncated: cls.apply.length > PREVIEW_APPLY_LIST_MAX,
      skipped: skipped.shown,
      skippedTotal: skipped.total,
      skippedTruncated: skipped.truncated,
      noDecision: noDecision.shown,
      noDecisionTotal: noDecision.total,
      noDecisionTruncated: noDecision.truncated,
    };
  }

  /** Every row of THIS file that would not be applied right now (preview step) — the full list as Excel. */
  async previewNotAppliedXlsx(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const parsed = this.fileOf(file);
    const cls = await this.classify(clientId, campaignId, parsed);
    return {
      buffer: await ScratchApprovalsService.notAppliedBuffer(cls.skipped, cls.noDecision),
      filename: `scratch-approvals-not-applied-${c.code}-${istDateKey(new Date())}.xlsx`,
    };
  }

  /** Every row an import did NOT apply (from its stored record) — the full list as Excel. */
  async importNotAppliedXlsx(user: JwtPayload, campaignId: string, importId: string) {
    const clientId = await this.clientOf(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const imp = await this.prisma.scratchApprovalImport.findFirst({ where: { id: importId, clientId, campaignId: c.id }, select: { skippedRows: true } });
    if (!imp) throw new NotFoundException('That import was not found for this campaign.');
    const stored = (Array.isArray(imp.skippedRows) ? imp.skippedRows : []) as unknown as Array<ApprovalSkippedRow | (Omit<ApprovalSkippedRow, 'kind'> & { kind: 'NO_DECISION' })>;
    const skipped = stored.filter((s): s is ApprovalSkippedRow => s.kind !== 'NO_DECISION');
    const noDecision = stored.filter((s) => s.kind === 'NO_DECISION').map((s) => ({ rowNumber: s.rowNumber, cardNumber: s.cardNumber }));
    return {
      buffer: await ScratchApprovalsService.notAppliedBuffer(skipped, noDecision),
      filename: `scratch-approvals-not-applied-${c.code}-${istDateKey(new Date())}.xlsx`,
    };
  }

  /** The preview must exist, be this user's, for this campaign + this exact file, and be recent. */
  private async checkPreview(user: JwtPayload, clientId: string, campaignId: string, previewId: string | undefined, sha256: string) {
    if (!previewId) throw new ConflictException('Preview the file before applying it.');
    const p = await this.prisma.auditLog.findFirst({
      where: { id: previewId, entityType: PREVIEW_ENTITY, entityId: campaignId, actorId: user.sub },
      select: { metadata: true, createdAt: true },
    });
    const md = (p?.metadata ?? {}) as { clientId?: unknown; fileSha256?: unknown };
    if (!p || md.clientId !== clientId || md.fileSha256 !== sha256) {
      throw new ConflictException('This file was not previewed here (or it changed since). Preview it again before applying.');
    }
    if (Date.now() - p.createdAt.getTime() > PREVIEW_VALID_MS) {
      throw new ConflictException('The preview is more than an hour old — cards may have been decided since. Preview the file again before applying.');
    }
  }

  async importConfirm(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined, fileSha256: string, previewId?: string) {
    const clientId = await this.clientOf(user);
    const parsed = this.fileOf(file);
    if (parsed.sha256 !== fileSha256) {
      throw new ConflictException('This is not the file you previewed (it changed since). Preview it again before applying.');
    }
    const c = await this.campaign(this.prisma, clientId, campaignId);
    await this.checkPreview(user, clientId, c.id, previewId, parsed.sha256);
    const fileName = (file!.originalname || 'approvals.xlsx').slice(0, 200);
    // One import per campaign at a time: a transaction-level advisory lock on its OWN connection (no row locks — the
    // parts below run in their own short transactions). Released when this holder commits / rolls back.
    return this.prisma.$transaction(async (lockTx) => {
      const got = await lockTx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext('scratch_approval_import'), hashtext(${c.id})) AS locked`;
      if (!got[0]?.locked) throw new ConflictException(IMPORT_RUNNING_MESSAGE);
      return this.applyImport(user, clientId, c, parsed, fileName);
    }, IMPORT_LOCK_TX_OPTS);
  }

  private async applyImport(user: JwtPayload, clientId: string, c: CampaignRow, parsed: ParsedApprovalFile, fileName: string) {
    // Classified ONCE here against the live DB (the preview only showed what would happen). A card decided by someone
    // else after this read loses the conditional UPDATE below and is listed — never re-decided.
    const cls = await this.classify(clientId, c.id, parsed);
    const imp = await this.prisma.scratchApprovalImport.create({
      data: { clientId, campaignId: c.id, fileName, fileSha256: parsed.sha256, rows: parsed.rowsInFile, applied: 0, skipped: 0, totalPaise: 0n, actorUserId: user.sub },
      select: { id: true },
    });

    // Parts: whole redemptions only (so the once-per-redemption APPROVED rule sees all of a redemption's cards at once).
    const byRedemption = new Map<string, ApprovalToApply[]>();
    for (const a of cls.apply) byRedemption.set(a.redemptionId, [...(byRedemption.get(a.redemptionId) ?? []), a]);
    const redemptionIds = [...byRedemption.keys()].sort();
    const partIds: string[][] = [];
    for (let i = 0; i < redemptionIds.length; i += this.importPartSize) partIds.push(redemptionIds.slice(i, i + this.importPartSize));

    const applied: ApplyResult['applied'] = [];
    const queued: ApplyResult['queued'] = [];
    const notApplied: ApprovalSkippedRow[] = [];
    const parts: ImportPartResult[] = [];
    let stoppedReason: 'APPROVER_GRANT_REVOKED' | null = null;
    for (const [i, ids] of partIds.entries()) {
      const rows = ids.flatMap((id) => byRedemption.get(id)!);
      const label = `part ${i + 1} of ${partIds.length}`;
      try {
        const r = await this.prisma.$transaction(async (tx) => {
          // A granted MIS user's right is re-checked (FOR SHARE) for EVERY part: head office turning it off mid-file
          // STOPS the import here — this part and every later one are listed as stopped (audit #2).
          if (user.role === APPROVER_GRANT_ROLE) await lockApproverGrant(tx, clientId, user.sub);
          const res = await this.applyDecisions(
            tx,
            user,
            clientId,
            c,
            rows.map((a) => ({ cardId: a.cardId, redemptionId: a.redemptionId, decision: a.decision, remark: a.remark })),
            { source: 'import', importId: imp.id },
          );
          const approvedPaise = res.applied.filter((a) => a.decision === 'APPROVED').reduce((s, a) => s + a.amountPaise, 0n);
          await tx.scratchApprovalImport.update({
            where: { id: imp.id },
            data: { applied: { increment: res.applied.length }, totalPaise: { increment: approvedPaise } },
          });
          return res;
        }, TX_OPTS);
        applied.push(...r.applied);
        queued.push(...r.queued);
        const lostSet = new Set(r.lost);
        for (const a of rows.filter((x) => lostSet.has(x.cardId))) {
          notApplied.push({
            rowNumber: a.rowNumber,
            cardNumber: a.cardNumber,
            ref: a.ref,
            decision: a.decision,
            kind: 'REFUSED',
            reason: r.reissued.has(a.cardId)
              ? `${CARD_REISSUED_MESSAGE} (card ${a.cardNumber}, file row for ${a.ref})`
              : `Card ${a.cardNumber} was decided by someone else while this file was being applied — reload to see that decision.`,
          });
        }
        parts.push({ part: i + 1, redemptions: ids.length, rows: rows.length, applied: r.applied.length, messagesQueued: r.queued.length, ok: true, error: null });
      } catch (e) {
        if (e instanceof ApproverGrantMissingException) {
          stoppedReason = 'APPROVER_GRANT_REVOKED';
          const before = parts.filter((p) => p.ok).length;
          const reason =
            'Stopped — your approve right was turned off by head office while this file was applied. ' +
            (i === 0 ? 'Nothing from this file was applied.' : `Parts 1–${i} of ${partIds.length} were applied before that (${plural(before, 'part')} saved); this row was not.`);
          this.logger.warn(`[scratch-approvals] import ${imp.id} stopped at ${label}: approver grant turned off`);
          for (const [j, restIds] of partIds.entries()) {
            if (j < i) continue;
            const restRows = restIds.flatMap((id) => byRedemption.get(id)!);
            for (const a of restRows) notApplied.push({ rowNumber: a.rowNumber, cardNumber: a.cardNumber, ref: a.ref, decision: a.decision, kind: 'REFUSED', reason });
            parts.push({ part: j + 1, redemptions: restIds.length, rows: restRows.length, applied: 0, messagesQueued: 0, ok: false, error: 'stopped — approve right turned off' });
          }
          break;
        }
        const why = e instanceof HttpException ? e.message : 'the database did not accept it';
        this.logger.error(`[scratch-approvals] import ${imp.id} ${label} failed: ${String((e as Error)?.message ?? e)}`);
        for (const a of rows) {
          notApplied.push({
            rowNumber: a.rowNumber,
            cardNumber: a.cardNumber,
            ref: a.ref,
            decision: a.decision,
            kind: 'REFUSED',
            reason: `Not applied — ${label} of this file could not be saved (${why}). Upload the same file again to apply it; cards already decided are skipped.`,
          });
        }
        parts.push({ part: i + 1, redemptions: ids.length, rows: rows.length, applied: 0, messagesQueued: 0, ok: false, error: why });
      }
    }

    const skipped = [...cls.skipped, ...notApplied].sort((a, b) => a.rowNumber - b.rowNumber);
    const approvedRows = applied.filter((a) => a.decision === 'APPROVED');
    const rejectedRows = applied.filter((a) => a.decision === 'REJECTED');
    const approvedPaise = approvedRows.reduce((s, a) => s + a.amountPaise, 0n);
    const rejectedPaise = rejectedRows.reduce((s, a) => s + a.amountPaise, 0n);
    // "Not applied" = every row of the file that changed nothing: refused + already done + no decision. The import
    // record and the IMPORT audit row carry the SAME number (and the same breakdown).
    const notAppliedTotal = skipped.length + cls.noDecision.length;
    await this.prisma.scratchApprovalImport.update({
      where: { id: imp.id },
      data: {
        skipped: notAppliedTotal,
        skippedRows: [
          ...skipped,
          ...cls.noDecision.map((n) => ({ rowNumber: n.rowNumber, cardNumber: n.cardNumber, ref: '', decision: '', kind: 'NO_DECISION', reason: NO_DECISION_REASON })),
        ].sort((a, b) => a.rowNumber - b.rowNumber) as unknown as Prisma.InputJsonValue,
      },
    });
    const partsFailed = parts.filter((p) => !p.ok).length;
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'IMPORT',
        entityType: 'ScratchApprovalImport',
        entityId: imp.id,
        newValues: {
          approved: approvedRows.length,
          rejected: rejectedRows.length,
          skipped: notAppliedTotal,
          refusedOrAlreadyDone: skipped.length,
          noDecision: cls.noDecision.length,
          approvedPaise: approvedPaise.toString(),
          messagesQueued: queued.length,
          parts: parts.length,
          partsFailed,
          stoppedReason,
        },
        metadata: { clientId, campaignId: c.id, fileSha256: parsed.sha256, fileName, ...approverActorMeta(user) },
      },
    });

    const shownSkipped = capForScreen(skipped);
    const shownNoDecision = capForScreen(cls.noDecision);
    return {
      importId: imp.id,
      rowsInFile: parsed.rowsInFile,
      approved: approvedRows.length,
      rejected: rejectedRows.length,
      approvedPaise: num(approvedPaise),
      rejectedPaise: num(rejectedPaise),
      skipped: shownSkipped.shown,
      skippedTotal: shownSkipped.total,
      skippedTruncated: shownSkipped.truncated,
      noDecision: shownNoDecision.shown,
      noDecisionTotal: shownNoDecision.total,
      noDecisionTruncated: shownNoDecision.truncated,
      parts,
      partsFailed,
      stoppedReason,
      partsNote: stoppedReason
        ? `Stopped — your approve right was turned off by head office while this file was applied. ${plural(parts.length - partsFailed, 'part')} of ${parts.length} were applied before that; the rest are listed as not applied.`
        : partsFailed
          ? `${plural(partsFailed, 'part')} of ${parts.length} could not be saved — their rows are listed as not applied. Upload the same file again to apply them (cards already decided are skipped).`
          : null,
      // Sent by the messenger's drain (every ~30 s); outcomes show per card on the approvals list.
      messagesQueued: queued.length,
      messageNote: queued.length
        ? `${queued.length} outlet${queued.length === 1 ? '' : 's'} will get the "approved" WhatsApp within a few minutes. Any message that fails is shown in red on the list.`
        : 'No outlet message is due yet (an outlet gets one "approved" message once every card of its redemption is decided and at least one is approved).',
    };
  }
}
