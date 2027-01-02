'use client';

/**
 * VisibilityConfigEditor — the GIFSY_ADMIN per-tenant Visibility (POSM) capture
 * configuration surface (VISIBILITY-POSM-DESIGN.md D5/D6/D8/D10). Round-trips the
 * single per-tenant `visibilityConfig` block on open and re-hydrates it:
 *
 *   - outletScope        : which OutletType.code values are in scope (checkbox set).
 *   - frequencyPerMonth  : 1–4 captures/month → windows (with a live window preview).
 *   - allowedSalesLevels : which SalesHierarchyLevel.code values may capture.
 *   - geoFence           : { enabled, radiusMeters } capture geo-fence policy.
 *   - programs / subPrograms (APPLIES-TO, optional): narrow the in-scope outlet types further by
 *     Outlet.programName / programCategory; empty = every program / sub-program (D12).
 *   - salesPhotoViewLevels (optional, tenant-scoped): which levels see their team's photos in the
 *     sales app; none ticked = OFF.
 *   - allowApproveOverride (optional, tenant-scoped, default OFF): reviewers may approve a capture whose photo
 *     was rejected ("Approve anyway"), recorded as an override.
 *   - overrideGraceDays (optional, tenant-scoped, default 0, owner-only): days after a window closes during which the
 *     override is still allowed (0–10).
 *   - campaigns (optional, per-tenant switch, default OFF — VISIBILITY-CAMPAIGNS-DESIGN.md): Gifsy Admin only, needs
 *     frequency 1 (the server refuses otherwise; its reason is shown). Sent only when changed, like the override.
 *
 * The WHOLE block is saved via `visibilityApi.setConfig` (REPLACE-WHOLE PUT /config).
 * Cloned-and-adapted from the Scheme admin UX; it does NOT import the scheme feature.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Save, AlertCircle, CheckCircle, Loader2, MapPin, Layers, CalendarClock, Users, Camera, ShieldCheck, Flag,
} from 'lucide-react';
import { visibilityApi } from '@/lib/visibility';
import { formCapturesLocation, type VisibilityConfig } from '@/lib/visibility-types';
import { MASTER_OUTLET_TYPES } from '@/lib/platform/outlet-types';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';
import { ROLE_LABELS, type SalesRole } from '@/lib/sales-role';
import { WINDOW_STARTS } from '@/lib/visibility-window';
import { ScopeMultiSelect } from '@/components/admin/scope-multi-select';
import { MatchingOutletCount, ScopeOptionsStatus } from '@/components/admin/applies-to-fields';
import { useScopeOptions, valueOptions } from '@/lib/kpi-scope';
import { useIsGifsyAdmin } from '@/lib/use-is-gifsy-admin';
import { refreshGifsySettings } from '@/lib/gifsy-settings';
import { visibilityCampaignsApi, type CampaignSwitchSummary } from '@/lib/visibility-campaigns';
import { formatCampaignCount } from '@/lib/visibility-campaigns-shared';

const SALES_LEVELS: SalesRole[] = ['XSR', 'SO', 'ASM', 'RSM', 'ZNM', 'NSM'];

const DEFAULT_CONFIG: VisibilityConfig = {
  outletScope: [],
  frequencyPerMonth: 1,
  allowedSalesLevels: [],
  geoFence: { enabled: false, radiusMeters: 50 },
  programs: [],
  subPrograms: [],
};

/** Override grace days as stored: an integer 0–10, anything else = 0 (same rule as the API reader). */
const graceOf = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10 ? (v as number) : 0);

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Human window preview for a frequency, e.g. 2× → "[1–15] [16–end]" (D6). */
export function describeWindows(freq: number): string {
  const starts = WINDOW_STARTS[freq as 1 | 2 | 3 | 4];
  if (!starts) return '';
  return starts
    .map((start, i) => {
      const isLast = i === starts.length - 1;
      const end = isLast ? 'end' : String(starts[i + 1] - 1);
      return `[${start}–${end}]`;
    })
    .join(' ');
}

/** The summary only when every number is really there (anything else = "could not be loaded", never "0"). */
function validSwitchSummary(s: unknown): CampaignSwitchSummary | null {
  if (!s || typeof s !== 'object') return null;
  const o = s as Record<string, unknown>;
  const ok = ['liveCampaigns', 'liveOutlets', 'heldCaptures'].every((k) => typeof o[k] === 'number' && Number.isFinite(o[k]));
  return ok ? (o as unknown as CampaignSwitchSummary) : null;
}

