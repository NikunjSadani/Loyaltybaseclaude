'use client';

/**
 * The editable body of ONE guide version (VISIBILITY-GUIDE-DESIGN.md §2 grid, §5 state mapping, §7):
 * programme rules (D6 — any programme / sub-programme from live outlet values), brand list, the state grid
 * (rows = deck state labels → REAL outlet state values; per rule a brand per photo), the photo-field mapping,
 * and the brand × POSM reference images (D7).
 *
 * Pure controlled component: `grid` in, `onChange(grid)` out. `readOnly` = a locked (past) version.
 */

import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { ScopeMultiSelect, type ScopeOption } from '@/components/admin/scope-multi-select';
import {
  brandCodeFromName,
  duplicateGuideStates,
  guideImageKey,
  newRuleId,
  normGuideValue,
} from '@/lib/visibility-guide';
import type {
  GuideOutletValues,
  GuideProgrammeRule,
  GuideStateRow,
  VisibilityGuideGrid,
} from '@/lib/visibility-guide-types';
import { btnCls, GuideCard, GuideImageSlot, inputCls } from './VisibilityGuideEditorShared';

export interface GuidePhotoField {
  id: string;
  label: string;
}

const NOT_SET = '';

function withCount(values: Array<{ value: string; outlets: number }> | undefined): ScopeOption[] {
  return (values ?? []).map((v) => ({ value: v.value, label: `${v.value} (${v.outlets})` }));
}

/** A <select> over live values that keeps a saved value which is no longer live (marked) so it is never lost silently. */
function LiveValueSelect({
  label, value, options, onChange, disabled, allowAny, anyLabel,
}: {
  label: string;
  value: string;
  /** null = the live values are still loading / failed to load — no "(no outlets now)" guesses then. */
  options: Array<{ value: string; outlets: number }> | null;
  onChange(v: string): void;
  disabled?: boolean;
  allowAny?: boolean;
  anyLabel?: string;
}) {
  const id = React.useId();
  const known = (options ?? []).some((o) => normGuideValue(o.value) === normGuideValue(value));
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="block text-[11px] font-medium text-gray-600">{label}</label>
      <select id={id} className={inputCls} value={value} disabled={disabled || options === null} onChange={(e) => onChange(e.target.value)}>
        {allowAny ? <option value="">{anyLabel ?? 'Any'}</option> : <option value="">{options === null ? 'Loading…' : '— Pick —'}</option>}
        {(options ?? []).map((o) => (
          <option key={o.value} value={o.value}>{o.value} ({o.outlets} outlets)</option>
        ))}
        {value && !known && <option value={value}>{options === null ? value : `${value} (no outlets now)`}</option>}
      </select>
    </div>
  );
}

/** Stand-in for a live-value multi-select while the values load / after they failed: the saved picks, no guesses. */
export function PendingValues({ label, values, status }: { label: string; values: string[]; status: 'loading' | 'error' }) {
  return (
    <div className="min-w-0" data-testid="guide-pending-values">
      <p className="text-xs font-medium text-gray-700">{label}</p>
      <p className="mt-1 rounded-md border border-dashed border-gray-200 bg-gray-50 px-2 py-1.5 text-xs text-gray-600" aria-busy={status === 'loading'}>
        {status === 'loading' ? 'Loading outlet values…' : 'Outlet values couldn’t be loaded — use Retry above.'}
        {values.length > 0 && <> Selected: {values.join(', ')}.</>}
      </p>
    </div>
  );
}

