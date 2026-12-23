import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ChannelsOutcome,
  NotificationsService,
  NotifyUserParams,
  NotifyUserWithChannelsParams,
} from './notifications.service';

/** At most this many recipients are being sent to at once (MSG91 rate limits). */
export const OUTBOX_CONCURRENCY = 5;
/**
 * A pass stops CLAIMING new rows after this long. Worst case inside the push-drain scheduler's 30 s attempt deadline
 * (the pass runs in parallel with the push/SMS drain): reaper + fetch (~1 s) + 12 s + one in-flight MSG91 send (10 s
 * timeout) + settle (≤ ~1.5 s with its retries) ≈ 25 s.
 */
export const OUTBOX_PASS_BUDGET_MS = 12_000;
/**
 * GLOBAL cap per pass: the scheduler request is the only driver (one pass per tick, on whichever instance gets it), so
 * this bounds sends per minute across every instance. 5 lanes × 12 s at ~0.4 s a send ≈ 150.
 */
export const OUTBOX_MAX_CLAIMS_PER_PASS = 150;
/** Eligible candidate rows read PER TENANT per pass (then interleaved tenant by tenant before claiming). */
export const OUTBOX_PER_TENANT_FETCH = OUTBOX_MAX_CLAIMS_PER_PASS;
/** Fixed key of the transaction-scoped advisory lock that lets only ONE pass run at a time across all instances. */
export const OUTBOX_DRAIN_LOCK_KEY = 'notification_outbox_drain';
/** Settled rows older than this many days are deleted (env NOTIFICATION_OUTBOX_RETENTION_DAYS, default 90, floor 1). */
export const OUTBOX_RETENTION_DAYS_DEFAULT = 90;
/** The prune runs from the drain at most once per this interval per instance (in-memory last-run). */
export const OUTBOX_PRUNE_EVERY_MS = 60 * 60_000;
/** Rows deleted per prune run at most (bounded — the rest go next hour). */
export const OUTBOX_PRUNE_MAX_PER_RUN = 5000;
/** Digest "stuck" threshold: an ELIGIBLE (not in retry backoff) QUEUED row older than this. */
export const OUTBOX_STUCK_AFTER_MIN = 60;
/** A row PROCESSING longer than this was interrupted (instance restart / lost settle). */
export const OUTBOX_STRANDED_MIN = 10;
/** Consecutive provider-side failures (transport / MSG91 5xx / 429 / 401 / 403) after which a pass stops claiming. */
export const OUTBOX_BREAKER_THRESHOLD = 5;
/** Backoff before each automatic retry of a CERTAIN non-send (1 → 5 → 15 min); after the last, FAILED. */
export const OUTBOX_RETRY_BACKOFF_MIN = [1, 5, 15];
/** First attempt + one per backoff step. */
export const OUTBOX_MAX_ATTEMPTS = 1 + OUTBOX_RETRY_BACKOFF_MIN.length;

export const NEVER_SENT_REASON =
  'The server stopped after picking this message up but before sending it — it was not sent; it will be retried';
export const SEND_STARTED_UNKNOWN_REASON =
  'The send was started but its result was never recorded (server restart or database error) — it may or may not have gone out, so it was not re-sent automatically';
export const IN_APP_ONLY_NOTE = 'in-app notification sent';

export type OutboxPayload =
  | {
      method: 'notifyUserWithChannels';
      params: NotifyUserWithChannelsParams;
      /** Re-read at send time (a failed read keeps the snapshot in params.vars). */
      refresh?: { redeemableBalanceOfPartner?: string };
    }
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
  id: string;
  kind: string;
  result: 'FAILED' | 'NOT_SENT';
  recipient: string | null;
  /** Last 4 digits only — the list is shown to client admins. */
  phoneLast4: string | null;
  reason: string | null;
  /** FAILED with an ambiguous outcome — it may have been delivered; never resent. */
  mayHaveBeenSent: boolean;
  /** FAILED and certainly not sent — "Resend failed" will send it. */
  resendable: boolean;
}

export interface OutboxSummary extends OutboxCounts {
  done: boolean;
  /** Of `pending`: rows waiting out a retry backoff (nextAttemptAt in the future) — not "stuck". */
  retrying: number;
  byKind: Record<string, OutboxCounts>;
  /** FAILED rows that are certainly not sent (what "Resend failed" would send). */
  resendable: number;
  /** The first `itemLimit` failed / not-sent rows (the full list: itemsPage). */
  failures: OutboxItem[];
  skippedItems: OutboxItem[];
  itemsTruncated: boolean;
  oldestPendingAt: Date | null;
}

