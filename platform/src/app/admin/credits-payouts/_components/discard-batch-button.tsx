'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Trash2 } from 'lucide-react';
import { api } from '@/lib/api-client';
import { isIdentityChanged } from '@/lib/page-identity';

/**
 * "Discard batch" for a WAITING (unconfirmed) manual-upload credits batch (dual audit 2026-12-21).
 * Two steps: the button opens a confirmation (focus on the reason box; Escape / Cancel closes) that names the batch,
 * says it will never be credited, and asks for a short reason → POST /api/admin/credits/batches/:id/discard { reason }.
 * The API enforces everything (permission credits:upload, waiting + manual only, race with a confirm, audit).
 * Used on Payout Status (each waiting batch) and on the upload page when a saved batch can't be confirmed.
 */
export function DiscardBatchButton({
  batchId, batchCode, onDiscarded, compact = false,
}: {
  batchId: string;
  batchCode: string;
  onDiscarded: (batchCode: string) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { if (open) reasonRef.current?.focus(); }, [open]);

  const close = () => { setOpen(false); setError(null); buttonRef.current?.focus(); };

  const discard = async () => {
    const r = reason.trim();
    if (r.length < 3) { setError('Say briefly why this batch is being discarded (at least 3 characters).'); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ id: string; status: string }>(
        `/api/admin/credits/batches/${encodeURIComponent(batchId)}/discard`, { reason: r },
      );
      if (!res.success && isIdentityChanged(res)) return;
      if (res.success) {
        setOpen(false);
        setReason('');
        onDiscarded(batchCode);
        return;
      }
      setError(
        typeof res.status === 'number' && res.status >= 400 && res.status < 500
          ? `${res.error || 'The batch could not be discarded'}. Nothing was changed.`
          : `${res.error || 'No reply from the server'} — the batch may or may not have been discarded. Reload Payout Status to check.`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex flex-col gap-2" onClick={(e) => e.stopPropagation()} data-testid={`discard-batch-${batchId}`}>
      {!open && (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => { setOpen(true); setError(null); }}
          className={`inline-flex items-center gap-1 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 ${compact ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'} font-medium`}
          aria-label={`Discard batch ${batchCode}`}
        >
          <Trash2 className="w-3.5 h-3.5" /> Discard batch
        </button>
      )}
      {open && (
        <div
          role="alertdialog"
          aria-labelledby={`discard-text-${batchId}`}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
          className="rounded-lg border border-red-200 bg-red-50 p-3 space-y-2 text-left"
          data-testid="discard-batch-confirm"
        >
          <p id={`discard-text-${batchId}`} className="text-xs text-red-800">
            Discard batch <strong>{batchCode}</strong>? It is waiting and has not been credited. Once discarded it can
            never be confirmed — nothing in it will ever be credited or paid. Upload a corrected file afterwards if needed.
          </p>
          <label className="flex flex-col gap-1 text-xs text-red-900">
            Reason (required)
            <input
              ref={reasonRef}
              type="text"
              value={reason}
              maxLength={500}
              onChange={(e) => { setReason(e.target.value); setError(null); }}
              placeholder="e.g. Field settings changed — re-uploading"
              className="rounded-md border border-red-200 bg-white px-2 py-1 text-xs text-gray-900"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void discard()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 disabled:opacity-50"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Yes, discard {batchCode}
            </button>
            <button type="button" onClick={close} disabled={busy} className="px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-xs text-gray-700">
              Cancel
            </button>
          </div>
          {error && (
            <p role="alert" className="flex items-center gap-1 text-xs text-red-700" data-testid="discard-batch-error">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" /> {error}
            </p>
          )}
        </div>
      )}
    </span>
  );
}
