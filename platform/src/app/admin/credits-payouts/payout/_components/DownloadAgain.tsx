'use client';

/**
 * "Download again" for one row of the payout Download History (owner 2026-12-22).
 *
 * Generating a payout file claims its payouts, so generating again never gives the same file back. This control
 * fetches a COPY of the original bank file — GET /api/admin/credits/payout-downloads/:id/file — which changes
 * nothing (no claim, no status change, no new download; the API only records who took the copy).
 *
 * Before the copy is downloaded it shows what the copy contains and how many of its rows have since changed
 * (GET …/:id/copy-preview), and the operator must tick a confirmation (the server enforces it):
 *  - rows changed (or an incomplete rebuilt copy) → the file is MARKED as a COPY not to upload; tick "I understand…"
 *    (`acknowledgeChanged=true`);
 *  - nothing changed → the file content is the original's, but the original was very likely already handed to the
 *    bank; tick "I've checked with finance that the original file was NOT uploaded" (`acknowledgeSent=true`);
 *  - REBUILT copy with nothing changed and a total matching the original exactly (owner 2027-01-01, Option B) → NOT
 *    marked, so the UTR upload accepts it; tick "I'll use this copy only to record bank results (UTRs)…"
 *    (`acknowledgeRecordOnly=true`). The double-payment warning and the rebuild notes stay visible.
 * The flag sent is always the server's `requiredAck` (the server enforces it).
 * If statuses change between the preview and the download, the copy is not saved: the new counts are shown and the
 * operator confirms again.
 */

import { useEffect, useRef, useState } from 'react';
import { Download, AlertTriangle, Info, X } from 'lucide-react';
import { formatInrPaise } from '@/lib/money-format';
import { downloadBlob } from '@/lib/download';
import { readJsonSafe, responseErrorMessage, networkErrorMessage } from '@/lib/safe-response';

type ChangedState = 'PAID' | 'FAILED' | 'CANCELLED' | 'REVERSED' | 'MOVED' | 'MIXED';
type CopyAck = 'acknowledgeChanged' | 'acknowledgeSent' | 'acknowledgeRecordOnly';

export const RECORD_ONLY_ACK =
  "I'll use this copy only to record bank results (UTRs). I will NOT send it to the bank — the original was already sent.";

export interface PayoutCopyPreview {
  downloadId: string;
  downloadCode: string;
  source: 'EXACT' | 'REBUILT';
  fileName: string;
  rowCount: number;
  totalPaise: number;
  originalTotalPaise: number;
  incomplete: boolean;
  blocked?: boolean;
  marked?: boolean;
  /** REBUILT, nothing changed, total matches → not marked; usable to upload UTRs (owner 2027-01-01). */
  rebuiltUnmarked?: boolean;
  requiredAck?: CopyAck;
  /** Server's plain-words statement of which case applies. */
  caseNote?: string;
  changed: { total: number; byState: Partial<Record<ChangedState, number>> };
  rebuildNotes: string[];
}

/** Appended to an error: reading / copying never changes anything, so nothing needs checking. */
const NO_COPY_NOTE = 'No copy was downloaded — please try again.';
const RECHECK_NOTE =
  'The payout statuses changed while the copy was being prepared, so it was not saved. Check the new counts below and confirm again.';

const STATE_WORDS: Record<ChangedState, string> = {
  PAID: 'marked PAID',
  FAILED: 'marked FAILED',
  CANCELLED: 'cancelled',
  REVERSED: 'reversed',
  MOVED: 're-sent in a later file',
  MIXED: 'partly settled (mixed results)',
};

function isPreview(v: unknown): v is PayoutCopyPreview {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return typeof p.downloadCode === 'string' && typeof p.rowCount === 'number' && !!p.changed && typeof p.changed === 'object';
}

/** Older API builds send no `marked` — derive it the same way the server does. */
function isMarked(p: PayoutCopyPreview): boolean {
  return p.marked ?? (p.changed.total > 0 || p.incomplete || p.source === 'REBUILT');
}

/** The acknowledgement the server requires — its own `requiredAck`, else derived the way older builds did. */
function requiredAckOf(p: PayoutCopyPreview): CopyAck {
  return p.requiredAck ?? (isMarked(p) ? 'acknowledgeChanged' : 'acknowledgeSent');
}

/** Did the copy's state move between two previews (what it needs confirming, or its counts / total)? */
function stateDiffers(a: PayoutCopyPreview, b: PayoutCopyPreview): boolean {
  return (
    requiredAckOf(a) !== requiredAckOf(b) ||
    isMarked(a) !== isMarked(b) ||
    a.changed.total !== b.changed.total ||
    a.totalPaise !== b.totalPaise ||
    a.rowCount !== b.rowCount
  );
}