export interface DrainResult {
  processed: number;
  reaped: number;
  /** The pass stopped claiming because MSG91 kept failing (rows left QUEUED). */
  breakerOpen: boolean;
  /** Another instance holds the drain lock — this call did nothing. */
  skipped?: boolean;
  /** Settled rows deleted by the hourly prune during this call. */
  pruned?: number;
}

/** How one settled attempt ends. */
export interface SettleDecision {
  status: 'SENT' | 'FAILED' | 'SKIPPED' | 'REQUEUE';
  failureReason: string | null;
  failureKind: 'DEFINITE' | 'AMBIGUOUS' | 'PARTIAL' | null;
  note: string | null;
  /** Counts toward the circuit breaker (provider/transport trouble, not a per-recipient problem). */
  providerFailure: boolean;
}

type Db = Prisma.TransactionClient | PrismaService;

const ITEM_SELECT = {
  id: true,
  kind: true,
  status: true,
  recipientLabel: true,
  phoneLast4: true,
  failureReason: true,
  failureKind: true,
} as const;

/**
 * Durable notification OUTBOX (incident 2026-12-23 — a 1,300-outlet credit-batch confirm sent WhatsApp sequentially in
 * the request and hit Cloudflare's 524). A domain writes one row per recipient inside its money transaction
 * (`enqueueMany(tx, …)`), the request returns, and this drain delivers them:
 *
 *   - DRIVER: ONLY the existing scheduler request POST /v1/push/drain (Cloud Scheduler `push-drain-*`, every minute).
 *     No in-process timer: the API runs with --cpu-throttling, so a timer pass would stall between requests holding
 *     claimed rows. A scheduler call that arrives while a pass runs awaits that pass. Gated on PUSH_WORKER_ENABLED.
 *   - IDEMPOTENT: each row is claimed QUEUED→PROCESSING by a guarded updateMany; only the winner sends.
 *   - BOUNDED: OUTBOX_CONCURRENCY lanes, OUTBOX_MAX_CLAIMS_PER_PASS per pass (global per tick), OUTBOX_PASS_BUDGET_MS,
 *     round-robin by tenant, and a circuit breaker that stops claiming after OUTBOX_BREAKER_THRESHOLD consecutive
 *     provider failures (the rest stay QUEUED).
 *   - RETRIES ONLY CERTAIN NON-SENDS: connection refused / DNS, MSG91 429 / 5xx, unreadable settings → back to QUEUED with
 *     backoff (1 / 5 / 15 min), then FAILED. A timeout or any ambiguous error is NEVER retried. A re-queued row never
 *     repeats its free leg (bell + push).
 *   - RESTART-SAFE: a row claimed but never sent (no sendStartedAt) goes back to QUEUED; a row whose send started but was
 *     never settled is closed FAILED "may or may not have gone out" — never re-sent.
 *   - NO SILENT PASS-THROUGH: every row ends SENT / FAILED (reason + kind) / SKIPPED (reason); `summary()` counts them.
 *   - PII: a row settled SENT / SKIPPED drops the full phone + owner name (last 4 kept for display).
 */
