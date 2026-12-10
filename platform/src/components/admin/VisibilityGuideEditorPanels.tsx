'use client';

/**
 * Side panels of the Visibility GUIDE editor (VISIBILITY-GUIDE-DESIGN.md §5 / §7):
 *   - Unmapped states   — in-scope outlet states no row covers (+ outlet counts) → those outlets see "No guide yet".
 *   - Test an outlet    — GET /preview against the SAVED guide (by outlet code, or state + programme + month).
 *   - Change history    — GET /history (audit rows), loaded on demand.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, History, Loader2 } from 'lucide-react';
import { monthLabel, visibilityGuideApi, type GuidePreviewResult } from '@/lib/visibility-guide';
import type { GuideHistoryRow, GuideOutletValues, GuideValueCount } from '@/lib/visibility-guide-types';
import { GuideExpectation } from '@/components/visibility/GuideExpectation';
import { btnCls, ErrorLine, GuideCard, inputCls, primaryBtnCls } from './VisibilityGuideEditorShared';

export function UnmappedStatesPanel({
  unmapped, missing, basedOnDraft, loading,
}: {
  unmapped: GuideValueCount[] | null;
  /** In-scope outlets with no state / no sub-programme at all (they always see "No guide yet"). */
  missing: { state: number; subProgramme: number } | null;
  /** true = computed from unsaved changes (the server figure is for the saved version). */
  basedOnDraft: boolean;
  loading: boolean;
}) {
  const total = (unmapped ?? []).reduce((n, s) => n + s.outlets, 0);
  return (
    <GuideCard
      title="Unmapped states"
      testId="guide-unmapped"
      subtitle={basedOnDraft ? 'Includes your unsaved changes.' : 'In-scope outlet states that no row covers — those outlets see “No guide yet”.'}
    >
      {loading && unmapped === null ? (
        <p className="text-xs text-gray-500" aria-busy="true">Loading outlet states…</p>
      ) : unmapped === null ? (
        <p className="text-xs text-gray-500">Outlet states couldn’t be loaded (see above).</p>
      ) : unmapped.length === 0 ? (
        <p className="flex items-center gap-1.5 text-xs text-green-700"><CheckCircle2 className="w-4 h-4" aria-hidden /> Every in-scope outlet state is in a row.</p>
      ) : (
        <>
          <p role="status" className="text-xs text-amber-800">
            {unmapped.length} state{unmapped.length === 1 ? '' : 's'} · {total} outlet{total === 1 ? '' : 's'} will see “No guide yet”.
          </p>
          <ul className="text-xs text-gray-800 divide-y divide-gray-100">
            {unmapped.map((s) => (
              <li key={s.value} className="flex justify-between gap-3 py-1">
                <span className="min-w-0 break-words">{s.value}</span>
                <span className="text-gray-500 shrink-0">{s.outlets} outlet{s.outlets === 1 ? '' : 's'}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {missing && (missing.state > 0 || missing.subProgramme > 0) && (
        <ul role="status" data-testid="guide-missing-values" className="text-xs text-amber-800 space-y-0.5">
          {missing.state > 0 && (
            <li>{missing.state} in-scope outlet{missing.state === 1 ? ' has' : 's have'} no state — {missing.state === 1 ? 'it sees' : 'they see'} “No guide yet” until the state is filled in.</li>
          )}
          {missing.subProgramme > 0 && (
            <li>{missing.subProgramme} in-scope outlet{missing.subProgramme === 1 ? ' has' : 's have'} no sub-programme — {missing.subProgramme === 1 ? 'it sees' : 'they see'} “No guide yet” until it is filled in.</li>
          )}
        </ul>
      )}
    </GuideCard>
  );
}

export function GuidePreviewPanel({
  outletValues, currentMonth, dirty,
}: {
  outletValues: GuideOutletValues | null;
  currentMonth: string;
  dirty: boolean;
}) {
  const [mode, setMode] = useState<'outlet' | 'details'>('outlet');
  const [outletCode, setOutletCode] = useState('');
  const [state, setState] = useState('');
  const [programName, setProgramName] = useState('');
  const [subProgram, setSubProgram] = useState('');
  const [month, setMonth] = useState(currentMonth);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GuidePreviewResult | null>(null);
  const id = React.useId();

  async function test() {
    setError(null);
    setResult(null);
    if (mode === 'outlet' && !outletCode.trim()) {
      setError('Type an outlet code.');
      return;
    }
    if (mode === 'details' && !state) {
      setError('Pick a state.');
      return;
    }
    setBusy(true);
    try {
      const res = await visibilityGuideApi.preview(
        mode === 'outlet'
          ? { outletCode: outletCode.trim(), month }
          : { state, programName, subProgram, month },
      );
      if (!res.success) setError(res.error || "Couldn't test this outlet — try again.");
      else setResult(res.data);
    } finally {
      setBusy(false);
    }
  }

  return (
    <GuideCard
      title="Test an outlet"
      testId="guide-preview"
      subtitle={dirty ? 'Uses the SAVED guide — save your changes first to test them.' : 'See exactly what the rep and the reviewer will be shown.'}
    >
      <div role="radiogroup" aria-label="Test by" className="flex flex-wrap gap-3 text-xs text-gray-800">
        <label className="flex items-center gap-1.5">
          <input type="radio" name={`${id}-mode`} aria-label="Test by outlet code" checked={mode === 'outlet'} onChange={() => setMode('outlet')} /> By outlet code
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" name={`${id}-mode`} aria-label="Test by state and programme" checked={mode === 'details'} onChange={() => setMode('details')} /> By state and programme
        </label>
      </div>
      <form className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void test(); }}>
        {mode === 'outlet' ? (
          <div className="min-w-0">
            <label htmlFor={`${id}-code`} className="block text-[11px] font-medium text-gray-600">Outlet code</label>
            <input id={`${id}-code`} className={inputCls} value={outletCode} onChange={(e) => setOutletCode(e.target.value)} />
          </div>
        ) : (
          <>
            <div className="min-w-0">
              <label htmlFor={`${id}-state`} className="block text-[11px] font-medium text-gray-600">State</label>
              <select id={`${id}-state`} className={inputCls} value={state} disabled={!outletValues} onChange={(e) => setState(e.target.value)}>
                <option value="">{outletValues ? '— Pick —' : 'Loading outlet states…'}</option>
                {(outletValues?.states ?? []).map((s) => <option key={s.value} value={s.value}>{s.value}</option>)}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`${id}-prog`} className="block text-[11px] font-medium text-gray-600">Programme</label>
              <select id={`${id}-prog`} className={inputCls} value={programName} onChange={(e) => setProgramName(e.target.value)}>
                <option value="">— None —</option>
                {(outletValues?.programmes ?? []).map((s) => <option key={s.value} value={s.value}>{s.value}</option>)}
              </select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`${id}-sub`} className="block text-[11px] font-medium text-gray-600">Sub-programme</label>
              <select id={`${id}-sub`} className={inputCls} value={subProgram} onChange={(e) => setSubProgram(e.target.value)}>
                <option value="">— None —</option>
                {(outletValues?.subProgrammes ?? []).map((s) => <option key={s.value} value={s.value}>{s.value}</option>)}
              </select>
            </div>
          </>
        )}
        <div className="min-w-0">
          <label htmlFor={`${id}-month`} className="block text-[11px] font-medium text-gray-600">Month</label>
          <input id={`${id}-month`} type="month" className={inputCls} value={month} onChange={(e) => setMonth(e.target.value)} />
        </div>
        <div>
          <button type="submit" className={primaryBtnCls} disabled={busy}>
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />} {busy ? 'Testing…' : 'Test'}
          </button>
        </div>
      </form>
      {error && <ErrorLine message={error} testId="guide-preview-error" />}
      <div aria-live="polite" className="space-y-2">
        {result && (
          <>
            {(result.outlet.outletCode || result.outlet.name) && (
              <p className="text-xs text-gray-700" data-testid="guide-preview-outlet">
                {[result.outlet.outletCode, result.outlet.name].filter(Boolean).join(' · ')} — state{' '}
                {result.outlet.state ?? 'not set'}, programme {[result.outlet.programName, result.outlet.programCategory].filter(Boolean).join(' / ') || 'not set'}
              </p>
            )}
            {result.outlet.inScope === false && (
              <p role="status" className="text-xs text-amber-800">This outlet isn’t in visibility scope today, so reps won’t be asked to photograph it.</p>
            )}
            {!result.guideEnabled && (
              <p role="status" className="text-xs text-amber-800">The guide is switched off — reps and reviewers don’t see this yet.</p>
            )}
            {/* The SAME display the rep (per-photo lines on the capture form, D2a) and the reviewer (review dialog) see. */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3" data-testid="guide-preview-result">
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-gray-500 mb-1">The rep sees</p>
                {/* D2a: only the camera fields the rep's form shows for this outlet get a box; the rest → the notice. */}
                <GuideExpectation guide={result.resolution} variant="rep" photoFields={result.photoFields} />
              </div>
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-gray-500">The reviewer sees</p>
                <GuideExpectation guide={result.resolution} variant="reviewer" />
              </div>
            </div>
          </>
        )}
      </div>
    </GuideCard>
  );
}

const ENTITY_WORDS: Record<string, string> = {
  VISIBILITY_GUIDE: 'Guide on/off',
  VISIBILITY_GUIDE_VERSION: 'Version',
  VISIBILITY_GUIDE_CAMPAIGN: 'Campaign',
  VISIBILITY_GUIDE_IMAGE: 'Image',
};

function describe(row: GuideHistoryRow): string {
  const what = ENTITY_WORDS[row.entityType] ?? row.entityType;
  const stripped = row.action.startsWith(`${row.entityType}_`) ? row.action.slice(row.entityType.length + 1) : row.action;
  const action = stripped.replace(/_/g, ' ').toLowerCase();
  return `${what} — ${action || row.action.toLowerCase()}`;
}

export function GuideHistoryPanel({ refreshKey }: { refreshKey: number }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<GuideHistoryRow[]>([]);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * U-F9: bumped on every page-1 (re)load (open / refreshKey). A "Load more" reply that started before it belongs to
   * the OLD list and is dropped; rows are also de-duplicated by id (a new change shifts the server's paging).
   */
  const generation = useRef(0);

  const load = useCallback(async (p: number) => {
    if (p === 1) generation.current += 1;
    const gen = generation.current;
    setLoading(true);
    setError(null);
    try {
      const res = await visibilityGuideApi.getHistory(p);
      if (gen !== generation.current) return; // the list was reloaded meanwhile — this reply is stale
      if (!res.success) {
        setError(res.error || "Couldn't load the change history.");
        return;
      }
      setRows((prev) => {
        if (p === 1) return res.data.rows;
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...res.data.rows.filter((r) => !seen.has(r.id))];
      });
      setPage(p);
      setTotal(res.data.total);
    } finally {
      if (gen === generation.current) setLoading(false);
    }
  }, []);

  // (Re)load page 1 when opened, and when the guide changed since the last load.
  useEffect(() => {
    if (open) void load(1);
  }, [open, refreshKey, load]);

  return (
    <GuideCard
      title="Change history"
      testId="guide-history"
      subtitle="Every change to the guide, who made it and when."
      actions={
        <button type="button" className={btnCls} aria-expanded={open} onClick={() => setOpen((x) => !x)}>
          <History className="w-3.5 h-3.5" aria-hidden /> {open ? 'Hide' : 'Show'} history
        </button>
      }
    >
      {open && (
        <>
          {error && <ErrorLine message={error} onRetry={() => void load(page > 0 ? page : 1)} />}
          {loading && rows.length === 0 && <p className="text-xs text-gray-500" aria-busy="true">Loading history…</p>}
          {!loading && !error && rows.length === 0 && <p className="text-xs text-gray-500">No changes yet.</p>}
          {rows.length > 0 && (
            <ul className="divide-y divide-gray-100 text-xs">
              {rows.map((r) => (
                <li key={r.id} className="py-1.5 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span className="text-gray-500 shrink-0">{new Date(r.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</span>
                  <span className="text-gray-900">{describe(r)}{r.month ? ` · ${monthLabel(r.month)}` : ''}</span>
                  <span className="text-gray-600">
                    by {r.actorName ?? 'Unknown user'}
                    {r.role ? ` (${r.role.replace(/_/g, ' ').toLowerCase()})` : ''}
                    {r.gifsyAssumed ? ' · Gifsy acting for the client' : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {rows.length < total && (
            <button type="button" className={btnCls} disabled={loading} onClick={() => void load(page + 1)}>
              {loading ? 'Loading…' : `Load more (${total - rows.length} more)`}
            </button>
          )}
        </>
      )}
    </GuideCard>
  );
}
