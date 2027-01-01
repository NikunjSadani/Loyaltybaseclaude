import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { SQL_NOW_UTC } from '../sales-import/sql-time';
import { isUniqueViolation, type JobRunOutcome, type StopToken } from '../sales-import/apply/sales-apply-jobs.service';
import { isTransientDbError, isTxTimeout } from '../sales-import/apply/sales-apply.service';
import { CreditsService } from './credits.service';
import {
  UTR_APPLY_HEARTBEAT_MS,
  UTR_APPLY_MAX_ATTEMPTS,
  UTR_APPLY_STALE_HEARTBEAT_MINUTES,
  type UtrApplyJobDto,
  type UtrApplyJobStatus,
  type UtrApplyProgress,
  type UtrApplyResult,
  type UtrApplyStage,
  type UtrApplyStarted,
} from './utr-apply-job.contract';

/** The partial unique index: at most ONE queued / running apply per (tenant, payout download). */
export const UTR_ACTIVE_DOWNLOAD_INDEX = 'payout_utr_apply_jobs_active_download_key';

/** What every FAILED job tells the operator (the page shows it under the server's reason). */
export const UTR_REAPPLY_SAFE_NOTE =
  'Nothing of this attempt was applied. Re-applying the same file is safe: rows already applied are skipped and no one is notified twice.';

/** A lost claim (another run took the job, or a stop handed it back) — the apply rolls back; never a business failure. */
export class UtrClaimLostError extends Error {}

export interface UtrJobRow {
  id: string;
  clientId: string;
  downloadId: string;
  downloadCode: string;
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
  attempts: number;
  result: unknown;
  error: string | null;
  lastError: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** The read columns (polled every ~2 s) — never the file bytes. */
const JOB_COLUMNS = Prisma.sql`"id","clientId","downloadId","downloadCode","fileName","fileSha256","requestedById","requestedByName",
  "requestedByRole","status","stage","processed","total","claimToken","attempts","result","error","lastError","createdAt","startedAt","finishedAt"`;

/** QUEUED, or RUNNING with a heartbeat older than UTR_APPLY_STALE_HEARTBEAT_MINUTES (its worker died). */
const CLAIMABLE = Prisma.sql`("status" = 'QUEUED'
  OR ("status" = 'RUNNING' AND ("heartbeatAt" IS NULL
      OR "heartbeatAt" < ${SQL_NOW_UTC} - make_interval(mins => ${UTR_APPLY_STALE_HEARTBEAT_MINUTES}::int))))`;

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
/** BigInt-safe JSON (paise may be BigInt). */
const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Payout Download → "Upload UTR Results" APPLY as a BACKGROUND JOB (owner 2027-01-01, Option B). Same pattern as the
 * background sales Apply (SalesApplyJobsService — claim / heartbeat / claim-token guards / hand-back / max attempts),
 * run by the same sales-import worker (Cloud Run Job, full CPU; kicked by the runner, recovered by the 10-min drain):
 *
 *   - start: every 4xx of the synchronous apply (download in this tenant, file present, no blocking parse error) is
 *     checked FIRST; then the job (file bytes + sha256) is recorded QUEUED and answered 202 at once. ONE active job per
 *     (tenant, download) — partial unique index → a second start returns the running job (no duplicate);
 *   - run: CreditsService.runUtrApplyJob = the synchronous apply (re-parse against LIVE entries, ONE all-or-nothing
 *     transaction, the per-download advisory lock, guarded PROCESSING flips → idempotent) with the job's DONE row +
 *     result and the payout-credited OUTBOX rows written INSIDE that transaction — a crash before the commit leaves
 *     nothing written and the job RUNNING; a crash after it leaves the job DONE. Never half;
 *   - crash recovery: a RUNNING job whose heartbeat is older than 10 min is reclaimed and simply runs again (its
 *     earlier attempt wrote nothing; had it committed, the job would be DONE). Every write is guarded by the claim token,
 *     so a run that lost its claim cannot mark anything DONE — its transaction rolls back;
 *   - before each run the requester is re-checked (still an ACTIVE Gifsy admin);
 *   - a stop signal hands the job straight back (QUEUED); a transient DB error hands it back for a retry; after
 *     UTR_APPLY_MAX_ATTEMPTS claims it is FAILED with the last error. A 4xx refusal / a transaction timeout → FAILED.
 * Table payout_utr_apply_jobs (migration 20270101120000_payout_utr_apply_jobs), raw SQL.
 */
@Injectable()
export class UtrApplyJobsService {
  private readonly log = new Logger(UtrApplyJobsService.name);

  constructor(
    readonly prisma: PrismaService,
    private readonly credits: CreditsService,
  ) {}

  // ─── API side ──────────────────────────────────────────────────────────────────────────────