@Injectable()
export class NotificationOutboxService {
  private readonly logger = new Logger(NotificationOutboxService.name);
  private inflight: Promise<DrainResult> | null = null;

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
          phoneLast4: last4(r.recipientPhone),
          payload: JSON.parse(JSON.stringify(r.payload)) as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
      count += res.count;
    }
    return count;
  }

  /**
   * One drain pass — called by the scheduler request only. Gated on PUSH_WORKER_ENABLED; never throws.
   *   - Same instance: a call that arrives while a pass runs returns THAT pass's result (keeps the request — and the
   *     instance's CPU — alive until it ends).
   *   - Other instances: a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`, fixed key) lets only one pass
   *     run at a time platform-wide, so OUTBOX_MAX_CLAIMS_PER_PASS is a true global cap per tick. An instance that can't
   *     take it returns at once ({ skipped: true }). The xact variant is used (not session pg_try_advisory_lock +
   *     unlock) because a pooled client can't guarantee the unlock runs on the same connection; the lock is released
   *     when its transaction ends, even if the instance dies.
   *   - Hourly (in-memory last-run, per instance): prunes settled rows older than NOTIFICATION_OUTBOX_RETENTION_DAYS.
   */
  drain(opts: { budgetMs?: number; concurrency?: number; maxClaims?: number } = {}): Promise<DrainResult> {
    if (process.env.PUSH_WORKER_ENABLED !== 'true') return Promise.resolve({ processed: 0, reaped: 0, breakerOpen: false });
    if (this.inflight) return this.inflight;
    this.inflight = this.lockedPass(opts).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private lastPruneAt = 0;

  private async lockedPass(opts: { budgetMs?: number; concurrency?: number; maxClaims?: number }): Promise<DrainResult> {
    let result: DrainResult = { processed: 0, reaped: 0, breakerOpen: false };
    try {
      result = await this.prisma.$transaction(
        async (tx) => {
          const got = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${OUTBOX_DRAIN_LOCK_KEY})) AS ok`;
          if (!got?.[0]?.ok) return { processed: 0, reaped: 0, breakerOpen: false, skipped: true };
          return this.runPass(opts);
        },
        { timeout: 90_000, maxWait: 5_000 },
      );
    } catch (e) {
      this.logger.warn(`[outbox] drain lock / pass failed: ${e}`);
    }
    if (!result.skipped && Date.now() - this.lastPruneAt >= OUTBOX_PRUNE_EVERY_MS) {
      this.lastPruneAt = Date.now();
      result.pruned = await this.pruneSettled();
    }
    return result;
  }

  /**
   * Delete SETTLED rows (SENT / FAILED / SKIPPED) whose processedAt is older than NOTIFICATION_OUTBOX_RETENTION_DAYS
   * (default 90, floor 1) — never QUEUED / PROCESSING. Bounded (OUTBOX_PRUNE_MAX_PER_RUN); never throws. Independent
   * of NOTIFICATIONS_RETENTION_ENABLED (that gate is for delivery receipts).
   */
  async pruneSettled(nowMs = Date.now()): Promise<number> {
    const days = Math.max(1, Number(process.env.NOTIFICATION_OUTBOX_RETENTION_DAYS ?? '') || OUTBOX_RETENTION_DAYS_DEFAULT);
    const cutoff = new Date(nowMs - days * 86_400_000);
    const settled = { in: ['SENT' as const, 'FAILED' as const, 'SKIPPED' as const] };
    let deleted = 0;
    try {
      while (deleted < OUTBOX_PRUNE_MAX_PER_RUN) {
        const batch = await this.prisma.notificationOutbox.findMany({
          where: { status: settled, processedAt: { lt: cutoff } },
          select: { id: true },
          take: 1000,
        });
        if (batch.length === 0) break;
        const res = await this.prisma.notificationOutbox.deleteMany({ where: { id: { in: batch.map((b) => b.id) }, status: settled } });
        deleted += res.count;
        if (batch.length < 1000) break;
      }
      if (deleted > 0) this.logger.log(`[outbox] pruned ${deleted} settled row(s) older than ${days}d`);
    } catch (e) {
      this.logger.warn(`[outbox] prune skipped: ${e}`);
    }
    return deleted;
  }

  /**
   * Eligible rows (QUEUED, not in a retry backoff), the oldest `perTenant` of EACH tenant (ROW_NUMBER per clientId), so a
   * small tenant is never stuck behind a big batch's backlog; then interleaved tenant by tenant.
   */
  private async fetchCandidates(perTenant: number): Promise<Array<{ id: string; clientId: string }>> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; clientId: string }>>`
      SELECT id, "clientId" FROM (
        SELECT id, "clientId", "createdAt",
               ROW_NUMBER() OVER (PARTITION BY "clientId" ORDER BY "createdAt", id) AS rn
        FROM "notification_outbox"
        WHERE status = 'QUEUED' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${new Date()})
      ) t
      WHERE rn <= ${perTenant}
      ORDER BY "createdAt", id`;
    return roundRobinByClient(rows ?? []);
  }

  private async runPass(opts: { budgetMs?: number; concurrency?: number; maxClaims?: number }): Promise<DrainResult> {
    let processed = 0;
    let reaped = 0;
    const breaker = { consecutive: 0, open: false };
    try {
      reaped = await this.reapStranded();
      const deadline = Date.now() + (opts.budgetMs ?? OUTBOX_PASS_BUDGET_MS);
      const maxClaims = opts.maxClaims ?? OUTBOX_MAX_CLAIMS_PER_PASS;
      const order = await this.fetchCandidates(Math.min(OUTBOX_PER_TENANT_FETCH, maxClaims));
      let next = 0;
      let claims = 0;
      const lane = async () => {
        while (next < order.length && Date.now() < deadline && !breaker.open && claims < maxClaims) {
          const { id } = order[next++];
          claims += 1; // reserve the slot BEFORE the await, so parallel lanes can never exceed the cap
          const r = await this.processOne(id);
          if (!r.claimed) {
            claims -= 1;
            continue;
          }
          processed += 1;
          if (r.providerFailure) {
            breaker.consecutive += 1;
            if (breaker.consecutive >= OUTBOX_BREAKER_THRESHOLD && !breaker.open) {
              breaker.open = true;
              this.logger.error(
                `[outbox] circuit breaker open — ${breaker.consecutive} consecutive MSG91/transport failures; stopped claiming (rows stay QUEUED for the next pass)`,
              );
            }
          } else {
            breaker.consecutive = 0;
          }
        }
      };
      const lanes = Math.max(1, Math.min(opts.concurrency ?? OUTBOX_CONCURRENCY, order.length));
      await Promise.all(Array.from({ length: lanes }, lane));
      if (processed > 0 || reaped > 0) {
        this.logger.log(`[outbox] pass: ${processed} row(s) settled, ${reaped} stranded row(s) recovered`);
      }
    } catch (e) {
      // Missing table (pre-migration env), transient DB error — never crash the scheduler request.
      this.logger.warn(`[outbox] drain skipped: ${e}`);
    }
    return { processed, reaped, breakerOpen: breaker.open };
  }

  /**
   * Rows stranded in PROCESSING (the instance died / the settle never landed):
   *   - no sendStartedAt → nothing was sent → back to QUEUED (or FAILED DEFINITE once attempts are used up);
   *   - sendStartedAt set → outcome unknown → FAILED AMBIGUOUS, never re-sent.
   */
  private async reapStranded(): Promise<number> {
    const cutoff = new Date(Date.now() - OUTBOX_STRANDED_MIN * 60_000);
    const stranded = { status: 'PROCESSING' as const, claimedAt: { lt: cutoff } };
    const requeued = await this.prisma.notificationOutbox.updateMany({
      where: { ...stranded, sendStartedAt: null, attempts: { lt: OUTBOX_MAX_ATTEMPTS } },
      data: { status: 'QUEUED', claimedAt: null, failureReason: NEVER_SENT_REASON },
    });
    const gaveUp = await this.prisma.notificationOutbox.updateMany({
      where: { ...stranded, sendStartedAt: null },
      data: { status: 'FAILED', failureKind: 'DEFINITE', failureReason: 'Not sent — the server kept stopping before sending it', processedAt: new Date() },
    });
    const unknown = await this.prisma.notificationOutbox.updateMany({
      where: { ...stranded, sendStartedAt: { not: null } },
      // Never resent → no reason to keep the number or the payload (PII); last 4 + label stay for the list.
      data: {
        status: 'FAILED', failureKind: 'AMBIGUOUS', failureReason: SEND_STARTED_UNKNOWN_REASON, processedAt: new Date(),
        recipientPhone: null, payload: { scrubbed: true },
      },
    });
    const n = requeued.count + gaveUp.count + unknown.count;
    if (unknown.count > 0) this.logger.error(`[outbox] ${unknown.count} row(s) started sending but were never settled — closed FAILED (may have been sent)`);
    if (requeued.count + gaveUp.count > 0) this.logger.warn(`[outbox] ${requeued.count} never-sent stranded row(s) re-queued, ${gaveUp.count} gave up`);
    return n;
  }

  /** Claim → send → settle one row. Never throws. */
  private async processOne(id: string): Promise<{ claimed: boolean; providerFailure: boolean }> {
    try {
      const claimed = await this.prisma.notificationOutbox.updateMany({
        where: { id, status: 'QUEUED' },
        data: { status: 'PROCESSING', claimedAt: new Date(), sendStartedAt: null, attempts: { increment: 1 } },
      });
      if (claimed.count !== 1) return { claimed: false, providerFailure: false };
    } catch (e) {
      this.logger.warn(`[outbox] claim failed for ${id}: ${e}`);
      return { claimed: false, providerFailure: false };
    }

    let row: { payload: unknown; freeLegDone: boolean; attempts: number } | null;
    try {
      row = await this.prisma.notificationOutbox.findUnique({
        where: { id },
        select: { payload: true, freeLegDone: true, attempts: true },
      });
      // Mark the send as started BEFORE any paid call: the reaper then knows it must never re-send this row.
      const marked = await this.prisma.notificationOutbox.updateMany({
        where: { id, status: 'PROCESSING' },
        data: { sendStartedAt: new Date() },
      });
      if (!row || marked.count !== 1) throw new Error('row vanished');
    } catch (e) {
      // Nothing was sent: leave it PROCESSING without sendStartedAt → the reaper re-queues it.
      this.logger.warn(`[outbox] could not start ${id} (nothing sent; the reaper will re-queue it): ${e}`);
      return { claimed: true, providerFailure: false };
    }

    const p = row.payload as unknown as OutboxPayload | undefined;
    let decision: SettleDecision;
    let outcome: (ChannelsOutcome & { freeDelivered?: boolean }) | { free: true } | null = null;
    let freeLegDone = row.freeLegDone;
    try {
      if (p?.method === 'notifyUserWithChannels') {
        const params: NotifyUserWithChannelsParams = {
          ...p.params,
          vars: { ...(p.params.vars ?? {}) },
          // A re-queued row already wrote its bell + push — never twice.
          ...(row.freeLegDone ? { includeFreeChannels: false } : {}),
        };
        await this.refreshVars(params, p.refresh);
        const o = await this.notifications.notifyUserWithChannelsOutcome(params);
        // Only a bell row that was actually written counts as done (a failed write is retried with the row).
        if (o.free && o.inApp) freeLegDone = true;
        outcome = o;
        decision = decideSettle(o, row.attempts, row.freeLegDone);
      } else if (p?.method === 'notifyUser') {
        const inApp = row.freeLegDone ? true : (await this.notifications.notifyUserOutcome(p.params)).inApp;
        if (inApp) freeLegDone = true;
        outcome = { free: true };
        decision = inApp
          ? { status: 'SENT', failureReason: null, failureKind: null, note: null, providerFailure: false }
          : row.attempts < OUTBOX_MAX_ATTEMPTS
            ? { status: 'REQUEUE', failureReason: 'The in-app notification could not be saved', failureKind: null, note: null, providerFailure: false }
            : { status: 'FAILED', failureReason: `Not sent after ${row.attempts} attempts: the in-app notification could not be saved`, failureKind: 'DEFINITE', note: null, providerFailure: false };
      } else {
        decision = { status: 'FAILED', failureReason: 'Unknown notification payload — nothing was sent', failureKind: 'DEFINITE', note: null, providerFailure: false };
      }
    } catch (e) {
      // notifyUserWithChannelsOutcome never throws by construction; anything here is unexpected and may have sent part
      // of the fan-out — closed FAILED AMBIGUOUS (counted, shown), never retried.
      decision = {
        status: 'FAILED',
        failureKind: 'AMBIGUOUS',
        failureReason: `Error while sending — it may or may not have gone out; not re-sent: ${String(e).slice(0, 300)}`,
        note: null,
        providerFailure: false,
      };
    }

    // PII: every final state except FAILED DEFINITE (the only one "Resend failed" may send again) drops the full number
    // and the owner's name; last 4 + the outlet-code label stay for the lists.
    const scrub = decision.status !== 'REQUEUE' && !(decision.status === 'FAILED' && decision.failureKind === 'DEFINITE');
    const data: Prisma.NotificationOutboxUpdateManyMutationInput =
      decision.status === 'REQUEUE'
        ? {
            status: 'QUEUED',
            claimedAt: null,
            sendStartedAt: null,
            nextAttemptAt: new Date(Date.now() + OUTBOX_RETRY_BACKOFF_MIN[Math.min(row.attempts, OUTBOX_RETRY_BACKOFF_MIN.length) - 1] * 60_000),
            failureReason: `Retrying (attempt ${row.attempts} of ${OUTBOX_MAX_ATTEMPTS} failed): ${decision.failureReason ?? ''}`.slice(0, 1000),
            freeLegDone,
            outcome: outcome ? (JSON.parse(JSON.stringify(outcome)) as Prisma.InputJsonValue) : Prisma.DbNull,
          }
        : {
            status: decision.status,
            failureReason: decision.failureReason?.slice(0, 1000) ?? null,
            failureKind: decision.failureKind,
            note: decision.note,
            freeLegDone,
            outcome: outcome ? (JSON.parse(JSON.stringify(outcome)) as Prisma.InputJsonValue) : Prisma.DbNull,
            processedAt: new Date(),
            // PII: a delivered / not-applicable row no longer needs the full number or the owner's name.
            ...(scrub ? { recipientPhone: null, payload: scrubPayload(p) } : {}),
          };

    const lost = (why: string) =>
      this.logger.error(
        `[outbox] row ${id} finished as ${decision.status}${decision.failureReason ? ` (${decision.failureReason})` : ''}` +
          `${outcome ? ` outcome=${JSON.stringify(outcome)}` : ''} but the result was NOT recorded: ${why}`,
      );
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.prisma.notificationOutbox.updateMany({ where: { id, status: 'PROCESSING' }, data });
        // 0 = the row left PROCESSING meanwhile (reaped after a long stall) — its recorded state is not this outcome.
        if (res.count !== 1) lost(`the row was no longer PROCESSING (updated ${res.count})`);
        break;
      } catch (e) {
        // The send FINISHED but its result can't be written; the reaper will close the row "send started, outcome
        // unknown". The real outcome is logged so it can be reconciled by hand.
        if (attempt === 2) lost(String(e));
        else await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    return { claimed: true, providerFailure: decision.providerFailure };
  }

  /** Send-time values (e.g. the CURRENT redeemable balance); a failed read keeps the snapshot. */
  private async refreshVars(params: NotifyUserWithChannelsParams, refresh: { redeemableBalanceOfPartner?: string } | undefined) {
    const partnerId = refresh?.redeemableBalanceOfPartner;
    if (!partnerId || !params.vars) return;
    try {
      const w = await this.prisma.wallet.findFirst({ where: { partnerId }, select: { redeemablePoints: true } });
      if (w && typeof w.redeemablePoints === 'number') params.vars.redeemableBalance = w.redeemablePoints;
    } catch (e) {
      this.logger.warn(`[outbox] balance re-read failed for partner ${partnerId} — using the confirm-time balance: ${e}`);
    }
  }

  /** "Resend failed": certainly-not-sent FAILED rows of one source back to QUEUED. Ambiguous / partial rows never. */
  async resendDefiniteFailures(db: Db, clientId: string, sourceType: string, sourceId: string): Promise<number> {
    const res = await db.notificationOutbox.updateMany({
      where: { clientId, sourceType, sourceId, status: 'FAILED', failureKind: 'DEFINITE' },
      data: {
        status: 'QUEUED',
        attempts: 0,
        nextAttemptAt: null,
        claimedAt: null,
        sendStartedAt: null,
        processedAt: null,
        failureKind: null,
        failureReason: null,
      },
    });
    return res.count;
  }

  /** Counts + the first `itemLimit` failed / not-sent recipients of one source, tenant-scoped. */
  async summary(clientId: string, sourceType: string, sourceId: string, itemLimit = 20): Promise<OutboxSummary> {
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
    const [failures, skipped, oldest, resendable, retrying] = await Promise.all([
      all.failed > 0
        ? this.prisma.notificationOutbox.findMany({ where: { ...where, status: 'FAILED' }, select: ITEM_SELECT, orderBy: { id: 'asc' }, take: itemLimit })
        : Promise.resolve([]),
      all.skipped > 0
        ? this.prisma.notificationOutbox.findMany({ where: { ...where, status: 'SKIPPED' }, select: ITEM_SELECT, orderBy: { id: 'asc' }, take: itemLimit })
        : Promise.resolve([]),
      all.pending > 0
        ? this.prisma.notificationOutbox.findFirst({
            where: { ...where, status: { in: ['QUEUED', 'PROCESSING'] } },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          })
        : Promise.resolve(null),
      all.failed > 0 ? this.prisma.notificationOutbox.count({ where: { ...where, status: 'FAILED', failureKind: 'DEFINITE' } }) : Promise.resolve(0),
      all.pending > 0
        ? this.prisma.notificationOutbox.count({ where: { ...where, status: 'QUEUED', nextAttemptAt: { gt: new Date() } } })
        : Promise.resolve(0),
    ]);
    return {
      ...all,
      done: all.pending === 0,
      retrying,
      byKind,
      resendable,
      failures: failures.map(toItem),
      skippedItems: skipped.map(toItem),
      itemsTruncated: all.failed > itemLimit || all.skipped > itemLimit,
      oldestPendingAt: oldest?.createdAt ?? null,
    };
  }

  /** The FULL failed + not-sent list of one source, keyset-paged by id (no cap). */
  async itemsPage(
    clientId: string,
    sourceType: string,
    sourceId: string,
    cursor: string | null,
    take = 1000,
  ): Promise<{ items: OutboxItem[]; nextCursor: string | null }> {
    const size = Math.max(1, Math.min(take, 2000));
    const rows = await this.prisma.notificationOutbox.findMany({
      where: { clientId, sourceType, sourceId, status: { in: ['FAILED', 'SKIPPED'] }, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: ITEM_SELECT,
      orderBy: { id: 'asc' },
      take: size + 1,
    });
    const more = rows.length > size;
    const page = more ? rows.slice(0, size) : rows;
    return { items: page.map(toItem), nextCursor: more ? page[page.length - 1].id : null };
  }

  /**
   * "Stuck" rows for the ops digest / rollback check: QUEUED, ELIGIBLE (not waiting out a retry backoff) and queued more
   * than OUTBOX_STUCK_AFTER_MIN (60) minutes ago. A healthy drain sends ~150 a minute, so even a 5,000-outlet batch
   * clears in ~35 min; a row still eligible after an hour means the drain isn't running. Rows in backoff are excluded.
   */
  static stuckWhere(nowMs = Date.now()): Prisma.NotificationOutboxWhereInput {
    const now = new Date(nowMs);
    return {
      status: 'QUEUED',
      createdAt: { lt: new Date(nowMs - OUTBOX_STUCK_AFTER_MIN * 60_000) },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    };
  }

}

function last4(phone: string | null | undefined): string | null {
  const d = (phone ?? '').replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : null;
}

function toItem(r: { id: string; kind: string; status: string; recipientLabel: string | null; phoneLast4: string | null; failureReason: string | null; failureKind: string | null }): OutboxItem {
  return {
    id: r.id,
    kind: r.kind,
    result: r.status === 'FAILED' ? 'FAILED' : 'NOT_SENT',
    recipient: r.recipientLabel,
    phoneLast4: r.phoneLast4,
    reason: r.failureReason,
    mayHaveBeenSent: r.status === 'FAILED' && r.failureKind !== 'DEFINITE',
    resendable: r.status === 'FAILED' && r.failureKind === 'DEFINITE',
  };
}

/** Interleave rows tenant by tenant (each tenant keeps its own oldest-first order) so one big batch can't starve another. */
export function roundRobinByClient<T extends { clientId: string }>(rows: T[]): T[] {
  const queues = new Map<string, T[]>();
  for (const r of rows) {
    const q = queues.get(r.clientId) ?? [];
    q.push(r);
    queues.set(r.clientId, q);
  }
  const lists = [...queues.values()];
  const out: T[] = [];
  for (let i = 0; out.length < rows.length; i++) {
    for (const q of lists) if (i < q.length) out.push(q[i]);
  }
  return out;
}

/** The stored payload minus the full phone and the owner's name (what remains is enough to read what was sent). */
function scrubPayload(p: OutboxPayload | undefined): Prisma.InputJsonValue {
  if (!p) return {};
  if (p.method !== 'notifyUserWithChannels') return JSON.parse(JSON.stringify(p)) as Prisma.InputJsonValue;
  const vars = { ...(p.params.vars ?? {}) };
  delete vars.ownerName;
  return JSON.parse(JSON.stringify({ ...p, params: { ...p.params, recipientPhone: null, vars } })) as Prisma.InputJsonValue;
}

type FailureClass = { retry: boolean; ambiguous: boolean; provider: boolean };

/** Certain non-send (retryable or not), ambiguous, and whether it is provider/transport trouble (circuit breaker). */
function classifyWhatsappFailure(o: ChannelsOutcome): FailureClass {
  const f = o.whatsappFailure;
  switch (f?.kind) {
    case 'BLOCKED':
    case 'PROVIDER':
      return { retry: false, ambiguous: false, provider: false };
    case 'TRANSPORT_REFUSED':
      return { retry: true, ambiguous: false, provider: true };
    case 'HTTP': {
      const s = f.status ?? 0;
      // Only 429 (rate limited) and 503 (unavailable) are certain refusals. Any other 5xx — 500, 502, 504, and the
      // proxy/CDN 520–524 — can come back AFTER MSG91 accepted the message: ambiguous, never retried, never resent.
      if (s === 429 || s === 503) return { retry: true, ambiguous: false, provider: true };
      if (s >= 500) return { retry: false, ambiguous: true, provider: true };
      if (s === 401 || s === 403) return { retry: false, ambiguous: false, provider: true };
      return { retry: false, ambiguous: false, provider: false };
    }
    case 'TIMEOUT':
    case 'TRANSPORT_OTHER':
      return { retry: false, ambiguous: true, provider: true };
    default: // UNREADABLE / UNKNOWN / missing
      return { retry: false, ambiguous: true, provider: false };
  }
}

/**
 * How an attempt ends:
 *   - a paid message went out (WhatsApp sent / SMS handed to the SMS queue) and nothing failed → SENT;
 *   - nothing failed, nothing paid applied → SENT "in-app notification sent" when the tenant has no paid channel and the
 *     bell + push went out, else SKIPPED with the reason;
 *   - one paid channel went out and another failed → FAILED PARTIAL (never resent — it would repeat the one that went);
 *   - any ambiguous failure (timeout, broken connection, unreadable reply) → FAILED AMBIGUOUS (never retried);
 *   - only certain, transient non-sends (refused / DNS, 429, 503, settings unreadable, SMS row not written, bell row not
 *     written) → REQUEUE
 *     while attempts remain, then FAILED DEFINITE;
 *   - other certain non-sends (template blocked, MSG91 rejected, 4xx) → FAILED DEFINITE.
 */
export function decideSettle(o: ChannelsOutcome, attempts: number, freeAlreadyDone = false): SettleDecision {
  // The bell counts as delivered only when its row was actually written (now, or on an earlier attempt).
  const freeDelivered = freeAlreadyDone || (o.free && o.inApp === true);
  const failures: (FailureClass & { reason: string })[] = [];
  if (o.free && o.inApp === false) failures.push({ retry: true, ambiguous: false, provider: false, reason: 'The in-app notification could not be saved' });
  if (o.configError) failures.push({ retry: true, ambiguous: false, provider: false, reason: o.configError });
  if (o.whatsapp === 'FAILED') failures.push({ ...classifyWhatsappFailure(o), reason: `WhatsApp failed: ${o.whatsappError ?? 'unknown error'}` });
  if (o.sms === 'FAILED') failures.push({ retry: true, ambiguous: false, provider: false, reason: `SMS could not be queued: ${o.smsError ?? 'unknown error'}` });
  const paidWent = o.whatsapp === 'SENT' || o.sms === 'QUEUED';
  const provider = failures.some((f) => f.provider);

  if (failures.length === 0) {
    if (paidWent) return { status: 'SENT', failureReason: null, failureKind: null, note: null, providerFailure: false };
    const offForTenant = o.notSentReason === 'WhatsApp/SMS are not switched on for this message';
    if (offForTenant && freeDelivered) return { status: 'SENT', failureReason: null, failureKind: null, note: IN_APP_ONLY_NOTE, providerFailure: false };
    const reason = o.notSentReason ?? 'Not sent (no WhatsApp/SMS applies)';
    return { status: 'SKIPPED', failureReason: freeDelivered ? `${reason} (${IN_APP_ONLY_NOTE})` : reason, failureKind: null, note: null, providerFailure: false };
  }
  const reasons = failures.map((f) => f.reason);
  if (paidWent) {
    reasons.unshift(o.whatsapp === 'SENT' ? 'WhatsApp sent' : 'SMS queued');
    // A paid message went out but the bell didn't: re-running the row would repeat the paid message — PARTIAL.
    return { status: 'FAILED', failureReason: reasons.join('; '), failureKind: 'PARTIAL', note: null, providerFailure: provider };
  }
  if (failures.some((f) => f.ambiguous)) {
    return { status: 'FAILED', failureReason: `${reasons.join('; ')} — it may or may not have gone out, so it is not retried`, failureKind: 'AMBIGUOUS', note: null, providerFailure: provider };
  }
  if (failures.every((f) => f.retry)) {
    if (attempts < OUTBOX_MAX_ATTEMPTS) return { status: 'REQUEUE', failureReason: reasons.join('; '), failureKind: null, note: null, providerFailure: provider };
    return { status: 'FAILED', failureReason: `Not sent after ${attempts} attempts: ${reasons.join('; ')}`, failureKind: 'DEFINITE', note: null, providerFailure: provider };
  }
  return { status: 'FAILED', failureReason: reasons.join('; '), failureKind: 'DEFINITE', note: null, providerFailure: provider };
}
