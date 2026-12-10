'use client';

/**
 * Campaigns card of the Visibility GUIDE editor (VISIBILITY-GUIDE-DESIGN.md D5 / §2 locks).
 * A campaign is an optional extra POSM with a start/end month and a state / sub-programme filter (empty = all),
 * shown to reps and reviewers as an ALTERNATIVE ("Either … OR …") to the ONE photo its "Can replace" setting names
 * (Photo 1 / Photo 2 / Any photo — D5a; new campaigns default to Photo 1).
 * Locks (server-enforced; mirrored here): before it starts → full edit + delete; once started → only the end month
 * (≥ current month), "Can replace" (display only — D5a) or "End now".
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import type { ApiResponse } from '@/lib/api-client';
import { ScopeMultiSelect } from '@/components/admin/scope-multi-select';
import { GUIDE_CONFLICT_MESSAGE } from '@/lib/visibility-guide-types';
import { campaignReplaceTarget } from '@/components/visibility/GuideExpectation';
import { PendingValues } from './VisibilityGuideEditorGrid';
import {
  campaignOverlaps,
  isGuideConflict,
  monthLabel,
  shiftMonth,
  visibilityGuideApi,
  type GuideCampaignInput,
} from '@/lib/visibility-guide';
import type { GuideBrand, GuideCampaign, GuideOutletValues, GuidePosmCode, GuidePosmType } from '@/lib/visibility-guide-types';
import {
  btnCls,
  ConfirmButton,
  ErrorLine,
  GuideCard,
  GuideImageSlot,
  GuideThumb,
  inputCls,
  primaryBtnCls,
} from './VisibilityGuideEditorShared';

const CAMPAIGN_POSM: GuidePosmCode[] = ['WINDOW', 'SELF_TALKER'];

function emptyDraft(currentMonth: string): GuideCampaignInput {
  // D5a: a new campaign can replace Photo 1 by default (owner 2026-12-09).
  return { name: '', brandCode: null, brandLabel: '', startMonth: currentMonth, endMonth: currentMonth, states: [], subPrograms: [], images: {}, replaceSlot: 1 };
}

/** D5a — "Can replace" option value: '1'..'n' or 'any' (null). */
function replaceSlotValue(v: number | null | undefined): string {
  return typeof v === 'number' && v >= 1 ? String(v) : 'any';
}

/** D5a — a "Can replace" photo the guide no longer has (e.g. the 2-photo rule was removed after the campaign was made). */
function replaceSlotOutOfRange(v: number | null | undefined, photoSlots: number): boolean {
  return typeof v === 'number' && v > photoSlots;
}

function replaceSlotMessage(photoSlots: number): string {
  return `This guide has ${photoSlots === 1 ? '1 photo' : `${photoSlots} photos`} — pick a photo it has, or Any photo.`;
}

/**
 * Save-blocking checks. D5a: like the server, a "Can replace" photo is only checked when it was CHANGED — an unchanged
 * out-of-range value never blocks e.g. an end-month-only save (it is still shown as a warning next to the select).
 */
function draftErrors(d: GuideCampaignInput, initial: GuideCampaignInput, currentMonth: string, started: boolean, photoSlots: number): string[] {
  const e: string[] = [];
  if ((d.replaceSlot ?? null) !== (initial.replaceSlot ?? null) && replaceSlotOutOfRange(d.replaceSlot, photoSlots)) {
    e.push(replaceSlotMessage(photoSlots));
  }
  if (!started) {
    if (!d.name.trim()) e.push('Give the campaign a name.');
    if (!d.brandLabel.trim()) e.push('Say which brand the campaign POSM shows.');
    if (!/^\d{4}-\d{2}$/.test(d.startMonth)) e.push('Pick a start month.');
    else if (d.startMonth < currentMonth) e.push(`The start month can't be before ${monthLabel(currentMonth)}.`);
  }
  if (!/^\d{4}-\d{2}$/.test(d.endMonth)) e.push('Pick an end month.');
  else {
    if (d.endMonth < d.startMonth) e.push('The end month is before the start month.');
    if (d.endMonth < currentMonth) e.push(`The end month can't be before ${monthLabel(currentMonth)}.`);
  }
  return e;
}

