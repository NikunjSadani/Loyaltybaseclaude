'use client';

/**
 * VisibilityGuideEditor — the per-client Visibility GUIDE editor (VISIBILITY-GUIDE-DESIGN.md §7).
 * Same component on the Gifsy `/admin/visibility` "Guide" tab and the client-admin "Visibility Reports → Guide" tab
 * (D3: both edit; every change is audit-logged server-side; client-admin edits apply immediately).
 *
 * DISPLAY ONLY (D1): nothing here affects approval, eligibility or report totals.
 *
 *   - On/off switch (the dormant switch — off = reps and reviewers see nothing from the guide). GIFSY ONLY (owner
 *     2026-11-29): the client-admin audience sees the state + "Only Gifsy can switch the guide on or off".
 *   - Version picker (D4): past months LOCKED (audits keep their rule) → "Copy to a new version" (month picked in the
 *     form); the version in use now; future versions are drafts (deletable).
 *   - Grid editor (VisibilityGuideEditorGrid), campaigns (VisibilityGuideEditorCampaigns),
 *     Unmapped states / Test an outlet / Change history (VisibilityGuideEditorPanels).
 *   - Concurrency: saves send `expectedUpdatedAt`; a 409 shows "Someone else just changed this guide — reload" for
 *     THAT area only (grid / on-off switch / campaigns) — reloading one never discards another's unsaved edits.
 *   - Edits are functional updates of the latest draft; an in-flight image upload counts as busy + unsaved; late
 *     replies (version load, upload) for a version that is no longer selected are dropped.
 *   - Unsaved: browser-tab close + in-app links ask first; the page asks before switching tabs (`onDirtyChange`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, Loader2, Plus, Save } from 'lucide-react';
import { visibilityApi } from '@/lib/visibility';
import {
  cleanGuideGrid,
  emptyGuideGrid,
  guideSaveProblems,
  isGuideConflict,
  type GuideOutletValuesResult,
  monthLabel,
  shiftMonth,
  unmappedGuideStates,
  validateGuideGrid,
  versionForMonth,
  visibilityGuideApi,
} from '@/lib/visibility-guide';
import {
  DEFAULT_GUIDE_POSM_TYPES,
  GUIDE_MAX_PHOTO_SLOTS,
  GUIDE_CONFLICT_MESSAGE,
  GUIDE_CURRENT_MONTH_NEEDS_COPY,
  GUIDE_SWITCH_GIFSY_ONLY,
  type GuideOverview,
  type GuideVersionDetail,
  type GuideVersionSummary,
  type VisibilityGuideGrid,
} from '@/lib/visibility-guide-types';
import { VisibilityGuideEditorGrid, type GuidePhotoField } from './VisibilityGuideEditorGrid';
import { VisibilityGuideEditorCampaigns } from './VisibilityGuideEditorCampaigns';
import { GuideHistoryPanel, GuidePreviewPanel, UnmappedStatesPanel } from './VisibilityGuideEditorPanels';
import {
  btnCls,
  ConfirmButton,
  dangerBtnCls,
  ErrorLine,
  GuideCard,
  inputCls,
  primaryBtnCls,
} from './VisibilityGuideEditorShared';
import { useUnsavedGuideGuard } from './VisibilityGuideEditorGuard';

export type GuideEditorAudience = 'gifsy' | 'client';

/** The client-admin off-state copy (owner decision 2026-11-29). */
export const GUIDE_OFF_CLIENT_NOTE = "The guide is off — reps don't see it. You can still prepare it here.";

/** The first month >= current with no version yet (a sensible default for "new version"). */
function firstFreeMonth(versions: GuideVersionSummary[], currentMonth: string): string {
  let m = currentMonth;
  for (let i = 0; i < 120 && versions.some((v) => v.validFromMonth === m); i++) m = shiftMonth(m, 1);
  return m;
}

