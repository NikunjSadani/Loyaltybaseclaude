'use client';

/**
 * A campaign's outlets: the member list (search, show removed, paged), remove selected (the server says, per outlet,
 * which of the 3 things happened — each shown), and Add outlets: by Excel ("Outlet code" column) or by filter →
 * PREVIEW (every row with its status + reason, counts, refused rows downloadable) → confirm (re-checked under the
 * server lock; anything refused at confirm is listed too).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileSpreadsheet, Filter, Loader2, Plus, Search, Trash2, X } from 'lucide-react';
import { isIdentityChanged } from '@/lib/page-identity';
import { useScopeOptions, typeOptions, valueOptions } from '@/lib/kpi-scope';
import { ScopeMultiSelect } from '@/components/admin/scope-multi-select';
import { formatCampaignCount as fmt, formatCampaignMonthRange as monthRangeLabel } from '@/lib/visibility-campaigns-shared';
import {
  visibilityCampaignsApi, OUTLET_PREVIEW_ADDABLE, REMOVE_MATCHING_MAX,
  type CampaignDto, type CampaignOutletRow, type CampaignRemoveOutcome, type CampaignWriteFailure,
  type OutletConfirmResponse, type OutletFilter, type OutletPreviewResponse, type OutletPreviewRow,
  type OutletPreviewStatus, type OutletRemoveResponse, type Pagination,
} from '@/lib/visibility-campaigns';
import { ErrorBlock, LoadingBlock, RefusalNote, outletsText } from './campaign-ui';

const PAGE_SIZE = 50;

const OUTCOME_HEADING: Record<CampaignRemoveOutcome, string> = {
  ENDS_AFTER_THIS_MONTH: 'Stay this month, leave from next month (a photo was already taken this month)',
  ENDED_LAST_MONTH: 'Left from this month (earlier photos stay in the campaign)',
  REMOVED: 'Removed (never captured)',
};
const OUTCOME_ORDER: CampaignRemoveOutcome[] = ['ENDS_AFTER_THIS_MONTH', 'ENDED_LAST_MONTH', 'REMOVED'];

const PREVIEW_ORDER: OutletPreviewStatus[] = [
  'WILL_ADD', 'NOT_CAPTURABLE_WARN', 'CLASH', 'ALREADY_IN', 'UNKNOWN_CODE', 'NOT_APPLICABLE', 'DUPLICATE_IN_FILE',
];
const PREVIEW_COUNT_LABEL: Record<OutletPreviewStatus, string> = {
  WILL_ADD: 'Will add',
  NOT_CAPTURABLE_WARN: 'Will add with a warning',
  CLASH: 'In another campaign',
  ALREADY_IN: 'Already in',
  UNKNOWN_CODE: 'Unknown code',
  NOT_APPLICABLE: 'Cannot be added',
  DUPLICATE_IN_FILE: 'Duplicate row',
};

function splitList(s: string): string[] {
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

/** The server's "this filter matches nothing" refusal (400) — not an error, an empty result. */
export function isFilterNoMatch(r: { status?: number; error?: string }): boolean {
  // Server: CAMPAIGN_FILTER_NO_MATCH_MESSAGE ("No active outlets of this client match this filter…"; the older wording
  // "No outlets in visibility scope match…" is still recognised).
  return r.status === 400 && /no (active )?outlets (of this client|in visibility scope) match/i.test(r.error ?? '');
}

