'use client';

/**
 * "Download again" for one row of the payout Download History (owner 2026-12-22).
 *
 * Generating a payout file claims its payouts, so generating again never gives the same file back. This control
 * fetches a COPY of the original bank file — GET /api/admin/credits/payout-downloads/:id/file — which changes
 * nothing (no claim, no status change, no new download; the API only records who took the copy).
 *
 * Before the copy is downloaded it shows what the copy contains and how many of its rows have since changed
 * (GET …/:id/copy-preview), so a settled file is never re-sent to the bank without checking.
 */

import { useState } from 'react';
import { Download, AlertTriangle, Info, X } from 'lucide-react';
import { formatInrPaise } from '@/lib/money-format';
import { downloadBlob } from '@/lib/download';
import { readJsonSafe, responseErrorMessage, networkErrorMessage, NOTHING_SAVED_NOTE } from '@/lib/safe-response';

type ChangedState = 'PAID' | 'FAILED' | 'CANCELLED' | 'REVERSED' | 'MOVED' | 'MIXED';

export interface PayoutCopyPreview {
  downloadId: string;
  downloadCode: string;
  source: 'EXACT' | 'REBUILT';
  fileName: string;
  rowCount: number;
  totalPaise: number;
  originalTotalPaise: number;
  incomplete: boolean;
  changed: { total: number; byState: Partial<Record<ChangedState, number>> };
  rebuildNotes: string[];
}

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
  const [preview, setPreview] = useState<PayoutCopyPreview | null>(null);
  const [done, setDone] = useState(false);

  const base = `/api/admin/credits/payout-downloads/${encodeURIComponent(downloadId)}`;

  async function openPanel() {
    setOpen(true);
    setLoading(true);
    setError('');
    setPreview(null);
    setDone(false);
    try {
      const res = await fetch(`${base}/copy-preview`);
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.success || !isPreview(json.data)) {
        setError(responseErrorMessage(res, json, NOTHING_SAVED_NOTE));
        return;
      }
      setPreview(json.data);
    } catch {
      setError(networkErrorMessage(NOTHING_SAVED_NOTE));
    } finally {
      setLoading(false);
    }
  }

  async function downloadCopy() {
    if (!preview) return;
    setDownloading(true);
    setError('');
    try {
      const res = await fetch(`${base}/file`);
      const type = res.headers?.get?.('Content-Type') ?? '';
      if (!res.ok || type.includes('application/json')) {
        setError(responseErrorMessage(res, await readJsonSafe(res), NOTHING_SAVED_NOTE));
        return;
      }
      downloadBlob(await res.blob(), preview.fileName);
      setDone(true);
    } catch {
      setError(networkErrorMessage(NOTHING_SAVED_NOTE));
    } finally {
      setDownloading(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => void openPanel()}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
        aria-label={`Download again ${downloadCode}`}
      >
        <Download className="w-3.5 h-3.5" />
        Download again
      </button>
    );
  }

  const warn = !!preview && (preview.changed.total > 0 || preview.incomplete);
  return (
    <div
      role="region"
      aria-label={`Copy of ${downloadCode}`}
      className={`w-full mt-2 rounded-lg border px-3 py-2.5 space-y-2 text-xs ${warn ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-700'}`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-semibold">Copy of the original file — {downloadCode}</p>
        <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="text-gray-400 hover:text-gray-600">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {loading && <p>Checking this file…</p>}
      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-red-700">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {error}
        </p>
      )}

      {preview && (
        <>
          <p>
            {preview.rowCount} row{preview.rowCount === 1 ? '' : 's'} · {formatInrPaise(preview.totalPaise)}. Downloading a copy changes
            nothing — no payout is claimed again and no status changes.
          </p>
          {warn ? (
            <p role="alert" className="flex items-start gap-1.5 font-medium">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
              <span>
                This is a copy of the original file
                {preview.changed.total > 0 ? ` — ${changedSummary(preview.changed)}` : ''}. Do not send it to the bank again without
                checking.
                {preview.incomplete &&
                  ` This copy is INCOMPLETE: it totals ${formatInrPaise(preview.totalPaise)} but the original file was ` +
                    `${formatInrPaise(preview.originalTotalPaise)} — some of its payouts are no longer linked to it (re-sent in a later file or reversed).`}
              </span>
            </p>
          ) : (
            <p>No row has changed since — every payout in it is still awaiting the bank result.</p>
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
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={downloading}
              onClick={() => void downloadCopy()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--brand-primary)] text-white font-medium disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              {downloading ? 'Preparing…' : 'Download copy'}
            </button>
            {done && <span role="status">Copy downloaded — {preview.fileName}</span>}
          </div>
        </>
      )}
    </div>
  );
}
