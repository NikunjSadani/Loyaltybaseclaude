/**
 * Payout Download → "Upload UTR Results" APPLY as a BACKGROUND JOB (owner decision 2027-01-01, Option B).
 *
 * The preview stays synchronous (it writes nothing). "Apply" records a job (file bytes + sha256) and answers 202 at
 * once; the sales-import worker (Cloud Run Job, full CPU — the same runner as the background sales Apply) runs
 * CreditsService.runUtrApplyJob, which is EXACTLY the old synchronous apply (same parse, same single all-or-nothing
 * transaction, same advisory lock, same guarded PROCESSING flips, same TDS / invoice-lock side effects) — the only
 * differences: the job row is marked DONE with the result INSIDE that transaction, and the "payout credited" messages
 * are written to the durable notification OUTBOX inside it (the worker has no MSG91 access; the API's push-drain
 * sends them, exactly as the credit-batch confirm does since 2026-12-23).
 *
 * Kept in its own file so the job service, the controller and CreditsService never import each other at load time.
 * Table: payout_utr_apply_jobs (migration 20270101120000_payout_utr_apply_jobs), raw SQL like sales_apply_jobs.
 */
import type { Prisma } from '@prisma/client';

export type UtrApplyJobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

/** Where a job is: QUEUED (waiting for the worker) → CHECKING (re-reading the file) → APPLYING (rows) → FINISHING (TDS / status / invoices) → DONE. */
export type UtrApplyStage = 'QUEUED' | 'CHECKING' | 'APPLYING' | 'FINISHING' | 'DONE';

export interface UtrApplyProgress {
  stage: UtrApplyStage;
  /** Rows of the file processed so far (OK rows — the ones an apply acts on). */
  processed: number;
  total: number;
}

/** The apply's answer (paid / failed / skipped / notApplied / notices / TDS notes / message) — unchanged from the synchronous apply. */
export type UtrApplyResult = Record<string, unknown>;

/** Job-mode hooks into CreditsService's apply. Absent → the synchronous (legacy) behaviour, byte-identical. */
export interface UtrApplyHooks {
  /** Progress (called outside any DB write of the apply; the job service throttles what it stores). */
  onProgress?: (p: UtrApplyProgress) => Promise<void> | void;
  /**
   * Called LAST inside the apply transaction with the final result: the job row becomes DONE with it, guarded by the
   * claim token — it commits with the money writes or neither does. A throw rolls the whole apply back.
   */
  inTx?: (tx: Prisma.TransactionClient, result: UtrApplyResult) => Promise<void>;
  /** When set, the payout-credited messages are written to the notification outbox INSIDE the transaction (no direct send). */
  outbox?: { sourceId: string };
}

/** notification_outbox.sourceType of a background UTR apply's "payout credited" messages (sourceId = the job id). */
export const UTR_APPLY_NOTIFY_SOURCE = 'PAYOUT_UTR_APPLY';

/** A job that has not finished after this many claims → FAILED (nothing of the last attempt was written). */
export const UTR_APPLY_MAX_ATTEMPTS = 3;
/** A RUNNING job whose heartbeat is older than this is reclaimed (its worker died). The apply tx itself is capped at 180 s. */
export const UTR_APPLY_STALE_HEARTBEAT_MINUTES = 10;
/** Heartbeat + progress write interval while running. */
export const UTR_APPLY_HEARTBEAT_MS = 15_000;
/** After a hand-back (temporary error / busy lock) the worker tries the job again after this pause (one retry pass per run). */
export const UTR_APPLY_RETRY_PAUSE_MS = 30_000;
/**
 * A job still QUEUED this long after it was queued never started (the worker is not running): it is marked FAILED with a
 * plain reason, its file dropped, and it is never claimed afterwards — no silent "queued forever", no surprise apply
 * hours later.
 */
export const UTR_APPLY_QUEUED_EXPIRY_MINUTES = 30;
/** Background job only: how long the apply waits for another apply of the same payout file (the per-download lock). */
export const UTR_APPLY_LOCK_TIMEOUT = '10s';

/** START refused because no background worker could be started — nothing recorded, nothing applied. */
export const UTR_WORKER_UNAVAILABLE_MESSAGE =
  "The background worker isn't available — nothing was applied. Contact Gifsy tech.";

export interface UtrApplyJobDto {
  id: string;
  downloadId: string;
  downloadCode: string;
  /** The page's per-click id sent with the start (null for a start without one). */
  requestId: string | null;
  status: UtrApplyJobStatus;
  stage: UtrApplyStage;
  processed: number;
  total: number;
  fileName: string | null;
  fileSha256: string;
  requestedBy: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Last sign of life of a RUNNING job (the worker's heartbeat / progress write). */
  heartbeatAt: string | null;
  /**
   * Seconds (server clock) since the job last changed: QUEUED → since it was queued; RUNNING → since the last heartbeat;
   * finished → since it finished. The page uses it for "hasn't started yet" / "no progress" notes — never its own clock.
   */
  secondsSinceUpdate: number;
  /** Seconds since it finished (null while queued / running) — the page shows a result finished in the last 24 h. */
  secondsSinceFinished: number | null;
  /** Claims so far (an attempt that was handed back counts; a stop does not). */
  attempts: number;
  /** After this many attempts without finishing the job is FAILED. */
  maxAttempts: number;
  /** QUEUED again after an attempt (temporary error / busy lock) — it retries automatically. */
  retrying: boolean;
  /** DONE: the apply's answer (same fields as the old synchronous apply response). */
  result: UtrApplyResult | null;
  /** FAILED: why, in plain words (nothing of that attempt was written). */
  error: string | null;
}

export interface UtrApplyStarted {
  job: UtrApplyJobDto;
  /** True when an apply of this download was already queued / running — that job is returned, no second one started. */
  alreadyRunning: boolean;
  /** alreadyRunning: whether the running job applies the same file (sha256) as this upload. */
  sameFile: boolean;
  /** How the worker was started for this job ('inline' locally, 'job' = Cloud Run Job); absent when it was already running. */
  kicked?: 'inline' | 'job' | 'none';
}

/** notification_outbox sourceType/id of a job's "payout credited" messages. */
export interface UtrApplyNotifications {
  jobId: string;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
  /** FAILED and certainly not sent — what "Resend failed" would send. */
  resendable: number;
  done: boolean;
}
