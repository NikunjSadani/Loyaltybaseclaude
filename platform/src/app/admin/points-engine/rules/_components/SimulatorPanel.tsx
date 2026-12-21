'use client';

/**
 * Live simulator — the sticky right-hand panel of the rule builder.
 *
 * The author types one sample outlet's achievement / target / segment (and, when the rule reads them,
 * visibility) values; we POST the CURRENT
 * draft config + that context to the pure `simulate` route (the backend evaluator is the single source
 * of truth — no second JS evaluator ships to the browser). It renders the SimulateResult: config errors
 * when invalid, else the EvalOutcome — big final points (or SKIP reason / ERROR) + the per-node trace
 * ladder (which, for a slab, IS the marginal-vs-whole breakdown). Debounced auto-run + a manual button.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, AlertCircle, SkipForward, Sparkles, Loader2 } from 'lucide-react';
import { simulate } from '@/lib/points-engine/api';
import {
  VISIBILITY_SOURCES,
  latestEndedQuarterKey,
  parseQuarterKey,
  previousQuarterKey,
  type RuleConfigDraft,
  type SimulateResult,
  type TraceStep,
} from '@/lib/points-engine/types';
import { labelCls } from './kit';

interface SampleContext {
  achievements: Record<string, string>;
  targets: Record<string, string>;
  segment: { program: string; programCategory: string; outletType: string; metro: string };
  visibility: Record<string, string>;
  /** Quarterly rules: month 1 / 2 / 3 test values (index 0–2). */
  months: Array<{ achievements: Record<string, string>; targets: Record<string, string> }>;
}

const SIM_MONTHS = ['Month 1', 'Month 2', 'Month 3'] as const;

/** Today's YYYY-MM (the default test quarter = the latest fully-ended FY quarter; labels only). */
function currentMonthKeyLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

type VisKey = (typeof VISIBILITY_SOURCES)[number]['key'];

/** Which `visibility:<key>` values the draft reads, so the simulator asks for exactly those (design §3a). */
function referencedVisibility(draft: RuleConfigDraft): VisKey[] {
  const keys = new Set<string>();
  for (const inp of draft.inputs) {
    if (inp.source?.startsWith('visibility:')) keys.add(inp.source.slice('visibility:'.length));
  }
  return VISIBILITY_SOURCES.map((v) => v.key).filter((k) => keys.has(k));
}

/** Which achievement / target KPIs the draft references, so the simulator asks for exactly those. */
function referencedKpis(draft: RuleConfigDraft): { achievements: string[]; targets: string[] } {
  const ach = new Set<string>();
  const tgt = new Set<string>();
  for (const inp of draft.inputs) {
    if (inp.kpiCode) ach.add(inp.kpiCode);
    if (inp.source) {
      const idx = inp.source.indexOf(':');
      const kind = idx >= 0 ? inp.source.slice(0, idx) : inp.source;
      const key = idx >= 0 ? inp.source.slice(idx + 1) : '';
      if (!key) continue;
      if (kind === 'achievement') ach.add(key);
      else if (kind === 'target') tgt.add(key);
      else if (kind === 'pct') {
        ach.add(key);
        tgt.add(key);
      }
    }
  }
  return { achievements: [...ach], targets: [...tgt] };
}

