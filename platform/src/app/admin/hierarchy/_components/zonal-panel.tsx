'use client';

/**
 * Zonal admin panel on the Employee hierarchy page (ZTMSE phase 1, owner-approved ⚠️ PLATFORM-WIDE 2026-12-10).
 *
 * A zonal admin (each client names it — Pladis: "ZTMSE") is a SIDE position beside the ZNM: never a row of the chain
 * table / chain file. Head office (or Gifsy) turns the role on and names it, adds people (ID, name, phone, zone = a
 * ZNM), and changes a person's zone. The person's login can only use the scratch-card portal and view wheel results; their
 * reporting line is always the NSM above their zone (set by the server). Edit name / phone / mark vacant uses the shared edit dialog.
 *
 * Shown only when the API sends a `zonal` block (the role is on, or the tenant has scratch cards or Spin the Wheel) —
 * every other tenant's page is unchanged.
 */

import React, { useState } from 'react';
import { Loader2, MapPin, SquarePen, UserPlus } from 'lucide-react';
import type { HierarchyZonalPanel, HierarchyZonalRow } from '@/types';
import { zoneStatusText, type ZoneStatus } from '@/lib/zonal';

export const ZONAL_LEVEL_URL = '/api/admin/hierarchy-config/zonal-level';
export const ZONAL_EMPLOYEE_URL = '/api/admin/hierarchy-config/zonal-employee';
export const ZONAL_ZONE_URL = '/api/admin/hierarchy-config/zonal-zone';

export interface ZnmOption {
  code: string;
  name: string | null;
  vacant: boolean;
}

type CallResult = { ok: true; data: Record<string, unknown> | null } | { ok: false; error: string };

async function call(method: 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<CallResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, error: `Could not reach the server: ${err instanceof Error ? err.message : String(err)}` };
  }
  let json: { success?: boolean; data?: Record<string, unknown>; error?: string; message?: string } = {};
  try { json = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok || json.success === false) {
    return { ok: false, error: json.error || json.message || `Request failed (HTTP ${res.status}). Please try again.` };
  }
  return { ok: true, data: json.data ?? null };
}

function zoneBadgeClass(status: ZoneStatus): string {
  return status === 'OK'
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : 'bg-amber-50 text-amber-800 border-amber-200';
}

function znmText(o: ZnmOption): string {
  return o.vacant ? `${o.code} (vacant)` : o.name ? `${o.code} — ${o.name}` : o.code;
}

