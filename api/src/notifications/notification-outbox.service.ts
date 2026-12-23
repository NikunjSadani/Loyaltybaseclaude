import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ChannelsOutcome,
  NotificationsService,
  NotifyUserParams,
  NotifyUserWithChannelsParams,
} from './notifications.service';

/** At most this many recipients are being sent to at once per instance (MSG91 rate limits; ~20 msg/s at ~250 ms each). */
export const OUTBOX_CONCURRENCY = 5;
/**
 * A drain pass stops CLAIMING new rows after this long (in-flight sends finish; MSG91 calls time out at 10 s). The
 * push-drain Cloud Scheduler job's attempt deadline is 30 s, so 18 s + one 10 s send stays inside it.
 */
export const OUTBOX_PASS_BUDGET_MS = 18_000;
/** Rows read per pass (more than a pass can send in its budget — the rest wait for the next pass). */
export const OUTBOX_FETCH = 500;
/** A row PROCESSING longer than this was interrupted (instance restart) — closed FAILED, never re-sent. */
export const OUTBOX_STRANDED_MIN = 10;

export const INTERRUPTED_REASON =
  'Interrupted while sending (the server restarted) — it may or may not have gone out, so it was not re-sent automatically';

export type OutboxPayload =
  | { method: 'notifyUserWithChannels'; params: NotifyUserWithChannelsParams }
  | { method: 'notifyUser'; params: NotifyUserParams };

export interface OutboxRowInput {
  clientId: string;
  sourceType: string;
  sourceId: string;
  kind: string;
  dedupeKey: string;
  recipientLabel?: string | null;
  recipientPhone?: string | null;
  payload: OutboxPayload;
}

export interface OutboxCounts {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
}

export interface OutboxItem {
  kind: string;
  recipient: string | null;
  /** Last 4 digits only — the list is shown to client admins. */
  phoneLast4: string | null;
  reason: string | null;
}

export interface OutboxSummary extends OutboxCounts {
  /** Nothing left QUEUED / PROCESSING. */
  done: boolean;
  byKind: Record<string, OutboxCounts>;
  failures: OutboxItem[];
  skippedItems: OutboxItem[];
  /** When the oldest still-pending row was queued (null when none) — lets the screen say "this is taking too long". */
  oldestPendingAt: Date | null;
}

type Db = Prisma.TransactionClient | PrismaService;

const ITEM_CAP = 5000;

/**
 * Durable notification OUTBOX (incident 2026-12-23 — a 1,300-outlet credit-batch confirm sent WhatsApp sequentially in
 * the request and hit Cloudflare's 524). A domain writes one row per recipient (inside its money transaction —
 * `enqueueMany(tx, …)`), the request returns, and this drain delivers them:
 *
 *   - DRIVER: the EXISTING push-drain path — POST /v1/push/drain (Cloud Scheduler `push-drain-*`, every minute) runs a
 *     pass, and so does a 30 s @Interval when the instance has CPU. Same gate as the push/SMS worker
 *     (`PUSH_WORKER_ENABLED === 'true'`). No new scheduler job, secret or env var.
 *   - IDEMPOTENT: each row is claimed QUEUED→PROCESSING by a guarded updateMany; only the winner sends, so two instances
 *     / the interval racing the scheduler never send a row twice. A row is never put back to QUEUED.
 *   - BOUNDED: OUTBOX_CONCURRENCY sends at a time per instance; a pass stops claiming after OUTBOX_PASS_BUDGET_MS.
 *   - RESTART-SAFE: rows not yet claimed stay QUEUED and go out on the next pass. A row claimed when the instance died
 *     is closed FAILED after OUTBOX_STRANDED_MIN ("may or may not have gone out") — never re-sent, so never doubled.
 *   - NO SILENT PASS-THROUGH: every row ends SENT / FAILED (with the reason) / SKIPPED (with the reason), and
 *     `summary()` counts them for the screen.
 *
 * The send itself is the SAME NotificationsService fan-out the request used to call inline, with the same params, so
 * every tenant (Deoleo included) receives exactly the same messages — only later.
 */
