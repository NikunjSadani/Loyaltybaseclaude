/**
 * Background "Apply UTR Results" (owner 2027-01-01, Option B) — the page-side reader + words for the job the API runs
 * (api/src/credits/utr-apply-job.contract.ts). The apply never runs inside the browser's request any more: Apply
 * starts a job (202), the page polls it, and the answer (paid / failed / skipped / notices / TDS) is kept on the job —
 * so it can't be lost, and the page can be closed and opened again.
 */

export type UtrApplyJobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
export type UtrApplyStage = 'QUEUED' | 'CHECKING' | 'APPLYING' | 'FINISHING' | 'DONE';

export interface UtrApplyJob {
  id: string;
  downloadId: string;
  downloadCode: string;
  requestId: string | null;
  status: UtrApplyJobStatus;
  stage: UtrApplyStage;
  processed: number;
  total: number;
  fileName: string | null;
  requestedBy: string;
  createdAt: string;
  finishedAt: string | null;
  /** Server-clock seconds since the last change (queued / heartbeat / finished). */
  secondsSinceUpdate: number;
  /** Server-clock seconds since it finished (null while queued / running). */
  secondsSinceFinished: number | null;
  /** Attempts so far / the limit; `retrying` = handed back after an attempt, waiting for the next one. */
  attempts: number;
  maxAttempts: number;
  retrying: boolean;
  /** DONE: the apply's answer — the same fields the old synchronous apply returned. */
  result: Record<string, unknown> | null;
  /** FAILED: the server's reason (it already says nothing of that attempt was applied). */
  error: string | null;
}

/** How often the page asks for progress while a job is queued / running. */
export const UTR_JOB_POLL_MS = 2000;

/** Remembers the job being followed, so a reload (or coming back later) resumes showing it. */
export const UTR_JOB_STORAGE_KEY = 'gifsy.payout.utrApplyJob';

/** Shown under the progress bar. */
export const UTR_JOB_CLOSE_PAGE_NOTE =
  'You can leave this page — the apply keeps running on the server. To see the result later, open this page and select this payout file (results are shown for 24 hours).';

/** A finished apply of the selected payout file is shown for this long (server clock). */
export const UTR_JOB_RESULT_SHOWN_SECONDS = 24 * 60 * 60;
/** A QUEUED job older than this (server clock) → "the worker may not be running". */
export const UTR_JOB_NOT_STARTED_AFTER_SECONDS = 180;
/** A RUNNING job with no heartbeat for longer than this → "no progress — it will retry". */
export const UTR_JOB_STALLED_AFTER_SECONDS = 60;

/** The start's answer was lost and the server could not confirm a job for this click. */
export const UTR_START_UNCONFIRMED_MESSAGE =
  "Couldn't confirm whether the apply started — select the payout file again to check.";

/** The payout file's apply state could not be read when it was selected. */
export const UTR_LOOKUP_UNKNOWN_MESSAGE =
  "Couldn't check whether an apply of this payout file is running or just finished — select the payout file again to check before applying.";

/** Under the DONE summary (the payout-credited messages go through the outbox). */
export const UTR_MESSAGES_NEXT_MINUTE_NOTE = 'Payout messages are sent in the next minute or so.';

/** A per-click id for the start (a lost answer is looked up by it). */
export function newRequestId(): string {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
  } catch {
    /* fall through */
  }
  let s = '';
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** "QUEUED for 3+ min" / "no progress for 1+ min" notes — from the server-clock age, never the browser's clock. */
export function utrJobStallText(j: UtrApplyJob): string | null {
  // Handed back after an attempt (temporary error / busy lock): it retries by itself — never "worker may not be running".
  if (j.status === 'QUEUED' && j.attempts > 0) {
    return `Retrying automatically (attempt ${Math.min(j.attempts + 1, j.maxAttempts)} of ${j.maxAttempts}) — nothing has been applied yet.`;
  }
  if (j.status === 'QUEUED' && j.secondsSinceUpdate >= UTR_JOB_NOT_STARTED_AFTER_SECONDS) {
    return `The apply hasn't started yet — the background worker may not be running. Contact Gifsy tech (job id ${j.id}).`;
  }
  if (j.status === 'RUNNING' && j.secondsSinceUpdate > UTR_JOB_STALLED_AFTER_SECONDS) {
    const min = Math.max(1, Math.round(j.secondsSinceUpdate / 60));
    return `No progress for ${min} min — the worker may have restarted; it will retry automatically.`;
  }
  return null;
}

/** The announced stage (screen readers hear stage changes + completion only, never every count). */
export function utrJobStageAnnouncement(j: UtrApplyJob): string {
  if (j.status === 'DONE') return 'UTR apply finished.';
  if (j.status === 'FAILED') return 'UTR apply failed.';
  if (j.status === 'QUEUED' || j.stage === 'QUEUED') return 'UTR apply queued.';
  if (j.stage === 'CHECKING') return 'Checking the file.';
  if (j.stage === 'FINISHING') return 'Finishing up.';
  return 'Applying UTR results.';
}

/** The payout-credited messages of a finished job (outbox counts). */
export interface UtrJobNotifications {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
  resendable: number;
}

