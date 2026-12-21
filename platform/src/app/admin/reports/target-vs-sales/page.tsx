'use client'

/**
 * /admin/reports/target-vs-sales
 *
 * Target vs Sales Performance report.
 *
 * Features:
 *   • Period picker: From / To (month inputs). Historical months are selectable
 *     (targets/sales are uploaded per past month), so plain `type="month"` inputs
 *     are used — the same control the sibling points-ledger report uses. (The
 *     targets lib's buildMonthRange is forward-only and would hide past months, so
 *     it is intentionally not used here; formatMonth is reused for friendly labels.)
 *   • Inline validation: From > To or span > 15 months → error + disabled actions.
 *   • Generate Preview → on-screen table (one row per outlet × month; blank cells
 *     where a month/outlet/KPI has no uploaded data).
 *   • Download Excel → downloads the xlsx blob.
 *   • Filters (2026-11-23): Programme / Outlet type / Sales manager (whole team) / Billing bucket — the Overview
 *     billing card's own filters (options from GET …/target-vs-sales/filters); applied to BOTH the preview and the
 *     Excel. Columns come from the server (`columns`) so the preview always matches the file.
 */

import { useState, useCallback, useEffect, useRef } from 'react'
import { Download, RefreshCw, TableIcon } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { downloadButtonLabel, useDownloadAction } from '@/lib/exports/use-download-action'
import { DownloadActionStatus } from '@/components/exports/download-action-status'
import { formatMonth } from '@/lib/targets'
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels'
import { TVS_BUCKETS, TVS_FILTERS_URL, TVS_REPORT_URL, describeTvsFilters, tvsPeriodWords, tvsQueryString } from '@/lib/target-vs-sales'

const MAX_MONTHS = 15
/**
 * The on-screen preview (JSON) covers at most this many months — mirrors the API's
 * TARGET_VS_SALES_INSTANT_MAX_MONTHS (api/src/exports/kinds/batch2/target-vs-sales.kind.ts); a longer
 * range gets a 400. The Excel download still covers up to MAX_MONTHS: up to 3 months it saves straight
 * away, longer ranges are prepared in the background and appear on the Downloads page.
 */
const PREVIEW_MAX_MONTHS = 3

// ─── Types (mirror the backend targetVsSales JSON payload) ────────────────────

interface KpiCol { code: string; label: string; unit?: string | null }
interface PreviewData {
  fromMonth: string
  toMonth: string
  months: string[]
  kpis: KpiCol[]
  /** The sheet's headers in order (server-provided; same as the Excel). */
  columns?: string[]
  rows: Record<string, string | number>[]
  /** e.g. "Nov 2026 · Programme: Gold · Billing bucket: Under 20%" */
  filtersSummary?: string
  /** True when any filter (programme / outlet type / manager / bucket) was applied. */
  filtered?: boolean
}