@Injectable()
export class NotificationOutboxService {
  private readonly logger = new Logger(NotificationOutboxService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Write the rows (in the caller's transaction when given). A repeated (source, kind, recipient) is a no-op. */
  async enqueueMany(db: Db, rows: OutboxRowInput[]): Promise<number> {
    let count = 0;
    for (let i = 0; i < rows.length; i += 1000) {
      const chunk = rows.slice(i, i + 1000);
      const res = await db.notificationOutbox.createMany({
        data: chunk.map((r) => ({
          clientId: r.clientId,
          sourceType: r.sourceType,
          sourceId: r.sourceId,
          kind: r.kind,
          dedupeKey: r.dedupeKey,
          recipientLabel: r.recipientLabel ?? null,
          recipientPhone: r.recipientPhone ?? null,
          payload: JSON.parse(JSON.stringify(r.payload)) as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
      count += res.count;
    }
    return count;
  }

  @Interval(30_000)
  async tick(): Promise<void> {
    await this.drain();
  }

  /** One drain pass. Gated on PUSH_WORKER_ENABLED; never throws; never overlaps itself on one instance. */
  async drain(
    opts: { budgetMs?: number; concurrency?: number } = {},
  ): Promise<{ processed: number; reaped: number }> {
    if (process.env.PUSH_WORKER_ENABLED !== 'true') return { processed: 0, reaped: 0 };
    if (this.running) return { processed: 0, reaped: 0 };
    this.running = true;
    let processed = 0;
    let reaped = 0;
    try {
      reaped = await this.reapStranded();
      const deadline = Date.now() + (opts.budgetMs ?? OUTBOX_PASS_BUDGET_MS);
      const rows = await this.prisma.notificationOutbox.findMany({
        where: { status: 'QUEUED' },
        orderBy: { createdAt: 'asc' },
        take: OUTBOX_FETCH,
        select: { id: true },
      });
      let next = 0;
      const lane = async () => {
        while (next < rows.length && Date.now() < deadline) {
          const { id } = rows[next++];
          if (await this.processOne(id)) processed += 1;
        }
      };
      const lanes = Math.max(1, Math.min(opts.concurrency ?? OUTBOX_CONCURRENCY, rows.length));
      await Promise.all(Array.from({ length: lanes }, lane));
      if (processed > 0 || reaped > 0) {
        this.logger.log(`[outbox] pass: ${processed} sent/settled, ${reaped} interrupted row(s) closed FAILED`);
      }
    } catch (e) {
      // Missing table (pre-migration env), transient DB error — never crash the scheduler / interval.
      this.logger.warn(`[outbox] drain skipped: ${e}`);
    } finally {
      this.running = false;
    }
    return { processed, reaped };
  }

  /** Close rows stranded in PROCESSING (claimed, then the instance died) as FAILED — never re-sent. */
  private async reapStranded(): Promise<number> {
    const cutoff = new Date(Date.now() - OUTBOX_STRANDED_MIN * 60_000);
    const res = await this.prisma.notificationOutbox.updateMany({
      where: { status: 'PROCESSING', claimedAt: { lt: cutoff } },
      data: { status: 'FAILED', failureReason: INTERRUPTED_REASON, processedAt: new Date() },
    });
    if (res.count > 0) this.logger.error(`[outbox] ${res.count} row(s) were interrupted mid-send — closed FAILED (not re-sent)`);
    return res.count;
  }

  /** Claim → send → settle one row. True iff THIS caller claimed it. Never throws. */
  private async processOne(id: string): Promise<boolean> {
    try {
      const claimed = await this.prisma.notificationOutbox.updateMany({
        where: { id, status: 'QUEUED' },
        data: { status: 'PROCESSING', claimedAt: new Date(), attempts: { increment: 1 } },
      });
      if (claimed.count !== 1) return false; // another drain has it
    } catch (e) {
      this.logger.warn(`[outbox] claim failed for ${id}: ${e}`);
      return false;
    }

    let status: 'SENT' | 'FAILED' | 'SKIPPED' = 'FAILED';
    let failureReason: string | null = null;
    let outcome: ChannelsOutcome | { free: true } | null = null;
    try {
      const row = await this.prisma.notificationOutbox.findUnique({ where: { id }, select: { payload: true } });
      const p = row?.payload as unknown as OutboxPayload | undefined;
      if (p?.method === 'notifyUserWithChannels') {
        const o = await this.notifications.notifyUserWithChannelsOutcome(p.params);
        outcome = o;
        ({ status, failureReason } = classifyOutcome(o));
      } else if (p?.method === 'notifyUser') {
        // Bell + push only (both DB writes; the push row is delivered by the push worker).
        await this.notifications.notifyUser(p.params);
        outcome = { free: true };
        status = 'SENT';
      } else {
        failureReason = 'Unknown notification payload — nothing was sent';
      }
    } catch (e) {
      // notifyUserWithChannels never throws by construction; anything here is unexpected. It may have sent part of the
      // fan-out already, so it is closed FAILED (counted, shown) — never retried, so never doubled.
      failureReason = `Error while sending — it may or may not have gone out; not re-sent: ${String(e).slice(0, 300)}`;
    }

    // Settle (guarded on PROCESSING). A write that keeps failing leaves the row PROCESSING → the reaper closes it FAILED.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.prisma.notificationOutbox.updateMany({
          where: { id, status: 'PROCESSING' },
          data: {
            status,
            failureReason: failureReason?.slice(0, 1000) ?? null,
            outcome: outcome ? (JSON.parse(JSON.stringify(outcome)) as Prisma.InputJsonValue) : Prisma.DbNull,
            processedAt: new Date(),
          },
        });
        break;
      } catch (e) {
        if (attempt === 2) this.logger.error(`[outbox] settle failed for ${id} (left PROCESSING → reaper): ${e}`);
        else await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    return true;
  }

  /** Counts + the failed / skipped recipients of one source (e.g. a credit batch), tenant-scoped. */
  async summary(clientId: string, sourceType: string, sourceId: string): Promise<OutboxSummary> {
    const where = { clientId, sourceType, sourceId };
    const groups = await this.prisma.notificationOutbox.groupBy({
      by: ['kind', 'status'],
      where,
      _count: { _all: true },
    });
    const empty = (): OutboxCounts => ({ total: 0, sent: 0, failed: 0, skipped: 0, pending: 0 });
    const all = empty();
    const byKind: Record<string, OutboxCounts> = {};
    for (const g of groups) {
      const n = g._count._all;
      const k = (byKind[g.kind] ??= empty());
      const key: keyof OutboxCounts =
        g.status === 'SENT' ? 'sent' : g.status === 'FAILED' ? 'failed' : g.status === 'SKIPPED' ? 'skipped' : 'pending';
      for (const c of [k, all]) {
        c.total += n;
        c[key] += n;
      }
    }
    const toItem = (r: { kind: string; recipientLabel: string | null; recipientPhone: string | null; failureReason: string | null }): OutboxItem => ({
      kind: r.kind,
      recipient: r.recipientLabel,
      phoneLast4: r.recipientPhone ? r.recipientPhone.replace(/\D/g, '').slice(-4) || null : null,
      reason: r.failureReason,
    });
    const select = { kind: true, recipientLabel: true, recipientPhone: true, failureReason: true } as const;
    const [failures, skipped, oldest] = await Promise.all([
      all.failed > 0
        ? this.prisma.notificationOutbox.findMany({ where: { ...where, status: 'FAILED' }, select, orderBy: { createdAt: 'asc' }, take: ITEM_CAP })
        : Promise.resolve([]),
      all.skipped > 0
        ? this.prisma.notificationOutbox.findMany({ where: { ...where, status: 'SKIPPED' }, select, orderBy: { createdAt: 'asc' }, take: ITEM_CAP })
        : Promise.resolve([]),
      all.pending > 0
        ? this.prisma.notificationOutbox.findFirst({
            where: { ...where, status: { in: ['QUEUED', 'PROCESSING'] } },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          })
        : Promise.resolve(null),
    ]);
    return {
      ...all,
      done: all.pending === 0,
      byKind,
      failures: failures.map(toItem),
      skippedItems: skipped.map(toItem),
      oldestPendingAt: oldest?.createdAt ?? null,
    };
  }
}

/** SENT when a paid message went out (or was handed to the SMS queue); FAILED when any paid leg failed; else SKIPPED. */
export function classifyOutcome(o: ChannelsOutcome): { status: 'SENT' | 'FAILED' | 'SKIPPED'; failureReason: string | null } {
  if (o.configError) return { status: 'FAILED', failureReason: o.configError };
  const problems: string[] = [];
  if (o.whatsapp === 'FAILED') problems.push(`WhatsApp failed: ${o.whatsappError ?? 'unknown error'}`);
  if (o.sms === 'FAILED') problems.push(`SMS could not be queued: ${o.smsError ?? 'unknown error'}`);
  if (problems.length > 0) {
    if (o.whatsapp === 'SENT') problems.unshift('WhatsApp sent');
    if (o.sms === 'QUEUED') problems.unshift('SMS queued');
    return { status: 'FAILED', failureReason: problems.join('; ') };
  }
  if (o.whatsapp === 'SENT' || o.sms === 'QUEUED') return { status: 'SENT', failureReason: null };
  return { status: 'SKIPPED', failureReason: o.notSentReason ?? 'Not sent (no WhatsApp/SMS applies)' };
}