export function CampaignOutlets({ campaign, onCampaignChange }: { campaign: CampaignDto; onCampaignChange: (c: CampaignDto) => void }) {
  const readOnly = campaign.status === 'ENDED' || campaign.status === 'ARCHIVED';

  // ── Member list ───────────────────────────────────────────────────────────────
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [includeRemoved, setIncludeRemoved] = useState(false);
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<CampaignOutletRow[] | null>(null);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // "Select all N matching outlets" (Gmail-style): Remove then acts on every removable outlet matching the search,
  // server-side, instead of the ticked rows.
  const [allMatching, setAllMatching] = useState(false);
  const [removableTotal, setRemovableTotal] = useState<number | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    const res = await visibilityCampaignsApi.listOutlets(campaign.id, { q: q || undefined, includeRemoved, page, limit: PAGE_SIZE });
    if (my !== seq.current) return;
    if (res.success) {
      const p = res.data?.pagination ?? null;
      const lastPage = Math.max(1, p?.pages ?? 1);
      // The list shrank under this page (a remove / another admin) → go to the last page that exists; the page change
      // re-runs this load. The stale rows stay greyed (loading) meanwhile instead of flashing "no outlets".
      if (page > lastPage) { setPage(lastPage); return; }
      setLoading(false);
      setRows(res.data?.outlets ?? []);
      setPagination(p);
      setRemovableTotal(typeof res.data?.removableTotal === 'number' ? res.data.removableTotal : null);
    } else {
      setLoading(false);
      if (!isIdentityChanged(res)) setError(res.error || "Couldn't load this campaign's outlets.");
    }
  }, [campaign.id, q, includeRemoved, page]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setSelected(new Set()); setAllMatching(false); }, [campaign.id, q, includeRemoved, page]);

  const activeRows = useMemo(() => (rows ?? []).filter((r) => !r.removedAt), [rows]);
  const allSelected = activeRows.length > 0 && activeRows.every((r) => selected.has(r.outletId));
  const toggle = (id: string) => {
    setAllMatching(false);
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  };
  // Offer "all N matching" only when the whole page is ticked and more outlets than this page match.
  const canSelectAllMatching = !readOnly && allSelected && removableTotal != null && removableTotal > selected.size;
  const tooManyToRemove = removableTotal != null && removableTotal > REMOVE_MATCHING_MAX;
  const removeCount = allMatching && removableTotal != null ? removableTotal : selected.size;

  // ── Remove ────────────────────────────────────────────────────────────────────
  const [removing, setRemoving] = useState(false);
  const [removeRefusal, setRemoveRefusal] = useState<CampaignWriteFailure | null>(null);
  const [removeResult, setRemoveResult] = useState<OutletRemoveResponse | null>(null);

  const removeSelected = async () => {
    if (removing || removeCount === 0) return;
    const matching = allMatching && removableTotal != null;
    const what = outletsText(removeCount);
    const question = matching
      ? `Remove all ${what}${q ? ` matching "${q}"` : ''} from "${campaign.name}"? This is every outlet in the list${q ? ' for this search' : ''}, not only this page. An outlet already photographed this month stays until the end of this month.`
      : `Remove ${what} from "${campaign.name}"? An outlet already photographed this month stays until the end of this month.`;
    if (!window.confirm(question)) return;
    setRemoving(true);
    setRemoveRefusal(null);
    setRemoveResult(null);
    const r = await visibilityCampaignsApi.removeOutlets(
      campaign.id,
      matching ? { matching: { q: q || undefined }, expectedTotal: removableTotal! } : [...selected],
    );
    setRemoving(false);
    if (r.success) {
      setRemoveResult(r.data);
      setSelected(new Set());
      setAllMatching(false);
      onCampaignChange(r.data.campaign);
      void load();
    } else if (!isIdentityChanged(r)) {
      setRemoveRefusal(r);
      // 409 = the list changed since it was counted (nothing was removed) → show the new list to check.
      if (r.status === 409) { setSelected(new Set()); setAllMatching(false); void load(); }
    }
  };

  // ── Add outlets (preview → confirm) ─────────────────────────────────────────────
  const [addOpen, setAddOpen] = useState(false);
  const [mode, setMode] = useState<'file' | 'filter'>('file');
  const [file, setFile] = useState<File | null>(null);
  const [states, setStates] = useState('');
  const [zones, setZones] = useState('');
  const [outletTypes, setOutletTypes] = useState<string[]>([]);
  const [programs, setPrograms] = useState<string[]>([]);
  const [subPrograms, setSubPrograms] = useState<string[]>([]);
  const scopeOpts = useScopeOptions(addOpen && mode === 'filter');
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<OutletPreviewResponse | null>(null);
  const [previewRefusal, setPreviewRefusal] = useState<CampaignWriteFailure | null>(null);
  const [showAllRows, setShowAllRows] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmRefusal, setConfirmRefusal] = useState<CampaignWriteFailure | null>(null);
  const [confirmResult, setConfirmResult] = useState<OutletConfirmResponse | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // A filter that matches no outlet in visibility scope: a plain empty state, the filters kept for editing (U10).
  const [filterNoMatch, setFilterNoMatch] = useState(false);
  const resetPreview = () => { setPreview(null); setPreviewRefusal(null); setConfirmRefusal(null); setShowAllRows(false); setFilterNoMatch(false); };

  const runPreview = async () => {
    if (previewing) return;
    resetPreview();
    setConfirmResult(null);
    if (mode === 'file' && !file) { setPreviewRefusal({ success: false, error: 'Choose an Excel (.xlsx) file with a column named "Outlet code".' }); return; }
    setPreviewing(true);
    const filter: OutletFilter = {
      states: splitList(states), zones: splitList(zones), outletTypes, programs, subPrograms,
    };
    const r = mode === 'file'
      ? await visibilityCampaignsApi.previewOutletsFile(campaign.id, file!)
      : await visibilityCampaignsApi.previewOutletsFilter(campaign.id, filter);
    setPreviewing(false);
    if (r.success) setPreview(r.data);
    else if (mode === 'filter' && isFilterNoMatch(r)) setFilterNoMatch(true);
    else if (!isIdentityChanged(r)) setPreviewRefusal(r);
  };

  const addableCount = preview ? preview.rows.filter((x) => OUTLET_PREVIEW_ADDABLE.has(x.status)).length : 0;

  const confirm = async () => {
    if (!preview || confirming || addableCount === 0) return;
    setConfirming(true);
    setConfirmRefusal(null);
    const r = await visibilityCampaignsApi.confirmOutlets(campaign.id, preview.previewId);
    setConfirming(false);
    if (r.success) {
      setConfirmResult(r.data);
      setPreview(null);
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
      onCampaignChange(r.data.campaign);
      void load();
    } else if (!isIdentityChanged(r)) {
      setConfirmRefusal(r);
    }
  };

  const download = async (url: string) => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    const r = await visibilityCampaignsApi.downloadRefused(url);
    setDownloading(false);
    if (!r.success) setDownloadError(r.error);
  };

  const shownPreviewRows: OutletPreviewRow[] = preview
    ? (showAllRows ? preview.rows : preview.rows.filter((x) => x.status !== 'WILL_ADD')).slice(0, 500)
    : [];

  return (
    <div className="space-y-4" data-testid="campaign-outlets">
      {readOnly && (
        <p role="status" className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
          {campaign.status === 'ENDED'
            ? 'This campaign has ended — its outlets can no longer be changed.'
            : 'This campaign is archived — un-archive it first to change its outlets.'}
        </p>
      )}

      {/* Remove outcome (the three outcomes, each listed) */}
      {removeResult && (
        <div role="status" data-testid="remove-outcomes" className="bg-green-50 border border-green-200 rounded-xl p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs font-semibold text-green-800">
              Done: {fmt(removeResult.removed)} removed · {fmt(removeResult.endedAtPreviousMonth)} left from this month ·{' '}
              {fmt(removeResult.endsAfterThisMonth)} stay this month and leave from next month.
            </p>
            <button type="button" onClick={() => setRemoveResult(null)} aria-label="Dismiss" className="text-green-700"><X className="w-3.5 h-3.5" aria-hidden /></button>
          </div>
          {OUTCOME_ORDER.map((o) => {
            const list = removeResult.outcomes.filter((x) => x.outcome === o);
            if (list.length === 0) return null;
            return (
              <div key={o} data-testid={`remove-outcome-${o}`}>
                <p className="text-[11px] font-medium text-gray-800">{OUTCOME_HEADING[o]} — {fmt(list.length)}</p>
                <ul className="pl-4 list-disc">
                  {list.slice(0, 50).map((x) => (
                    <li key={x.outletId} className="text-[11px] text-gray-700"><span className="font-mono">{x.outletCode}</span> — {x.message}</li>
                  ))}
                </ul>
                {list.length > 50 && <p className="text-[11px] text-gray-500 pl-4">…and {fmt(list.length - 50)} more.</p>}
              </div>
            );
          })}
        </div>
      )}
      {removeRefusal && <RefusalNote error={removeRefusal.error} testId="remove-refusal" />}

      {/* Confirm outcome */}
      {confirmResult && (
        <div role="status" data-testid="confirm-result" className="bg-green-50 border border-green-200 rounded-xl p-3 space-y-1.5">
          <p className="text-xs font-semibold text-green-800">
            Added {outletsText(confirmResult.added)}.
          </p>
          {confirmResult.refused.length > 0 && (
            <>
              <p className="text-xs text-red-700">
                {confirmResult.refused.length === 1 ? '1 outlet was' : `${fmt(confirmResult.refused.length)} outlets were`} not added:
              </p>
              <ul className="pl-4 list-disc">
                {confirmResult.refused.slice(0, 50).map((x, i) => (
                  <li key={`${x.outletCode}-${i}`} className="text-[11px] text-red-700">
                    <span className="font-mono">{x.outletCode}</span> — {x.message ?? x.statusLabel}
                  </li>
                ))}
              </ul>
              {confirmResult.refused.length > 50 && (
                <p className="text-[11px] text-red-700 pl-4">…and {fmt(confirmResult.refused.length - 50)} more.</p>
              )}
              {confirmResult.refusedDownloadUrl && (
                <button type="button" onClick={() => void download(confirmResult.refusedDownloadUrl!)} disabled={downloading}
                  className="flex items-center gap-1 text-[11px] text-[var(--brand-primary)] hover:underline disabled:opacity-50">
                  <Download className="w-3 h-3" aria-hidden /> Download the refused rows (.xlsx)
                </button>
              )}
            </>
          )}
        </div>
      )}

      {/* Add outlets */}
      {!readOnly && (
        addOpen ? (
          <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3" data-testid="add-outlets">
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-gray-800">Add outlets</p>
              <button type="button" onClick={() => { setAddOpen(false); resetPreview(); }} disabled={previewing || confirming}
                className="text-xs text-gray-500 hover:text-gray-700">Close</button>
            </div>
            <div className="flex gap-1" role="group" aria-label="How to add outlets">
              {([['file', 'From an Excel file', FileSpreadsheet], ['filter', 'By filter', Filter]] as const).map(([m, label, Icon]) => (
                <button key={m} type="button" aria-pressed={mode === m} disabled={previewing || confirming}
                  onClick={() => { setMode(m); resetPreview(); }}
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border ${mode === m ? 'border-[var(--brand-primary)] text-[var(--brand-primary)] bg-green-50' : 'border-gray-200 text-gray-600'}`}>
                  <Icon className="w-3.5 h-3.5" aria-hidden /> {label}
                </button>
              ))}
            </div>

            {mode === 'file' ? (
              <div className="space-y-1">
                <label htmlFor="vc-outlet-file" className="block text-xs text-gray-700">Excel file (.xlsx) with a column named &quot;Outlet code&quot;</label>
                <input id="vc-outlet-file" ref={fileRef} type="file"
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  onChange={(e) => { setFile(e.target.files?.[0] ?? null); resetPreview(); }}
                  className="text-xs" />
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="text-xs text-gray-700">
                  <span className="block mb-1">States (comma separated, optional)</span>
                  <input type="text" value={states} onChange={(e) => { setStates(e.target.value); resetPreview(); }}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm" />
                </label>
                <label className="text-xs text-gray-700">
                  <span className="block mb-1">Zones (comma separated, optional)</span>
                  <input type="text" value={zones} onChange={(e) => { setZones(e.target.value); resetPreview(); }}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm" />
                </label>
                <ScopeMultiSelect label="Outlet types (optional)" values={outletTypes}
                  options={typeOptions(scopeOpts.data?.outletTypes ?? [])}
                  emptyText={scopeOpts.loading ? 'Loading…' : scopeOpts.error ? 'List unavailable.' : 'No outlet types.'}
                  onChange={(v) => { setOutletTypes(v); resetPreview(); }} />
                <ScopeMultiSelect label="Programmes (optional)" values={programs}
                  options={valueOptions(scopeOpts.data?.programs ?? [])}
                  emptyText={scopeOpts.loading ? 'Loading…' : scopeOpts.error ? 'List unavailable.' : 'No programmes.'}
                  onChange={(v) => { setPrograms(v); resetPreview(); }} />
                <ScopeMultiSelect label="Sub-programmes (optional)" values={subPrograms}
                  options={valueOptions(scopeOpts.data?.subPrograms ?? [])}
                  emptyText={scopeOpts.loading ? 'Loading…' : scopeOpts.error ? 'List unavailable.' : 'No sub-programmes.'}
                  onChange={(v) => { setSubPrograms(v); resetPreview(); }} />
                {scopeOpts.error && (
                  <p role="alert" className="text-[11px] text-red-600 sm:col-span-2">
                    Couldn&apos;t load the filter lists: {scopeOpts.error}{' '}
                    <button type="button" onClick={scopeOpts.retry} className="underline">Retry</button>
                  </p>
                )}
                <p className="text-[11px] text-gray-500 sm:col-span-2">Leave a box empty to not narrow on it. Any active outlet of this client can be added — a campaign adds outlets to visibility for its months.</p>
              </div>
            )}

            <div className="flex justify-end">
              <button type="button" onClick={() => void runPreview()} disabled={previewing || confirming}
                className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium border border-[var(--brand-primary)] text-[var(--brand-primary)] rounded-lg disabled:opacity-50">
                {previewing && <Loader2 className="w-4 h-4 animate-spin" aria-hidden />}
                {previewing ? 'Checking…' : 'Preview'}
              </button>
            </div>

            {previewRefusal && <RefusalNote error={previewRefusal.error} testId="preview-refusal" />}
            {filterNoMatch && (
              <div role="status" data-testid="preview-no-match"
                className="bg-gray-50 border border-dashed border-gray-300 rounded-lg px-3 py-4 text-center">
                <p className="text-sm font-medium text-gray-700">No outlets match these filters</p>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  No active outlet of this client has all of these. Change or clear a filter above and preview again — nothing was added.
                </p>
              </div>
            )}

            {preview && (
              <div className="space-y-2" data-testid="outlet-preview">
                <p className="text-xs text-gray-700">
                  Outlets will be in the campaign for <strong>{monthRangeLabel(preview.fromMonth, preview.toMonth)}</strong>.
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {PREVIEW_ORDER.filter((s) => (preview.counts[s] ?? 0) > 0).map((s) => (
                    <span key={s} data-testid={`preview-count-${s}`}
                      className={`text-[11px] px-2 py-0.5 rounded-full border ${OUTLET_PREVIEW_ADDABLE.has(s) ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
                      {PREVIEW_COUNT_LABEL[s]}: {fmt(preview.counts[s])}
                    </span>
                  ))}
                </div>
                {(preview.counts.WILL_ADD ?? 0) > 0 && (
                  <label className="flex items-center gap-1.5 text-[11px] text-gray-600">
                    <input type="checkbox" checked={showAllRows} onChange={(e) => setShowAllRows(e.target.checked)} />
                    Also list the rows that will be added
                  </label>
                )}
                {shownPreviewRows.length > 0 && (
                  <div className="max-h-72 overflow-auto border border-gray-100 rounded-lg">
                    <table className="w-full text-[11px]">
                      <thead className="bg-gray-50 text-gray-500 sticky top-0">
                        <tr>
                          <th scope="col" className="text-left px-2 py-1">Row</th>
                          <th scope="col" className="text-left px-2 py-1">Outlet code</th>
                          <th scope="col" className="text-left px-2 py-1">Outlet</th>
                          <th scope="col" className="text-left px-2 py-1">Result</th>
                          <th scope="col" className="text-left px-2 py-1">Why</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shownPreviewRows.map((x, i) => (
                          <tr key={`${x.outletCode}-${x.rowNumber ?? i}`} className="border-t border-gray-100">
                            <td className="px-2 py-1 text-gray-400">{x.rowNumber ?? '—'}</td>
                            <td className="px-2 py-1 font-mono">{x.outletCode}</td>
                            <td className="px-2 py-1">{x.outletName ?? '—'}</td>
                            <td className={`px-2 py-1 ${OUTLET_PREVIEW_ADDABLE.has(x.status) ? 'text-green-700' : 'text-red-700'}`}>{x.statusLabel}</td>
                            <td className="px-2 py-1 text-gray-600">{x.message ?? ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {preview.rows.length > 500 && <p className="text-[11px] text-gray-500">Showing the first 500 of {fmt(preview.rows.length)} rows — download the refused rows for the full list.</p>}
                {preview.refusedDownloadUrl && (
                  <button type="button" onClick={() => void download(preview.refusedDownloadUrl!)} disabled={downloading}
                    className="flex items-center gap-1 text-[11px] text-[var(--brand-primary)] hover:underline disabled:opacity-50">
                    <Download className="w-3 h-3" aria-hidden /> {downloading ? 'Downloading…' : 'Download the rows that will not be added (.xlsx)'}
                  </button>
                )}
                {confirmRefusal && <RefusalNote error={confirmRefusal.error} clashes={confirmRefusal.clashes} totalClashes={confirmRefusal.totalClashes} testId="confirm-refusal" />}
                <div className="flex items-center justify-end gap-2">
                  {addableCount === 0 && <p className="text-[11px] text-red-700">None of these outlets can be added — see the reasons above.</p>}
                  <button type="button" onClick={() => void confirm()} disabled={confirming || addableCount === 0}
                    className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg disabled:opacity-50">
                    {confirming && <Loader2 className="w-4 h-4 animate-spin" aria-hidden />}
                    {confirming ? 'Adding…' : `Add ${outletsText(addableCount)}`}
                  </button>
                </div>
              </div>
            )}
            {downloadError && <p role="alert" className="text-[11px] text-red-600">{downloadError}</p>}
          </div>
        ) : (
          <button type="button" onClick={() => { setAddOpen(true); setConfirmResult(null); }}
            className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium border border-[var(--brand-primary)] text-[var(--brand-primary)] rounded-lg">
            <Plus className="w-4 h-4" aria-hidden /> Add outlets
          </button>
        )
      )}
      {!addOpen && downloadError && <p role="alert" className="text-[11px] text-red-600">{downloadError}</p>}

      {/* Member list */}
      <div className="bg-white border border-gray-200 rounded-xl p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <form className="flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); setQ(qInput.trim()); setPage(1); }}>
            <input type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Outlet code or name"
              aria-label="Search outlets" className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm w-56" />
            <button type="submit" aria-label="Search outlets" className="p-2 border border-gray-300 rounded-lg text-gray-500"><Search className="w-4 h-4" aria-hidden /></button>
          </form>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs text-gray-600">
              <input type="checkbox" checked={includeRemoved} onChange={(e) => { setIncludeRemoved(e.target.checked); setPage(1); }} />
              Show removed
            </label>
            {!readOnly && (
              <button type="button" onClick={() => void removeSelected()} disabled={removing || removeCount === 0}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-red-300 text-red-600 rounded-lg disabled:opacity-40">
                {removing ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <Trash2 className="w-3.5 h-3.5" aria-hidden />}
                {removing
                  ? 'Removing…'
                  : allMatching
                    ? `Remove all matching (${fmt(removeCount)})`
                    : `Remove selected${selected.size ? ` (${fmt(selected.size)})` : ''}`}
              </button>
            )}
          </div>
        </div>

        {/* Gmail-style: the whole page is ticked → offer every matching outlet (server-side), or show that it is on. */}
        {!readOnly && (canSelectAllMatching || allMatching) && !error && (
          <div role="status" data-testid="select-all-matching"
            className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 text-xs text-gray-700">
            {allMatching ? (
              <>
                <span>
                  All <strong>{outletsText(removableTotal ?? 0)}</strong>{q ? <> matching &quot;{q}&quot;</> : ' in this campaign'} are selected.
                </span>
                <button type="button" onClick={() => { setAllMatching(false); setSelected(new Set()); }}
                  className="font-medium text-[var(--brand-primary)] hover:underline">Clear selection</button>
              </>
            ) : (
              <>
                <span>All {outletsText(selected.size)} on this page are selected.</span>
                {tooManyToRemove ? (
                  <span className="text-amber-800" data-testid="select-all-matching-too-many">
                    {fmt(removableTotal)} outlets match — more than {fmt(REMOVE_MATCHING_MAX)} can&apos;t be removed at once. Narrow the search to remove them in parts.
                  </span>
                ) : (
                  <button type="button" onClick={() => setAllMatching(true)}
                    className="font-medium text-[var(--brand-primary)] hover:underline">
                    Select all {outletsText(removableTotal ?? 0)}{q ? ` matching "${q}"` : ' in this campaign'}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {loading && !rows ? (
          <LoadingBlock label="Loading outlets" />
        ) : error ? (
          <ErrorBlock message={error} onRetry={() => void load()} retrying={loading} />
        ) : rows && rows.length === 0 && pagination && pagination.total > 0 ? (
          // This page is empty but the list is not (a page past the end is moved back by the load; this covers the rest).
          <div role="status" className="text-sm text-gray-500 text-center py-6" data-testid="campaign-outlets-page-empty">
            <p>No outlets on this page — the list has {outletsText(pagination.total)}.</p>
            {page > 1 && (
              <button type="button" onClick={() => setPage(1)} className="mt-2 text-xs text-[var(--brand-primary)] hover:underline">
                Go to the first page
              </button>
            )}
          </div>
        ) : rows && rows.length === 0 ? (
          <p className="text-sm text-gray-500 text-center py-6" data-testid="campaign-outlets-empty">
            {q ? 'No outlets match this search.' : 'No outlets in this campaign yet. Use "Add outlets" to add them.'}
          </p>
        ) : (
          <div className={`overflow-x-auto ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-500">
                <tr>
                  {!readOnly && (
                    <th scope="col" className="px-2 py-1.5 w-8">
                      <input type="checkbox" aria-label="Select all outlets on this page" checked={allSelected}
                        onChange={() => { setAllMatching(false); setSelected(allSelected ? new Set() : new Set(activeRows.map((r) => r.outletId))); }} />
                    </th>
                  )}
                  <th scope="col" className="text-left px-2 py-1.5">Outlet code</th>
                  <th scope="col" className="text-left px-2 py-1.5">Outlet</th>
                  <th scope="col" className="text-left px-2 py-1.5">State / zone</th>
                  <th scope="col" className="text-left px-2 py-1.5">In the campaign</th>
                  <th scope="col" className="text-left px-2 py-1.5">Added by</th>
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((r) => (
                  <tr key={r.membershipId} className={`border-t border-gray-100 ${r.removedAt ? 'text-gray-400' : ''}`}>
                    {!readOnly && (
                      <td className="px-2 py-1.5">
                        {!r.removedAt && (
                          <input type="checkbox" aria-label={`Select outlet ${r.outletCode}`} checked={selected.has(r.outletId)}
                            onChange={() => toggle(r.outletId)} />
                        )}
                      </td>
                    )}
                    <td className="px-2 py-1.5 font-mono">{r.outletCode}</td>
                    <td className="px-2 py-1.5">{r.outletName ?? '—'}</td>
                    <td className="px-2 py-1.5">{[r.state, r.zone].filter(Boolean).join(' / ') || '—'}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {monthRangeLabel(r.fromMonth, r.toMonth)}
                      {r.removedAt && <span className="ml-1 text-[10px]">(removed{r.removedBy?.name ? ` by ${r.removedBy.name}` : ''})</span>}
                    </td>
                    <td className="px-2 py-1.5">{r.addedBy?.name ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pagination && pagination.pages > 1 && !error && (
          <div className="flex items-center justify-end gap-2 text-xs text-gray-600">
            <button type="button" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}
              className="px-2.5 py-1 border border-gray-300 rounded-lg disabled:opacity-40">Previous</button>
            <span>Page {fmt(pagination.page)} of {fmt(pagination.pages)} · {outletsText(pagination.total)}</span>
            <button type="button" disabled={page >= pagination.pages || loading} onClick={() => setPage((p) => p + 1)}
              className="px-2.5 py-1 border border-gray-300 rounded-lg disabled:opacity-40">Next</button>
          </div>
        )}
      </div>
    </div>
  );
}
