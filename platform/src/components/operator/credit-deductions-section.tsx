'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle, Loader2, Lock } from 'lucide-react';
import { api } from '@/lib/api-client';
import { isIdentityChanged } from '@/lib/page-identity';

/**
 * Gifsy console → Clients → <client> → "Credits upload deductions" (owner decision 2026-12-21, tenant-scoped).
 * The per-client money switch `creditUploadNegativeDeductions`:
 *   ON  → negative points in a credits upload are deducted from the outlet's wallet (wallets may go below zero and are
 *         repaid from future earnings).
 *   OFF → negative rows are refused (the default).
 * GIFSY_ADMIN changes it; GIFSY_STAFF (tenancy:read + a grant) see it read-only (`canEdit` from the API — enforced there).
 * GET/PUT /api/gifsy/clients/:slug/credit-deductions ({ enabled: boolean }). Every change is audit-logged.
 * See platform/docs/plans/UPLOAD-NEGATIVE-DEDUCTIONS-DESIGN.md → "How to switch it on".
 */

export const CREDIT_DEDUCTIONS_LABEL = 'Deduct negative points from wallets (credits upload)';

interface DeductionsView {
  slug: string;
  enabled: boolean;
  canEdit?: boolean;
  lastChange: { byName: string; at: string; enabled: boolean } | null;
  pendingNegativeBatches?: number | null;
}

const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const isView = (d: unknown): d is DeductionsView => !!d && typeof (d as DeductionsView).enabled === 'boolean';