  async start(user: JwtPayload, downloadId: string, file: Express.Multer.File | undefined): Promise<UtrApplyStarted> {
    const sha = file?.buffer ? sha256Hex(file.buffer) : null;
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
          ("id","clientId","downloadId","downloadCode","fileName","fileSha256","fileBytes","requestedById","requestedByName",
           "requestedByRole","status","stage","processed","total","createdAt")
        VALUES (${jobId}, ${user.clientId}, ${pre.downloadId}, ${pre.downloadCode}, ${cleanFileName(f.originalname)}, ${sha},
                ${Buffer.from(f.buffer)}, ${user.sub}, ${user.name || 'Unknown'}, ${user.role}, 'QUEUED', 'QUEUED', 0, ${pre.total},
                ${SQL_NOW_UTC})`);
    } catch (e) {
      if (isUniqueViolation(e, UTR_ACTIVE_DOWNLOAD_INDEX)) {
        // Lost a race with another start of the same download → return THAT job.
        const again = await this.findActive(user.clientId, downloadId);
        if (again) return { job: again, alreadyRunning: true, sameFile: again.fileSha256 === sha };
      }
      throw e;
    }
    return { job: await this.getJob(user.clientId, jobId), alreadyRunning: false, sameFile: true };
  }

  /** One job, tenant-scoped (cross-tenant id → 404). */
  async getJob(clientId: string, jobId: string): Promise<UtrApplyJobDto> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs" WHERE "id" = ${jobId} AND "clientId" = ${clientId}`);
    if (!rows[0]) throw new NotFoundException('This UTR apply was not found.');
    return toDto(rows[0]);
  }

  /** The newest job of a download (the page resumes showing it after a reload), or null — tenant-scoped. */
  async latestForDownload(clientId: string, downloadId: string): Promise<UtrApplyJobDto | null> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs" WHERE "clientId" = ${clientId} AND "downloadId" = ${downloadId}
       ORDER BY "createdAt" DESC LIMIT 1`);
    return rows[0] ? toDto(rows[0]) : null;
  }

  private async findActive(clientId: string, downloadId: string): Promise<UtrApplyJobDto | null> {
    const rows = await this.prisma.$queryRaw<UtrJobRow[]>(Prisma.sql`
      SELECT ${JOB_COLUMNS} FROM "payout_utr_apply_jobs"
       WHERE "clientId" = ${clientId} AND "downloadId" = ${downloadId} AND "status" IN ('QUEUED','RUNNING')
       ORDER BY "createdAt" DESC LIMIT 1`);
    return rows[0] ? toDto(rows[0]) : null;
  }

  /** Anything a worker would claim now (the drain endpoint kicks the job runner). */
  async hasClaimable(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number | bigint }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM "payout_utr_apply_jobs" WHERE ${CLAIMABLE}`);
    return Number(rows[0]?.n ?? 0) > 0;
  }

  // ─── Worker side ───────────────────────────────────────────────────────────────────────────

  /** Claim one QUEUED (or heartbeat-stale RUNNING) job; concurrent workers never claim the same one. */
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

  /** Claim → run until nothing is claimable or a stop is requested (jobs handed back are not re-claimed by this run). */
  async drain(stop: StopToken = { requested: false }, handedBack: string[] = []): Promise<{ finished: number; released: number }> {
    const out = { finished: 0, released: 0 };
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
      const refusal = await this.requesterRefusal(job);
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
      const user: JwtPayload = {
        sub: job.requestedById, role: job.requestedByRole, clientId: job.clientId, phone: '', name: job.requestedByName, assumed: true,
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
   * is still an ACTIVE Gifsy admin (the UTR routes are GIFSY_ADMIN-only). A reason (never silent) when not.
   */
  private async requesterRefusal(job: UtrJobRow): Promise<string | null> {
    const u = await this.prisma.user.findUnique({
      where: { id: job.requestedById },
      select: { status: true, deletedAt: true, role: true },
    });
    if (!u || u.deletedAt || u.status !== 'ACTIVE') {
      return `${job.requestedByName}'s account is no longer active, so this UTR apply was not run — someone with access can apply the file again.`;
    }
    if (u.role !== 'GIFSY_ADMIN') return `${job.requestedByName} is no longer a Gifsy admin, so this UTR apply was not run.`;
    return null;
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
             "attempts" = GREATEST(0, "attempts" - ${o.countAttempt ? 0 : 1}),
             "lastError" = COALESCE(${o.lastError ?? null}::text, "lastError")
       WHERE "id" = ${job.id} AND "claimToken" = ${token} AND "status" = 'RUNNING'`);
  }
}

function cleanFileName(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) : null;
}

export function toDto(j: UtrJobRow): UtrApplyJobDto {
  return {
    id: j.id,
    downloadId: j.downloadId,
    downloadCode: j.downloadCode,
    status: j.status,
    stage: j.stage,
    processed: Number(j.processed ?? 0),
    total: Number(j.total ?? 0),
    fileName: j.fileName ?? null,
    fileSha256: j.fileSha256,
    requestedBy: j.requestedByName,
    createdAt: iso(j.createdAt)!,
    startedAt: iso(j.startedAt),
    finishedAt: iso(j.finishedAt),
    attempts: Number(j.attempts ?? 0),
    result: j.status === 'DONE' ? ((j.result as UtrApplyResult | null) ?? null) : null,
    error: j.status === 'FAILED' ? (j.error ?? 'The UTR apply failed. No reason was recorded.') : null,
  };
}