export function VisibilityGuideEditorGrid({
  grid, onChange, readOnly, outletValues, outletValuesPending, outletValuesError, photoFields, onUploadBusy,
}: {
  grid: VisibilityGuideGrid;
  /** Functional update of the latest draft. */
  onChange(update: (g: VisibilityGuideGrid) => VisibilityGuideGrid): void;
  readOnly: boolean;
  /** null while loading / after a failed load (see `outletValuesPending`). */
  outletValues: GuideOutletValues | null;
  outletValuesPending: 'loading' | 'error' | null;
  outletValuesError: React.ReactNode;
  /** An image upload started (true) / finished (false). */
  onUploadBusy(busy: boolean): void;
  /**
   * The capture form's CAMERA fields (form order); null = this role cannot read the form (client admin);
   * 'loading' / 'error' while / when the form read fails (Gifsy).
   */
  photoFields: GuidePhotoField[] | null | 'loading' | 'error';
}) {
  // EVERY edit is a functional update of the LATEST draft (never a copy of this render's `grid`), so two uploads
  // finishing together, or typing while an upload is in flight, can never overwrite each other.
  const update = onChange;
  const set = (patch: (g: VisibilityGuideGrid) => Partial<VisibilityGuideGrid>) => update((g) => ({ ...g, ...patch(g) }));
  const posmLabel = (code: string) => grid.posmTypes.find((p) => p.code === code)?.label ?? code;
  const dupes = duplicateGuideStates(grid);

  /* ── Programme rules ── */
  function addRule() {
    set((g) => ({
      programmeRules: [
        ...g.programmeRules,
        { id: newRuleId(g.programmeRules.map((r) => r.id)), subProgram: '', label: '', posmType: g.posmTypes[0]?.code ?? 'WINDOW', photoCount: 1 },
      ],
    }));
  }
  function updateRule(id: string, patch: Partial<GuideProgrammeRule>) {
    set((g) => {
      const before = g.programmeRules.find((r) => r.id === id);
      if (!before) return {};
      const next = { ...before, ...patch };
      // Auto-name a rule from its programme + sub-programme until the admin types their own name.
      const autoLabel = (r: GuideProgrammeRule) => [r.programName, r.subProgram].filter(Boolean).join(' ');
      if (!('label' in patch) && (before.label === '' || before.label === autoLabel(before))) next.label = autoLabel(next);
      let stateRows = g.stateRows;
      if (patch.photoCount && patch.photoCount !== before.photoCount) {
        stateRows = stateRows.map((row) => {
          const codes = row.brands[id];
          if (!codes) return row;
          const resized = Array.from({ length: patch.photoCount! }, (_, i) => codes[i] ?? NOT_SET);
          return { ...row, brands: { ...row.brands, [id]: resized } };
        });
      }
      return { programmeRules: g.programmeRules.map((r) => (r.id === id ? next : r)), stateRows };
    });
  }
  function removeRule(id: string) {
    set((g) => ({
      programmeRules: g.programmeRules.filter((r) => r.id !== id),
      stateRows: g.stateRows.map((row) => {
        const { [id]: _drop, ...rest } = row.brands;
        void _drop;
        return { ...row, brands: rest };
      }),
    }));
  }

  /* ── Brands ── */
  function addBrand() {
    set((g) => {
      const name = `Brand ${g.brands.length + 1}`;
      return { brands: [...g.brands, { code: brandCodeFromName(name, g.brands.map((b) => b.code)), name }] };
    });
  }
  function renameBrand(code: string, name: string) {
    set((g) => ({ brands: g.brands.map((b) => (b.code === code ? { ...b, name } : b)) }));
  }
  function removeBrand(code: string) {
    set((g) => ({
      brands: g.brands.filter((b) => b.code !== code),
      images: Object.fromEntries(Object.entries(g.images).filter(([k]) => !k.startsWith(`${code}|`))),
      // A removed brand's slots go back to "Not set" — the row then shows the plain "pick a brand" error until fixed.
      stateRows: g.stateRows.map((row) => ({
        ...row,
        brands: Object.fromEntries(Object.entries(row.brands).map(([rid, codes]) => [rid, codes.map((c) => (c === code ? NOT_SET : c))])),
      })),
    }));
  }
  const brandUsage = (code: string) =>
    grid.stateRows.reduce((n, row) => n + Object.values(row.brands).flat().filter((c) => c === code).length, 0);

  /* ── State rows ── */
  function addRow() {
    set((g) => ({ stateRows: [...g.stateRows, { label: '', outletStates: [], brands: {} }] }));
  }
  function removeRow(i: number) {
    set((g) => ({ stateRows: g.stateRows.filter((_, j) => j !== i) }));
  }
  function updateRow(i: number, patch: (row: GuideStateRow) => Partial<GuideStateRow>) {
    set((g) => ({ stateRows: g.stateRows.map((r, j) => (j === i ? { ...r, ...patch(r) } : r)) }));
  }
  function setSlotBrand(i: number, rule: GuideProgrammeRule, slot: number, code: string) {
    updateRow(i, (row) => {
      const codes = Array.from({ length: rule.photoCount }, (_, k) => row.brands[rule.id]?.[k] ?? NOT_SET);
      codes[slot] = code;
      return { brands: { ...row.brands, [rule.id]: codes } };
    });
  }
  function stateOptionsFor(i: number): ScopeOption[] {
    return withCount(outletValues?.states).map((o) => {
      const other = grid.stateRows.find((r, j) => j !== i && r.outletStates.some((s) => normGuideValue(s) === normGuideValue(o.value)));
      return other ? { ...o, note: `also in ${other.label.trim() || 'another row'}` } : o;
    });
  }

  /* ── Images ── */
  function setImage(brand: string, posm: string, key: string | null) {
    const k = guideImageKey(brand, posm);
    set((g) => {
      // The brand may have been removed while its upload was in flight — never resurrect its image.
      if (!g.brands.some((b) => b.code === brand)) return {};
      const images = { ...g.images };
      if (key) images[k] = key;
      else delete images[k];
      return { images };
    });
  }

  /* ── Photo field mapping ── */
  const maxSlots = Math.max(1, ...grid.programmeRules.map((r) => r.photoCount));
  const customMapping = !!grid.slotFieldIds && grid.slotFieldIds.length > 0;

  return (
    <div className="space-y-4">
      {outletValuesError}
      {/* Programme rules */}
      <GuideCard
        title="Programme rules"
        testId="guide-rules"
        subtitle="Which outlets the guide covers, what POSM they put up and how many photos. Any programme or sub-programme not listed here shows reps and reviewers “No guide yet”."
        actions={!readOnly && <button type="button" className={btnCls} onClick={addRule}><Plus className="w-3.5 h-3.5" aria-hidden /> Add programme</button>}
      >
        {grid.programmeRules.length === 0 && (
          <p className="text-xs text-gray-500">No programmes yet — add one (e.g. SAMT Privilege, SAMT Elite, Unnati, Unnati Lite, TOT).</p>
        )}
        <ul className="space-y-2">
          {grid.programmeRules.map((r, idx) => (
            <li key={r.id} data-testid={`guide-rule-${idx}`} className="rounded-lg border border-gray-100 p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-end">
              <LiveValueSelect label="Programme (optional)" value={r.programName ?? ''} allowAny anyLabel="Any programme"
                options={outletValues ? outletValues.programmes : null} disabled={readOnly}
                onChange={(v) => updateRule(r.id, { programName: v || undefined })} />
              <LiveValueSelect label="Sub-programme" value={r.subProgram}
                options={outletValues ? outletValues.subProgrammes : null} disabled={readOnly}
                onChange={(v) => updateRule(r.id, { subProgram: v })} />
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-gray-600" htmlFor={`${r.id}-label`}>Name shown</label>
                <input id={`${r.id}-label`} className={inputCls} value={r.label} disabled={readOnly}
                  placeholder="e.g. SAMT Privilege" onChange={(e) => updateRule(r.id, { label: e.target.value })} />
              </div>
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-gray-600" htmlFor={`${r.id}-posm`}>POSM type</label>
                <select id={`${r.id}-posm`} className={inputCls} value={r.posmType} disabled={readOnly}
                  onChange={(e) => updateRule(r.id, { posmType: e.target.value })}>
                  {grid.posmTypes.map((p) => <option key={p.code} value={p.code}>{p.label}</option>)}
                </select>
              </div>
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-gray-600" htmlFor={`${r.id}-count`}>Photos</label>
                <select id={`${r.id}-count`} className={inputCls} value={r.photoCount} disabled={readOnly}
                  onChange={(e) => updateRule(r.id, { photoCount: Number(e.target.value) === 2 ? 2 : 1 })}>
                  <option value={1}>1 photo</option>
                  <option value={2}>2 photos</option>
                </select>
              </div>
              {!readOnly && (
                <button type="button" className={btnCls} onClick={() => removeRule(r.id)}
                  aria-label={`Remove programme ${r.label || r.subProgram || idx + 1}`}>
                  <Trash2 className="w-3.5 h-3.5" aria-hidden /> Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      </GuideCard>

      {/* Brands */}
      <GuideCard
        title="Brands"
        testId="guide-brands"
        subtitle={<>POSM types: {grid.posmTypes.map((p) => p.label).join(', ')}.</>}
        actions={!readOnly && <button type="button" className={btnCls} onClick={addBrand}><Plus className="w-3.5 h-3.5" aria-hidden /> Add brand</button>}
      >
        {grid.brands.length === 0 && <p className="text-xs text-gray-500">No brands yet — add the brands the POSM shows (e.g. ADHO, CNO Blue).</p>}
        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
          {grid.brands.map((b, i) => {
            const used = brandUsage(b.code);
            return (
              <li key={b.code} className="flex items-center gap-2 min-w-0">
                <label className="sr-only" htmlFor={`brand-${b.code}`}>Brand {i + 1} name</label>
                <input id={`brand-${b.code}`} className={inputCls} value={b.name} disabled={readOnly}
                  onChange={(e) => renameBrand(b.code, e.target.value)} />
                {!readOnly && (
                  <button type="button" className={btnCls} onClick={() => removeBrand(b.code)}
                    aria-label={`Remove brand ${b.name || i + 1}`}
                    title={used ? `Used in ${used} photo slot(s) — they go back to “Not set”` : undefined}>
                    <Trash2 className="w-3.5 h-3.5" aria-hidden />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </GuideCard>

      {/* State grid */}
      <GuideCard
        title="States"
        testId="guide-states"
        subtitle="One row per deck state label. Tick the real outlet state values it covers (outlet counts in brackets); then pick the brand for each photo."
        actions={!readOnly && <button type="button" className={btnCls} onClick={addRow}><Plus className="w-3.5 h-3.5" aria-hidden /> Add state row</button>}
      >
        {grid.stateRows.length === 0 &&<p className="text-xs text-gray-500">No state rows yet.</p>}
        <ul className="space-y-3">
          {grid.stateRows.map((row, i) => {
            const rowName = row.label.trim() || `Row ${i + 1}`;
            const rowDupes = row.outletStates.filter((s) => dupes.has(normGuideValue(s)));
            return (
              <li key={i} data-testid={`guide-row-${i}`} className="rounded-lg border border-gray-100 p-3 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                  <div className="min-w-0">
                    <label className="block text-[11px] font-medium text-gray-600" htmlFor={`row-${i}-label`}>Row name</label>
                    <input id={`row-${i}-label`} className={inputCls} value={row.label} disabled={readOnly} placeholder="e.g. UP + UK"
                      onChange={(e) => { const label = e.target.value; updateRow(i, () => ({ label })); }} />
                  </div>
                  <div className="min-w-0">
                    <label className="block text-[11px] font-medium text-gray-600" htmlFor={`row-${i}-zone`}>Zone (optional)</label>
                    <input id={`row-${i}-zone`} className={inputCls} value={row.zone ?? ''} disabled={readOnly} placeholder="e.g. North"
                      onChange={(e) => { const zone = e.target.value; updateRow(i, () => ({ zone })); }} />
                  </div>
                  {!readOnly && (
                    <button type="button" className={btnCls} onClick={() => removeRow(i)}
                      aria-label={`Remove row ${rowName}`}>
                      <Trash2 className="w-3.5 h-3.5" aria-hidden /> Remove row
                    </button>
                  )}
                </div>
                {outletValues ? (
                  <ScopeMultiSelect
                    label={`Outlet states in ${rowName}`}
                    options={stateOptionsFor(i)}
                    values={row.outletStates}
                    onChange={(v) => updateRow(i, () => ({ outletStates: v }))}
                    disabled={readOnly}
                    emptyText="No in-scope outlet states found."
                    itemAriaLabel={(o) => `Include ${o.label} in ${rowName}`}
                  />
                ) : (
                  <PendingValues label={`Outlet states in ${rowName}`} values={row.outletStates} status={outletValuesPending ?? 'loading'} />
                )}
                {rowDupes.length > 0 && (
                  <p role="alert" className="text-[11px] text-red-700">
                    {rowDupes.join(', ')} {rowDupes.length === 1 ? 'is' : 'are'} also in another row — a state can be in only one row.
                  </p>
                )}
                {grid.programmeRules.length === 0 ? (
                  <p className="text-[11px] text-gray-500">Add a programme rule to pick brands.</p>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {grid.programmeRules.map((rule) => {
                      const codes = row.brands[rule.id] ?? [];
                      const configured = codes.some((c) => c);
                      const ruleName = rule.label || rule.subProgram || 'Programme';
                      return (
                        <fieldset key={rule.id} className="rounded-md bg-gray-50 p-2 min-w-0">
                          <legend className="text-[11px] font-medium text-gray-700 px-1">
                            {ruleName} · {posmLabel(rule.posmType)}
                          </legend>
                          <div className="flex flex-wrap gap-2">
                            {Array.from({ length: rule.photoCount }, (_, slot) => (
                              <label key={slot} className="flex-1 min-w-[8rem] text-[11px] text-gray-600">
                                Photo {slot + 1}
                                <select className={inputCls} value={codes[slot] ?? NOT_SET} disabled={readOnly}
                                  aria-label={`${rowName} · ${ruleName} · photo ${slot + 1} brand`}
                                  onChange={(e) => setSlotBrand(i, rule, slot, e.target.value)}>
                                  <option value={NOT_SET}>Not set</option>
                                  {grid.brands.map((b) => <option key={b.code} value={b.code}>{b.name || b.code}</option>)}
                                </select>
                              </label>
                            ))}
                          </div>
                          {!configured && (
                            <p className="mt-1 text-[11px] text-amber-800">Not set — these outlets show “No guide yet”.</p>
                          )}
                        </fieldset>
                      );
                    })}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </GuideCard>

      {/* Reference images */}
      <GuideCard
        title="Reference images"
        testId="guide-images"
        subtitle="One picture per brand and POSM type. Shown to reps before they shoot and to reviewers. A missing picture shows the text and “No reference image yet”."
      >
        {grid.brands.length === 0 ? (
          <p className="text-xs text-gray-500">Add a brand first.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500">
                  <th scope="col" className="py-1 pr-3 font-medium">Brand</th>
                  {grid.posmTypes.map((p) => <th key={p.code} scope="col" className="py-1 pr-3 font-medium">{p.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {grid.brands.map((b) => (
                  <tr key={b.code} className="border-t border-gray-100 align-top">
                    <th scope="row" className="py-2 pr-3 font-medium text-gray-800 text-left">{b.name || b.code}</th>
                    {grid.posmTypes.map((p) => (
                      <td key={p.code} className="py-2 pr-3">
                        <GuideImageSlot
                          testId={`guide-image-${b.code}-${p.code}`}
                          label={`${b.name || b.code} — ${p.label}`}
                          imageKey={grid.images[guideImageKey(b.code, p.code)] ?? null}
                          disabled={readOnly}
                          onBusyChange={onUploadBusy}
                          onChange={(key) => setImage(b.code, p.code, key)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GuideCard>

      {/* Photo field mapping */}
      <GuideCard
        title="Which form photo is which"
        testId="guide-slot-mapping"
        subtitle="Automatic uses the outlet’s photo fields in form order (photo 1 = first photo on the form). Pick fields only if the order differs."
      >
        {photoFields === 'loading' ? (
          <p className="text-xs text-gray-500" aria-busy="true">Loading the capture form’s photo fields…</p>
        ) : photoFields === null || photoFields === 'error' ? (
          <p className="text-xs text-gray-600">
            {customMapping
              ? `Custom: ${grid.slotFieldIds!.map((f, i) => `photo ${i + 1} = field ${f || '(not set)'}`).join(', ')}.`
              : 'Automatic (form order).'}{' '}
            {photoFields === null
              ? 'Only Gifsy can change this mapping.'
              : 'The capture form couldn’t be read, so this mapping can’t be changed right now.'}
          </p>
        ) : (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs text-gray-800">
              <input type="checkbox" checked={customMapping} disabled={readOnly}
                onChange={(e) => { const on = e.target.checked; set(() => ({ slotFieldIds: on ? Array.from({ length: maxSlots }, () => '') : undefined })); }} />
              Pick the form photo for each guide photo
            </label>
            {customMapping && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {Array.from({ length: Math.max(maxSlots, grid.slotFieldIds!.length) }, (_, i) => {
                  const current = grid.slotFieldIds![i] ?? '';
                  const known = photoFields.some((f) => f.id === current);
                  return (
                    <label key={i} className="text-[11px] text-gray-600">
                      Photo {i + 1}
                      <select className={inputCls} value={current} disabled={readOnly}
                        aria-label={`Photo ${i + 1} maps to form field`}
                        onChange={(e) => {
                          const value = e.target.value;
                          set((g) => {
                            const prev = g.slotFieldIds ?? [];
                            const ids = Array.from({ length: Math.max(maxSlots, prev.length) }, (_, k) => prev[k] ?? '');
                            ids[i] = value;
                            return { slotFieldIds: ids };
                          });
                        }}>
                        <option value="">— Pick —</option>
                        {photoFields.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                        {current && !known && <option value={current}>{current} (not on the form now)</option>}
                      </select>
                    </label>
                  );
                })}
              </div>
            )}
            {photoFields.length === 0 && <p className="text-[11px] text-amber-800">The capture form has no photo fields yet.</p>}
          </div>
        )}
      </GuideCard>
    </div>
  );
}