/**
 * The question asked before a save that turns visibility campaigns on / off. `summary` null = the numbers could not be
 * loaded (the question is still asked, and says so).
 */
export function campaignsSwitchQuestion(turningOn: boolean, summary: CampaignSwitchSummary | null): string {
  const n = formatCampaignCount;
  const noNumbers = 'The current numbers could not be loaded.';
  if (turningOn) {
    const live = !summary
      ? noNumbers
      : summary.liveCampaigns === 0
        ? 'There are no live campaigns yet — reps keep seeing their standing outlets; campaign outlets appear once you add them.'
        : `Right now ${summary.liveCampaigns === 1 ? '1 live campaign has' : `${n(summary.liveCampaigns)} live campaigns have`} ${summary.liveOutlets === 1 ? '1 outlet' : `${n(summary.liveOutlets)} outlets`}.`;
    // Campaigns are ADDITIVE (owner 2027-01-01): standing outlets always stay; a campaign adds its outlets for its months.
    return [
      'Turn ON visibility campaigns for this client?',
      'Reps keep seeing their standing outlets. From this month on, the outlets in each live campaign are added to reps’ visibility lists for that campaign’s months.',
      // TWO CAPTURE STREAMS (owner 2027-01-01).
      'An outlet that is already a standing outlet and is added to a campaign is captured twice that month: once for standing and once for the campaign.',
      live,
      'This month is recorded as a campaign month; months before it stay exactly as they were in reports, Excel and points.',
    ].join('\n\n');
  }
  // Owner decision 2027-01-02: after a switch-off Deoleo KEEPS reviewing (the audit queue stays; Gifsy stays view-only),
  // so held captures stay visible and waiting for head office — the hold line only states the count.
  const held = !summary
    ? `${noNumbers}`
    : summary.heldCaptures === 0
      ? 'No captures are on hold.'
      : `${summary.heldCaptures === 1 ? '1 capture is' : `${n(summary.heldCaptures)} captures are`} on hold — still waiting for head office.`;
  return [
    'Turn OFF visibility campaigns for this client?',
    "Campaign outlets stop being added from this month; standing outlets are unchanged. Deoleo's Visibility Auditor and head office keep reviewing all photos (Gifsy stays view-only). Past campaign months keep their campaign outlets in reports, Excel and points.",
    held,
    'Captures already taken stay recorded.',
  ].join('\n\n');
}

