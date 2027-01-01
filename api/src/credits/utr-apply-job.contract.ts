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

export interface UtrApplyJobDto {
  id: string;
  downloadId: string;
  downloadCode: string;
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
  attempts: number;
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
}