function CampaignForm({
  initial, started, currentMonth, brands, posmTypes, photoSlots, outletValues, outletValuesPending, busy, onSave, onCancel, onDirtyChange,
}: {
  initial: GuideCampaignInput;
  started: boolean;
  currentMonth: string;
  /** D5a: the guide's photo slot count — the "Can replace" choices are Photo 1..n + Any photo. */
  photoSlots: number;
  brands: GuideBrand[];
  posmTypes: GuidePosmType[];
  outletValues: GuideOutletValues | null;
  outletValuesPending: 'loading' | 'error' | null;
  busy: boolean;
  onSave(d: GuideCampaignInput): void;
  onCancel(): void;
  /** U-F2: edits not saved yet, or an image upload in flight — feeds the editor's unsaved-changes guard. */
  onDirtyChange?(dirty: boolean): void;
}) {
  const [d, setD] = useState<GuideCampaignInput>(initial);
  const [tried, setTried] = useState(false);
  /** Image uploads in flight — Save waits for them (their keys land in the draft when they finish). */
  const [uploads, setUploads] = useState(0);
  const errors = draftErrors(d, initial, currentMonth, started, photoSlots);
  const slotWarning = replaceSlotOutOfRange(d.replaceSlot, photoSlots);
  // A stored slot beyond today's slot count still shows (as itself) so the admin sees and fixes it.
  const slotOptions = Array.from(
    { length: Math.max(photoSlots, typeof d.replaceSlot === 'number' ? d.replaceSlot : 0) },
    (_, i) => i + 1,
  );
  const id = React.useId();
  // Functional updates of the LATEST draft — an upload finishing while the admin types never loses either change.
  const set = (p: Partial<GuideCampaignInput> | ((x: GuideCampaignInput) => Partial<GuideCampaignInput>)) =>
    setD((x) => ({ ...x, ...(typeof p === 'function' ? p(x) : p) }));
  const posmLabel = (c: string) => posmTypes.find((p) => p.code === c)?.label ?? c;
  const onBusy = (b: boolean) => setUploads((n) => Math.max(0, n + (b ? 1 : -1)));
  const formDirty = uploads > 0 || JSON.stringify(d) !== JSON.stringify(initial);
  useEffect(() => {
    onDirtyChange?.(formDirty);
  }, [formDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  return (
    <form
      className="rounded-lg border border-gray-200 p-3 space-y-3"
      aria-label={started ? 'Change campaign end month or photo' : 'Campaign details'}
      onSubmit={(e) => {
        e.preventDefault();
        if (uploads > 0) return;
        setTried(true);
        if (errors.length === 0) onSave(d);
      }}
    >
      {started && (
        <p className="text-xs text-gray-600">
          This campaign has started — only its end month and the photo it can replace can change.
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
        <div className="min-w-0">
          <label htmlFor={`${id}-name`} className="block text-[11px] font-medium text-gray-600">Campaign name</label>
          <input id={`${id}-name`} className={inputCls} value={d.name} disabled={started} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-brandLabel`} className="block text-[11px] font-medium text-gray-600">Brand shown</label>
          <input id={`${id}-brandLabel`} className={inputCls} value={d.brandLabel} disabled={started}
            placeholder="e.g. ADHO" onChange={(e) => set({ brandLabel: e.target.value })} />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-start`} className="block text-[11px] font-medium text-gray-600">Start month</label>
          <input id={`${id}-start`} type="month" className={inputCls} value={d.startMonth} min={currentMonth} disabled={started}
            onChange={(e) => set({ startMonth: e.target.value })} />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-end`} className="block text-[11px] font-medium text-gray-600">End month (included)</label>
          <input id={`${id}-end`} type="month" className={inputCls} value={d.endMonth} min={d.startMonth > currentMonth ? d.startMonth : currentMonth}
            onChange={(e) => set({ endMonth: e.target.value })} />
        </div>
      </div>
      <div className="max-w-xs">
        <label htmlFor={`${id}-replaceSlot`} className="block text-[11px] font-medium text-gray-600">Can replace</label>
        <select id={`${id}-replaceSlot`} className={inputCls} value={replaceSlotValue(d.replaceSlot)}
          onChange={(e) => set({ replaceSlot: e.target.value === 'any' ? null : Number(e.target.value) })}>
          {slotOptions.map((n) => <option key={n} value={String(n)}>Photo {n}</option>)}
          <option value="any">Any photo</option>
        </select>
        <p className="mt-0.5 text-[11px] text-gray-500">
          Reps and reviewers see the campaign POSM as an alternative to {campaignReplaceTarget(d.replaceSlot)} only.
        </p>
        {slotWarning && (
          <p role="status" data-testid="guide-campaign-slot-warning" className="mt-0.5 flex items-start gap-1 text-[11px] text-amber-800">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden />
            {replaceSlotMessage(photoSlots)} Until then reps and reviewers are told it doesn&apos;t apply to their outlet.
          </p>
        )}
      </div>
      {!started && (
        <>
          {brands.length > 0 && (
            <div className="max-w-xs">
              <label htmlFor={`${id}-brandCode`} className="block text-[11px] font-medium text-gray-600">Link to a guide brand (optional)</label>
              <select id={`${id}-brandCode`} className={inputCls} value={d.brandCode ?? ''}
                onChange={(e) => {
                  const code = e.target.value || null;
                  const b = brands.find((x) => x.code === code);
                  set((x) => ({ brandCode: code, ...(b && !x.brandLabel.trim() ? { brandLabel: b.name } : {}) }));
                }}>
                <option value="">None</option>
                {brands.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)}
              </select>
            </div>
          )}
          {outletValues ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <ScopeMultiSelect label="States (none ticked = all states)"
                options={outletValues.states.map((s) => ({ value: s.value, label: `${s.value} (${s.outlets})` }))}
                values={d.states} onChange={(v) => set({ states: v })} emptyText="No in-scope outlet states found."
                itemAriaLabel={(o) => `Include state ${o.label} in the campaign`} />
              <ScopeMultiSelect label="Sub-programmes (none ticked = all)"
                options={outletValues.subProgrammes.map((s) => ({ value: s.value, label: `${s.value} (${s.outlets})` }))}
                values={d.subPrograms} onChange={(v) => set({ subPrograms: v })} emptyText="No sub-programmes found."
                itemAriaLabel={(o) => `Include sub-programme ${o.label} in the campaign`} />
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <PendingValues label="States (none ticked = all states)" values={d.states} status={outletValuesPending ?? 'loading'} />
              <PendingValues label="Sub-programmes (none ticked = all)" values={d.subPrograms} status={outletValuesPending ?? 'loading'} />
            </div>
          )}
          <div className="flex flex-wrap gap-4">
            {CAMPAIGN_POSM.map((p) => (
              <div key={p} className="min-w-0">
                <p className="text-[11px] font-medium text-gray-600 mb-1">{posmLabel(p)} image</p>
                <GuideImageSlot label={`${d.name || 'Campaign'} — ${posmLabel(p)}`} imageKey={d.images[p] ?? null}
                  onBusyChange={onBusy}
                  onChange={(key) =>
                    set((x) => {
                      const images = { ...x.images };
                      if (key) images[p] = key;
                      else delete images[p];
                      return { images };
                    })
                  } />
              </div>
            ))}
          </div>
        </>
      )}
      {tried && errors.length > 0 && (
        <ul role="alert" className="text-[11px] text-red-700 list-disc pl-4">
          {errors.map((e) => <li key={e}>{e}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primaryBtnCls} disabled={busy || uploads > 0}>
          {busy ? 'Saving…' : uploads > 0 ? 'Uploading image…' : 'Save campaign'}
        </button>
        <button type="button" className={btnCls} onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

export function VisibilityGuideEditorCampaigns({
  campaigns, currentMonth, brands, posmTypes, photoSlots, outletValues, outletValuesPending, onChanged, onDirtyChange,
}: {
  campaigns: GuideCampaign[];
  currentMonth: string;
  /** D5a: the guide's photo slot count (GET / → photoSlots). */
  photoSlots: number;
  /** Brands of the selected version (for the optional brand link). */
  brands: GuideBrand[];
  posmTypes: GuidePosmType[];
  outletValues: GuideOutletValues | null;
  outletValuesPending: 'loading' | 'error' | null;
  /** Reload the overview (campaign list) — after a change, or to recover from a 409. Never touches the grid draft. */
  onChanged(): void | Promise<void>;
  /** U-F2: an open campaign form has unsaved edits / an upload in flight (the editor's unsaved guard). */
  onDirtyChange?(dirty: boolean): void;
}) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A campaign 409 is this card's own problem — it never blocks or discards the guide grid's unsaved edits. */
  const [conflict, setConflict] = useState(false);
  const nextMonth = currentMonth ? shiftMonth(currentMonth, 1) : '';
  const [showEnded, setShowEnded] = useState(false);
  const overlaps = campaignOverlaps(campaigns);
  const posmLabel = (c: string) => posmTypes.find((p) => p.code === c)?.label ?? c;
  const visible = campaigns
    .filter((c) => showEnded || (!c.archivedAt && c.endMonth >= currentMonth))
    .sort((a, b) => a.startMonth.localeCompare(b.startMonth) || a.name.localeCompare(b.name));
  const hiddenCount = campaigns.length - campaigns.filter((c) => !c.archivedAt && c.endMonth >= currentMonth).length;

  async function run(op: () => Promise<ApiResponse<unknown>>, after?: () => void) {
    setBusy(true);
    setError(null);
    try {
      const res = await op();
      if (!res.success) {
        if (isGuideConflict(res)) setConflict(true);
        else setError(res.error || 'Something went wrong — try again.');
        return;
      }
      after?.();
      await onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <GuideCard
      title="Campaigns"
      testId="guide-campaigns"
      subtitle="Optional extra POSM for a few months. Reps and reviewers see it as an alternative (“Either … OR …”) to the photo it can replace — Photo 1, Photo 2 or any photo."
      actions={editing === null && (
        <button type="button" className={btnCls} onClick={() => setEditing('new')}><Plus className="w-3.5 h-3.5" aria-hidden /> Add campaign</button>
      )}
    >
      {conflict && (
        <div role="alert" data-testid="guide-campaign-conflict" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span className="min-w-0">{GUIDE_CONFLICT_MESSAGE} the campaigns. Your other guide changes are kept.</span>
          <button type="button" className={primaryBtnCls}
            onClick={async () => { setConflict(false); setEditing(null); setError(null); await onChanged(); }}>
            Reload campaigns
          </button>
        </div>
      )}
      {error && <ErrorLine message={error} testId="guide-campaign-error" />}
      {editing === 'new' && (
        <CampaignForm initial={emptyDraft(currentMonth)} started={false} currentMonth={currentMonth} brands={brands}
          posmTypes={posmTypes} photoSlots={photoSlots} outletValues={outletValues} outletValuesPending={outletValuesPending} busy={busy}
          onDirtyChange={onDirtyChange}
          onCancel={() => setEditing(null)}
          onSave={(d) => void run(() => visibilityGuideApi.createCampaign({ ...d, name: d.name.trim(), brandLabel: d.brandLabel.trim() }), () => setEditing(null))} />
      )}
      {visible.length === 0 && editing !== 'new' && <p className="text-xs text-gray-500">No current or upcoming campaigns.</p>}
      <ul className="space-y-2">
        {visible.map((c) => {
          const ended = !!c.archivedAt || c.endMonth < currentMonth;
          const clash = overlaps.get(c.id);
          if (editing === c.id) {
            return (
              <li key={c.id}>
                <CampaignForm
                  initial={{ name: c.name, brandCode: c.brandCode, brandLabel: c.brandLabel, startMonth: c.startMonth, endMonth: c.endMonth, states: c.states, subPrograms: c.subPrograms, images: c.images, replaceSlot: c.replaceSlot ?? null }}
                  started={c.started} currentMonth={currentMonth} brands={brands} posmTypes={posmTypes} photoSlots={photoSlots} outletValues={outletValues} outletValuesPending={outletValuesPending} busy={busy}
                  onDirtyChange={onDirtyChange}
                  onCancel={() => setEditing(null)}
                  onSave={(d) =>
                    void run(
                      () => visibilityGuideApi.updateCampaign(c.id, c.started
                        ? { endMonth: d.endMonth, replaceSlot: d.replaceSlot ?? null, expectedUpdatedAt: c.updatedAt }
                        : { ...d, name: d.name.trim(), brandLabel: d.brandLabel.trim(), expectedUpdatedAt: c.updatedAt }),
                      () => setEditing(null),
                    )
                  } />
              </li>
            );
          }
          return (
            <li key={c.id} data-testid={`guide-campaign-${c.id}`} className="rounded-lg border border-gray-100 p-3 space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900">
                    {c.name}{' '}
                    <span className="text-xs font-normal text-gray-500">· {c.brandLabel}</span>
                    {ended && <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-600">Ended</span>}
                    {!ended && c.started && <span className="ml-2 rounded bg-green-50 px-1.5 py-0.5 text-[10px] text-green-700">Running</span>}
                    {!c.started && <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-blue-700">Upcoming</span>}
                  </p>
                  <p className="text-xs text-gray-600">
                    {monthLabel(c.startMonth)} – {monthLabel(c.endMonth)} · {c.states.length ? c.states.join(', ') : 'All states'} ·{' '}
                    {c.subPrograms.length ? c.subPrograms.join(', ') : 'All sub-programmes'}
                  </p>
                  <p className="text-xs text-gray-600" data-testid={`guide-campaign-${c.id}-replace`}>
                    Can replace: <span className="font-medium text-gray-800">{campaignReplaceTarget(c.replaceSlot)}</span>
                  </p>
                </div>
                {!ended && (
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={btnCls} disabled={busy || editing !== null} onClick={() => setEditing(c.id)}>
                      {c.started ? 'Change end month or photo' : 'Edit'}
                    </button>
                    {c.started ? (
                      // U-F9: ending in the current month is what End now does — nothing to do when it already ends now.
                      c.endMonth > currentMonth && <ConfirmButton label="End now" danger disabled={busy || editing !== null}
                        confirmText={`End this campaign? The campaign stays for ${monthLabel(currentMonth)} and stops from ${monthLabel(nextMonth)}.`}
                        confirmLabel="End campaign"
                        onConfirm={() => void run(() => visibilityGuideApi.endCampaign(c.id, c.updatedAt))} />
                    ) : (
                      <ConfirmButton label="Delete" danger disabled={busy || editing !== null}
                        confirmText={`Delete "${c.name}"? This can't be undone.`}
                        onConfirm={() => void run(() => visibilityGuideApi.deleteCampaign(c.id))} />
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-4">
                {CAMPAIGN_POSM.map((p) => (
                  <div key={p} className="text-[11px] text-gray-600 space-y-1">
                    <p>{posmLabel(p)}</p>
                    <GuideThumb imageKey={c.images[p] ?? null} alt={`${c.name} ${posmLabel(p)}`} size={48} />
                  </div>
                ))}
              </div>
              {clash && !ended && (
                <p className="flex items-start gap-1.5 text-[11px] text-amber-800">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden />
                  Overlaps with {clash.join(', ')} — reps and reviewers will see all of them as alternatives.
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {hiddenCount > 0 && (
        <button type="button" className={btnCls} onClick={() => setShowEnded((x) => !x)}>
          {showEnded ? 'Hide ended campaigns' : `Show ended campaigns (${hiddenCount})`}
        </button>
      )}
    </GuideCard>
  );
}
