import { HttpException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { can } from '../common/rbac/can';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import { NotificationOutboxService } from '../notifications/notification-outbox.service';
import { SQL_NOW_UTC } from '../sales-import/sql-time';
import { isUniqueViolation, type JobRunOutcome, type StopToken } from '../sales-import/apply/sales-apply-jobs.service';
import { isTransientDbError, isTxTimeout } from '../sales-import/apply/sales-apply.service';
import { CreditsService } from './credits.service';
import {
  UTR_APPLY_HEARTBEAT_MS,
  UTR_APPLY_LOCK_TIMEOUT,
  UTR_APPLY_MAX_ATTEMPTS,
  UTR_APPLY_NOTIFY_SOURCE,
  UTR_APPLY_QUEUED_EXPIRY_MINUTES,
  UTR_APPLY_STALE_HEARTBEAT_MINUTES,
  UTR_WORKER_UNAVAILABLE_MESSAGE,
  type UtrApplyJobDto,
  type UtrApplyJobStatus,
  type UtrApplyNotifications,
  type UtrApplyProgress,
  type UtrApplyResult,
  type UtrApplyStage,
  type UtrApplyStarted,
} from './utr-apply-job.contract';

/** The partial unique index: at most ONE queued / running apply per (tenant, payout download). */
export const UTR_ACTIVE_DOWNLOAD_INDEX = 'payout_utr_apply_jobs_active_download_key';
const UTR_REQUEST_ID_INDEX = 'payout_utr_apply_jobs_clientId_requestId_key';
/** The permission of the UTR routes (the worker re-checks it for the requester). */
export const UTR_APPLY_PERMISSION = 'credits:mark_paid';

/** What every FAILED job tells the operator (the page shows it under the server's reason). */
export const UTR_REAPPLY_SAFE_NOTE =
  'Nothing of this attempt was applied. Re-applying the same file is safe: rows already applied are skipped and no one is notified twice.';

/** FAILED text of a job that stayed QUEUED past UTR_APPLY_QUEUED_EXPIRY_MINUTES and was NEVER claimed (attempts = 0). */
export const UTR_QUEUED_EXPIRED_MESSAGE =
  `This apply never started — the background worker did not pick it up within ${UTR_APPLY_QUEUED_EXPIRY_MINUTES} minutes, so it was ` +
  'cancelled and nothing was applied. Contact Gifsy tech, then upload the file again.';

/**
 * FAILED text of a job that WAS run before (attempts ≥ 1), was handed back for a retry, and then sat QUEUED past the
 * expiry — it did start, so never "never started"; its unfinished attempts wrote nothing (all-or-nothing).
 */
export const UTR_QUEUED_EXPIRED_RETRY_MESSAGE =
  `This apply was handed back for an automatic retry, but the background worker did not pick it up again within ${UTR_APPLY_QUEUED_EXPIRY_MINUTES} ` +
  'minutes, so it was cancelled. Nothing of its unfinished attempts was applied. Contact Gifsy tech, then upload the file again — re-applying is safe.';

/** The last error kept when the per-download lock could not be taken (another apply of this file held it). */
export const UTR_LOCK_BUSY_TEXT = `a lock was busy — nothing was applied by this attempt (waited ${UTR_APPLY_LOCK_TIMEOUT} for another apply of this payout file)`;

/** A lost claim (another run took the job, or a stop handed it back) — the apply rolls back; never a business failure. */
export class UtrClaimLostError extends Error {}

export interface UtrJobRow {
  id: string;
  clientId: string;
  downloadId: string;
  downloadCode: string;
  requestId: string | null;
  fileName: string | null;
  fileSha256: string;
  /** Only on a claimed row (the claim RETURNS it); read paths never select it. */
  fileBytes?: Uint8Array | null;
  requestedById: string;
  requestedByName: string;
  requestedByRole: string;
  status: UtrApplyJobStatus;
  stage: UtrApplyStage;
  processed: number;
  total: number;
  claimToken: string | null;
  heartbeatAt?: Date | null;
  attempts: number;
  result: unknown;
  error: string | null;
  lastError: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** Read paths only (computed on the server clock). */
  secondsSinceUpdate?: number | null;
  secondsSinceFinished?: number | null;
  /** Read paths only: QUEUED past its expiry (shown as FAILED; the row itself is expired by start / drain). */
  expired?: boolean | null;
}

/** A QUEUED job past its expiry. */
const QUEUED_EXPIRED = Prisma.sql`("status" = 'QUEUED'
  AND "queuedAt" <= ${SQL_NOW_UTC} - make_interval(mins => ${UTR_APPLY_QUEUED_EXPIRY_MINUTES}::int))`;

/**
 * The read columns (polled every ~2 s) — never the file bytes; ages and the expired state computed on the DB clock, so a
 * poll never writes (the rows themselves are expired by start / hasClaimable / drain).
 */
const JOB_COLUMNS = Prisma.sql`"id","clientId","downloadId","downloadCode","requestId","fileName","fileSha256","requestedById",
  "requestedByName","requestedByRole","status","stage","processed","total","claimToken","heartbeatAt","attempts","result","error",
  "lastError","createdAt","startedAt","finishedAt",
  GREATEST(0, EXTRACT(EPOCH FROM (${SQL_NOW_UTC} - CASE
    WHEN "status" = 'QUEUED' THEN "queuedAt"
    WHEN "status" = 'RUNNING' THEN COALESCE("heartbeatAt", "startedAt", "queuedAt")
    ELSE COALESCE("finishedAt", "createdAt") END)))::int AS "secondsSinceUpdate",
  CASE WHEN "finishedAt" IS NULL THEN NULL ELSE GREATEST(0, EXTRACT(EPOCH FROM (${SQL_NOW_UTC} - "finishedAt")))::int END AS "secondsSinceFinished",
  ${QUEUED_EXPIRED} AS "expired"`;

/** QUEUED (not expired), or RUNNING with a heartbeat older than UTR_APPLY_STALE_HEARTBEAT_MINUTES (its worker died). */
const CLAIMABLE = Prisma.sql`(("status" = 'QUEUED'
      AND "queuedAt" > ${SQL_NOW_UTC} - make_interval(mins => ${UTR_APPLY_QUEUED_EXPIRY_MINUTES}::int))
  OR ("status" = 'RUNNING' AND ("heartbeatAt" IS NULL
      OR "heartbeatAt" < ${SQL_NOW_UTC} - make_interval(mins => ${UTR_APPLY_STALE_HEARTBEAT_MINUTES}::int))))`;

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
/** BigInt-safe JSON (paise may be BigInt). */
const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A page-made request id: short printable text only (anything else → none). */
export function cleanRequestId(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
}

/** Postgres lock_timeout (55P03) — the per-download lock was held by another apply. */
export function isLockTimeout(e: unknown): boolean {
  const err = e as { code?: string; meta?: { code?: string; message?: string }; message?: string };
  return String(err?.meta?.code ?? '') === '55P03' || String(err?.code ?? '') === '55P03'
    || /lock timeout/i.test(`${err?.message ?? ''} ${err?.meta?.message ?? ''}`);
}

/**
 * Payout Download → "Upload UTR Results" APPLY as a BACKGROUND JOB (owner 2027-01-01, Option B). Same pattern as the
 * background sales Apply (SalesApplyJobsService — claim / heartbeat / claim-token guards / hand-back / max attempts),
 * run by the same sales-import worker (Cloud Run Job, full CPU; kicked by the runner, recovered by the 10-min drain):
 *
 *   - start: every 4xx of the synchronous apply is checked FIRST; then the job (file bytes + sha256 + the page's
 *     requestId) is recorded QUEUED and answered 202 at once. ONE active job per (tenant, download) — partial unique
 *     index → a second start returns the running job; a resent start (same requestId) returns its own job. The controller
 *     refuses (503, nothing recorded) when no worker can be started;
 *   - run: CreditsService.runUtrApplyJob = the synchronous apply (re-parse against LIVE entries, ONE all-or-nothing
 *     transaction, the per-download advisory lock, guarded PROCESSING flips → idempotent) with the job's DONE row +
 *     result and the payout-credited OUTBOX rows written INSIDE that transaction. Never half;
 *   - crash recovery: a RUNNING job whose heartbeat is older than 10 min is reclaimed and simply runs again (its earlier
 *     attempt wrote nothing; had it committed, the job would be DONE). Every write is guarded by the claim token;
 *   - expiry: a job still QUEUED 30 min after it was queued is FAILED with a plain reason (never claimed afterwards);
 *   - before each run the requester is re-checked (active; GIFSY_ADMIN, or GIFSY_STAFF with credits:mark_paid AND a grant
 *     for this tenant — the same rule as PermissionGuard);
 *   - a stop signal hands the job straight back; a transient DB error or a lock timeout (another apply of the file still
 *     running) hands it back for a retry; after UTR_APPLY_MAX_ATTEMPTS claims it is FAILED with the last error. A 4xx
 *     refusal / a transaction timeout → FAILED. FAILED and expired jobs drop the stored file.
 * Table payout_utr_apply_jobs (migration 20270101120000_payout_utr_apply_jobs), raw SQL.
 */
@Injectable()
export class UtrApplyJobsService {
  private readonly log = new Logger(UtrApplyJobsService.name);

  constructor(
    readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    @Optional() private readonly outbox?: NotificationOutboxService,
  ) {}

  // ─── API side ──────────────────────────────────────────────────────────────────────────────

  /**
   * A resent start of the same click (same requestId, same user, same payout file) → its own job, or null. Checked by
   * the controller BEFORE the worker-availability 503 (a resend must find its job even then) and again by start().
   */
  async findResent(user: JwtPayload, downloadId: string, file: Express.Multer.File | undefined, rawRequestId: unknown): Promise<UtrApplyStarted | null> {
    const requestId = cleanRequestId(rawRequestId);
    if (!requestId) return null;
    const again = await this.findByRequestId(user.clientId, requestId, user.sub, downloadId);
    if (!again) return null;
    const sha = file?.buffer ? sha256Hex(file.buffer) : null;
    return { job: again, alreadyRunning: false, sameFile: again.fileSha256 === sha };
  }

  async start(user: JwtPayload, downloadId: string, file: Express.Multer.File | undefined, rawRequestId?: unknown): Promise<UtrApplyStarted> {
    const requestId = cleanRequestId(rawRequestId);
    const sha = file?.buffer ? sha256Hex(file.buffer) : null;
    // A resent start of the same click → its own job (never a second one).
    const resent = await this.findResent(user, downloadId, file, requestId);
    if (resent) return resent;
    await this.expireQueued(user.clientId);
    // Already one queued / running for this download → that job (the page follows it), nothing re-checked or written.
    const active = await this.findActive(user.clientId, downloadId);
    if (active) return { job: active, alreadyRunning: true, sameFile: active.fileSha256 === sha };

    // Every refusal of the synchronous apply, BEFORE anything is recorded (404 / 400 with the same texts).
    const pre = await this.credits.precheckUtrApply(user, downloadId, file);
    const f = file as Express.Multer.File;
    const jobId = randomUUID();
    try {
      await this.prisma.$executeRaw(Prisma.sql`
        INSERT INTO "payout_utr_apply_jobs"
          ("id","clientId","downloadId","downloadCode","requestId","fileName","fileSha256","fileBytes","requestedById",
           "requestedByName","requestedByRole","status","stage","processed","total","createdAt","queuedAt")
        VALUES (${jobId}, ${user.clientId}, ${pre.downloadId}, ${pre.downloadCode}, ${requestId}, ${cleanFileName(f.originalname)},
                ${sha}, ${Buffer.from(f.buffer)}, ${user.sub}, ${user.name || 'Unknown'}, ${user.role}, 'QUEUED', 'QUEUED', 0,
                ${pre.total}, ${SQL_NOW_UTC}, ${SQL_NOW_UTC})`);
    } catch (e) {
      if (isUniqueViolation(e, UTR_ACTIVE_DOWNLOAD_INDEX)) {
        // Lost a race with another start of the same download → return THAT job.
        const other = await this.findActive(user.clientId, downloadId);
        if (other) return { job: other, alreadyRunning: true, sameFile: other.fileSha256 === sha };
      }
      if (requestId && isUniqueViolation(e, UTR_REQUEST_ID_INDEX)) {
        // Only MY click for THIS payout file maps to the job; anything else is a reused id → refused as an error.
        const mine = await this.findByRequestId(user.clientId, requestId, user.sub, downloadId);
        if (mine) return { job: mine, alreadyRunning: false, sameFile: mine.fileSha256 === sha };
      }
      throw e;
    }
    return { job: await this.getJob(user.clientId, jobId), alreadyRunning: false, sameFile: true };
  }

  /**
   * The worker could not be started for a job this start just recorded: FAILED at once (file dropped) so nothing sits
   * QUEUED — only while it is still QUEUED and unclaimed. Returns whether it was cancelled.
   */
  async abandonUnstarted(user: JwtPayload, jobId: string): Promise<boolean> {
    // Only MY own job (this start just recorded it) — never someone else's queued apply.
    const n = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "payout_utr_apply_jobs"
         SET "status" = 'FAILED', "error" = ${UTR_WORKER_UNAVAILABLE_MESSAGE}, "finishedAt" = ${SQL_NOW_UTC}, "fileBytes" = NULL
       WHERE "id" = ${jobId} AND "clientId" = ${user.clientId} AND "requestedById" = ${user.sub}
         AND "status" = 'QUEUED' AND "claimToken" IS NULL`);
    return Number(n) === 1;
  }

  /**
   * QUEUED jobs past their expiry → FAILED (file dropped), the reason chosen by whether they ever ran (attempts ≥ 1 →
   * "handed back for a retry…", never "never started"). `clientId` null = every tenant. Called by start / hasClaimable /
   * drain only — reads compute the same state without writing (toDto).
   */
  async expireQueued(clientId: string | null): Promise<number> {
    const n = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "payout_utr_apply_jobs"
         SET "status" = 'FAILED',
             "error" = CASE WHEN "attempts" > 0 THEN ${UTR_QUEUED_EXPIRED_RETRY_MESSAGE} ELSE ${UTR_QUEUED_EXPIRED_MESSAGE} END,
             "finishedAt" = ${SQL_NOW_UTC}, "fileBytes" = NULL, "claimToken" = NULL, "heartbeatAt" = NULL
       WHERE ${QUEUED_EXPIRED} ${clientId ? Prisma.sql`AND "clientId" = ${clientId}` : Prisma.empty}`);
    const count = Number(n) || 0;
    if (count > 0) this.log.error(`UTR apply: ${count} job(s) not picked up within ${UTR_APPLY_QUEUED_EXPIRY_MINUTES} min — marked FAILED (is the sales-import worker running?)`);
    return count;
  }

  /** One job, tenant-scoped (cross-tenant id → 404). An expired QUEUED job is reported FAILED (computed, no write). */
  async getJob(clientId: string, jobId: string): Promise<UtrApplyJobDto> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs" WHERE "id" = ${jobId} AND "clientId" = ${clientId}`);
    if (!rows[0]) throw new NotFoundException('This UTR apply was not found.');
    return toDto(rows[0]);
  }

  /**
   * The newest job of a download, plus the newest DONE one finished in the last 24 h when that is not the newest — so a
   * successful apply is never hidden behind a later cancelled / refused one. Tenant-scoped.
   */
  async latestForDownload(clientId: string, downloadId: string): Promise<{ job: UtrApplyJobDto | null; recentDone: UtrApplyJobDto | null }> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs" WHERE "clientId" = ${clientId} AND "downloadId" = ${downloadId}
       ORDER BY "createdAt" DESC LIMIT 1`);
    const job = rows[0] ? toDto(rows[0]) : null;
    if (!job || job.status === 'DONE') return { job, recentDone: null };
    const done = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs"
       WHERE "clientId" = ${clientId} AND "downloadId" = ${downloadId} AND "status" = 'DONE'
         AND "finishedAt" > ${SQL_NOW_UTC} - make_interval(hours => 24)
       ORDER BY "finishedAt" DESC LIMIT 1`);
    return { job, recentDone: done[0] ? toDto(done[0]) : null };
  }

  /**
   * The job a page click started — tenant-scoped AND the same requester AND the same payout file (the lost-start-answer
   * lookup: someone else's click, or another file's, never matches).
   */
  async findByRequestId(clientId: string, requestId: string, userId: string, downloadId: string): Promise<UtrApplyJobDto | null> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs"
       WHERE "clientId" = ${clientId} AND "requestId" = ${requestId} AND "requestedById" = ${userId} AND "downloadId" = ${downloadId}`);
    return rows[0] ? toDto(rows[0]) : null;
  }

  private async findActive(clientId: string, downloadId: string): Promise<UtrApplyJobDto | null> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs"
       WHERE "clientId" = ${clientId} AND "downloadId" = ${downloadId} AND "status" IN ('QUEUED','RUNNING')
       ORDER BY "createdAt" DESC LIMIT 1`);
    return rows[0] ? toDto(rows[0]) : null;
  }

  /** The job's "payout credited" messages (outbox), tenant-scoped. */
  async notifications(clientId: string, jobId: string): Promise<UtrApplyNotifications> {
    await this.getJob(clientId, jobId); // 404 for another tenant's job
    const s = await this.requireOutbox().summary(clientId, UTR_APPLY_NOTIFY_SOURCE, jobId, 0);
    return { jobId, total: s.total, sent: s.sent, failed: s.failed, skipped: s.skipped, pending: s.pending, resendable: s.resendable, done: s.done };
  }

  /** "Resend failed": only messages that certainly did not go out back to the queue (never a maybe-delivered one). Audited. */
  async resendNotifications(user: JwtPayload, jobId: string): Promise<{ requeued: number }> {
    const job = await this.getJob(user.clientId, jobId);
    const outbox = this.requireOutbox();
    const requeued = await this.prisma.$transaction(async (tx) => {
      const n = await outbox.resendDefiniteFailures(tx, user.clientId, UTR_APPLY_NOTIFY_SOURCE, jobId);
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'PAYOUT_UTR_APPLY',
          entityId: jobId,
          actorId: user.sub,
          metadata: { event: 'PAYOUT_UTR_APPLY_NOTIFICATIONS_RESENT', clientId: user.clientId, downloadId: job.downloadId, requeued: n },
        },
      });
      return n;
    });
    return { requeued };
  }

  private requireOutbox(): NotificationOutboxService {
    if (!this.outbox) throw new Error('Notification outbox unavailable');
    return this.outbox;
  }

  /** Anything a worker would claim now (the drain endpoint kicks the job runner). */
  async hasClaimable(): Promise<boolean> {
    await this.expireQueued(null);
    const rows = await this.prisma.$queryRaw<Array<{ n: number | bigint }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM "payout_utr_apply_jobs" WHERE ${CLAIMABLE}`);
    return Number(rows[0]?.n ?? 0) > 0;
  }

  // ─── Worker side ───────────────────────────────────────────────────────────────────────────

  /** Claim one QUEUED (not expired) or heartbeat-stale RUNNING job; concurrent workers never claim the same one. */
  async claimNext(token: string = randomUUID(), exclude: string[] = []): Promise<UtrJobRow | null> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      UPDATE "payout_utr_apply_jobs"
         SET "status" = 'RUNNING', "claimToken" = ${token}, "heartbeatAt" = ${SQL_NOW_UTC},
             "attempts" = "attempts" + 1, "startedAt" = COALESCE("startedAt", ${SQL_NOW_UTC})
       WHERE "id" = (
         SELECT "id" FROM "payout_utr_apply_jobs" WHERE ${CLAIMABLE} AND NOT ("id" = ANY(${exclude}::text[]))
          ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1
       )
      RETURNING *`);
    return rows[0] ?? null;
  }

  /** Expire stale queued jobs, then claim → run until nothing is claimable or a stop is requested. */
  async drain(stop: StopToken = { requested: false }, handedBack: string[] = []): Promise<{ finished: number; released: number }> {
    const out = { finished: 0, released: 0 };
    await this.expireQueued(null).catch((e: unknown) => this.log.error(`UTR apply: expiry sweep failed: ${(e as Error)?.message}`));
    while (!stop.requested) {
      const job = await this.claimNext(randomUUID(), handedBack);
      if (!job) break;
      const r = await this.runClaimed(job, stop);
      out[r]++;
      if (r === 'released') handedBack.push(job.id);
    }
    return out;
  }

  async runClaimed(job: UtrJobRow, stop: StopToken = { requested: false }): Promise<JobRunOutcome> {
    const token = job.claimToken!;
    let latest: UtrApplyProgress | null = null;
    let lastWrite = 0;
    const writeProgress = async () => {
      const p = latest;
      lastWrite = Date.now();
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "payout_utr_apply_jobs"
           SET "heartbeatAt" = ${SQL_NOW_UTC}
               ${p ? Prisma.sql`, "stage" = ${p.stage}, "processed" = ${p.processed}, "total" = ${p.total}` : Prisma.empty}
         WHERE "id" = ${job.id} AND "claimToken" = ${token} AND "status" = 'RUNNING'`).catch(() => undefined);
    };
    const beat = setInterval(() => { void writeProgress(); }, UTR_APPLY_HEARTBEAT_MS);
    (beat as { unref?: () => void }).unref?.();
    // On SIGTERM hand the job back AT ONCE (QUEUED, no heartbeat): the in-flight apply can then no longer mark DONE
    // (its guarded DONE write matches nothing → the transaction rolls back whole) and the next run applies it again.
    let releasing: Promise<void> | null = null;
    const releaseOnce = (o: { countAttempt: boolean; lastError?: string }) =>
      (releasing ??= this.release(job, token, o).catch((e: unknown) => {
        this.log.error(`UTR apply job ${job.id}: hand-back failed (${(e as Error)?.message}); it is reclaimed when its heartbeat goes stale`);
      }));
    const off = stop.onStop?.(() => { void releaseOnce({ countAttempt: false }); });
    try {
      if (job.attempts > UTR_APPLY_MAX_ATTEMPTS) {
        await this.fail(job, token,
          `Stopped after ${UTR_APPLY_MAX_ATTEMPTS} attempts without finishing${job.lastError ? ` (last error: ${job.lastError})` : ''}. ${UTR_REAPPLY_SAFE_NOTE}`);
        return 'finished';
      }
      const { refusal, role } = await this.requesterCheck(job);
      if (refusal) {
        await this.fail(job, token, `${refusal} ${UTR_REAPPLY_SAFE_NOTE}`);
        return 'finished';
      }
      if (releasing || stop.requested) {
        await releaseOnce({ countAttempt: false });
        return 'released';
      }
      const bytes = job.fileBytes ?? (await this.readBytes(job.id));
      if (!bytes) {
        await this.fail(job, token, `The uploaded file is no longer stored. Upload it again. ${UTR_REAPPLY_SAFE_NOTE}`);
        return 'finished';
      }
      // The requester's CURRENT role (just re-checked), not the one recorded at start.
      const user: JwtPayload = {
        sub: job.requestedById, role, clientId: job.clientId, phone: '', name: job.requestedByName, assumed: true,
      };
      try {
        await this.credits.runUtrApplyJob(user, job.downloadId, bytes, {
          outbox: { sourceId: job.id },
          onProgress: async (p) => {
            latest = p;
            // First update of each stage at once, then at most one write a second.
            if (Date.now() - lastWrite >= 1000 || p.processed === 0 || p.stage !== 'APPLYING') await writeProgress();
          },
          // LAST inside the apply transaction: DONE + result commit with the money writes, or neither does.
          inTx: async (tx, result) => {
            const n = await tx.$executeRaw(Prisma.sql`
              UPDATE "payout_utr_apply_jobs"
                 SET "status" = 'DONE', "stage" = 'DONE', "processed" = "total", "result" = ${toJson(result)}::jsonb,
                     "error" = NULL, "finishedAt" = ${SQL_NOW_UTC}, "claimToken" = NULL, "heartbeatAt" = NULL, "fileBytes" = NULL
               WHERE "id" = ${job.id} AND "claimToken" = ${token} AND "status" = 'RUNNING'`);
            if (Number(n) !== 1) throw new UtrClaimLostError('UTR apply job claim lost — this attempt is rolled back');
          },
        });
        return 'finished';
      } catch (e) {
        if (e instanceof UtrClaimLostError || releasing) {
          // Another run holds the job (or a stop handed it back): this attempt rolled back whole; nothing to record.
          if (releasing) await releasing;
          return 'released';
        }
        if (e instanceof HttpException) {
          // Refused as a whole before / inside the transaction (404, 400 parse errors, 409 race) — rolled back.
          await this.fail(job, token, `${e.message} ${UTR_REAPPLY_SAFE_NOTE}`);
          return 'finished';
        }
        if (isLockTimeout(e)) {
          // Another apply of this payout file held its lock: this attempt wrote nothing — retry on the next run.
          this.log.warn(`UTR apply job ${job.id}: ${UTR_LOCK_BUSY_TEXT} — handed back for a retry`);
          await releaseOnce({ countAttempt: true, lastError: UTR_LOCK_BUSY_TEXT });
          return 'released';
        }
        if (isTxTimeout(e)) {
          this.log.error(JSON.stringify({ msg: 'UTR apply: transaction TIMED OUT and was rolled back', jobId: job.id, error: (e as Error)?.message }));
          await this.fail(job, token,
            `The apply took longer than 3 minutes and was rolled back. ${UTR_REAPPLY_SAFE_NOTE} If it keeps happening, contact Gifsy tech.`);
          return 'finished';
        }
        const msg = (e as Error)?.message ?? 'unknown error';
        if (isTransientDbError(e)) this.log.warn(`UTR apply job ${job.id}: temporary database problem (${msg}) — handed back for a retry`);
        else this.log.error(`UTR apply job ${job.id} run failed: ${msg}`);
        // Handed back; UTR_APPLY_MAX_ATTEMPTS bounds the retries (the last error is kept for the FAILED text).
        await releaseOnce({ countAttempt: true, lastError: msg.slice(0, 500) });
        return 'released';
      }
    } finally {
      clearInterval(beat);
      off?.();
      if (releasing) await releasing;
    }
  }

  private async readBytes(jobId: string): Promise<Uint8Array | null> {
    const rows = await this.prisma.$queryRaw<Array<{ fileBytes: Uint8Array | null }>>(Prisma.sql`
      SELECT "fileBytes" FROM "payout_utr_apply_jobs" WHERE "id" = ${jobId}`);
    return rows[0]?.fileBytes ?? null;
  }

  /**
   * The worker runs as the requester, so re-check what the API checked at start (A-L4 of the sales jobs): the requester
   * is still ACTIVE and still allowed to mark payouts paid in this tenant. A reason (never silent) when not.
   */
  private async requesterCheck(job: UtrJobRow): Promise<{ refusal: string | null; role: string }> {
    const u = await this.prisma.user.findUnique({
      where: { id: job.requestedById },
      select: { status: true, deletedAt: true, role: true, gifsyRoleId: true },
    });
    if (!u || u.deletedAt || u.status !== 'ACTIVE') {
      return { role: job.requestedByRole, refusal: `${job.requestedByName}'s account is no longer active, so this UTR apply was not run — someone with access can apply the file again.` };
    }
    if (!(await this.mayApply(job.requestedById, u.role, u.gifsyRoleId ?? null, job.clientId))) {
      return { role: u.role, refusal: `${job.requestedByName} is no longer allowed to apply UTR results for this client, so this UTR apply was not run — someone with access can apply the file again.` };
    }
    return { role: u.role, refusal: null };
  }

  /**
   * credits:mark_paid for the requester, mirroring the route gates (copy of SalesApplyJobsService.mayUpload): the UTR
   * routes admit GIFSY_ADMIN, and GIFSY_STAFF through @RequirePermission (its GifsyRole holds the permission AND it still
   * holds a grant for this tenant — authoritative, uncached reads). Every other role → refused.
   */
  private async mayApply(userId: string, role: string, gifsyRoleId: string | null, clientId: string): Promise<boolean> {
    if (role === 'GIFSY_STAFF') {
      if (!gifsyRoleId) return false;
      const r = await this.prisma.gifsyRole.findFirst({ where: { id: gifsyRoleId, deletedAt: null }, select: { permissions: true } });
      if (!r?.permissions.includes(UTR_APPLY_PERMISSION)) return false;
      return new GifsyTenantGrantService(this.prisma).hasGrantUncached(userId, clientId);
    }
    if (role !== 'GIFSY_ADMIN') return false;
    // Same rule as PermissionGuard — RBAC_ENFORCEMENT is read from THIS process's env (set on neither the API nor the
    // worker today; if it is ever turned on for the API, set it on the gifsy-sales-import job too).
    if (process.env.RBAC_ENFORCEMENT !== 'true') return true;
    const c = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    const enforced = (c?.features as Record<string, unknown> | null)?.rbacEnforcement === true;
    return !enforced || can(role, UTR_APPLY_PERMISSION);
  }

  /** FAILED with its reason (only while this run still holds the claim); the stored file is dropped. */
  private async fail(job: UtrJobRow, token: string, reason: string): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "payout_utr_apply_jobs"
         SET "status" = 'FAILED', "error" = ${reason.trim().slice(0, 2000)}, "finishedAt" = ${SQL_NOW_UTC},
             "claimToken" = NULL, "heartbeatAt" = NULL, "fileBytes" = NULL
       WHERE "id" = ${job.id} AND "claimToken" = ${token}`);
  }

  /** Hand the job back: QUEUED, claimable at once — only while this run holds the claim. A stop does not use up an attempt. */
  private async release(job: UtrJobRow, token: string, o: { countAttempt: boolean; lastError?: string }): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "payout_utr_apply_jobs"
         SET "status" = 'QUEUED', "stage" = 'QUEUED', "processed" = 0, "claimToken" = NULL, "heartbeatAt" = NULL,
             "queuedAt" = ${SQL_NOW_UTC},
             "attempts" = GREATEST(0, "attempts" - ${o.countAttempt ? 0 : 1}),
             "lastError" = COALESCE(${o.lastError ?? null}::text, "lastError")
       WHERE "id" = ${job.id} AND "claimToken" = ${token} AND "status" = 'RUNNING'`);
  }
}