type Badge = { text: string; cls: string };
function versionBadges(v: GuideVersionSummary, inUseId: string | null, currentMonth: string): Badge[] {
  const out: Badge[] = [];
  if (v.id === inUseId) out.push({ text: 'In use now', cls: 'bg-green-50 text-green-700' });
  if (v.locked) out.push({ text: 'Locked', cls: 'bg-gray-100 text-gray-700' });
  else if (v.validFromMonth > currentMonth) out.push({ text: `Draft · starts ${monthLabel(v.validFromMonth)}`, cls: 'bg-blue-50 text-blue-700' });
  return out;
}

export function VisibilityGuideEditor({
  audience, onDirtyChange,
}: {
  audience: GuideEditorAudience;
  /** Unsaved edits or an in-flight image upload — the page asks before switching tabs. */
  onDirtyChange?(dirty: boolean): void;
}) {
  const [overview, setOverview] = useState<GuideOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [version, setVersion] = useState<GuideVersionDetail | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [draft, setDraft] = useState<VisibilityGuideGrid | null>(null);
  const [dirty, setDirty] = useState(false);
  /** Image uploads in flight on the grid — busy + unsaved until they finish. */
  const [uploads, setUploads] = useState(0);
  const unsaved = dirty || uploads > 0;
  /** U-F2: an open campaign form with unsaved edits / an upload in flight. */
  const [campaignDirty, setCampaignDirty] = useState(false);
  /** Anything that would be lost by leaving (grid OR campaign form) — the leave guard + the page's tab switch. */
  const leaveGuarded = unsaved || campaignDirty;
  /** The version whose load was asked for last — a late reply for another version is ignored. */
  const versionReq = useRef<string | null>(null);
  /** The version the current draft belongs to — an edit / upload result for another version is dropped. */
  const draftVersionId = useRef<string | null>(null);
  /** The latest draft (to tell whether it changed while a save was in flight). */
  const draftRef = useRef<VisibilityGuideGrid | null>(null);
  draftRef.current = draft;

  const [outletValues, setOutletValues] = useState<GuideOutletValuesResult | null>(null);
  /** The version whose outlet values were last requested — a slower, older reply must not overwrite a newer one. */
  const outletValuesFor = useRef<string | null>(null);
  const [outletValuesLoading, setOutletValuesLoading] = useState(false);
  const [outletValuesError, setOutletValuesError] = useState<string | null>(null);

  const [photoFields, setPhotoFields] = useState<GuidePhotoField[] | null | 'loading' | 'error'>(audience === 'gifsy' ? 'loading' : null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [photoFieldsError, setPhotoFieldsError] = useState<string | null>(null);

  /** Separate 409 states: a grid conflict reloads the version; a switch conflict reloads only the on/off state. */
  const [gridConflict, setGridConflict] = useState(false);
  const [switchConflict, setSwitchConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const [newOpen, setNewOpen] = useState(false);
  const [newMonth, setNewMonth] = useState('');
  const [newCopyFrom, setNewCopyFrom] = useState('');
  const [newBusy, setNewBusy] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);

  const currentMonth = overview?.currentMonth ?? '';
  const versions = useMemo(
    () => [...(overview?.versions ?? [])].sort((a, b) => a.validFromMonth.localeCompare(b.validFromMonth)),
    [overview],
  );
  const inUse = currentMonth ? versionForMonth(versions, currentMonth) : null;
  /** The month typed in the new-version form, defaulting to the first month with no version yet. */
  const newMonthValue = newMonth || (currentMonth ? firstFreeMonth(versions, currentMonth) : '');
  /** D-F2: the latest version (greatest validFromMonth) — the default copy source for a new version. */
  const latestVersion = versions.length ? versions[versions.length - 1] : null;
  /** D-F2: a version from THIS month goes live at once → it must copy an existing version (when one exists). */
  const newMustCopy = versions.length > 0 && newMonthValue === currentMonth;
  /** The copy source actually used — never "empty" while a copy is required. */
  const newCopyValue = newMustCopy && !newCopyFrom ? latestVersion?.id ?? '' : newCopyFrom;

  /* ── Loading ── */
  const loadOverview = useCallback(async (opts: { keepSelection?: string | null } = {}) => {
    setOverviewError(null);
    const res = await visibilityGuideApi.getOverview();
    if (!res.success) {
      setOverviewError(res.error || "Couldn't load the guide.");
      return null;
    }
    setOverview(res.data);
    const vs = res.data.versions;
    const keep = opts.keepSelection !== undefined ? opts.keepSelection : null;
    const pick =
      (keep && vs.find((v) => v.id === keep)) ||
      versionForMonth(vs, res.data.currentMonth) ||
      [...vs].sort((a, b) => a.validFromMonth.localeCompare(b.validFromMonth))[0] ||
      null;
    setSelectedId(pick ? pick.id : null);
    return res.data;
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const loadVersion = useCallback(async (id: string) => {
    versionReq.current = id;
    setVersionLoading(true);
    setVersionError(null);
    try {
      const res = await visibilityGuideApi.getVersion(id);
      if (versionReq.current !== id) return; // another version was picked meanwhile
      if (!res.success) {
        setVersionError(res.error || "Couldn't load this version.");
        setVersion(null);
        setDraft(null);
        draftVersionId.current = null;
        return;
      }
      draftVersionId.current = res.data.id;
      setVersion(res.data);
      setDraft(res.data.grid);
      setDirty(false);
    } finally {
      if (versionReq.current === id) setVersionLoading(false);
    }
  }, []);

  const loadOutletValues = useCallback(async (id: string | null) => {
    outletValuesFor.current = id;
    setOutletValuesLoading(true);
    setOutletValuesError(null);
    try {
      const res = await visibilityGuideApi.getOutletValues(id ?? undefined);
      if (outletValuesFor.current !== id) return;
      if (!res.success) {
        setOutletValuesError(res.error || "Couldn't load the outlet states and programmes.");
        return;
      }
      setOutletValues(res.data);
    } finally {
      setOutletValuesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!overview) return;
    if (selectedId) void loadVersion(selectedId);
    else {
      versionReq.current = null;
      draftVersionId.current = null;
      setVersion(null);
      setDraft(null);
      setDirty(false);
    }
    void loadOutletValues(selectedId);
    // overview identity is intentionally not a dependency: reloading the overview must not drop an unsaved draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, !!overview, loadVersion, loadOutletValues]);

  useEffect(() => {
    if (audience !== 'gifsy') return;
    let live = true;
    void visibilityApi.getForm().then((res) => {
      if (!live) return;
      if (!res.success) {
        setPhotoFieldsError(`Couldn't read the capture form's photo fields: ${res.error}`);
        setPhotoFields('error');
        return;
      }
      const fields = (res.data?.formSchema.fields ?? [])
        .filter((f) => f.type === 'CAMERA')
        .sort((a, b) => a.order - b.order)
        .map((f) => ({ id: f.id, label: f.label || f.id }));
      setPhotoFields(fields);
    });
    return () => { live = false; };
  }, [audience]);

  // Unsaved changes / in-flight upload: warn on tab close + in-app link navigation; tell the page (tab switch).
  useUnsavedGuideGuard(leaveGuarded);
  useEffect(() => {
    onDirtyChange?.(leaveGuarded);
  }, [leaveGuarded, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  /* ── Actions ── */
  /** Apply a functional edit to the draft — only if it is still the draft of the version the edit started on. */
  const applyGridUpdate = useCallback((forVersionId: string, update: (g: VisibilityGuideGrid) => VisibilityGuideGrid) => {
    if (draftVersionId.current !== forVersionId) return;
    setDraft((prev) => (prev ? update(prev) : prev));
    setDirty(true);
    setSavedNote(null);
    setSaveErrors([]);
  }, []);
  const onUploadBusy = useCallback((b: boolean) => setUploads((n) => Math.max(0, n + (b ? 1 : -1))), []);

  async function reloadAfterConflict() {
    setGridConflict(false);
    setSaveError(null);
    setSaveErrors([]);
    setDirty(false);
    const data = await loadOverview({ keepSelection: selectedId });
    const id = data && selectedId && data.versions.some((v) => v.id === selectedId) ? selectedId : null;
    if (id) await loadVersion(id);
    void loadOutletValues(id);
  }

  async function save() {
    if (!version || !draft || uploads > 0) return;
    setSaveError(null);
    setSavedNote(null);
    const errors = validateGuideGrid(draft);
    setSaveErrors(errors);
    if (errors.length) return;
    setSaving(true);
    const sent = draft;
    try {
      const res = await visibilityGuideApi.saveVersion(version.id, { grid: cleanGuideGrid(sent), expectedUpdatedAt: version.updatedAt });
      if (!res.success) {
        const problems = guideSaveProblems(res);
        if (isGuideConflict(res)) setGridConflict(true);
        else if (problems.length) setSaveErrors(problems);
        else setSaveError(res.error || "Couldn't save — try again.");
        return;
      }
      if (draftVersionId.current !== res.data.id) return;
      setVersion(res.data);
      if (draftRef.current === sent) {
        setDraft(res.data.grid);
        setDirty(false);
      }
      // else: the admin kept editing while the save was in flight — keep those edits (still unsaved).
      setSavedNote(`Saved · applies from ${monthLabel(res.data.validFromMonth)}`);
      setHistoryKey((k) => k + 1);
      void loadOverview({ keepSelection: res.data.id });
      void loadOutletValues(res.data.id);
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(next: boolean) {
    if (!overview) return;
    setSwitchBusy(true);
    setSwitchError(null);
    try {
      const res = await visibilityGuideApi.setEnabled(next, overview.updatedAt);
      if (!res.success) {
        if (isGuideConflict(res)) setSwitchConflict(true);
        else setSwitchError(res.error || "Couldn't change the switch — try again.");
        return;
      }
      setHistoryKey((k) => k + 1);
      await loadOverview({ keepSelection: selectedId });
    } finally {
      setSwitchBusy(false);
    }
  }

  /** `copyFrom` absent → default to the latest version (D-F2: never an accidental empty live version). */
  function openNewVersion(copyFrom?: string) {
    setNewOpen(true);
    setNewError(null);
    setNewMonth(firstFreeMonth(versions, currentMonth));
    setNewCopyFrom(copyFrom ?? latestVersion?.id ?? '');
  }

  async function createVersion() {
    setNewError(null);
    const newMonth = newMonthValue;
    if (!/^\d{4}-\d{2}$/.test(newMonth)) {
      setNewError('Pick the month this version starts.');
      return;
    }
    if (newMonth < currentMonth) {
      setNewError(`A new version can't start before ${monthLabel(currentMonth)} — past months are locked.`);
      return;
    }
    if (versions.some((v) => v.validFromMonth === newMonth)) {
      setNewError(`There is already a version from ${monthLabel(newMonth)} — pick it in the list instead.`);
      return;
    }
    if (newMustCopy && !newCopyValue) {
      setNewError(GUIDE_CURRENT_MONTH_NEEDS_COPY);
      return;
    }
    setNewBusy(true);
    try {
      const res = await visibilityGuideApi.createVersion({ validFromMonth: newMonth, ...(newCopyValue ? { copyFromVersionId: newCopyValue } : {}) });
      if (!res.success) {
        setNewError(res.error || "Couldn't create the version — try again.");
        return;
      }
      setNewOpen(false);
      setDirty(false);
      setHistoryKey((k) => k + 1);
      await loadOverview({ keepSelection: res.data.id });
    } finally {
      setNewBusy(false);
    }
  }

  async function deleteVersion(id: string) {
    setDeleteError(null);
    const res = await visibilityGuideApi.deleteVersion(id);
    if (!res.success) {
      setDeleteError(res.error || "Couldn't delete the version — try again.");
      return;
    }
    setDirty(false);
    setHistoryKey((k) => k + 1);
    await loadOverview({ keepSelection: null });
  }

  /* ── Render ── */
  if (overviewError && !overview) {
    return <ErrorLine testId="guide-load-error" message={overviewError} onRetry={() => void loadOverview()} />;
  }
  if (!overview) {
    return (
      <div data-testid="guide-loading" aria-busy="true" className="flex items-center gap-2 py-10 justify-center text-sm text-gray-500">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Loading the guide…
      </div>
    );
  }

  const selected = versions.find((v) => v.id === selectedId) ?? null;
  const readOnly = !!selected?.locked;
  const grid = draft ?? emptyGuideGrid(DEFAULT_GUIDE_POSM_TYPES);
  const outletValuesPending: 'loading' | 'error' | null = outletValues ? null : outletValuesError ? 'error' : 'loading';
  const unmapped = outletValues
    ? dirty && draft
      ? unmappedGuideStates(outletValues.states, draft)
      : outletValues.unmappedStates
    : null;

  return (
    <div className="space-y-4" data-testid="visibility-guide-editor">
      {gridConflict && (
        <div role="alert" data-testid="guide-conflict" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span className="min-w-0">{GUIDE_CONFLICT_MESSAGE}. Reloading replaces your unsaved changes to this version with the saved one.</span>
          <button type="button" className={primaryBtnCls} onClick={() => void reloadAfterConflict()}>Reload</button>
        </div>
      )}

      {/* On/off + versions */}
      <GuideCard
        title="Visibility guide"
        testId="guide-header"
        subtitle="What reps should photograph each month and what reviewers should expect. Display only — it never blocks or rejects a capture."
        actions={audience === 'client' ? (
          // Owner decision 2026-11-29: only Gifsy switches the guide on/off (the API refuses a client admin with 403).
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-700" data-testid="guide-switch-readonly">
            <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${overview.enabled ? 'bg-green-50 text-green-700' : 'bg-gray-100 text-gray-700'}`}>
              {overview.enabled ? 'Guide on' : 'Guide off'}
            </span>
            <span>{GUIDE_SWITCH_GIFSY_ONLY}</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span id="guide-switch-label" className="text-xs text-gray-700">Show the guide to reps and reviewers</span>
            <button type="button" role="switch" aria-checked={overview.enabled} aria-labelledby="guide-switch-label" data-testid="guide-switch"
              className={`${btnCls} ${overview.enabled ? 'text-green-700 border-green-200' : ''}`}
              disabled={switchBusy || confirmOff}
              onClick={() => (overview.enabled ? setConfirmOff(true) : void toggleEnabled(true))}>
              {switchBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />}
              {overview.enabled ? 'On' : 'Off'}
            </button>
            {confirmOff && (
              <span role="group" aria-label="Confirm turning the guide off" className="inline-flex flex-wrap items-center gap-2 text-xs text-gray-700">
                Turn the guide off? Reps and reviewers stop seeing it straight away.
                <button type="button" className={dangerBtnCls} onClick={() => { setConfirmOff(false); void toggleEnabled(false); }}>Turn off</button>
                <button type="button" className={btnCls} onClick={() => setConfirmOff(false)}>Cancel</button>
              </span>
            )}
          </div>
        )}
      >
        {switchError && <ErrorLine message={switchError} />}
        {switchConflict && (
          <div role="alert" data-testid="guide-switch-conflict" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <span className="min-w-0">{GUIDE_CONFLICT_MESSAGE} the on/off switch. Your other guide changes are kept.</span>
            <button type="button" className={primaryBtnCls}
              onClick={async () => { setSwitchConflict(false); await loadOverview({ keepSelection: selectedId }); }}>
              Reload switch
            </button>
          </div>
        )}
        {overviewError && <ErrorLine message={overviewError} onRetry={() => void loadOverview({ keepSelection: selectedId })} />}
        {overview.enabled && versions.length === 0 && (
          <p role="status" className="text-xs text-amber-800">The guide is on but has no version yet — everyone sees “No guide yet” until you create one.</p>
        )}
        {!overview.enabled && (
          <p className="text-xs text-gray-600" data-testid="guide-off-note">
            {audience === 'client' ? GUIDE_OFF_CLIENT_NOTE : 'The guide is off — reps and reviewers don’t see it. You can still prepare it here.'}
          </p>
        )}

        {versions.length === 0 ? (
          <p className="text-xs text-gray-600" data-testid="guide-no-versions">No guide versions yet. Create the first one — it applies from the month you pick.</p>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 w-full sm:w-auto">
              <label htmlFor="guide-version-select" className="block text-[11px] font-medium text-gray-600">Version</label>
              <select id="guide-version-select" className={`${inputCls} sm:w-72`} value={selectedId ?? ''} disabled={unsaved}
                aria-describedby={unsaved ? 'guide-version-dirty' : undefined}
                onChange={(e) => setSelectedId(e.target.value || null)}>
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    From {monthLabel(v.validFromMonth)}
                    {versionBadges(v, inUse?.id ?? null, currentMonth).map((b) => ` · ${b.text}`).join('')}
                  </option>
                ))}
              </select>
            </div>
            {selected && (
              <div className="flex flex-wrap gap-1.5" data-testid="guide-version-badges">
                {versionBadges(selected, inUse?.id ?? null, currentMonth).map((b) => (
                  <span key={b.text} className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${b.cls}`}>
                    {b.text === 'Locked' && <Lock className="w-3 h-3" aria-hidden />}{b.text}
                  </span>
                ))}
              </div>
            )}
            {!newOpen && (
              <button type="button" className={btnCls} disabled={unsaved} onClick={() => openNewVersion()}>
                <Plus className="w-3.5 h-3.5" aria-hidden /> New version
              </button>
            )}
            {selected && !selected.locked && selected.validFromMonth > currentMonth && (
              <ConfirmButton label="Delete draft" danger disabled={unsaved}
                confirmText={`Delete the version from ${monthLabel(selected.validFromMonth)}? This can't be undone.`}
                onConfirm={() => void deleteVersion(selected.id)} />
            )}
            {selected && !selected.locked && selected.validFromMonth === currentMonth && (
              // D-F2: undo an accidental this-month version — the server allows it only while it is still an unchanged copy.
              <ConfirmButton label="Delete version" danger disabled={unsaved}
                confirmText={`Delete the version from ${monthLabel(selected.validFromMonth)}? Only possible while it is still an unchanged copy of the version before it — reps and reviewers then keep seeing that one.`}
                onConfirm={() => void deleteVersion(selected.id)} />
            )}
          </div>
        )}
        {unsaved && (
          <p id="guide-version-dirty" className="text-[11px] text-gray-500">
            {uploads > 0 ? 'An image is uploading — wait for it to finish, then save or discard.' : 'Save or discard your changes to switch versions.'}
          </p>
        )}
        {inUse === null && versions.length > 0 && (
          <p role="status" className="text-xs text-amber-800">
            No version covers {monthLabel(currentMonth)} — this month shows “No guide yet” (the guide starts {monthLabel(versions[0].validFromMonth)}).
          </p>
        )}
        {deleteError && <ErrorLine message={deleteError} />}

        {(newOpen || versions.length === 0) && (
          <form
            aria-label="New guide version"
            data-testid="guide-new-version"
            className="rounded-lg border border-gray-200 p-3 grid grid-cols-1 sm:grid-cols-3 gap-2 items-end"
            onSubmit={(e) => { e.preventDefault(); void createVersion(); }}
          >
            <div className="min-w-0">
              <label htmlFor="guide-new-month" className="block text-[11px] font-medium text-gray-600">Applies from month</label>
              <input id="guide-new-month" type="month" className={inputCls} min={currentMonth}
                value={newMonthValue} onChange={(e) => setNewMonth(e.target.value)} />
            </div>
            <div className="min-w-0">
              <label htmlFor="guide-new-copy" className="block text-[11px] font-medium text-gray-600">Start from</label>
              <select id="guide-new-copy" className={inputCls} value={newCopyValue} onChange={(e) => setNewCopyFrom(e.target.value)}
                aria-describedby={newMustCopy ? 'guide-new-copy-note' : undefined}>
                {!newMustCopy && <option value="">An empty guide</option>}
                {versions.map((v) => <option key={v.id} value={v.id}>Copy of the version from {monthLabel(v.validFromMonth)}</option>)}
              </select>
            </div>
            {newMustCopy && (
              <p id="guide-new-copy-note" className="sm:col-span-3 text-[11px] text-gray-600 sm:order-last">
                A version from {monthLabel(currentMonth)} goes live straight away, so it starts as a copy — then change what you need.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={primaryBtnCls} disabled={newBusy}>
                {newBusy ? 'Creating…' : 'Create version'}
              </button>
              {versions.length > 0 && <button type="button" className={btnCls} onClick={() => setNewOpen(false)}>Cancel</button>}
            </div>
            {newError && <div className="sm:col-span-3"><ErrorLine message={newError} /></div>}
          </form>
        )}
      </GuideCard>

      {selected && readOnly && (
        <div role="status" data-testid="guide-locked" className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
          <Lock className="w-4 h-4 shrink-0" aria-hidden />
          <span className="min-w-0">
            Locked — this version covers past months, so past audits keep the rule they were checked against. To change it, copy it to a new version.
          </span>
          <button type="button" className={btnCls} disabled={newOpen} onClick={() => openNewVersion(selected.id)}>
            Copy to a new version
          </button>
        </div>
      )}

      {selected && versionError && <ErrorLine message={versionError} onRetry={() => void loadVersion(selected.id)} testId="guide-version-error" />}
      {selected && versionLoading && !draft && (
        <p className="text-sm text-gray-500 flex items-center gap-2" aria-busy="true"><Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Loading version…</p>
      )}
      {photoFieldsError && <ErrorLine message={photoFieldsError} />}

      {selected && draft && version && (
        <>
          <VisibilityGuideEditorGrid
            key={version.id}
            grid={grid}
            onChange={(update) => applyGridUpdate(version.id, update)}
            onUploadBusy={onUploadBusy}
            readOnly={readOnly}
            outletValues={outletValues}
            outletValuesPending={outletValuesPending}
            outletValuesError={outletValuesError && (
              <ErrorLine message={outletValuesError} onRetry={() => void loadOutletValues(selectedId)} testId="guide-outlet-values-error" />
            )}
            photoFields={photoFields}
          />

          {!readOnly && (
            <div className="sticky bottom-0 z-10 -mx-1 rounded-xl border border-gray-200 bg-white/95 px-3 py-2 shadow-sm space-y-2" data-testid="guide-save-bar">
              {saveErrors.length > 0 && (
                <div role="alert" className="text-xs text-red-800">
                  <p className="font-medium">Fix these before saving:</p>
                  <ul className="list-disc pl-4">{saveErrors.map((e) => <li key={e}>{e}</li>)}</ul>
                </div>
              )}
              {saveError && <ErrorLine message={saveError} />}
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={primaryBtnCls} disabled={!dirty || saving || gridConflict || uploads > 0} onClick={() => void save()}>
                  {saving || uploads > 0 ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <Save className="w-3.5 h-3.5" aria-hidden />}
                  {saving ? 'Saving…' : uploads > 0 ? 'Uploading image…' : 'Save version'}
                </button>
                <button type="button" className={btnCls} disabled={!dirty || saving || uploads > 0}
                  onClick={() => { setDraft(version.grid); setDirty(false); setSaveErrors([]); setSaveError(null); }}>
                  Discard changes
                </button>
                <span aria-live="polite" className="text-xs text-gray-600">
                  {dirty ? 'Unsaved changes' : savedNote ?? `Last changed ${new Date(version.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}${version.updatedByName ? ` by ${version.updatedByName}` : ''}`}
                </span>
              </div>
            </div>
          )}
        </>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {selected && (
          <UnmappedStatesPanel unmapped={unmapped} missing={outletValues?.missing ?? null} basedOnDraft={dirty} loading={outletValuesLoading} />
        )}
        <GuidePreviewPanel outletValues={outletValues} currentMonth={currentMonth} dirty={dirty} />
      </div>

      <VisibilityGuideEditorCampaigns
        campaigns={overview.campaigns}
        currentMonth={currentMonth}
        brands={grid.brands}
        posmTypes={grid.posmTypes.length ? grid.posmTypes : DEFAULT_GUIDE_POSM_TYPES}
        photoSlots={overview.photoSlots ?? GUIDE_MAX_PHOTO_SLOTS}
        outletValues={outletValues}
        outletValuesPending={outletValuesPending}
        onChanged={async () => { setHistoryKey((k) => k + 1); await loadOverview({ keepSelection: selectedId }); }}
        onDirtyChange={setCampaignDirty}
      />

      <GuideHistoryPanel refreshKey={historyKey} />
    </div>
  );
}