export function CreditDeductionsSection({ slug, clientName }: { slug: string; clientName?: string }) {
  const who = clientName?.trim() || slug;
  const base = `/api/gifsy/clients/${encodeURIComponent(slug)}/credit-deductions`;
  const [view, setView] = useState<DeductionsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmNext, setConfirmNext] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const switchRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  /** (Re)read the real state. On failure the old state is CLEARED (never shown as current) and a Retry is offered. */
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.get<DeductionsView>(base);
      if (res.success && isView(res.data)) { setView(res.data); return; }
      if (!res.success && isIdentityChanged(res)) return; // the shell's full-screen notice takes over
      setView(null);
      setLoadError(res.success ? 'Unexpected reply from the server.' : res.error || 'Could not read the current setting.');
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => { void load(); }, [load]);

  // Accessibility: focus moves INTO the confirmation (Cancel — the safe choice) when it opens, and back to the switch
  // when it closes (cancel, Escape, or after saving).
  useEffect(() => {
    if (confirmNext !== null) cancelRef.current?.focus();
    else if (restoreFocus.current && !saving) {
      // after a save, wait until the switch is enabled again (a disabled button can't take focus)
      restoreFocus.current = false;
      switchRef.current?.focus();
    }
  }, [confirmNext, saving]);

  const askConfirm = (next: boolean) => {
    setError(null);
    setDone(null);
    setConfirmNext(next);
  };
  const cancel = () => { restoreFocus.current = true; setConfirmNext(null); };

  const apply = async () => {
    if (confirmNext === null) return;
    const next = confirmNext;
    restoreFocus.current = true;
    setConfirmNext(null);
    setSaving(true);
    setError(null);
    setDone(null);
    try {
      const res = await api.put<DeductionsView>(base, { enabled: next });
      if (!res.success && isIdentityChanged(res)) return;
      if (res.success && isView(res.data)) {
        setView(res.data);
        setDone(
          res.data.enabled
            ? `Deductions are now ON for ${who}. Negative points in their next credits upload will be deducted from wallets.`
            : `Deductions are now OFF for ${who}. Negative rows in their credits uploads will be refused.`,
        );
        return;
      }
      // 409 = a credits confirm (or another save) holds the switch's lock: the server's message already says what to do
      // and that nothing was changed — shown as is.
      if (!res.success && res.status === 409) {
        setError(res.error || 'Another change to this setting or a credits confirm is in progress — try again in a minute. Nothing was changed.');
        await load();
        return;
      }
      // "Not changed" only when the server clearly refused (4xx). A 5xx, a lost reply or an odd reply may have saved.
      const refused = !res.success && typeof res.status === 'number' && res.status >= 400 && res.status < 500;
      const reason = res.success ? 'Unexpected reply from the server' : res.error || 'The change failed';
      setError(
        refused
          ? `${reason}. The setting was not changed.`
          : `${reason} — the change may or may not have been saved. Re-reading the current setting; please check it.`,
      );
      await load(); // always re-read the real state after a failure — a failed re-read clears the old state
    } finally {
      setSaving(false);
    }
  };

  const on = view?.enabled === true;
  const canEdit = view?.canEdit !== false; // older API builds (owner-only) sent no canEdit
  const pending = view?.pendingNegativeBatches;

  return (
    <div className="pt-2 space-y-3" data-testid="credit-deductions-section">
      {loadError && (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-red-400" data-testid="credit-deductions-load-error">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" /> Could not load the deductions setting — the current state is unknown: {loadError}
          <button type="button" onClick={() => void load()} className="underline ml-1">Retry</button>
        </p>
      )}
      {!view && !loadError && loading && (
        <p className="flex items-center gap-1.5 text-xs text-white/40"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…</p>
      )}

      {view && (
        <div className="rounded-xl border border-white/10 p-3 space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p id="credit-deductions-label" className="text-sm font-medium text-white">{CREDIT_DEDUCTIONS_LABEL}</p>
              <p id="credit-deductions-desc" className="text-xs text-white/50">
                When ON, negative points in a credits upload are deducted from the outlet&apos;s wallet — wallets may go
                below zero and are repaid from future earnings. When OFF, negative rows are refused.
              </p>
            </div>
            <button
              ref={switchRef}
              type="button"
              role="switch"
              aria-checked={on}
              aria-labelledby="credit-deductions-label"
              aria-describedby="credit-deductions-desc"
              aria-readonly={!canEdit || undefined}
              data-testid="credit-deductions-switch"
              disabled={!canEdit || saving || confirmNext !== null}
              onClick={() => askConfirm(!on)}
              className={`relative shrink-0 inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-amber-500' : 'bg-white/15'}`}
            >
              <span className={`inline-block h-5 w-5 rounded-full bg-white transition-transform ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
            </button>
          </div>
          <p className="text-xs" data-testid="credit-deductions-state">
            <span className={on ? 'text-amber-300 font-medium' : 'text-white/60 font-medium'}>
              {on ? 'ON — negative points are deducted' : 'OFF — negative rows are refused'}
            </span>
            {saving && <span className="ml-2 inline-flex items-center gap-1 text-white/40"><Loader2 className="w-3 h-3 animate-spin" /> Saving…</span>}
          </p>
          {!canEdit && (
            <p className="flex items-center gap-1.5 text-[11px] text-white/40" data-testid="credit-deductions-readonly">
              <Lock className="w-3 h-3" /> Read-only — only a Gifsy Admin can change this.
            </p>
          )}
          {view.lastChange && (
            <p className="text-[11px] text-white/30" data-testid="credit-deductions-last-change">
              Last switched {view.lastChange.enabled ? 'ON' : 'OFF'} by {view.lastChange.byName} on {fmtDate(view.lastChange.at)}
            </p>
          )}

          {confirmNext !== null && (
            <div
              role="alertdialog"
              aria-modal="false"
              aria-labelledby="credit-deductions-confirm-text"
              data-testid="credit-deductions-confirm"
              onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); cancel(); } }}
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-2"
            >
              <p id="credit-deductions-confirm-text" className="text-xs text-amber-200">
                {confirmNext ? (
                  <>
                    Turn deductions <strong>ON</strong> for <strong>{who}</strong>? From now on, negative points in{' '}
                    {who}&apos;s credits uploads will be <strong>deducted from outlet wallets</strong>. A wallet can go
                    below zero; it is repaid from the outlet&apos;s future earnings, and the outlet <strong>can&apos;t
                    redeem until its balance is back to zero or more</strong>. A deduction can be undone only until
                    new points arrive on that wallet — after that, undo is blocked.
                  </>
                ) : (
                  <>
                    Turn deductions <strong>OFF</strong> for <strong>{who}</strong>? From now on, any credits upload for{' '}
                    {who} that has a negative points row will be <strong>refused</strong>. Deductions already applied
                    stay as they are.
                    {typeof pending === 'number' && (
                      <span data-testid="credit-deductions-pending">
                        {' '}
                        {pending === 0
                          ? 'No waiting (unconfirmed) batch has negative rows.'
                          : <><strong>{pending} waiting {pending === 1 ? 'batch has' : 'batches have'} negative rows</strong> and will be refused at confirm.</>}
                      </span>
                    )}
                  </>
                )}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void apply()}
                  className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-xs font-medium text-amber-100 hover:bg-amber-500/30"
                >
                  {confirmNext ? `Yes, turn ON for ${who}` : `Yes, turn OFF for ${who}`}
                </button>
                <button ref={cancelRef} type="button" onClick={cancel} className="px-3 py-1.5 rounded-lg border border-white/10 text-xs text-white/70 hover:text-white">
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {error && <p role="alert" className="flex items-center gap-1.5 text-xs text-red-400" data-testid="credit-deductions-error"><AlertCircle className="w-3.5 h-3.5 shrink-0" /> {error}</p>}
      {done && <p role="status" className="flex items-center gap-1.5 text-xs text-green-400" data-testid="credit-deductions-done"><CheckCircle className="w-3.5 h-3.5 shrink-0" /> {done}</p>}
    </div>
  );
}
