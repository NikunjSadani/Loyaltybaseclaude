'use client';

/**
 * Gifsy Settings → "New-outlet cut-off" (per tenant; owner 2026-12-05). Drives the Same-store growth split on the admin
 * Overview: an outlet that started billing whose KYC was first approved ON OR AFTER this date counts as "Newly
 * onboarded"; the rest are "Restarted". Empty (the default) = no split — one "Started billing" figure.
 *
 * Saved through the per-tenant settings store (PUT /api/admin/settings { key: 'newOutletCutoffDate', value } — the
 * backend is GIFSY_ADMIN-only and refuses anything but a real YYYY-MM-DD date or empty). Editable only for a Gifsy
 * Admin; everyone else sees the value read-only. The editor starts from the server's latest value (forced refresh)
 * and shows the server's own refusal text on a failed save.
 */
import { useEffect, useState } from 'react';
import { CalendarDays, Save } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { getGifsySettings, refreshGifsySettings, saveGifsySettingsDetailed } from '@/lib/gifsy-settings';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date written YYYY-MM-DD (rejects 2026-02-30). */
export function isRealYmd(s: string): boolean {
  if (!YMD.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Today's IST date 'YYYY-MM-DD' (the backend refuses a cut-off after it). */
export function istTodayYmd(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const words = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

export function NewOutletCutoffCard({ isGifsyAdmin }: { isGifsyAdmin: boolean }) {
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState<string>('');
  const [draft, setDraft] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    let alive = true;
    // Start from the LATEST saved value (bypass the read cache) — never edit a stale copy.
    refreshGifsySettings({ force: true })
      .catch(() => undefined)
      .finally(() => {
        if (!alive) return;
        const v = getGifsySettings().newOutletCutoffDate ?? '';
        setSaved(v);
        setDraft(v);
        setLoaded(true);
      });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(false), 3000);
    return () => clearTimeout(t);
  }, [flash]);

  const trimmed = draft.trim();
  const today = istTodayYmd();
  const future = trimmed !== '' && isRealYmd(trimmed) && trimmed > today;
  const valid = trimmed === '' || (isRealYmd(trimmed) && !future);
  const dirty = trimmed !== saved;
  const canEdit = isGifsyAdmin && loaded && !saving;

  async function save() {
    setError(null);
    if (!valid) {
      setError(future
        ? `The cut-off can't be in the future (today is ${words(today)}). Pick today or an earlier date.`
        : 'Enter a real date (YYYY-MM-DD), or clear it for no cut-off.');
      return;
    }
    setSaving(true);
    const res = await saveGifsySettingsDetailed({ newOutletCutoffDate: trimmed });
    setSaving(false);
    if (!res.ok) {
      setError(`Could not save the cut-off — ${res.error ?? 'only a Gifsy Admin can change it.'} Nothing was changed.`);
      return;
    }
    setSaved(trimmed);
    setFlash(true);
  }

  return (
    <Card data-testid="new-outlet-cutoff-card">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <CalendarDays className="h-4 w-4 text-[var(--brand-primary)]" /> New-outlet cut-off (Same-store growth)
            </CardTitle>
            <CardDescription className="mt-1">
              On the Overview&apos;s Same-store growth, an outlet that started billing whose KYC was first approved on or
              after this date counts as <strong>Newly onboarded</strong>; older outlets billing again count as
              <strong> Restarted</strong>. Leave it empty to show one &ldquo;Started billing&rdquo; figure. This is a
              Gifsy-operated setting — only a Gifsy Admin can change it.
            </CardDescription>
          </div>
          {flash && (
            <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0" data-testid="new-outlet-cutoff-saved">
              ✓ Saved
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="new-outlet-cutoff-input" className="block text-xs font-medium text-gray-600 mb-1">
              New-outlet cut-off (KYC approved on or after)
            </label>
            <input
              id="new-outlet-cutoff-input"
              type="date"
              data-testid="new-outlet-cutoff-input"
              value={draft}
              max={today}
              onChange={(e) => { setDraft(e.target.value); setError(null); }}
              disabled={!canEdit}
              aria-invalid={!valid || undefined}
              aria-describedby="new-outlet-cutoff-current"
              className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-800 bg-white disabled:bg-gray-50 disabled:text-gray-500"
            />
          </div>
          {isGifsyAdmin && (
            <>
              <button
                type="button"
                data-testid="new-outlet-cutoff-clear"
                onClick={() => { setDraft(''); setError(null); }}
                disabled={!canEdit || draft === ''}
                className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Clear
              </button>
              <button
                type="button"
                data-testid="new-outlet-cutoff-save"
                onClick={save}
                disabled={!canEdit || !dirty}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--brand-primary)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" /> {saving ? 'Saving…' : 'Save'}
              </button>
            </>
          )}
        </div>
        <p id="new-outlet-cutoff-current" className="text-xs text-gray-500 mt-2" data-testid="new-outlet-cutoff-current">
          {!loaded
            ? 'Loading…'
            : saved
              ? `Current: ${words(saved)} — outlets whose KYC was first approved on or after this date are “Newly onboarded”.`
              : 'Current: not set — Same-store growth shows one “Started billing” figure (no split).'}
        </p>
        {!isGifsyAdmin && (
          <p className="text-xs text-gray-400 mt-1">The new-outlet cut-off is a Gifsy-operated setting — only a Gifsy Admin can change it.</p>
        )}
        {future && !error && (
          <p role="alert" className="text-xs text-red-600 mt-2" data-testid="new-outlet-cutoff-future">
            The cut-off can&apos;t be in the future (today is {words(today)}). Pick today or an earlier date.
          </p>
        )}
        {error && <p role="alert" className="text-xs text-red-600 mt-2" data-testid="new-outlet-cutoff-error">{error}</p>}
      </CardContent>
    </Card>
  );
}

export default NewOutletCutoffCard;