interface FilterOptions {
  programs: string[]
  outletTypes: string[]
  managers: Array<{ id: string; name: string; levelCode: string; levelName: string }>
  buckets: Array<{ key: string; label: string }>
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Returns a YYYY-MM string for N months before a given YYYY-MM. */
function subtractMonths(yyyyMM: string, n: number): string {
  const [y, m] = yyyyMM.split('-').map(Number)
  const total  = y * 12 + (m - 1) - n
  const year   = Math.floor(total / 12)
  const month  = (total % 12) + 1
  return `${year}-${String(month).padStart(2, '0')}`
}

/** Returns YYYY-MM for today's month. */
function currentYYYYMM(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

/** Counts months between two YYYY-MM strings (inclusive). */
function monthSpan(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number)
  const [ty, tm] = to  .split('-').map(Number)
  return (ty * 12 + tm) - (fy * 12 + fm) + 1
}

/** Fallback column list (an older server without `columns`): 4 lead columns + Target/Achieved/Pace % per KPI. */
function columnsFor(kpis: KpiCol[]): string[] {
  const cols = ['Outlet Code', 'Outlet Name', 'Outlet Type', 'Month']
  for (const k of kpis) cols.push(`${k.label} Target`, `${k.label} Achieved`, `${k.label} Pace %`)
  return cols
}

/** Text (left-aligned) columns = everything up to and including Billing bucket (or Month). */
function leadCount(cols: string[]): number {
  const b = cols.indexOf('Billing bucket')
  if (b >= 0) return b + 1
  const m = cols.indexOf('Month')
  return m >= 0 ? m + 1 : 4
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function TargetVsSalesPage() {
  const todayMM     = currentYYYYMM()
  // Default to the last PREVIEW_MAX_MONTHS months (inclusive) so both Preview and Download work instantly.
  const defaultFrom = subtractMonths(todayMM, PREVIEW_MAX_MONTHS - 1)

  const [from,    setFrom   ] = useState(defaultFrom)
  const [to,      setTo     ] = useState(todayMM)
  const [preview, setPreview] = useState<PreviewData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error,   setError  ] = useState<string | null>(null)
  const exportAction = useDownloadAction()
  const [program,    setProgram   ] = useState('')
  const [outletType, setOutletType] = useState('')
  // Filter options/value are outlet-type CODES → tenant display name (Bajaj SSS→"RLP"); Deoleo unchanged.
  const { label: outletTypeLabel } = useOutletTypeLabels()
  const [managerId,  setManagerId ] = useState('')
  const [bucket,     setBucket    ] = useState('')
  const [options,    setOptions   ] = useState<FilterOptions | null>(null)
  const [optionsError, setOptionsError] = useState<string | null>(null)
  // Bumped on every period / filter change: a preview fetched for older choices is dropped, never shown.
  const choiceVersion = useRef(0)
  /** Any period / filter change clears the preview — it would no longer match the controls. */
  const onChoice = useCallback((set: (v: string) => void) => (v: string) => {
    set(v)
    choiceVersion.current += 1
    setPreview(null)
  }, [])

  // Filter dropdowns — the same lists as the Overview billing card.
  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => fetch(TVS_FILTERS_URL))
      .then(async (res) => {
        if (!res.ok) throw new Error(`Request failed (${res.status})`)
        const body = await res.json() as { data?: FilterOptions } & Partial<FilterOptions>
        const d = (body.data ?? body) as FilterOptions
        if (!cancelled) setOptions({
          programs: Array.isArray(d.programs) ? d.programs : [],
          outletTypes: Array.isArray(d.outletTypes) ? d.outletTypes : [],
          managers: Array.isArray(d.managers) ? d.managers : [],
          buckets: Array.isArray(d.buckets) ? d.buckets : [],
        })
      })
      .catch((e: unknown) => {
        if (!cancelled) setOptionsError(e instanceof Error ? e.message : 'Could not load the filters.')
      })
    return () => { cancelled = true }
  }, [])

  const query = useCallback((format: 'json' | 'xlsx') =>
    tvsQueryString({ fromMonth: from, toMonth: to, format, program, outletType, managerId, bucket }),
  [from, to, program, outletType, managerId, bucket])

  // ── Inline validation ──────────────────────────────────────────────────────
  const validationError: string | null = (() => {
    if (!from || !to)          return null
    if (from > to)             return 'From must not be after To.'
    const span = monthSpan(from, to)
    if (span > MAX_MONTHS)     return `Period is ${span} months — maximum is ${MAX_MONTHS}.`
    return null
  })()
  const actionsDisabled = !!validationError || !from || !to
  // Longer than the on-screen limit → Preview is off; Download (prepared in the background) still works.
  const previewTooLong = !actionsDisabled && monthSpan(from, to) > PREVIEW_MAX_MONTHS

  // ── Generate preview ──────────────────────────────────────────────────────
  const handlePreview = useCallback(async () => {
    const version = choiceVersion.current
    setLoading(true)
    setError(null)
    try {
      const url = `${TVS_REPORT_URL}?${query('json')}`
      const res = await fetch(url)
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error((body as { error?: string; message?: string }).error
          ?? (body as { message?: string }).message
          ?? `Request failed (${res.status})`)
      }
      const body = await res.json() as { success: boolean; data: PreviewData }
      if (version === choiceVersion.current) setPreview(body.data)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Preview failed.')
      setPreview(null)
    } finally {
      setLoading(false)
    }
  }, [query])

  // ── Download Excel ──────────────────────────────────────────────────────────
  // 200 → saves straight away; 202 (a long period) → prepared in the background (Downloads page).
  const runExport = exportAction.run
  const handleExport = useCallback(() => {
    setError(null)
    void runExport(`${TVS_REPORT_URL}?${query('xlsx')}`, {
      fallbackFileName: `target-vs-sales-${from}-to-${to}${bucket ? `-${bucket.toLowerCase().replace(/_/g, '-')}` : ''}.xlsx`,
    })
  }, [from, to, bucket, query, runExport])

  const columns = preview ? (preview.columns?.length ? preview.columns : columnsFor(preview.kpis)) : []
  const lead = leadCount(columns)
  const selectCls = 'border border-gray-200 rounded px-2 py-1.5 text-sm bg-white max-w-[16rem]'
  const optionsLoading = !options && !optionsError
  // The bands are fixed — offered even when the filter lists fail to load.
  const bucketOptions = options?.buckets?.length ? options.buckets : TVS_BUCKETS
  const managerName = managerId ? options?.managers.find(m => m.id === managerId)?.name ?? null : null
  const forText = describeTvsFilters({
    period: tvsPeriodWords(from, to),
    program,
    outletType: outletType ? outletTypeLabel(outletType, outletType) : outletType,
    managerId,
    managerName,
    bucketLabel: bucket ? bucketOptions.find(b => b.key === bucket)?.label ?? bucket : null,
  })
  const managerGroups = (() => {
    const groups = new Map<string, FilterOptions['managers']>()
    for (const m of options?.managers ?? []) {
      const g = m.levelName || m.levelCode || 'Managers'
      groups.set(g, [...(groups.get(g) ?? []), m])
    }
    return [...groups.entries()]
  })()

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="p-6 space-y-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-bold text-[#1A1A2E]">Target vs Sales Performance</h1>
        <p className="text-sm text-gray-500 mt-1">
          Target vs actual per outlet, month, and KPI over a selected period — preview up to {PREVIEW_MAX_MONTHS} months
          on screen, download up to {MAX_MONTHS} months. Months with no uploaded data appear as blank cells.
        </p>
      </div>

      {/* Controls card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold">Period</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-4 items-end">
            {/* From */}
            <div>
              <label className="block text-xs text-gray-500 mb-1">From</label>
              <input
                type="month"
                value={from}
                onChange={e => onChoice(setFrom)(e.target.value)}
                className="border border-gray-200 rounded px-2 py-1.5 text-sm"
              />
            </div>
            {/* To */}
            <div>
              <label className="block text-xs text-gray-500 mb-1">To</label>
              <input
                type="month"
                value={to}
                onChange={e => onChoice(setTo)(e.target.value)}
                className="border border-gray-200 rounded px-2 py-1.5 text-sm"
              />
            </div>

            {/* Filters (all optional — absent = every outlet) */}
            <div>
              <label htmlFor="tvs-program" className="block text-xs text-gray-500 mb-1">Programme</label>
              <select id="tvs-program" data-testid="tvs-filter-program" value={program} onChange={e => onChoice(setProgram)(e.target.value)} className={selectCls} aria-busy={optionsLoading || undefined}>
                <option value="">All programmes</option>
                {optionsLoading && <option value="" disabled>Loading…</option>}
                {(options?.programs ?? []).map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="tvs-outlet-type" className="block text-xs text-gray-500 mb-1">Outlet type</label>
              <select id="tvs-outlet-type" data-testid="tvs-filter-outlet-type" value={outletType} onChange={e => onChoice(setOutletType)(e.target.value)} className={selectCls} aria-busy={optionsLoading || undefined}>
                <option value="">All outlet types</option>
                {optionsLoading && <option value="" disabled>Loading…</option>}
                {(options?.outletTypes ?? []).map(t => <option key={t} value={t}>{outletTypeLabel(t, t)}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="tvs-manager" className="block text-xs text-gray-500 mb-1">Sales manager (whole team)</label>
              <select id="tvs-manager" data-testid="tvs-filter-manager" value={managerId} onChange={e => onChoice(setManagerId)(e.target.value)} className={selectCls} aria-busy={optionsLoading || undefined}>
                <option value="">Everyone</option>
                {optionsLoading && <option value="" disabled>Loading…</option>}
                {managerGroups.map(([group, list]) => (
                  <optgroup key={group} label={group}>
                    {list.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </optgroup>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="tvs-bucket" className="block text-xs text-gray-500 mb-1">Billing bucket</label>
              <select id="tvs-bucket" data-testid="tvs-filter-bucket" value={bucket} onChange={e => onChoice(setBucket)(e.target.value)} className={selectCls}>
                <option value="">All rows</option>
                {bucketOptions.map(b => <option key={b.key} value={b.key}>{b.label}</option>)}
              </select>
            </div>

            {/* Actions */}
            <Button
              onClick={handlePreview}
              disabled={actionsDisabled || loading || previewTooLong}
              aria-describedby={previewTooLong ? 'tvs-preview-limit' : undefined}
              size="sm"
              variant="outline"
              className="flex items-center gap-1.5 border-[var(--brand-primary)] text-[var(--brand-primary)] hover:bg-red-50"
            >
              {loading
                ? <><RefreshCw className="h-3 w-3 animate-spin" />Loading…</>
                : <><TableIcon className="h-3 w-3" />Generate Preview</>}
            </Button>

            <Button
              onClick={handleExport}
              disabled={actionsDisabled || loading || exportAction.blocked}
              size="sm"
              className="flex items-center gap-1.5 bg-[var(--brand-primary)] hover:bg-[#a00d24] text-white"
            >
              {exportAction.busy ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
              {downloadButtonLabel(exportAction, 'Download Excel')}
            </Button>
          </div>
          <p className="text-xs text-gray-600" data-testid="tvs-download-for">For: {forText}</p>
          <DownloadActionStatus action={exportAction} />

          {optionsError && (
            <p role="alert" data-testid="tvs-filters-error" className="text-xs text-amber-700">
              Couldn&apos;t load the programme / outlet type / manager lists ({optionsError}) — the report still works
              for every outlet, and the billing bucket filter is available.
            </p>
          )}
          <p className="text-xs text-gray-500">
            Billing bucket = the same rule as the Overview&apos;s &ldquo;Monthly billing progress&rdquo; card (billed ÷ target
            on its KPI, per outlet and month). The Excel&apos;s About sheet explains every column and lists the filters used.
          </p>

          {/* Helper / validation copy */}
          <p className="text-xs text-gray-500">
            Selected: {from ? formatMonth(from) : '—'} to {to ? formatMonth(to) : '—'}. Months with no
            uploaded target or sales data appear as blank cells (not zero).
          </p>
          {previewTooLong && (
            <p id="tvs-preview-limit" data-testid="tvs-preview-limit" className="text-xs text-amber-700">
              The on-screen preview covers up to {PREVIEW_MAX_MONTHS} months. For this {monthSpan(from, to)}-month period use
              Download Excel — the file is prepared in the background and appears under Downloads (usually 1–5 minutes).
            </p>
          )}
          {validationError && (
            <p role="alert" className="text-xs text-red-600 font-medium">{validationError}</p>
          )}
          {error && !validationError && (
            <p role="alert" className="text-xs text-red-600 font-medium">{error}</p>
          )}
        </CardContent>
      </Card>

      {/* Preview table */}
      {preview && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <TableIcon className="h-4 w-4 text-[var(--brand-primary)]" />
              Preview — {preview.rows.length} row{preview.rows.length !== 1 ? 's' : ''} ·{' '}
              {preview.months.length} month{preview.months.length !== 1 ? 's' : ''} ·{' '}
              {preview.kpis.length} KPI{preview.kpis.length !== 1 ? 's' : ''}
            </CardTitle>
            {preview.filtersSummary && (
              <p className="text-xs text-gray-500" data-testid="tvs-preview-filters">For: {preview.filtersSummary}</p>
            )}
          </CardHeader>
          <CardContent className="p-0">
            {preview.rows.length === 0 ? (
              <p className="px-4 py-6 text-sm text-gray-500">
                {preview.filtered
                  ? 'No outlet matches these filters in this period.'
                  : 'No target or sales data was uploaded for any outlet in this period.'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="text-xs border-collapse w-full">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-300 text-gray-700">
                      {columns.map((h, i) => (
                        <th
                          key={h}
                          className={`bg-gray-50 px-3 py-1.5 font-medium whitespace-nowrap
                            ${i < lead ? 'text-left' : 'text-right'}
                            ${i === lead - 1 ? 'border-r border-gray-300' : ''}`}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((row, ri) => (
                      <tr
                        key={`${row['Outlet Code']}-${row['Month']}-${ri}`}
                        className={`border-b border-gray-100 hover:bg-gray-50 ${ri % 2 === 0 ? '' : 'bg-gray-50/40'}`}
                      >
                        {columns.map((col, ci) => (
                          <td
                            key={col}
                            className={`px-3 py-1.5 whitespace-nowrap
                              ${ci < lead ? 'text-left' : 'text-right'}
                              ${ci === lead - 1 ? 'border-r border-gray-300' : ''}
                              ${ci < lead ? 'text-gray-800' : 'text-gray-700'}`}
                          >
                            {row[col] === '' || row[col] === undefined ? '' : String(row[col])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