/** Shown after a record-only copy is saved — what to do with it next. */
export const RECORD_ONLY_NEXT_STEP =
  "Fill in UTR / Success/Failure and upload it on this download's UTR upload. Do NOT send it to the bank.";

/** "3 rows have since been marked PAID (2) / marked FAILED (1)". */
export function changedSummary(changed: PayoutCopyPreview['changed']): string {
  const parts = (Object.keys(STATE_WORDS) as ChangedState[])
    .filter((s) => (changed.byState[s] ?? 0) > 0)
    .map((s) => `${STATE_WORDS[s]} (${changed.byState[s]})`);
  const n = changed.total;
  return `${n} row${n === 1 ? ' has' : 's have'} since been ${parts.join(' / ')}`;
}

export default function DownloadAgain({ downloadId, downloadCode }: { downloadId: string; downloadCode: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [recheck, setRecheck] = useState(false);
  const [preview, setPreview] = useState<PayoutCopyPreview | null>(null);
  const [ack, setAck] = useState(false);
  const [done, setDone] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLParagraphElement>(null);

  const base = `/api/admin/credits/payout-downloads/${encodeURIComponent(downloadId)}`;

  // Focus: the panel heading on open (screen readers land on it), the trigger again on close.
  useEffect(() => { if (open) headingRef.current?.focus(); }, [open]);

  function close() {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }

  /** A fresh preview replaces the old one; any earlier confirmation no longer applies. */
  function showPreview(p: PayoutCopyPreview) {
    setPreview(p);
    setAck(false);
  }

  async function loadPreview(): Promise<PayoutCopyPreview | null> {
    try {
      const res = await fetch(`${base}/copy-preview`);
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.success || !isPreview(json.data)) {
        setError(responseErrorMessage(res, json, NO_COPY_NOTE));
        return null;
      }
      showPreview(json.data);
      return json.data;
    } catch {
      setError(networkErrorMessage(NO_COPY_NOTE));
      return null;
    }
  }

  async function openPanel() {
    setOpen(true);
    setLoading(true);
    setError('');
    setRecheck(false);
    setPreview(null);
    setAck(false);
    setDone(false);
    await loadPreview();
    setLoading(false);
  }

  async function downloadCopy() {
    if (!preview || !ack) return;
    setDownloading(true);
    setError('');
    setRecheck(false);
    setDone(false);
    const flag = requiredAckOf(preview);
    try {
      const res = await fetch(`${base}/file?${flag}=true`);
      const type = res.headers?.get?.('Content-Type') ?? '';
      if (!res.ok || type.includes('application/json')) {
        const json = await readJsonSafe(res);
        // 409 with the fresh preview. If the state changed since the preview the operator confirmed → show the fresh
        // counts + RECHECK_NOTE, confirm again. If the state is the SAME, the confirmation itself was refused (e.g.
        // ACK_MISMATCH from a stale tab) → show the server's own message instead, never "the statuses changed".
        const fresh = (json as { details?: { preview?: unknown } } | null)?.details?.preview;
        if (res.status === 409 && isPreview(fresh)) {
          const changed = stateDiffers(preview, fresh);
          showPreview(fresh);
          if (changed) setRecheck(true);
          else setError(responseErrorMessage(res, json, NO_COPY_NOTE));
          return;
        }
        setError(responseErrorMessage(res, json, NO_COPY_NOTE));
        return;
      }
      // The counts the copy was built with must match what the operator confirmed — else do not save it.
      const header = res.headers?.get?.('X-Copy-Changed-Rows');
      if (header != null && header !== '' && Number(header) !== preview.changed.total) {
        await loadPreview();
        setRecheck(true);
        return;
      }
      downloadBlob(await res.blob(), preview.fileName);
      setDone(true);
    } catch {
      setError(networkErrorMessage(NO_COPY_NOTE));
    } finally {
      setDownloading(false);
    }
  }

  const marked = !!preview && isMarked(preview);
  const recordOnly = !!preview && !marked && requiredAckOf(preview) === 'acknowledgeRecordOnly';
  const blocked = !!preview && !!preview.blocked;
  const canDownload = !!preview && preview.rowCount > 0 && !blocked;

  return (
    <div className="w-full flex flex-col items-end">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? close() : void openPanel())}
        aria-expanded={open}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
        aria-label={`Download again ${downloadCode}`}
      >
        <Download className="w-3.5 h-3.5" />
        Download again
      </button>

      {open && (
        <div
          role="region"
          aria-label={`Copy of ${downloadCode}`}
          className="w-full mt-2 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 px-3 py-2.5 space-y-2 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <p ref={headingRef} tabIndex={-1} className="font-semibold focus:outline-none">
              Copy of the original file — {downloadCode}
            </p>
            <button type="button" onClick={close} aria-label={`Close copy of ${downloadCode}`} className="text-gray-500 hover:text-gray-700">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {loading && <p>Checking this file…</p>}
          {error && (
            <p role="alert" className="flex items-start gap-1.5 text-red-700">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {error}
            </p>
          )}
          {recheck && (
            <p role="alert" className="flex items-start gap-1.5 text-red-700 font-medium">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {RECHECK_NOTE}
            </p>
          )}

          {preview && (
            <>
              <p>
                {preview.rowCount} row{preview.rowCount === 1 ? '' : 's'} · {formatInrPaise(preview.totalPaise)}. Downloading a copy changes
                nothing — no payout is claimed again and no status changes.
              </p>

              {blocked ? (
                <p role="alert" className="flex items-start gap-1.5 font-medium text-red-700">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  <span>
                    This copy cannot be downloaded: rebuilt from the records it totals {formatInrPaise(preview.totalPaise)}, which is
                    HIGHER than the original file ({formatInrPaise(preview.originalTotalPaise)}) — its rows are not the original ones.
                    Contact Gifsy tech for the original file.
                  </span>
                </p>
              ) : marked ? (
                <p role="alert" className="flex items-start gap-1.5 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
                  <span>
                    This is a copy of the original file
                    {preview.changed.total > 0 ? ` — ${changedSummary(preview.changed)}` : ''}
                    {preview.source === 'REBUILT'
                      ? ' — rebuilt from saved records (this download is older than exact-copy saving), so it is not the identical original file'
                      : ''}
                    . Do not send it to the bank again
                    without checking. The file will be marked as a COPY with a &ldquo;Status now&rdquo; column, and it cannot be used to
                    upload UTR results.
                    {preview.incomplete &&
                      ` This copy is INCOMPLETE: it totals ${formatInrPaise(preview.totalPaise)} but the original file was ` +
                        `${formatInrPaise(preview.originalTotalPaise)} — some of its payouts are no longer linked to it (re-sent in a later file or reversed).`}
                  </span>
                </p>
              ) : (
                <p role="alert" className="flex items-start gap-1.5 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
                  <span>
                    No row has changed since — every payout in it is still awaiting the bank result. That usually means the original
                    file was already handed to the bank. Sending this copy as well could pay these outlets twice.
                  </span>
                </p>
              )}

              {/* Which case applies, in the server's words (no silent pass-through) — every rebuilt copy says why it is / is not marked. */}
              {!blocked && preview.source === 'REBUILT' && (recordOnly || preview.caseNote) && (
                <p className="flex items-start gap-1.5 font-medium">
                  <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-gray-500" />
                  <span>
                    {preview.caseNote ??
                      'Rebuilt copy — every row still awaiting the bank result and totals match, so it can be used to upload UTRs.'}
                  </span>
                </p>
              )}

              {preview.source === 'REBUILT' && preview.rebuildNotes.length > 0 && (
                <ul className="space-y-0.5">
                  {preview.rebuildNotes.map((n) => (
                    <li key={n} className="flex items-start gap-1.5">
                      <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-gray-500" /> {n}
                    </li>
                  ))}
                </ul>
              )}

              {canDownload && (
                <>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5" />
                    <span>
                      {marked
                        ? preview.changed.total > 0 || preview.incomplete
                          ? 'I understand some rows were already paid or changed — this copy must NOT be uploaded to the bank as-is.'
                          : 'I understand this is a rebuilt copy, not the original file — it must NOT be uploaded to the bank as-is.'
                        : recordOnly
                          ? RECORD_ONLY_ACK
                          : "I've checked with finance that the original file was NOT uploaded to the bank."}
                    </span>
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={downloading || !ack}
                      onClick={() => void downloadCopy()}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--brand-primary)] text-white font-medium disabled:opacity-50"
                    >
                      <Download className="w-3.5 h-3.5" />
                      {downloading ? 'Preparing…' : 'Download copy'}
                    </button>
                    {done && <span role="status">Copy downloaded — {preview.fileName}</span>}
                  </div>
                  {done && recordOnly && (
                    <p role="note" className="flex items-start gap-1.5 font-medium">
                      <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-gray-500" /> Next: {RECORD_ONLY_NEXT_STEP}
                    </p>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
