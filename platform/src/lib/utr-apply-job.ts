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
  status: UtrApplyJobStatus;
  stage: UtrApplyStage;
  processed: number;
  total: number;
  fileName: string | null;
  requestedBy: string;
  createdAt: string;
  finishedAt: string | null;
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
  'You can leave this page — the apply keeps running on the server. Come back and select this payout file to see the result.';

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
    status: o.status as UtrApplyJobStatus,
    stage,
    processed: num(o.processed),
    total: num(o.total),
    fileName: str(o.fileName),
    requestedBy: str(o.requestedBy) ?? '',
    createdAt: str(o.createdAt) ?? '',
    finishedAt: str(o.finishedAt),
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

/** The API predates the background apply (route missing) → the page falls back to the synchronous apply. */
export function isMissingRoute(status: number, json: unknown): boolean {
  if (status !== 404) return false;
  const text = json && typeof json === 'object'
    ? String((json as { error?: unknown; message?: unknown }).error ?? '') + ' ' + String((json as { message?: unknown }).message ?? '')
    : '';
  return json == null || /Cannot (POST|GET)/i.test(text);
}