function cleanFileName(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) : null;
}

const int = (v: unknown) => (v == null ? null : Math.max(0, Math.round(Number(v)) || 0));

export function toDto(j: UtrJobRow): UtrApplyJobDto {
  // A QUEUED job past its expiry is reported exactly as the expiry would record it (no write on a poll).
  const expired = j.status === 'QUEUED' && j.expired === true;
  const status: UtrApplyJobStatus = expired ? 'FAILED' : j.status;
  const attempts = Number(j.attempts ?? 0);
  const error = expired ? (attempts > 0 ? UTR_QUEUED_EXPIRED_RETRY_MESSAGE : UTR_QUEUED_EXPIRED_MESSAGE) : j.error;
  return {
    id: j.id,
    downloadId: j.downloadId,
    downloadCode: j.downloadCode,
    requestId: j.requestId ?? null,
    status,
    stage: j.stage,
    processed: Number(j.processed ?? 0),
    total: Number(j.total ?? 0),
    fileName: j.fileName ?? null,
    fileSha256: j.fileSha256,
    requestedBy: j.requestedByName,
    createdAt: iso(j.createdAt)!,
    startedAt: iso(j.startedAt),
    finishedAt: iso(j.finishedAt),
    heartbeatAt: iso(j.heartbeatAt),
    secondsSinceUpdate: int(j.secondsSinceUpdate) ?? 0,
    secondsSinceFinished: j.finishedAt ? int(j.secondsSinceFinished) : null,
    attempts,
    maxAttempts: UTR_APPLY_MAX_ATTEMPTS,
    // Handed back after an attempt (transient error / busy lock / stop) and waiting for the next one.
    retrying: status === 'QUEUED' && attempts > 0,
    result: status === 'DONE' ? ((j.result as UtrApplyResult | null) ?? null) : null,
    error: status === 'FAILED' ? (error ?? 'The UTR apply failed. No reason was recorded.') : null,
  };
}