export function readUtrJobNotifications(v: unknown): UtrJobNotifications | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.total !== 'number') return null;
  return { total: num(o.total), sent: num(o.sent), failed: num(o.failed), skipped: num(o.skipped), pending: num(o.pending), resendable: num(o.resendable) };
}

/** Shown with a FAILED job (under the server's reason). */
export const UTR_JOB_REAPPLY_SAFE_NOTE =
  'Re-applying the same file is safe: rows already applied are skipped and no one is notified twice.';

const STATUSES = new Set(['QUEUED', 'RUNNING', 'DONE', 'FAILED']);
const STAGES = new Set(['QUEUED', 'CHECKING', 'APPLYING', 'FINISHING', 'DONE']);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** Tolerant read of a job DTO (null when the body is not a job). Never throws. */
export function readUtrJob(v: unknown): UtrApplyJob | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id || typeof o.status !== 'string' || !STATUSES.has(o.status)) return null;
  const stage = typeof o.stage === 'string' && STAGES.has(o.stage) ? (o.stage as UtrApplyStage) : 'QUEUED';
  return {
    id: o.id,
    downloadId: str(o.downloadId) ?? '',
    downloadCode: str(o.downloadCode) ?? '',
    requestId: str(o.requestId),
    status: o.status as UtrApplyJobStatus,
    stage,
    processed: num(o.processed),
    total: num(o.total),
    fileName: str(o.fileName),
    requestedBy: str(o.requestedBy) ?? '',
    createdAt: str(o.createdAt) ?? '',
    finishedAt: str(o.finishedAt),
    secondsSinceUpdate: num(o.secondsSinceUpdate),
    secondsSinceFinished: typeof o.secondsSinceFinished === 'number' && Number.isFinite(o.secondsSinceFinished) ? Math.max(0, o.secondsSinceFinished) : null,
    attempts: num(o.attempts),
    maxAttempts: num(o.maxAttempts) || 3,
    retrying: o.retrying === true || (o.status === 'QUEUED' && num(o.attempts) > 0),
    result: o.result && typeof o.result === 'object' ? (o.result as Record<string, unknown>) : null,
    error: str(o.error),
  };
}

export const isActiveJob = (j: UtrApplyJob | null | undefined): boolean => !!j && (j.status === 'QUEUED' || j.status === 'RUNNING');

/** The progress line ("Applying… 1,200 / 2,887"). */
export function utrJobProgressText(j: UtrApplyJob): string {
  const n = (x: number) => x.toLocaleString('en-IN');
  if (j.status === 'QUEUED' || j.stage === 'QUEUED') return 'Waiting for the apply to start… (this can take up to a minute)';
  if (j.stage === 'CHECKING') return 'Checking the file against the payouts…';
  if (j.stage === 'FINISHING') return `Finishing up (TDS, invoices, payout status)… ${n(j.total)} / ${n(j.total)}`;
  return `Applying… ${n(Math.min(j.processed, j.total))} / ${n(j.total)}`;
}

/** 0–100 for the bar (indeterminate stages show a small sliver). */
export function utrJobPercent(j: UtrApplyJob): number {
  if (j.status === 'DONE') return 100;
  if (j.stage === 'FINISHING') return 99;
  if (j.stage !== 'APPLYING' || j.total <= 0) return 2;
  return Math.max(2, Math.min(98, Math.round((j.processed / j.total) * 100)));
}

/** The remembered {downloadId, jobId} (null when none / unreadable / storage blocked). */
export function readStoredUtrJob(): { downloadId: string; jobId: string } | null {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(UTR_JOB_STORAGE_KEY) : null;
    if (!raw) return null;
    const o = JSON.parse(raw) as { downloadId?: unknown; jobId?: unknown };
    return typeof o.downloadId === 'string' && typeof o.jobId === 'string' && o.downloadId && o.jobId
      ? { downloadId: o.downloadId, jobId: o.jobId }
      : null;
  } catch {
    return null;
  }
}

export function storeUtrJob(v: { downloadId: string; jobId: string } | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (v) window.localStorage.setItem(UTR_JOB_STORAGE_KEY, JSON.stringify(v));
    else window.localStorage.removeItem(UTR_JOB_STORAGE_KEY);
  } catch {
    /* storage blocked — resume falls back to "select the payout file again" */
  }
}

/**
 * The API predates the background apply (route missing) → the page falls back to the synchronous apply. ONLY Nest's
 * unknown-route shape ("Cannot POST /v1/…") counts — any other 404 (e.g. "Payout download not found") is a real answer.
 */
export function isMissingRoute(status: number, json: unknown): boolean {
  if (status !== 404 || !json || typeof json !== 'object') return false;
  const o = json as { error?: unknown; message?: unknown };
  return /^Cannot POST \//.test(String(o.error ?? '')) || /^Cannot POST \//.test(String(o.message ?? ''));
}

/** A lookup that can fail: found / definitely none / could not tell. */
export type JobLookup =
  | { kind: 'found'; job: UtrApplyJob; /** latest only: the newest DONE in 24 h when the newest job is not DONE */ recentDone?: UtrApplyJob | null }
  | { kind: 'none' }
  | { kind: 'unknown' };