export function ZonalPanel({
  zonal,
  znmOptions,
  znmLabel,
  onReload,
  onEdit,
  editingCode,
}: {
  zonal: HierarchyZonalPanel;
  znmOptions: ZnmOption[];
  /** The tenant's display label for the ZNM rung (Bajaj: "ZH"). */
  znmLabel: string;
  /** Re-read GET /admin/hierarchy-config; resolves false when the list could not be refreshed. */
  onReload: () => Promise<boolean>;
  /** Open the shared edit dialog for this employee code (name / phone / vacate). */
  onEdit: (code: string) => void;
  editingCode: string | null;
}) {
  const label = zonal.label;
  // `usedFor` is sent only when Spin the Wheel is on; without it every word below is the scratch-card original.
  const wheel = zonal.usedFor?.includes('SPIN_WHEEL') ?? false;
  const cards = !wheel || (zonal.usedFor?.includes('SCRATCH_CARDS') ?? false);
  const purpose = !wheel ? 'scratch cards' : cards ? 'scratch cards and Spin the Wheel' : 'Spin the Wheel';
  const duties = !wheel
    ? "gives cards from their own stock, takes unused cards back, and sees the zone's reports. They never redeem or approve."
    : cards
      ? "gives cards from their own stock, takes unused cards back, and sees the zone's card reports and wheel results. They never redeem or approve."
      : "sees the zone's wheel results. They can only view.";
  // Cards still held from before scratch cards were switched off stay visible.
  const showCards = cards || zonal.rows.some((r) => r.cardsHeld > 0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState(zonal.enabled ? zonal.label : '');
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ code: '', name: '', phone: '', znm: '' });
  const [zoneEdit, setZoneEdit] = useState<{ code: string; znm: string } | null>(null);
  // Zone change = preview first (dry run, nothing saved); a warning is confirmed before the real save.
  const [zoneConfirm, setZoneConfirm] = useState<{ code: string; znm: string; warning: string } | null>(null);

  async function saveZone(code: string, znm: string) {
    void run(
      `zone-${code}`,
      () => call('PUT', ZONAL_ZONE_URL, { zonalEmployeeCode: code, znmEmployeeCode: znm || null }),
      (d) => (typeof d?.warning === 'string' ? `Zone saved. ${d.warning}` : 'Zone saved.'),
    ).then((ok) => { if (ok) { setZoneEdit(null); setZoneConfirm(null); } });
  }

  async function previewZone(code: string, znm: string) {
    setBusy(`zone-${code}`);
    setError(null);
    setNotice(null);
    const r = await call('PUT', ZONAL_ZONE_URL, { zonalEmployeeCode: code, znmEmployeeCode: znm || null, dryRun: true });
    setBusy(null);
    if (!r.ok) { setError(r.error); return; }
    const warning = typeof r.data?.warning === 'string' ? r.data.warning : null;
    if (warning) setZoneConfirm({ code, znm, warning });
    else void saveZone(code, znm);
  }

  async function run(key: string, fn: () => Promise<CallResult>, success: (r: Record<string, unknown> | null) => string | null) {
    setBusy(key);
    setError(null);
    setNotice(null);
    const r = await fn();
    if (!r.ok) {
      setError(r.error);
      setBusy(null);
      return false;
    }
    const msg = success(r.data);
    const reloaded = await onReload();
    setNotice(reloaded ? msg : `${msg ?? 'Saved.'} The list could not be refreshed — reload the page to see it.`);
    setBusy(null);
    return true;
  }

  const phoneOk = /^\d{10}$/.test(form.phone.trim());
  const addDisabled = busy !== null || !form.code.trim() || !form.name.trim() || !phoneOk;

  return (
    <section
      data-testid="zonal-panel"
      aria-labelledby="zonal-panel-title"
      className="bg-white rounded-xl border border-gray-200 overflow-hidden"
    >
      <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2 flex-wrap">
        <MapPin className="h-4 w-4 text-gray-500" aria-hidden="true" />
        <h2 id="zonal-panel-title" className="text-sm font-semibold text-gray-800">
          {zonal.enabled ? `${label}s` : 'Zonal admins'}
        </h2>
        <p className="text-xs text-gray-500 basis-full">
          {zonal.enabled
            ? `A ${label} looks after one ${znmLabel}'s zone (the ${znmLabel} and everyone under them) for ${purpose}: ${duties} They are not part of the chain file.`
            : `A zonal admin looks after one zone for ${purpose}. Turn the role on and give it the name your team uses (for example “ZTMSE”).`}
        </p>
      </div>

      <div className="px-4 py-3 space-y-3">
        {error && (
          <p role="alert" data-testid="zonal-error" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" data-testid="zonal-notice" className="text-sm text-gray-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            {notice}
          </p>
        )}

        {/* Turn on / rename / turn off */}
        {!zonal.enabled || renaming ? (
          <form
            className="flex items-end gap-2 flex-wrap"
            onSubmit={(e) => {
              e.preventDefault();
              void run('label', () => call('POST', ZONAL_LEVEL_URL, { label: labelDraft.trim() }), () =>
                zonal.enabled ? 'Name saved.' : 'Role turned on.',
              ).then((ok) => { if (ok) setRenaming(false); });
            }}
          >
            <label className="text-xs text-gray-600">
              Name of the role
              <input
                data-testid="zonal-label-input"
                value={labelDraft}
                maxLength={40}
                onChange={(e) => setLabelDraft(e.target.value)}
                placeholder="Zonal admin"
                className="mt-1 block w-48 border border-gray-200 rounded-lg px-3 py-1.5 text-sm"
              />
            </label>
            <button
              type="submit"
              data-testid="zonal-enable"
              disabled={busy !== null}
              className="px-3 py-1.5 rounded-lg bg-[var(--brand-primary)] text-white text-xs font-semibold disabled:opacity-50"
            >
              {busy === 'label' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-label="Saving" /> : zonal.enabled ? 'Save name' : 'Turn on'}
            </button>
            {renaming && (
              <button type="button" onClick={() => setRenaming(false)} className="px-3 py-1.5 text-xs text-gray-600">
                Cancel
              </button>
            )}
          </form>
        ) : (
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              data-testid="zonal-rename"
              onClick={() => { setLabelDraft(label); setRenaming(true); }}
              disabled={busy !== null}
              className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold text-gray-700 disabled:opacity-50"
            >
              Rename
            </button>
            <button
              type="button"
              data-testid="zonal-add-open"
              onClick={() => setAdding((a) => !a)}
              disabled={busy !== null}
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-[var(--brand-primary)] text-xs font-semibold text-[var(--brand-primary)] disabled:opacity-50"
            >
              <UserPlus className="h-3.5 w-3.5" aria-hidden="true" /> Add {label}
            </button>
            {zonal.rows.length === 0 && (
              <button
                type="button"
                data-testid="zonal-disable"
                onClick={() => void run('off', () => call('DELETE', ZONAL_LEVEL_URL), () => 'Role turned off.')}
                disabled={busy !== null}
                className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold text-gray-700 disabled:opacity-50"
              >
                Turn off
              </button>
            )}
          </div>
        )}

        {/* Add */}
        {zonal.enabled && adding && (
          <form
            data-testid="zonal-add-form"
            className="grid grid-cols-1 sm:grid-cols-5 gap-2 items-end border border-gray-100 rounded-lg p-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (addDisabled) return;
              void run(
                'add',
                () =>
                  call('POST', ZONAL_EMPLOYEE_URL, {
                    employeeCode: form.code.trim(),
                    name: form.name.trim(),
                    phone: form.phone.trim(),
                    znmEmployeeCode: form.znm || null,
                  }),
                () => `${label} ${form.code.trim()} added.${form.znm ? '' : ` Pick their ${znmLabel} to give them a zone.`}`,
              ).then((ok) => {
                if (ok) { setForm({ code: '', name: '', phone: '', znm: '' }); setAdding(false); }
              });
            }}
          >
            <label className="text-xs text-gray-600">
              Employee ID
              <input aria-label="Employee ID" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })}
                className="mt-1 block w-full border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            </label>
            <label className="text-xs text-gray-600">
              Name
              <input aria-label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="mt-1 block w-full border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            </label>
            <label className="text-xs text-gray-600">
              Phone (10 digits)
              <input aria-label="Phone" inputMode="numeric" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })}
                aria-invalid={form.phone !== '' && !phoneOk}
                className="mt-1 block w-full border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            </label>
            <label className="text-xs text-gray-600">
              Zone ({znmLabel})
              <select aria-label={`Zone (${znmLabel})`} value={form.znm} onChange={(e) => setForm({ ...form, znm: e.target.value })}
                className="mt-1 block w-full border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
                <option value="">Not set yet</option>
                {znmOptions.map((o) => <option key={o.code} value={o.code}>{znmText(o)}</option>)}
              </select>
            </label>
            <button type="submit" data-testid="zonal-add-submit" disabled={addDisabled}
              className="px-3 py-1.5 rounded-lg bg-[var(--brand-primary)] text-white text-xs font-semibold disabled:opacity-50">
              {busy === 'add' ? <Loader2 className="h-3.5 w-3.5 animate-spin mx-auto" aria-label="Adding" /> : `Add ${label}`}
            </button>
          </form>
        )}

        {/* Rows */}
        {zonal.enabled && (
          zonal.rows.length === 0 ? (
            <p className="text-sm text-gray-500" data-testid="zonal-empty">No {label}s yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="zonal-table">
                <thead>
                  <tr className="text-left text-xs text-gray-500 border-b border-gray-100">
                    <th className="py-2 pr-3 font-medium">ID</th>
                    <th className="py-2 pr-3 font-medium">Name</th>
                    <th className="py-2 pr-3 font-medium">Phone</th>
                    <th className="py-2 pr-3 font-medium">Zone ({znmLabel})</th>
                    <th className="py-2 pr-3 font-medium">Reports to</th>
                    {showCards && <th className="py-2 pr-3 font-medium text-right">Cards held</th>}
                    <th className="py-2 font-medium"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {zonal.rows.map((r: HierarchyZonalRow) => {
                    const editingZone = zoneEdit?.code === r.code;
                    return (
                      <React.Fragment key={r.code}>
                      <tr data-testid={`zonal-row-${r.code}`} className={`${editingZone ? '' : 'border-b border-gray-50 '}align-top`}>
                        <td className="py-2 pr-3 font-mono text-xs whitespace-nowrap">{r.code}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">{r.status === 'VACANT' ? <span className="text-gray-400">Vacant</span> : r.name ?? '—'}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">{r.mobile ?? '—'}</td>
                        <td className="py-2 pr-3">
                          {/* The current zone stays shown while it is being changed — the edit opens in its own row below,
                              so the columns never shift (training-video UAT 2026-12-10). */}
                          <div className="space-y-1">
                            <div>{r.znmCode ? (r.znmName ? `${r.znmCode} — ${r.znmName}` : r.znmCode) : '—'}</div>
                            <span className={`inline-block text-[11px] border rounded px-1.5 py-0.5 ${zoneBadgeClass(r.zoneStatus)}`}
                              data-testid={`zonal-status-${r.code}`}>
                              {zoneStatusText(r.zoneStatus, znmLabel)}
                            </span>
                          </div>
                        </td>
                        <td className="py-2 pr-3 text-xs text-gray-600">
                          {r.nsmCode ? (r.nsmName ? `${r.nsmName} (${r.nsmCode})` : r.nsmCode) : '—'}
                        </td>
                        {showCards && <td className="py-2 pr-3 text-right tabular-nums">{r.cardsHeld}</td>}
                        <td className="py-2 whitespace-nowrap">
                          <button type="button" data-testid={`zonal-change-zone-${r.code}`}
                            onClick={() => setZoneEdit({ code: r.code, znm: r.znmCode ?? '' })}
                            disabled={busy !== null || editingZone}
                            aria-expanded={editingZone}
                            className="px-2 py-1 rounded border border-gray-200 text-xs font-semibold text-gray-700 disabled:opacity-50">
                            Change zone
                          </button>
                          <button type="button" aria-label={`Edit ${r.code}`} onClick={() => onEdit(r.code)}
                            disabled={busy !== null || editingCode !== null}
                            className="ml-1 p-1 rounded hover:bg-gray-100 disabled:opacity-50">
                            {editingCode === r.code ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <SquarePen className="h-3.5 w-3.5 text-gray-500" aria-hidden="true" />}
                          </button>
                        </td>
                      </tr>
                      {editingZone && (
                        <tr data-testid={`zonal-edit-row-${r.code}`} className="border-b border-gray-50 bg-gray-50/60">
                          <td colSpan={showCards ? 7 : 6} className="px-2 py-2">
                            <p className="mb-1 text-xs font-medium text-gray-700">New zone for {r.code}{r.name ? ` (${r.name})` : ''}</p>
                            <form
                              className="flex flex-wrap gap-1 items-center"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void previewZone(r.code, zoneEdit?.znm ?? '');
                              }}
                            >
                              <select aria-label={`Zone for ${r.code}`} value={zoneEdit?.znm ?? ''}
                                onChange={(e) => { setZoneConfirm(null); setZoneEdit({ code: r.code, znm: e.target.value }); }}
                                className="border border-gray-200 rounded-lg px-2 py-1 text-xs bg-white">
                                <option value="">No zone</option>
                                {znmOptions.map((o) => <option key={o.code} value={o.code}>{znmText(o)}</option>)}
                              </select>
                              <button type="submit" disabled={busy !== null} className="px-2 py-1 rounded bg-[var(--brand-primary)] text-white text-xs disabled:opacity-50">
                                {busy === `zone-${r.code}` ? <Loader2 className="h-3 w-3 animate-spin" aria-label="Saving" /> : 'Save'}
                              </button>
                              <button type="button" onClick={() => { setZoneEdit(null); setZoneConfirm(null); }} className="px-2 py-1 text-xs text-gray-600">Cancel</button>
                            </form>
                          {editingZone && zoneConfirm?.code === r.code && (
                            <div role="alert" data-testid={`zonal-zone-confirm-${r.code}`} className="mt-2 space-y-2 bg-amber-50 border border-amber-200 rounded-lg px-2 py-2 text-xs text-amber-900">
                              <p className="font-semibold">Not saved yet — please check:</p>
                              <p>{zoneConfirm.warning}</p>
                              <div className="flex gap-2">
                                <button type="button" data-testid={`zonal-zone-confirm-yes-${r.code}`} disabled={busy !== null}
                                  onClick={() => void saveZone(zoneConfirm.code, zoneConfirm.znm)}
                                  className="px-2 py-1 rounded bg-amber-600 text-white font-semibold disabled:opacity-50">
                                  Change zone anyway
                                </button>
                                <button type="button" onClick={() => setZoneConfirm(null)} className="px-2 py-1 text-amber-900">Don&apos;t change</button>
                              </div>
                            </div>
                          )}
                          </td>
                        </tr>
                      )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        )}
      </div>
    </section>
  );
}