function toNumOrNull(v: string): number | null {
  if (v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function SimulatorPanel({ draft }: { draft: RuleConfigDraft }) {
  const { achievements: achKpis, targets: tgtKpis } = useMemo(() => referencedKpis(draft), [draft]);
  const visKeys = useMemo(() => referencedVisibility(draft), [draft]);

  const [ctx, setCtx] = useState<SampleContext>({
    achievements: {},
    targets: {},
    segment: { program: '', programCategory: '', outletType: '', metro: '' },
    visibility: {},
    months: SIM_MONTHS.map(() => ({ achievements: {}, targets: {} })),
  });
  const quarterly = draft.evaluationBasis === 'QUARTER';
  const quarterChoices = useMemo(() => {
    const out: string[] = [];
    let k = latestEndedQuarterKey(currentMonthKeyLocal());
    for (let i = 0; i < 8; i++) {
      out.push(k);
      k = previousQuarterKey(k);
    }
    return out;
  }, []);
  const [simQuarter, setSimQuarter] = useState<string>(() => quarterChoices[0]);
  const simQ = useMemo(() => parseQuarterKey(simQuarter), [simQuarter]);
  const monthLabels = useMemo(() => (simQ ? simQ.monthLabels : [...SIM_MONTHS]), [simQ]);
  const [result, setResult] = useState<SimulateResult | null>(null);
  const [running, setRunning] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  const reqId = useRef(0);

  const run = useCallback(async () => {
    const id = ++reqId.current;
    setRunning(true);
    setCallError(null);
    const achievements: Record<string, number | null> = {};
    for (const k of achKpis) achievements[k] = toNumOrNull(ctx.achievements[k] ?? '');
    const targets: Record<string, number | null> = {};
    for (const k of tgtKpis) targets[k] = toNumOrNull(ctx.targets[k] ?? '');
    const visibility: Record<string, number | null> = {};
    for (const k of visKeys) visibility[k] = toNumOrNull(ctx.visibility[k] ?? '');

    const months = quarterly
      ? ctx.months.map((m, i) => {
          const a: Record<string, number | null> = {};
          for (const k of achKpis) a[k] = toNumOrNull(m.achievements[k] ?? '');
          const t: Record<string, number | null> = {};
          for (const k of tgtKpis) t[k] = toNumOrNull(m.targets[k] ?? '');
          return { label: monthLabels[i], achievements: a, targets: t };
        })
      : null;

    const res = await simulate({
      attachsTo: draft.attachsTo,
      output: draft.output,
      rounding: draft.rounding,
      inputs: draft.inputs,
      pipeline: draft.pipeline,
      effectiveFrom: draft.effectiveFrom,
      effectiveTo: draft.effectiveTo,
      ...(quarterly ? { evaluationBasis: 'QUARTER' as const } : {}),
      context: {
        ...(months ? { months, quarterLabel: simQ?.label ?? 'the quarter' } : {}),
        achievements,
        targets,
        segment: {
          program: ctx.segment.program || null,
          programCategory: ctx.segment.programCategory || null,
          outletType: ctx.segment.outletType || null,
          metro: ctx.segment.metro || null,
        },
        ...(visKeys.length > 0 ? { visibility } : {}),
      },
    });
    if (id !== reqId.current) return; // a newer run superseded this one
    if (res.success) setResult(res.data);
    else setCallError(res.error ?? 'Simulation failed');
    setRunning(false);
  }, [achKpis, tgtKpis, visKeys, ctx, draft, quarterly, monthLabels, simQ]);

  // Debounced auto-run whenever the draft or sample context changes.
  useEffect(() => {
    const t = setTimeout(() => void run(), 400);
    return () => clearTimeout(t);
  }, [run]);

  const setAch = (k: string, v: string) =>
    setCtx((c) => ({ ...c, achievements: { ...c.achievements, [k]: v } }));
  const setTgt = (k: string, v: string) =>
    setCtx((c) => ({ ...c, targets: { ...c.targets, [k]: v } }));
  const setSeg = (k: keyof SampleContext['segment'], v: string) =>
    setCtx((c) => ({ ...c, segment: { ...c.segment, [k]: v } }));
  const setVis = (k: string, v: string) =>
    setCtx((c) => ({ ...c, visibility: { ...c.visibility, [k]: v } }));
  const setMonth = (i: number, which: 'achievements' | 'targets', k: string, v: string) =>
    setCtx((c) => ({
      ...c,
      months: c.months.map((m, idx) => (idx === i ? { ...m, [which]: { ...m[which], [k]: v } } : m)),
    }));

  const numCls =
    'w-full rounded-lg border border-gray-200 px-2.5 py-1.5 text-sm focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20';

  return (
    <div className="rounded-2xl border border-gray-200 bg-white shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--brand-primary)]" />
          <p className="text-sm font-bold text-gray-900">Live simulator</p>
        </div>
        <button
          type="button"
          onClick={() => void run()}
          disabled={running}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--brand-primary)] px-2.5 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
        >
          {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          Simulate
        </button>
      </div>

      <div className="space-y-4 p-4">
        {/* Sample context */}
        <div className="space-y-3">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Sample outlet</p>

          {achKpis.length === 0 && tgtKpis.length === 0 && visKeys.length === 0 && (
            <p className="text-xs text-gray-400">Add inputs to the rule to supply sample achievement / target values.</p>
          )}

          {quarterly && (achKpis.length > 0 || tgtKpis.length > 0) && (
            <div className="space-y-2" data-testid="sim-quarter-months">
              <div>
                <label htmlFor="sim-quarter" className={labelCls}>Test quarter</label>
                <select id="sim-quarter" value={simQuarter} onChange={(e) => setSimQuarter(e.target.value)} className={numCls}>
                  {quarterChoices.map((k) => {
                    const q = parseQuarterKey(k)!;
                    return (
                      <option key={k} value={k}>
                        {q.label} ({q.fyLabel})
                      </option>
                    );
                  })}
                </select>
              </div>
              <p className="text-[11px] text-gray-500">Quarterly rule — enter each month of the quarter (blank = missing for that month).</p>
              <div className="grid grid-cols-3 gap-1.5 text-center text-[10px] font-semibold uppercase tracking-wide text-gray-500" data-testid="sim-month-labels">
                {monthLabels.map((l) => (
                  <span key={l}>{l}</span>
                ))}
              </div>
              {(
                [
                  ...achKpis.map((k) => ({ which: 'achievements' as const, k, label: `Achievement · ${k}` })),
                  ...tgtKpis.map((k) => ({ which: 'targets' as const, k, label: `Target · ${k}` })),
                ]
              ).map(({ which, k, label }) => (
                <div key={`${which}-${k}`}>
                  <p className={labelCls}>{label}</p>
                  <div className="grid grid-cols-3 gap-1.5">
                    {monthLabels.map((mLabel, i) => (
                      <input
                        key={mLabel}
                        type="number"
                        aria-label={`${label} · ${mLabel}`}
                        value={ctx.months[i][which][k] ?? ''}
                        placeholder={mLabel}
                        onChange={(e) => setMonth(i, which, k, e.target.value)}
                        className={numCls}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {!quarterly && achKpis.length > 0 && (
            <div className="grid grid-cols-1 gap-2">
              {achKpis.map((k) => (
                <div key={`a-${k}`}>
                  <label htmlFor={`sim-ach-${k}`} className={labelCls}>Achievement · {k}</label>
                  <input
                    id={`sim-ach-${k}`}
                    type="number"
                    value={ctx.achievements[k] ?? ''}
                    placeholder="blank = missing"
                    onChange={(e) => setAch(k, e.target.value)}
                    className={numCls}
                  />
                </div>
              ))}
            </div>
          )}

          {!quarterly && tgtKpis.length > 0 && (
            <div className="grid grid-cols-1 gap-2">
              {tgtKpis.map((k) => (
                <div key={`t-${k}`}>
                  <label htmlFor={`sim-tgt-${k}`} className={labelCls}>Target · {k}</label>
                  <input
                    id={`sim-tgt-${k}`}
                    type="number"
                    value={ctx.targets[k] ?? ''}
                    placeholder="blank = missing"
                    onChange={(e) => setTgt(k, e.target.value)}
                    className={numCls}
                  />
                </div>
              ))}
            </div>
          )}

          {visKeys.length > 0 && (
            <div className="grid grid-cols-1 gap-2">
              {visKeys.map((k) => {
                const meta = VISIBILITY_SOURCES.find((v) => v.key === k)!;
                return (
                  <div key={`v-${k}`}>
                    <label htmlFor={`sim-vis-${k}`} className={labelCls}>{meta.label}</label>
                    <input
                      id={`sim-vis-${k}`}
                      type="number"
                      min={0}
                      max={k === 'approved' || k === 'inScope' ? 1 : 4}
                      step={1}
                      value={ctx.visibility[k] ?? ''}
                      placeholder={k === 'approved' ? '1 or 0 · blank = missing' : 'blank = missing'}
                      onChange={(e) => setVis(k, e.target.value)}
                      className={numCls}
                    />
                  </div>
                );
              })}
            </div>
          )}

          <div className="grid grid-cols-1 gap-2">
            {(['program', 'programCategory', 'outletType', 'metro'] as const).map((f) => (
              <div key={f}>
                <label htmlFor={`sim-seg-${f}`} className={labelCls}>Segment · {f}</label>
                <input
                  id={`sim-seg-${f}`}
                  value={ctx.segment[f]}
                  placeholder="(blank)"
                  onChange={(e) => setSeg(f, e.target.value)}
                  className={numCls}
                />
              </div>
            ))}
          </div>
        </div>

        {/* Result */}
        <div className="border-t border-gray-100 pt-3">
          {callError ? (
            <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              <AlertCircle className="h-4 w-4 shrink-0" /> {callError}
            </div>
          ) : !result ? (
            <p className="text-xs text-gray-400">Enter sample values to see the computed points.</p>
          ) : !result.valid ? (
            <div className="space-y-1.5 rounded-xl border border-red-200 bg-red-50 p-3">
              <div className="flex items-center gap-1.5 text-xs font-bold text-red-700">
                <AlertCircle className="h-4 w-4" /> Rule config is not yet valid
              </div>
              <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-red-700">
                {result.errors.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </div>
          ) : (
            <OutcomeView result={result} awardType={draft.output.awardType} />
          )}
        </div>
      </div>
    </div>
  );
}

function OutcomeView({ result, awardType }: { result: SimulateResult; awardType?: 'POINTS' | 'PAYOUT' }) {
  const outcome = result.outcome;
  if (!outcome) return null;

  // A PAYOUT rule computes money in whole rupees (report-only), not points — label it honestly.
  const isPayout = awardType === 'PAYOUT';

  return (
    <div className="space-y-3">
      {outcome.status === 'OK' && outcome.points < 0 && (
        // Returns exceeded sales with the tenant's negative-points setting ON: a deduction (POINTS rate rules only).
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-center" data-testid="sim-deduction">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-red-600">Points deducted</p>
          <p className="text-3xl font-extrabold text-red-700">
            {isPayout ? `−₹${Math.abs(Math.round(outcome.points)).toLocaleString('en-IN')}` : `−${Math.abs(outcome.points).toLocaleString('en-IN')}`}
          </p>
          {outcome.reason && (
            <p className="mt-1 text-[11px] font-semibold text-red-700" data-testid="sim-reason">
              Reason: {outcome.reason}
            </p>
          )}
          <p className="mt-1 text-[11px] text-red-700">
            Applied only when the credit-upload file is uploaded in Credits &amp; Payouts — never by Credit in portal.
          </p>
        </div>
      )}
      {outcome.status === 'OK' && outcome.points >= 0 && (
        <div className="rounded-xl border border-green-200 bg-green-50 p-3 text-center">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-green-600">
            {isPayout ? 'Payout (₹)' : 'Points awarded'}
          </p>
          <p className="text-3xl font-extrabold text-green-700">
            {isPayout ? `₹${Math.round(outcome.points).toLocaleString('en-IN')}` : outcome.points.toLocaleString('en-IN')}
          </p>
          {outcome.reason && (
            <p className="mt-1 text-[11px] font-semibold text-amber-700" data-testid="sim-reason">
              Reason: {outcome.reason}
            </p>
          )}
          {outcome.negativeFromReturns && !outcome.negativeFromReturns.applied && outcome.negativeFromReturns.wouldBe != null && (
            <p className="mt-0.5 text-[11px] text-gray-500" data-testid="sim-would-be">
              Would be {isPayout ? `−₹${Math.abs(Math.round(outcome.negativeFromReturns.wouldBe)).toLocaleString('en-IN')}` : `−${Math.abs(outcome.negativeFromReturns.wouldBe).toLocaleString('en-IN')}`} — held at 0
            </p>
          )}
        </div>
      )}
      {outcome.status === 'SKIP' && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
          <div className="flex items-center gap-1.5 text-xs font-bold text-amber-700">
            <SkipForward className="h-4 w-4" /> Row skipped (surfaced for review)
          </div>
          <p className="mt-1 text-[11px] text-amber-700">{outcome.reason}</p>
        </div>
      )}
      {outcome.status === 'ERROR' && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3">
          <div className="flex items-center gap-1.5 text-xs font-bold text-red-700">
            <AlertCircle className="h-4 w-4" /> Evaluation error
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[11px] text-red-700">
            {outcome.errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </div>
      )}

      {result.warnings && result.warnings.length > 0 && (
        <ul className="list-disc space-y-0.5 rounded-lg border border-amber-200 bg-amber-50 py-2 pl-6 pr-2 text-[11px] text-amber-800" data-testid="sim-warnings">
          {result.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}

      {result.visibilityUsed && result.visibilityUsed.length > 0 && (
        <div className="rounded-lg border border-sky-100 bg-sky-50 p-2" data-testid="sim-visibility-used">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-sky-700">Visibility values used</p>
          <ul className="mt-1 space-y-0.5 text-[11px] text-sky-800">
            {result.visibilityUsed.map((v) => (
              <li key={v.ref}>
                {v.ref} ({VISIBILITY_SOURCES.find((s) => `visibility:${s.key}` === v.source)?.label ?? v.source}) ={' '}
                {v.value === null ? 'missing — the input’s “if the value is missing” rule applies' : v.value}
              </li>
            ))}
          </ul>
        </div>
      )}

      {outcome.trace.length > 0 && <TraceLadder trace={outcome.trace} />}
    </div>
  );
}

function TraceLadder({ trace }: { trace: TraceStep[] }) {
  return (
    <div>
      <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Step-by-step trace</p>
      <ol className="space-y-1.5">
        {trace.map((s, i) => (
          <li key={`${s.nodeId}-${i}`} className="rounded-lg border border-gray-100 bg-gray-50 p-2">
            <div className="flex items-center justify-between gap-2">
              <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-bold uppercase text-gray-500">{s.type}</span>
              <span className="text-[11px] font-semibold tabular-nums">
                <span className={s.delta > 0 ? 'text-green-600' : s.delta < 0 ? 'text-red-600' : 'text-gray-400'}>
                  {s.delta > 0 ? '+' : ''}
                  {s.delta.toLocaleString('en-IN')}
                </span>
                <span className="text-gray-400"> → </span>
                <span className="text-gray-900">{s.pointsAfter.toLocaleString('en-IN')}</span>
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-snug text-gray-600">{s.detail}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