export function VisibilityConfigEditor() {
  // Per-tenant outlet-type display names (Bajaj SSS→"RLP"); the CODE stays as secondary text on this config screen.
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const [config, setConfig] = useState<VisibilityConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  // Whether the ACTIVE capture form actually produces a device location on submit (D10).
  // null = not yet known / no form authored. Used to warn+block when geo-fence is on but
  // the form captures no GPS (which would silently defeat the fence).
  const [formHasLocation, setFormHasLocation] = useState<boolean | null>(null);
  // Approve-override (audit #4/#5): owner-only (GIFSY_ADMIN — the API enforces; this only disables the toggle), and sent
  // ONLY when changed in this session — otherwise the key is omitted and the server keeps the stored value, so a stale
  // tab saving other settings can never flip it back.
  const isOwner = useIsGifsyAdmin();
  const [loadedOverride, setLoadedOverride] = useState(false);
  // Override grace (owner 2027-01-01): same rules as the switch — owner-only, sent ONLY when changed.
  const [loadedGrace, setLoadedGrace] = useState(0);
  const graceDays = config.overrideGraceDays ?? 0;
  // Visibility campaigns switch (VISIBILITY-CAMPAIGNS-DESIGN.md): same owner-only + send-only-when-changed rules.
  const [loadedCampaigns, setLoadedCampaigns] = useState(false);

  const hydrate = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    // Load the config AND the active form together (the geo-fence cross-check needs both).
    const [res, formRes] = await Promise.all([
      visibilityApi.getConfig(),
      visibilityApi.getForm(),
    ]);
    if (res.success) {
      const d = res.data ?? null;
      setConfig({
        outletScope: Array.isArray(d?.outletScope) ? d!.outletScope : [],
        frequencyPerMonth: d?.frequencyPerMonth ?? 1,
        allowedSalesLevels: Array.isArray(d?.allowedSalesLevels) ? d!.allowedSalesLevels : [],
        geoFence: {
          enabled: !!d?.geoFence?.enabled,
          radiusMeters: d?.geoFence?.radiusMeters ?? 50,
        },
        programs: strList(d?.programs),
        subPrograms: strList(d?.subPrograms),
        salesPhotoViewLevels: strList(d?.salesPhotoViewLevels),
        allowApproveOverride: d?.allowApproveOverride === true,
        overrideGraceDays: graceOf(d?.overrideGraceDays),
        campaigns: d?.campaigns === true,
      });
      setLoadedOverride(d?.allowApproveOverride === true);
      setLoadedGrace(graceOf(d?.overrideGraceDays));
      setLoadedCampaigns(d?.campaigns === true);
    } else {
      setLoadError(res.error);
    }
    setFormHasLocation(
      formRes.success && formRes.data?.formSchema
        ? formCapturesLocation(formRes.data.formSchema)
        : null,
    );
    setLoading(false);
  }, []);

  useEffect(() => { void hydrate(); }, [hydrate]);

  const toggleScope = (code: string) =>
    setConfig((c) => ({
      ...c,
      outletScope: c.outletScope.includes(code)
        ? c.outletScope.filter((x) => x !== code)
        : [...c.outletScope, code],
    }));

  const toggleLevel = (code: string) =>
    setConfig((c) => ({
      ...c,
      allowedSalesLevels: c.allowedSalesLevels.includes(code)
        ? c.allowedSalesLevels.filter((x) => x !== code)
        : [...c.allowedSalesLevels, code],
    }));

  const photoLevels = config.salesPhotoViewLevels ?? [];
  // The tenant's REAL sales levels (A4) — the only codes offered for "who sees team photos". A stored code that is no
  // longer a level still shows (so it can be unticked); the backend refuses an unknown code on save.
  const [tenantLevels, setTenantLevels] = useState<Array<{ code: string; name: string }> | null>(null);
  const [levelsError, setLevelsError] = useState<string | null>(null);
  const [levelsAttempt, setLevelsAttempt] = useState(0);
  useEffect(() => {
    if (loading || loadError) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => visibilityApi.getSalesLevels())
      .then((r) => {
        if (cancelled) return;
        if (r.success) { setTenantLevels(r.data?.levels ?? []); setLevelsError(null); }
        else setLevelsError(r.error || "Couldn't load this client's sales levels.");
      })
      .catch(() => { if (!cancelled) setLevelsError("Couldn't load this client's sales levels."); });
    return () => { cancelled = true; };
  }, [loading, loadError, levelsAttempt]);
  const photoLevelOptions = useMemo(() => {
    const opts = (tenantLevels ?? []).map((l) => ({ code: l.code, name: l.name, stale: false }));
    for (const c of photoLevels) {
      if (!opts.some((o) => o.code === c)) opts.push({ code: c, name: tenantLevels ? 'not a sales level now' : '', stale: !!tenantLevels });
    }
    return opts;
  }, [tenantLevels, photoLevels]);
  const togglePhotoLevel = (code: string) =>
    setConfig((c) => {
      const cur = c.salesPhotoViewLevels ?? [];
      return { ...c, salesPhotoViewLevels: cur.includes(code) ? cur.filter((x) => x !== code) : [...cur, code] };
    });

  const scopeOpts = useScopeOptions(!loading && !loadError);
  const programs = config.programs ?? [];
  const subPrograms = config.subPrograms ?? [];
  const optsLoaded = Boolean(scopeOpts.data);

  const windowPreview = useMemo(() => describeWindows(config.frequencyPerMonth), [config.frequencyPerMonth]);

  // Geo-fence enabled but the active form produces NO device location = the fence can never
  // be evaluated → it silently passes everything (defeats D10). Warn + block save.
  const geoFenceNeedsGps = config.geoFence.enabled && formHasLocation === false;
  const campaignsChanged = (config.campaigns === true) !== loadedCampaigns;
  // Campaigns need exactly one capture a month (the server refuses otherwise — this only warns ahead of it).
  const campaignsFrequencyClash = config.campaigns === true && config.frequencyPerMonth !== 1;

  const save = async () => {
    setMsg(null);
    if (config.outletScope.length === 0) { setMsg({ kind: 'err', text: 'Select at least one outlet type in scope.' }); return; }
    if (config.allowedSalesLevels.length === 0) { setMsg({ kind: 'err', text: 'Select at least one sales level that may capture.' }); return; }
    const radius = Number(config.geoFence.radiusMeters);
    if (config.geoFence.enabled && (!isFinite(radius) || radius <= 0)) {
      setMsg({ kind: 'err', text: 'Geo-fence radius must be a positive number of metres.' }); return;
    }
    if (geoFenceNeedsGps) {
      setMsg({ kind: 'err', text: 'Geo-fence is on but the capture form records no location. On the Form tab, tick "Capture location with this photo" and "This photo must be inside the geo-fence" on a Camera field (or add a GPS field), or turn the geo-fence off.' });
      return;
    }
    setSaving(true);
    // Turning the campaigns switch on / off changes what reps see — confirm it first, with the live numbers (only when
    // the switch itself changed; a save that leaves it alone — every other tenant — asks nothing). At 2× a month the
    // server refuses the switch anyway (warned above), so nothing would change → no question then.
    if (campaignsChanged && !campaignsFrequencyClash) {
      const summary = await visibilityCampaignsApi.switchSummary().catch(() => null);
      const ok = window.confirm(campaignsSwitchQuestion(config.campaigns === true, validSwitchSummary(summary?.success ? summary.data : null)));
      if (!ok) { setSaving(false); return; }
    }
    const res = await visibilityApi.setConfig({
      outletScope: config.outletScope,
      frequencyPerMonth: config.frequencyPerMonth,
      allowedSalesLevels: config.allowedSalesLevels,
      geoFence: { enabled: config.geoFence.enabled, radiusMeters: radius },
      programs,
      subPrograms,
      // Sales photo view: an empty list = OFF (the backend then stores no key at all).
      salesPhotoViewLevels: photoLevels,
      // Approve-override: sent ONLY when changed here (absent → the server keeps the stored value).
      ...((config.allowApproveOverride === true) !== loadedOverride
        ? { allowApproveOverride: config.allowApproveOverride === true }
        : {}),
      // Override grace: sent ONLY when changed here (absent → the server keeps the stored value).
      ...(graceDays !== loadedGrace ? { overrideGraceDays: graceDays } : {}),
      // Campaigns switch: sent ONLY when changed here (absent → the server keeps the stored value).
      ...(campaignsChanged ? { campaigns: config.campaigns === true } : {}),
    });
    setSaving(false);
    if (res.success) {
      // The saved value is now the baseline (a second save without touching the toggle omits it again).
      setLoadedOverride(config.allowApproveOverride === true);
      setLoadedGrace(graceDays);
      setLoadedCampaigns(config.campaigns === true);
      setMsg({ kind: 'ok', text: 'Visibility configuration saved.' });
      // The Campaigns tab / screens follow the tenant settings — refresh them so the change shows now.
      if (campaignsChanged) void refreshGifsySettings({ force: true });
    }
    else setMsg({ kind: 'err', text: res.error });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="w-6 h-6 text-gray-300 animate-spin" aria-label="Loading" />
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="py-12 text-center">
        <p className="text-sm text-red-500">{loadError}</p>
        <button onClick={hydrate} className="mt-3 text-xs text-[var(--brand-primary)] hover:underline">Retry</button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Outlet scope */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Outlet scope</p>
        </div>
        <p className="text-xs text-gray-500">Which outlet types must capture visibility proof. Only enabled types capture.</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {MASTER_OUTLET_TYPES.map((t) => {
            const on = config.outletScope.includes(t.code);
            return (
              <label key={t.code}
                className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${on ? 'border-[var(--brand-primary)] bg-green-50' : 'border-gray-200 hover:border-gray-300'}`}>
                <input type="checkbox" checked={on} onChange={() => toggleScope(t.code)}
                  aria-label={t.code} className="w-3.5 h-3.5 accent-[var(--brand-primary)]" />
                <span className="text-xs font-medium text-gray-700">{outletTypeLabel(t.code, t.name)}</span>
                {t.code !== outletTypeLabel(t.code, t.name) && <span className="text-[10px] font-mono text-gray-400">{t.code}</span>}
              </label>
            );
          })}
        </div>
      </div>

      {/* Program / Sub-Program narrowing (APPLIES-TO, optional) */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3" data-testid="visibility-program-scope">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Narrow by program (optional)</p>
        </div>
        <p className="text-xs text-gray-500">
          Only outlets of the types above that are also in these programs / sub-programs must capture.
          Leave a list empty for every program / sub-program.
        </p>
        <ScopeOptionsStatus loading={scopeOpts.loading && !optsLoaded} error={scopeOpts.error} onRetry={scopeOpts.retry} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <ScopeMultiSelect label="Programs (optional)" values={programs}
            options={valueOptions(scopeOpts.data?.programs ?? [])}
            staleSuffix={optsLoaded ? '(not offered now)' : ''}
            emptyText={scopeOpts.loading ? 'Loading…' : scopeOpts.error ? 'List unavailable.' : 'No programs yet.'}
            onChange={(v) => setConfig((c) => ({ ...c, programs: v }))} />
          <ScopeMultiSelect label="Sub-Programs (optional)" values={subPrograms}
            options={valueOptions(scopeOpts.data?.subPrograms ?? [])}
            staleSuffix={optsLoaded ? '(not offered now)' : ''}
            emptyText={scopeOpts.loading ? 'Loading…' : scopeOpts.error ? 'List unavailable.' : 'No sub-programs yet.'}
            onChange={(v) => setConfig((c) => ({ ...c, subPrograms: v }))} />
        </div>
        {config.outletScope.length > 0 && (
          <MatchingOutletCount
            scope={{ outletTypes: config.outletScope, programs, subPrograms }}
            testId="visibility-scope-count"
          />
        )}
      </div>

      {/* Frequency */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <CalendarClock className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Capture frequency</p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <select value={config.frequencyPerMonth}
            onChange={(e) => setConfig((c) => ({ ...c, frequencyPerMonth: Number(e.target.value) }))}
            aria-label="Captures per month"
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]">
            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}× per month</option>)}
          </select>
          <p className="text-xs text-gray-500">
            Windows this month: <span className="font-mono text-gray-700">{windowPreview}</span>
          </p>
        </div>
        <p className="text-[11px] text-gray-400">A window is satisfied only by an approved capture; a missed window stays missed (late captures are flagged).</p>
      </div>

      {/* Allowed sales levels */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Users className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Who may capture</p>
        </div>
        <p className="text-xs text-gray-500">Sales levels allowed to capture (plus any manager for an outlet in their downline).</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {SALES_LEVELS.map((code) => {
            const on = config.allowedSalesLevels.includes(code);
            return (
              <label key={code}
                className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${on ? 'border-[var(--brand-primary)] bg-green-50' : 'border-gray-200 hover:border-gray-300'}`}>
                <input type="checkbox" checked={on} onChange={() => toggleLevel(code)}
                  aria-label={code} className="w-3.5 h-3.5 accent-[var(--brand-primary)]" />
                <span className="text-xs font-semibold text-gray-700">{code}</span>
                <span className="text-[10px] text-gray-400 truncate">{ROLE_LABELS[code]}</span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Sales photo view (tenant-scoped; none ticked = OFF) */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3" data-testid="visibility-photo-view-levels">
        <div className="flex items-center gap-2">
          <Camera className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Who sees team photos in the sales app</p>
        </div>
        <p className="text-xs text-gray-500">
          Sales users at these levels can see this month&apos;s visibility photos — with Approved / Needs re-take /
          Waiting — for outlets in their own team. Leave all unticked to keep photos visible only to Gifsy and the
          client admin.
        </p>
        {levelsError && (
          <p className="text-[11px] text-red-600" data-testid="photo-levels-error">
            {levelsError}{' '}
            <button type="button" onClick={() => { setLevelsError(null); setTenantLevels(null); setLevelsAttempt((n) => n + 1); }}
              className="underline font-semibold">Retry</button>
          </p>
        )}
        {!tenantLevels && !levelsError && <p className="text-[11px] text-gray-400">Loading sales levels…</p>}
        {tenantLevels && tenantLevels.length === 0 && (
          <p className="text-[11px] text-gray-500">This client has no sales levels set up yet.</p>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {photoLevelOptions.map(({ code, name, stale }) => {
            const on = photoLevels.includes(code);
            return (
              <label key={code}
                className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${on ? 'border-[var(--brand-primary)] bg-green-50' : 'border-gray-200 hover:border-gray-300'}`}>
                <input type="checkbox" checked={on} onChange={() => togglePhotoLevel(code)}
                  aria-label={`View photos: ${code}`} className="w-3.5 h-3.5 accent-[var(--brand-primary)]" />
                <span className="text-xs font-semibold text-gray-700">{code}</span>
                <span className={`text-[10px] truncate ${stale ? 'text-red-500' : 'text-gray-400'}`}>{name}</span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Geo-fence */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <MapPin className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Geo-fence</p>
        </div>
        <label className="flex items-start gap-3 cursor-pointer">
          <button type="button" aria-pressed={config.geoFence.enabled} aria-label="Enable geo-fence"
            onClick={() => setConfig((c) => ({ ...c, geoFence: { ...c.geoFence, enabled: !c.geoFence.enabled } }))}
            className={`w-9 h-5 rounded-full transition-colors flex-shrink-0 mt-0.5 relative ${config.geoFence.enabled ? 'bg-[var(--brand-primary)]' : 'bg-gray-200'}`}>
            <div className={`w-4 h-4 bg-white rounded-full absolute top-0.5 shadow transition-all ${config.geoFence.enabled ? 'left-4' : 'left-0.5'}`} />
          </button>
          <div>
            <p className="text-xs font-medium text-gray-800">Enforce a capture geo-fence</p>
            <p className="text-[11px] text-gray-500">Block a capture taken beyond the radius from the outlet&apos;s registered store-board location. Outlets without a reference geo are allowed but flagged &quot;unverifiable&quot;.</p>
          </div>
        </label>
        {config.geoFence.enabled && (
          <div className="flex items-center gap-2 pl-12">
            <label className="text-xs text-gray-600">Radius</label>
            <input type="number" min={1} value={config.geoFence.radiusMeters}
              onChange={(e) => setConfig((c) => ({ ...c, geoFence: { ...c.geoFence, radiusMeters: Number(e.target.value) } }))}
              aria-label="Geo-fence radius (metres)"
              className="w-24 border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]" />
            <span className="text-xs text-gray-500">metres (suggested 50 m)</span>
          </div>
        )}
        {geoFenceNeedsGps && (
          <div data-testid="geo-fence-no-gps-warning"
            className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2.5">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <p className="text-[11px] text-red-700">
              The geo-fence is enabled but the active capture form records <strong>no device location</strong>
              &nbsp;— it can never be checked, so every capture would silently pass. On the <strong>Form</strong> tab,
              tick &quot;Capture location with this photo&quot; and &quot;This photo must be inside the geo-fence&quot; on a
              Camera field (or add a GPS field), or disable the geo-fence. Saving is blocked until then.
            </p>
          </div>
        )}
      </div>

      {/* Review: approve-override (tenant-scoped; OFF by default) */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3" data-testid="visibility-approve-override">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-semibold text-gray-800">Review</p>
        </div>
        <label className={`flex items-start gap-3 ${isOwner ? 'cursor-pointer' : 'cursor-not-allowed'}`}>
          <button type="button" aria-pressed={config.allowApproveOverride === true}
            aria-label="Allow reviewers to approve a rejected photo (override)"
            disabled={!isOwner}
            aria-describedby={!isOwner ? 'approve-override-owner-only' : undefined}
            onClick={() => setConfig((c) => ({ ...c, allowApproveOverride: !(c.allowApproveOverride === true) }))}
            className={`w-9 h-5 rounded-full transition-colors flex-shrink-0 mt-0.5 relative disabled:opacity-60 ${config.allowApproveOverride ? 'bg-[var(--brand-primary)]' : 'bg-gray-200'}`}>
            <div className={`w-4 h-4 bg-white rounded-full absolute top-0.5 shadow transition-all ${config.allowApproveOverride ? 'left-4' : 'left-0.5'}`} />
          </button>
          <div>
            <p className="text-xs font-medium text-gray-800">Allow reviewers to approve a rejected photo (override)</p>
            <p className="text-[11px] text-gray-500">The review screen shows &quot;Approve anyway&quot; on a capture with a rejected photo; approving it counts the visibility (payout follows as normal) and is recorded in the review history as an override.</p>
            {!isOwner && (
              <p id="approve-override-owner-only" className="text-[11px] text-gray-600 mt-0.5" data-testid="approve-override-owner-only">
                Only a Gifsy Admin can turn this on or off. Saving this page keeps the current setting.
              </p>
            )}
          </div>
        </label>
        {/* Override grace (owner 2027-01-01): days after a window closes during which "Approve anyway" still works. */}
        <div className="flex items-start gap-3 pl-12" data-testid="visibility-override-grace">
          <div className="space-y-1">
            <label htmlFor="override-grace-days" className="text-xs font-medium text-gray-800">
              Override grace period (days after the window closes)
            </label>
            <div className="flex items-center gap-2">
              <select id="override-grace-days" value={graceDays} disabled={!isOwner}
                aria-describedby="override-grace-help"
                onChange={(e) => setConfig((c) => ({ ...c, overrideGraceDays: Number(e.target.value) }))}
                className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)] disabled:opacity-60 disabled:cursor-not-allowed">
                {Array.from({ length: 11 }, (_, n) => (
                  <option key={n} value={n}>{n === 0 ? '0 — none' : `${n} day${n === 1 ? '' : 's'}`}</option>
                ))}
              </select>
            </div>
            <p id="override-grace-help" className="text-[11px] text-gray-500">
              &quot;Approve anyway&quot; stays available for this many days after a window closes (until 11:59 pm IST on
              the last grace day); 0 = only while the window is open. Applies only when the override above is on.
              Compute the month&apos;s points only after the grace period ends.
              {!isOwner && ' Only a Gifsy Admin can change this.'}
            </p>
          </div>
        </div>
      </div>

      {/* Visibility campaigns (per-tenant switch, OFF by default; Gifsy Admin only; needs 1 capture a month) */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3" data-testid="visibility-campaigns-switch">
        <div className="flex items-center gap-2">
          <Flag className="w-4 h-4 text-[var(--brand-primary)]" aria-hidden />
          <p className="text-sm font-semibold text-gray-800">Visibility campaigns</p>
        </div>
        <label className={`flex items-start gap-3 ${isOwner ? 'cursor-pointer' : 'cursor-not-allowed'}`}>
          <button type="button" aria-pressed={config.campaigns === true}
            aria-label="Turn on visibility campaigns"
            disabled={!isOwner}
            aria-describedby={!isOwner ? 'campaigns-owner-only' : undefined}
            onClick={() => setConfig((c) => ({ ...c, campaigns: !(c.campaigns === true) }))}
            className={`w-9 h-5 rounded-full transition-colors flex-shrink-0 mt-0.5 relative disabled:opacity-60 ${config.campaigns ? 'bg-[var(--brand-primary)]' : 'bg-gray-200'}`}>
            <div className={`w-4 h-4 bg-white rounded-full absolute top-0.5 shadow transition-all ${config.campaigns ? 'left-4' : 'left-0.5'}`} />
          </button>
          <div>
            <p className="text-xs font-medium text-gray-800">Live campaigns add outlets to reps’ visibility lists</p>
            <p className="text-[11px] text-gray-500">
              When on, reps keep capturing their standing outlets, and the outlets in each live visibility campaign are
              added to their lists for the campaign&apos;s months (one capture a month; an outlet in both is captured
              once, with the campaign&apos;s own photo form). The client&apos;s head office can create and manage
              campaigns. When off, nothing about visibility changes.
            </p>
            {!isOwner && (
              <p id="campaigns-owner-only" className="text-[11px] text-gray-600 mt-0.5" data-testid="campaigns-owner-only">
                Only a Gifsy Admin can turn this on or off. Saving this page keeps the current setting.
              </p>
            )}
          </div>
        </label>
        {campaignsFrequencyClash && (
          <p role="status" data-testid="campaigns-frequency-warning"
            className="flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden />
            Campaigns need one capture a month. Set Capture frequency to 1 — saving with {config.frequencyPerMonth}× will be refused.
          </p>
        )}
      </div>

      {msg && (
        <p role={msg.kind === 'err' ? 'alert' : 'status'} className={`text-xs flex items-center gap-1.5 ${msg.kind === 'ok' ? 'text-green-600' : 'text-red-500'}`}>
          {msg.kind === 'ok' ? <CheckCircle className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}{msg.text}
        </p>
      )}

      <div className="flex justify-end">
        <button onClick={save} disabled={saving || geoFenceNeedsGps}
          className="flex items-center gap-2 px-5 py-2.5 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {saving ? 'Saving…' : 'Save configuration'}
        </button>
      </div>
    </div>
  );
}

export default VisibilityConfigEditor;
