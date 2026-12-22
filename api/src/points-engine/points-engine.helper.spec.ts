/**
 * points-engine.helper.spec.ts — exhaustive unit tests for the PURE Points Compute Engine evaluator.
 *
 * Covers the four worked archetypes A–D from POINTS-COMPUTE-ENGINE-DESIGN.md §10 with EXACT expected
 * numbers, plus slab boundary inclusivity, marginal vs whole, pct_of_target, target=0 reject (no
 * divide-by-zero), the three null policies, floor-then-cap order, every rounding mode, the formula
 * whitelist rejections, the formula divide-by-zero guard, and trace-step chain correctness.
 */

import { evaluateRule, ruleWarnings, validateRule } from './points-engine.helper';
import {
  PointsRuleConfig,
  PipelineNode,
  RuleInput,
  EvalContext,
  EvalOutcome,
  RoundingSpec,
} from './points-engine.types';

// ── Builders ──────────────────────────────────────────────────────────────────

function rule(partial: {
  inputs?: RuleInput[];
  pipeline: PipelineNode[];
  rounding?: RoundingSpec;
}): PointsRuleConfig {
  return {
    ruleId: 'rule_test',
    tenantId: 'deoleo',
    version: 1,
    status: 'published',
    effectiveFrom: '2026-01-01',
    attachsTo: { scope: 'program_kpi', kpiCode: 'CASES_SOLD' },
    evaluationBasis: 'PERIOD_AGGREGATE',
    output: { awardType: 'POINTS', fieldId: 'cf_test' },
    rounding: partial.rounding ?? { mode: 'half_up', scale: 0 },
    inputs: partial.inputs ?? [],
    pipeline: partial.pipeline,
  };
}

function ctx(partial: Partial<EvalContext>): EvalContext {
  return {
    achievements: partial.achievements ?? {},
    targets: partial.targets ?? {},
    segment: partial.segment ?? {},
    meta: partial.meta,
  };
}

/** Narrowing helpers for the outcome union. */
function expectOk(o: EvalOutcome): Extract<EvalOutcome, { status: 'OK' }> {
  expect(o.status).toBe('OK');
  return o as Extract<EvalOutcome, { status: 'OK' }>;
}
function expectSkip(o: EvalOutcome): Extract<EvalOutcome, { status: 'SKIP' }> {
  expect(o.status).toBe('SKIP');
  return o as Extract<EvalOutcome, { status: 'SKIP' }>;
}

// ════════════════════════════════════════════════════════════════════════════
// §10 Archetype A — Flat per-case (L1)
// ════════════════════════════════════════════════════════════════════════════

describe('Archetype A — flat per-case (L1 rate)', () => {
  const r = rule({
    inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
    pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 2 }],
  });

  it('137 cases × 2 = 274', () => {
    const o = expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: 137 } })));
    expect(o.points).toBe(274);
    expect(o.trace).toHaveLength(1);
    expect(o.trace[0]).toMatchObject({ nodeId: 'r1', type: 'rate', pointsBefore: 0, delta: 274, pointsAfter: 274 });
  });

  it('0 cases → 0', () => {
    expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: 0 } }))).points).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §10 Archetype B — %-of-target slab, the marginal-vs-whole swing (the single best `apply` test)
// ════════════════════════════════════════════════════════════════════════════

describe('Archetype B — %-of-target slab, marginal vs whole (600 cases, target 500)', () => {
  // Bands on pct-of-target: [0,80%)→2, [80,100%)→3, [100%,∞)→4 pts per CASE.
  // Scaled to a 500 target → [0,400)→2, [400,500)→3, [500,∞)→4 on raw cases.
  const bands = [
    { from: 0, to: 80, rate: 2 },
    { from: 80, to: 100, rate: 3 },
    { from: 100, to: null, rate: 4 },
  ];
  const inputs: RuleInput[] = [
    { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
    { ref: 'target', source: 'target:CASES_SOLD', type: 'number', nullAs: 'reject' },
  ];
  const slab = (apply: 'marginal' | 'whole'): PipelineNode => ({
    type: 'slab',
    id: 's1',
    basis: 'pct_of_target',
    measure: { var: 'cases' },
    target: { var: 'target' },
    apply,
    bands,
  });
  const c600 = ctx({ achievements: { CASES_SOLD: 600 }, targets: { CASES_SOLD: 500 } });

  it('MARGINAL: 400×2 + 100×3 + 100×4 = 1,500', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), c600)).points).toBe(1500);
  });

  it('WHOLE (cliff): 600 lands the ≥100% band @4 → 600×4 = 2,400', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('whole')] }), c600)).points).toBe(2400);
  });

  it('the marginal↔whole swing is 900 points on identical bands + input', () => {
    const m = expectOk(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), c600)).points;
    const w = expectOk(evaluateRule(rule({ inputs, pipeline: [slab('whole')] }), c600)).points;
    expect(w - m).toBe(900);
  });

  it('boundary inclusivity at EXACTLY 100% (500 cases): lands the [100,∞) band, not [80,100)', () => {
    const c500 = ctx({ achievements: { CASES_SOLD: 500 }, targets: { CASES_SOLD: 500 } });
    // marginal: 400×2 + 100×3 + 0 = 1,100 ; whole: 500×4 = 2,000
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), c500)).points).toBe(1100);
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('whole')] }), c500)).points).toBe(2000);
  });

  it('target = 0 → SKIP with reason (NEVER divides by zero / NaN / Infinity)', () => {
    const c0 = ctx({ achievements: { CASES_SOLD: 600 }, targets: { CASES_SOLD: 0 } });
    const o = expectSkip(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), c0));
    expect(o.reason).toMatch(/target is 0/);
  });

  it('target null + nullAs zero → becomes 0 → SKIP (guarded, no divide-by-zero)', () => {
    const inputsZeroTarget: RuleInput[] = [
      { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
      { ref: 'target', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' },
    ];
    const cNull = ctx({ achievements: { CASES_SOLD: 600 }, targets: { CASES_SOLD: null } });
    expectSkip(evaluateRule(rule({ inputs: inputsZeroTarget, pipeline: [slab('marginal')] }), cNull));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §10 Archetype C — gated milestone + cap + floor (L3), order gate→accrual→milestone→floor→cap
// ════════════════════════════════════════════════════════════════════════════

describe('Archetype C — gated milestone + cap (L3)', () => {
  // Litres target 4,000; gate at 80% (=3,200 litres); 1 pt/L once gated; +1,000 at ≥100%; floor 500; cap 5,000.
  const inputs: RuleInput[] = [
    { ref: 'litres', kpiCode: 'LITRES', type: 'number', nullAs: 'reject' },
    { ref: 'target', source: 'target:LITRES', type: 'number', nullAs: 'reject' },
  ];
  const pipeline: PipelineNode[] = [
    { type: 'gate', id: 'g1', when: { op: 'gte', left: { var: 'litres' }, right: { lit: 3200 } }, onFail: 'zero' },
    { type: 'rate', id: 'r1', measure: { var: 'litres' }, rate: 1 },
    { type: 'milestone', id: 'm1', when: { op: 'gte', left: { var: 'litres' }, right: { var: 'target' } }, flat: 1000 },
    { type: 'floor', id: 'f1', min: 500 },
    { type: 'cap', id: 'c1', max: 5000 },
  ];
  const r = rule({ inputs, pipeline });
  const at = (litres: number) => ctx({ achievements: { LITRES: litres }, targets: { LITRES: 4000 } });

  it('3,000 L (75%) fails the gate → 0 (floor 500 does NOT revive it)', () => {
    const o = expectOk(evaluateRule(r, at(3000)));
    expect(o.points).toBe(0);
    // gate short-circuits before floor/cap — only the gate step is traced.
    expect(o.trace[o.trace.length - 1]).toMatchObject({ nodeId: 'g1', pointsAfter: 0 });
    expect(o.trace.some((s) => s.nodeId === 'f1')).toBe(false);
  });

  it('3,400 L (85%): gated in, 3,400 pts, no milestone, under cap → 3,400', () => {
    expect(expectOk(evaluateRule(r, at(3400))).points).toBe(3400);
  });

  it('4,800 L (120%): 4,800 + 1,000 milestone = 5,800 → capped at 5,000', () => {
    expect(expectOk(evaluateRule(r, at(4800))).points).toBe(5000);
  });

  it('trace-step chain is internally consistent and explains the final number (4,800 case)', () => {
    const o = expectOk(evaluateRule(r, at(4800)));
    // Each step chains: pointsBefore == previous pointsAfter, and pointsAfter == pointsBefore + delta.
    let prevAfter = 0;
    for (const s of o.trace) {
      expect(s.pointsBefore).toBe(prevAfter);
      expect(s.pointsAfter).toBe(s.pointsBefore + s.delta);
      prevAfter = s.pointsAfter;
    }
    expect(o.points).toBe(prevAfter); // final rounding is a no-op on whole points
    expect(o.trace.map((s) => s.nodeId)).toEqual(['g1', 'r1', 'm1', 'f1', 'c1']);
    expect(o.trace[4].type).toBe('cap');
    expect(o.trace[4].detail).toContain('cap 5000');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §10 Archetype D — two-KPI bundled bonus + compliance multiplier (L4 formula)
// ════════════════════════════════════════════════════════════════════════════

describe('Archetype D — two-KPI gate + multiplier (L4 formula)', () => {
  const inputs: RuleInput[] = [
    { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
    { ref: 'newOutlets', kpiCode: 'NEW_OUTLETS', type: 'number', nullAs: 'zero' },
    { ref: 'visibility', kpiCode: 'VISIBILITY', type: 'number', nullAs: 'zero' },
  ];
  const r = rule({
    inputs,
    pipeline: [
      {
        type: 'formula',
        id: 'f1',
        output: 'set',
        expr: 'if(newOutlets >= 3 && visibility >= 90, cases * (visibility / 100) + 2000, cases)',
      },
    ],
  });
  const at = (cases: number, newOutlets: number, visibility: number) =>
    ctx({ achievements: { CASES_SOLD: cases, NEW_OUTLETS: newOutlets, VISIBILITY: visibility } });

  it('(400 cases, 4 new, 95% vis) qualifies → 400×0.95 + 2000 = 2,380', () => {
    expect(expectOk(evaluateRule(r, at(400, 4, 95))).points).toBe(2380);
  });

  it('(400, 2, 95) fails new-outlet gate → base 400', () => {
    expect(expectOk(evaluateRule(r, at(400, 2, 95))).points).toBe(400);
  });

  it('(400, 4, 88) fails visibility gate → base 400', () => {
    expect(expectOk(evaluateRule(r, at(400, 4, 88))).points).toBe(400);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Slab — absolute basis, marginal vs whole, exact-boundary inclusivity
// ════════════════════════════════════════════════════════════════════════════

describe('Slab — absolute basis', () => {
  const bands = [
    { from: 0, to: 100, rate: 1 },
    { from: 100, to: null, rate: 2 },
  ];
  const inputs: RuleInput[] = [{ ref: 'u', kpiCode: 'U', type: 'number', nullAs: 'reject' }];
  const slab = (apply: 'marginal' | 'whole'): PipelineNode => ({
    type: 'slab',
    id: 's1',
    basis: 'absolute',
    measure: { var: 'u' },
    apply,
    bands,
  });

  it('150 marginal: 100×1 + 50×2 = 200', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), ctx({ achievements: { U: 150 } }))).points).toBe(200);
  });
  it('150 whole (cliff): 150×2 = 300', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('whole')] }), ctx({ achievements: { U: 150 } }))).points).toBe(300);
  });
  it('exactly 100 lands the [100,∞) band (from-inclusive, to-exclusive): marginal 100, whole 200', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('marginal')] }), ctx({ achievements: { U: 100 } }))).points).toBe(100);
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [slab('whole')] }), ctx({ achievements: { U: 100 } }))).points).toBe(200);
  });

  it('per-band flat is added once the band is entered (marginal)', () => {
    const withFlat: PipelineNode = {
      type: 'slab',
      id: 's1',
      basis: 'absolute',
      measure: { var: 'u' },
      apply: 'marginal',
      bands: [
        { from: 0, to: 100, rate: 1, flat: 50 },
        { from: 100, to: null, rate: 2, flat: 500 },
      ],
    };
    // 150: band0 100×1+50 = 150 ; band1 50×2+500 = 600 ; total 750
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: [withFlat] }), ctx({ achievements: { U: 150 } }))).points).toBe(750);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Null policies — reject / zero / skipRule (distinguished)
// ════════════════════════════════════════════════════════════════════════════

describe('Null policies', () => {
  // p is always present (50); x is ABSENT and carries the policy under test.
  const build = (xPolicy: RuleInput['nullAs']) =>
    rule({
      inputs: [
        { ref: 'p', kpiCode: 'P', type: 'number', nullAs: 'reject' },
        { ref: 'x', kpiCode: 'X', type: 'number', nullAs: xPolicy },
      ],
      pipeline: [
        { type: 'rate', id: 'rp', measure: { var: 'p' }, rate: 1 },
        { type: 'rate', id: 'rx', measure: { var: 'x' }, rate: 1 },
      ],
    });
  const cMissingX = ctx({ achievements: { P: 50 } }); // X omitted entirely

  it("'zero': absent X becomes 0 → 50 (from p) + 0 (from x) = 50", () => {
    expect(expectOk(evaluateRule(build('zero'), cMissingX)).points).toBe(50);
  });

  it("'skipRule': the whole rule contributes 0 (OK, not an error)", () => {
    const o = expectOk(evaluateRule(build('skipRule'), cMissingX));
    expect(o.points).toBe(0);
  });

  it("'reject': the row is SKIPPED-with-reason", () => {
    const o = expectSkip(evaluateRule(build('reject'), cMissingX));
    expect(o.reason).toMatch(/x/);
  });

  it('a blank cell is an OMITTED key, not 0 — null is treated identically to a missing key', () => {
    const cNull = ctx({ achievements: { P: 50, X: null } });
    expectSkip(evaluateRule(build('reject'), cNull));
  });

  it('reject DOMINATES skipRule when both are absent (safe-for-money precedence)', () => {
    const r = rule({
      inputs: [
        { ref: 'a', kpiCode: 'A', type: 'number', nullAs: 'skipRule' },
        { ref: 'b', kpiCode: 'B', type: 'number', nullAs: 'reject' },
      ],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'a' }, rate: 1 }],
    });
    expectSkip(evaluateRule(r, ctx({ achievements: {} })));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Floor-then-cap ordering (always floor first, then cap)
// ════════════════════════════════════════════════════════════════════════════

describe('Floor then cap ordering', () => {
  it('floor 1000 then cap 800 on 500 pts → 800 (floor-first; cap-first would give 1000)', () => {
    const r = rule({
      pipeline: [
        { type: 'rate', id: 'r1', measure: { lit: 500 }, rate: 1 },
        { type: 'floor', id: 'f1', min: 1000 },
        { type: 'cap', id: 'c1', max: 800 },
      ],
    });
    const o = expectOk(evaluateRule(r, ctx({})));
    expect(o.points).toBe(800);
    // floor raised 500→1000, then cap pulled 1000→800.
    expect(o.trace.find((s) => s.nodeId === 'f1')!.pointsAfter).toBe(1000);
    expect(o.trace.find((s) => s.nodeId === 'c1')!.pointsAfter).toBe(800);
  });

  it('floor applies even when a cap node is listed BEFORE it in the pipeline (order is structural)', () => {
    const r = rule({
      pipeline: [
        { type: 'rate', id: 'r1', measure: { lit: 300 }, rate: 1 },
        { type: 'cap', id: 'c1', max: 5000 }, // listed first, still applied AFTER floor
        { type: 'floor', id: 'f1', min: 500 },
      ],
    });
    expect(expectOk(evaluateRule(r, ctx({}))).points).toBe(500);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Rounding modes (single, final)
// ════════════════════════════════════════════════════════════════════════════

describe('Rounding modes', () => {
  const at = (measure: number, rate: number, rounding: RoundingSpec) =>
    expectOk(
      evaluateRule(rule({ pipeline: [{ type: 'rate', id: 'r1', measure: { lit: measure }, rate }], rounding }), ctx({})),
    ).points;

  it('2.5 → half_up 3, half_even 2, floor 2, ceil 3', () => {
    expect(at(5, 0.5, { mode: 'half_up', scale: 0 })).toBe(3);
    expect(at(5, 0.5, { mode: 'half_even', scale: 0 })).toBe(2);
    expect(at(5, 0.5, { mode: 'floor', scale: 0 })).toBe(2);
    expect(at(5, 0.5, { mode: 'ceil', scale: 0 })).toBe(3);
  });

  it('3.5 → half_up 4, half_even 4, floor 3, ceil 4', () => {
    expect(at(7, 0.5, { mode: 'half_up', scale: 0 })).toBe(4);
    expect(at(7, 0.5, { mode: 'half_even', scale: 0 })).toBe(4);
    expect(at(7, 0.5, { mode: 'floor', scale: 0 })).toBe(3);
    expect(at(7, 0.5, { mode: 'ceil', scale: 0 })).toBe(4);
  });

  it('rounding happens ONCE at the end (scale > 0 keeps declared decimals)', () => {
    expect(at(1.2345, 1, { mode: 'half_up', scale: 2 })).toBe(1.23);
  });

  it('negative intermediate result is clamped to the non-negative whole-points invariant', () => {
    const r = rule({
      pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: '0 - 50' }],
    });
    expect(expectOk(evaluateRule(r, ctx({}))).points).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Gate / segmentFilter onFail semantics
// ════════════════════════════════════════════════════════════════════════════

describe('Gate / segmentFilter onFail', () => {
  const base = (onFail: 'zero' | 'skipNode' | 'passthrough'): PipelineNode[] => [
    { type: 'gate', id: 'g1', when: { op: 'gte', left: { var: 'v' }, right: { lit: 100 } }, onFail },
    { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 1 },
  ];
  const inputs: RuleInput[] = [{ ref: 'v', kpiCode: 'V', type: 'number', nullAs: 'reject' }];

  it("onFail 'zero' failing → 0 (hard gate)", () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: base('zero') }), ctx({ achievements: { V: 50 } }))).points).toBe(0);
  });
  it("onFail 'skipNode' failing → pipeline continues → rate still accrues 50", () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: base('skipNode') }), ctx({ achievements: { V: 50 } }))).points).toBe(50);
  });
  it("onFail 'passthrough' failing → continues → 50", () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: base('passthrough') }), ctx({ achievements: { V: 50 } }))).points).toBe(50);
  });
  it('gate passing → full accrual', () => {
    expect(expectOk(evaluateRule(rule({ inputs, pipeline: base('zero') }), ctx({ achievements: { V: 120 } }))).points).toBe(120);
  });

  it('segmentFilter allows only the listed segment values', () => {
    const r = rule({
      inputs,
      pipeline: [
        { type: 'segmentFilter', id: 'sf1', field: 'program', allow: ['GOLD'], onFail: 'zero' },
        { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 1 },
      ],
    });
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { program: 'GOLD' } }))).points).toBe(100);
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { program: 'SILVER' } }))).points).toBe(0);
  });

  it('segmentFilter on metro restricts to the listed metro values (null metro → excluded, like outletType null)', () => {
    const r = rule({
      inputs,
      pipeline: [
        { type: 'segmentFilter', id: 'sf_metro', field: 'metro', allow: ['Metro'], onFail: 'zero' },
        { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 1 },
      ],
    });
    // Matching metro value → accrues.
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { metro: 'Metro' } }))).points).toBe(100);
    // Non-matching metro value → withheld (onFail zero).
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { metro: 'Non-Metro' } }))).points).toBe(0);
    // metro null (outlet master didn't set it) → excluded, SAME semantics as a null outletType.
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { metro: null } }))).points).toBe(0);
    // metro key absent entirely → also excluded (segVal collapses to null).
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: {} }))).points).toBe(0);
  });

  it('gate referencing a metro Segment-field input fires / withholds correctly', () => {
    const r = rule({
      inputs: [
        { ref: 'v', kpiCode: 'V', type: 'number', nullAs: 'reject' },
        { ref: 'seg', source: 'segment:metro', type: 'enum', values: ['Metro', 'Non-Metro'], nullAs: 'reject' },
      ],
      pipeline: [
        { type: 'gate', id: 'g_metro', when: { op: 'eq', left: { var: 'seg' }, right: { lit: 'Metro' } }, onFail: 'zero' },
        { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 1 },
      ],
    });
    // metro = "Metro" → gate passes → full accrual.
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { metro: 'Metro' } }))).points).toBe(100);
    // metro = "Non-Metro" → gate fails → 0 (hard gate).
    expect(expectOk(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: { metro: 'Non-Metro' } }))).points).toBe(0);
    // metro absent → the reject-input surfaces the row for review (SKIP), not silently zeroed.
    expectSkip(evaluateRule(r, ctx({ achievements: { V: 100 }, segment: {} })));
  });

  it('ENUM text comparisons (builder fix 2026-11-26): validateRule accepts a STRING literal; = and ≠ match the exact value', () => {
    const mk = (op: 'eq' | 'neq') =>
      rule({
        inputs: [
          { ref: 'v', kpiCode: 'V', type: 'number', nullAs: 'reject' },
          { ref: 'metro', source: 'segment:metro', type: 'enum', values: ['Metro', 'Non Metro', 'Yes', 'No'], nullAs: 'reject' },
        ],
        pipeline: [
          { type: 'gate', id: 'g', when: { op, left: { var: 'metro' }, right: { lit: 'Non Metro' } }, onFail: 'zero' },
          { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 1 },
        ],
      });
    expect(validateRule(mk('eq'))).toEqual([]);
    expect(validateRule(mk('neq'))).toEqual([]);
    expect(expectOk(evaluateRule(mk('eq'), ctx({ achievements: { V: 100 }, segment: { metro: 'Non Metro' } }))).points).toBe(100);
    expect(expectOk(evaluateRule(mk('eq'), ctx({ achievements: { V: 100 }, segment: { metro: 'Metro' } }))).points).toBe(0);
    expect(expectOk(evaluateRule(mk('neq'), ctx({ achievements: { V: 100 }, segment: { metro: 'Metro' } }))).points).toBe(100);
    expect(expectOk(evaluateRule(mk('neq'), ctx({ achievements: { V: 100 }, segment: { metro: 'Non Metro' } }))).points).toBe(0);
  });

  it('ADDITIVE/Deoleo-safe: a rule that does not reference metro computes IDENTICALLY whether or not the segment carries a metro value', () => {
    const r = rule({
      inputs,
      pipeline: [
        { type: 'segmentFilter', id: 'sf1', field: 'program', allow: ['GOLD'], onFail: 'zero' },
        { type: 'rate', id: 'r1', measure: { var: 'v' }, rate: 2 },
      ],
    });
    const withoutMetro = evaluateRule(r, ctx({ achievements: { V: 137 }, segment: { program: 'GOLD' } }));
    const withMetro = evaluateRule(r, ctx({ achievements: { V: 137 }, segment: { program: 'GOLD', metro: 'Metro' } }));
    // The new segment key is ignored by a rule that doesn't use it → byte-identical outcome.
    expect(withMetro).toEqual(withoutMetro);
    expect(expectOk(withMetro).points).toBe(274);
  });

  it('nested predicate (all/any/not) evaluates correctly in a gate', () => {
    const r = rule({
      inputs: [
        { ref: 'a', kpiCode: 'A', type: 'number', nullAs: 'reject' },
        { ref: 'b', kpiCode: 'B', type: 'number', nullAs: 'reject' },
      ],
      pipeline: [
        {
          type: 'gate',
          id: 'g1',
          when: { all: [{ op: 'gte', left: { var: 'a' }, right: { lit: 10 } }, { op: 'gte', left: { var: 'b' }, right: { lit: 5 } }] },
          onFail: 'zero',
        },
        { type: 'rate', id: 'r1', measure: { var: 'a' }, rate: 1 },
      ],
    });
    expect(expectOk(evaluateRule(r, ctx({ achievements: { A: 10, B: 5 } }))).points).toBe(10);
    expect(expectOk(evaluateRule(r, ctx({ achievements: { A: 10, B: 4 } }))).points).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Formula — divide-by-zero guard + if() laziness
// ════════════════════════════════════════════════════════════════════════════

describe('Formula runtime safety', () => {
  const inputs: RuleInput[] = [
    { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
    { ref: 'denom', kpiCode: 'DENOM', type: 'number', nullAs: 'reject' },
  ];

  it('division by zero → SKIP (never NaN/Infinity)', () => {
    const r = rule({ inputs, pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: 'cases / denom' }] });
    const o = expectSkip(evaluateRule(r, ctx({ achievements: { CASES_SOLD: 100, DENOM: 0 } })));
    expect(o.reason).toMatch(/division by zero/);
  });

  it('if() is LAZY — the untaken divide-by-zero branch never runs', () => {
    const r = rule({
      inputs,
      pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: 'if(denom == 0, 0, cases / denom)' }],
    });
    expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: 100, DENOM: 0 } }))).points).toBe(0);
  });

  it('&& short-circuits — the right operand divide-by-zero never runs', () => {
    const r = rule({
      inputs,
      pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: 'if(denom != 0 && cases / denom > 1, 999, 7)' }],
    });
    expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: 100, DENOM: 0 } }))).points).toBe(7);
  });

  it('formula output add / multiply / set combine with points-so-far', () => {
    const inputsC: RuleInput[] = [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }];
    const run = (output: 'add' | 'multiply' | 'set') =>
      expectOk(
        evaluateRule(
          rule({
            inputs: inputsC,
            pipeline: [
              { type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 1 }, // 100 so far
              { type: 'formula', id: 'f1', output, expr: '10' },
            ],
          }),
          ctx({ achievements: { CASES_SOLD: 100 } }),
        ),
      ).points;
    expect(run('add')).toBe(110);
    expect(run('multiply')).toBe(1000);
    expect(run('set')).toBe(10);
  });

  it('whitelisted math functions evaluate (min/max/abs/round/floor/ceil/clamp)', () => {
    const inputsC: RuleInput[] = [{ ref: 'x', kpiCode: 'X', type: 'number', nullAs: 'reject' }];
    const run = (expr: string, x: number) =>
      expectOk(evaluateRule(rule({ inputs: inputsC, pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr }] }), ctx({ achievements: { X: x } }))).points;
    expect(run('min(x, 50)', 80)).toBe(50);
    expect(run('max(x, 50)', 80)).toBe(80);
    expect(run('abs(x)', -7)).toBe(7);
    expect(run('clamp(x, 10, 20)', 35)).toBe(20);
    expect(run('floor(x / 3)', 10)).toBe(3);
    expect(run('ceil(x / 3)', 10)).toBe(4);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// validateRule — formula whitelist + structural config checks
// ════════════════════════════════════════════════════════════════════════════

describe('validateRule — formula whitelist (no eval, bounded AST)', () => {
  const formulaRule = (expr: string): PointsRuleConfig =>
    rule({
      inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr }],
    });

  it('a valid formula passes (returns [])', () => {
    expect(validateRule(formulaRule('if(cases > 0, cases * 2, 0)'))).toEqual([]);
  });

  it('REJECTS member access (cases.foo)', () => {
    const errs = validateRule(formulaRule('cases.foo'));
    expect(errs.some((e) => /parse error/.test(e))).toBe(true);
  });

  it('REJECTS indexing (cases[0])', () => {
    expect(validateRule(formulaRule('cases[0]')).some((e) => /parse error/.test(e))).toBe(true);
  });

  it('REJECTS assignment (cases = 1)', () => {
    expect(validateRule(formulaRule('cases = 1')).some((e) => /parse error/.test(e))).toBe(true);
  });

  it('REJECTS an unknown function (evil(cases))', () => {
    expect(validateRule(formulaRule('evil(cases)')).some((e) => /unknown function "evil"/.test(e))).toBe(true);
  });

  it('REJECTS an undeclared variable reference (notDeclared + 1)', () => {
    expect(validateRule(formulaRule('notDeclared + 1')).some((e) => /undeclared input "notDeclared"/.test(e))).toBe(true);
  });

  it('REJECTS an over-deep AST (> 20)', () => {
    const deep = '-'.repeat(21) + 'cases'; // 21 nested unary nodes → depth 22
    expect(validateRule(formulaRule(deep)).some((e) => /too deep/.test(e))).toBe(true);
  });

  it('REJECTS an over-large AST (> 200 nodes)', () => {
    const big = 'max(' + Array(201).fill('cases').join(', ') + ')'; // 1 call + 201 vars = 202 nodes
    expect(validateRule(formulaRule(big)).some((e) => /too large/.test(e))).toBe(true);
  });

  it('REJECTS wrong function arity (clamp needs 3 args)', () => {
    expect(validateRule(formulaRule('clamp(cases, 1)')).some((e) => /expects 3 arg/.test(e))).toBe(true);
  });

  it('REJECTS a bitwise/unexpected character (cases & 1)', () => {
    expect(validateRule(formulaRule('cases & 1')).some((e) => /parse error/.test(e))).toBe(true);
  });
});

describe('validateRule — structural config checks', () => {
  it('a well-formed rate rule is valid', () => {
    const r = rule({
      inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 2 }],
    });
    expect(validateRule(r)).toEqual([]);
  });

  it('flags a measure var that is not a declared input', () => {
    const r = rule({
      inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'unknownVar' }, rate: 2 }],
    });
    expect(validateRule(r).some((e) => /undeclared input "unknownVar"/.test(e))).toBe(true);
  });

  it('flags slab band gap / overlap (non-contiguous half-open bands)', () => {
    const gap = rule({
      inputs: [{ ref: 'u', kpiCode: 'U', type: 'number', nullAs: 'reject' }],
      pipeline: [
        {
          type: 'slab',
          id: 's1',
          basis: 'absolute',
          measure: { var: 'u' },
          apply: 'marginal',
          bands: [
            { from: 0, to: 100, rate: 1 },
            { from: 150, to: null, rate: 2 }, // gap 100..150
          ],
        },
      ],
    });
    expect(validateRule(gap).some((e) => /contiguous/.test(e))).toBe(true);

    const overlap = rule({
      inputs: [{ ref: 'u', kpiCode: 'U', type: 'number', nullAs: 'reject' }],
      pipeline: [
        {
          type: 'slab',
          id: 's1',
          basis: 'absolute',
          measure: { var: 'u' },
          apply: 'marginal',
          bands: [
            { from: 0, to: 100, rate: 1 },
            { from: 80, to: null, rate: 2 }, // overlaps 80..100
          ],
        },
      ],
    });
    expect(validateRule(overlap).some((e) => /contiguous/.test(e))).toBe(true);
  });

  it('flags a non-last band that is open-ended (to=null)', () => {
    const r = rule({
      inputs: [{ ref: 'u', kpiCode: 'U', type: 'number', nullAs: 'reject' }],
      pipeline: [
        {
          type: 'slab',
          id: 's1',
          basis: 'absolute',
          measure: { var: 'u' },
          apply: 'whole',
          bands: [
            { from: 0, to: null, rate: 1 },
            { from: 100, to: null, rate: 2 },
          ],
        },
      ],
    });
    expect(validateRule(r).some((e) => /only the LAST band/.test(e) || /open-ended/.test(e))).toBe(true);
  });

  it('flags a pct_of_target slab missing its target operand', () => {
    const r = rule({
      inputs: [{ ref: 'u', kpiCode: 'U', type: 'number', nullAs: 'reject' }],
      pipeline: [
        {
          type: 'slab',
          id: 's1',
          basis: 'pct_of_target',
          measure: { var: 'u' },
          apply: 'marginal',
          bands: [{ from: 0, to: null, rate: 1 }],
        } as PipelineNode,
      ],
    });
    expect(validateRule(r).some((e) => /requires a target/.test(e))).toBe(true);
  });

  it('flags an enum input with no values, and a duplicate input ref', () => {
    const r = rule({
      inputs: [
        { ref: 'seg', source: 'segment:program', type: 'enum', nullAs: 'reject' }, // no values
        { ref: 'seg', kpiCode: 'X', type: 'number', nullAs: 'zero' }, // duplicate ref
      ],
      pipeline: [{ type: 'rate', id: 'r1', measure: { lit: 1 }, rate: 1 }],
    });
    const errs = validateRule(r);
    expect(errs.some((e) => /non-empty 'values'/.test(e))).toBe(true);
    expect(errs.some((e) => /duplicate input ref "seg"/.test(e))).toBe(true);
  });

  it('flags a bad nullAs, a bad rounding mode and a duplicate node id', () => {
    const r = rule({
      inputs: [{ ref: 'a', kpiCode: 'A', type: 'number', nullAs: 'bogus' as unknown as RuleInput['nullAs'] }],
      pipeline: [
        { type: 'rate', id: 'dup', measure: { var: 'a' }, rate: 1 },
        { type: 'cap', id: 'dup', max: 10 },
      ],
      rounding: { mode: 'weird' as unknown as RoundingSpec['mode'], scale: 0 },
    });
    const errs = validateRule(r);
    expect(errs.some((e) => /nullAs must be one of/.test(e))).toBe(true);
    expect(errs.some((e) => /rounding.mode must be one of/.test(e))).toBe(true);
    expect(errs.some((e) => /duplicate node id "dup"/.test(e))).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Determinism
// ════════════════════════════════════════════════════════════════════════════

describe('Determinism', () => {
  it('the same (rule, ctx) yields an identical outcome every time', () => {
    const r = rule({
      inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 3 }],
    });
    const c = ctx({ achievements: { CASES_SOLD: 42 } });
    const a = evaluateRule(r, c);
    const b = evaluateRule(r, c);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Derived pct-of-target input — relative gates (fire per-outlet, not a fixed absolute)
// ════════════════════════════════════════════════════════════════════════════

describe('Derived pct:<kpi> input (relative target-gate)', () => {
  // "Pay nothing below 80% of target" expressed RELATIVELY via a pct:CASES_SOLD input, so it fires at
  // the correct point for each outlet's own (different) target — which a fixed literal cannot express.
  const relRule = rule({
    inputs: [
      { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
      { ref: 'pct', source: 'pct:CASES_SOLD', type: 'number', nullAs: 'reject' },
    ],
    pipeline: [
      { type: 'gate', id: 'g', when: { op: 'gte', left: { var: 'pct' }, right: { lit: 80 } }, onFail: 'zero' },
      { type: 'rate', id: 'r', measure: { var: 'cases' }, rate: 1 },
    ],
  });

  it('passes at exactly 80% (400/500) → 400', () => {
    const o = evaluateRule(relRule, ctx({ achievements: { CASES_SOLD: 400 }, targets: { CASES_SOLD: 500 } }));
    expect(o.status).toBe('OK');
    if (o.status === 'OK') expect(o.points).toBe(400);
  });
  it('fails just below 80% (399/500 = 79.8%) → 0', () => {
    const o = evaluateRule(relRule, ctx({ achievements: { CASES_SOLD: 399 }, targets: { CASES_SOLD: 500 } }));
    expect(o.status).toBe('OK');
    if (o.status === 'OK') expect(o.points).toBe(0);
  });
  it('fires at a DIFFERENT absolute for a different target (820/1000 = 82%) → 820', () => {
    const o = evaluateRule(relRule, ctx({ achievements: { CASES_SOLD: 820 }, targets: { CASES_SOLD: 1000 } }));
    expect(o.status).toBe('OK');
    if (o.status === 'OK') expect(o.points).toBe(820);
  });
  it('target 0 → reject (no divide-by-zero)', () => {
    const o = evaluateRule(relRule, ctx({ achievements: { CASES_SOLD: 400 }, targets: { CASES_SOLD: 0 } }));
    expect(o.status).toBe('SKIP');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Audit fixes — HIGH-1 (finiteness/overflow), MED-3 (enum-as-measure), MED-4 (attachsTo/output)
// ════════════════════════════════════════════════════════════════════════════

describe('Audit fixes', () => {
  it('HIGH-1: arithmetic overflow (huge rate, no cap) → ERROR, never an OK Infinity', () => {
    const r = rule({
      inputs: [{ ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 1e308 }],
    });
    const o = evaluateRule(r, ctx({ achievements: { CASES_SOLD: 1000 } }));
    expect(o.status).toBe('ERROR');
  });

  it('HIGH-1: rounding.scale > 6 is rejected at validate (prevents 10^scale → Infinity → NaN)', () => {
    const r = rule({
      inputs: [{ ref: 'c', kpiCode: 'C', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'c' }, rate: 1 }],
      rounding: { mode: 'half_up', scale: 309 },
    });
    expect(validateRule(r).length).toBeGreaterThan(0);
  });

  it('MED-3: an enum input used as a numeric measure is rejected at validate', () => {
    const r = rule({
      inputs: [{ ref: 'seg', source: 'segment:program', type: 'enum', values: ['GOLD'], nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'seg' }, rate: 2 }],
    });
    expect(validateRule(r).some((e) => /number-typed/.test(e))).toBe(true);
  });

  it('MED-4: attachsTo missing kpiCode is rejected at validate', () => {
    const base = rule({
      inputs: [{ ref: 'c', kpiCode: 'C', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'c' }, rate: 1 }],
    });
    const bad = { ...base, attachsTo: { scope: 'program_kpi' } as unknown as typeof base.attachsTo };
    expect(validateRule(bad).some((e) => /kpiCode/.test(e))).toBe(true);
  });

  it('MED-4: bad output.awardType is rejected at validate', () => {
    const base = rule({
      inputs: [{ ref: 'c', kpiCode: 'C', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'c' }, rate: 1 }],
    });
    const bad = { ...base, output: { awardType: 'GARBAGE', fieldId: '' } as unknown as typeof base.output };
    expect(validateRule(bad).some((e) => /awardType/.test(e))).toBe(true);
  });

  it('a PAYOUT-award rule must use rounding.scale 0 (whole INR) — fractional rupees are rejected', () => {
    const base = rule({
      inputs: [{ ref: 'c', kpiCode: 'C', type: 'number', nullAs: 'reject' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'c' }, rate: 1 }],
      rounding: { mode: 'half_up', scale: 2 },
    });
    const payout = { ...base, output: { awardType: 'PAYOUT' as const, fieldId: 'cf_p' } };
    expect(validateRule(payout).some((e) => /PAYOUT.*scale 0|whole rupees|INR/.test(e))).toBe(true);
    // scale 0 is accepted for PAYOUT.
    const ok = {
      ...base,
      output: { awardType: 'PAYOUT' as const, fieldId: 'cf_p' },
      rounding: { mode: 'half_up' as const, scale: 0 },
    };
    expect(validateRule(ok).some((e) => /PAYOUT.*scale 0|whole rupees|INR/.test(e))).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// §3a Visibility (POSM) inputs — visibility:approved / approvedWindows / windows (owner decision 2026-11-25)
// ════════════════════════════════════════════════════════════════════════════

describe('visibility inputs (§3a)', () => {
  const visCtx = (
    visibility: EvalContext['visibility'],
    extra: Partial<EvalContext> = {},
  ): EvalContext => ({ achievements: {}, targets: {}, segment: {}, ...extra, ...(visibility !== undefined ? { visibility } : {}) });

  // SAMT-style: pay the cases rate ONLY when visibility was approved this month.
  const samt = rule({
    inputs: [
      { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
      { ref: 'visApproved', source: 'visibility:approved', type: 'number', nullAs: 'reject' },
    ],
    pipeline: [
      { type: 'gate', id: 'g1', when: { op: 'eq', left: { var: 'visApproved' }, right: { lit: 1 } }, onFail: 'zero' },
      { type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 2 },
    ],
  });

  it('gate on visibilityApproved: approved → pays; not approved → 0 (hard gate)', () => {
    const ok = expectOk(evaluateRule(samt, visCtx({ approved: 1, approvedWindows: 1, windows: 1 }, { achievements: { CASES_SOLD: 50 } })));
    expect(ok.points).toBe(100);
    expect(ok.trace[0].detail).toContain('visApproved=1');
    const no = expectOk(evaluateRule(samt, visCtx({ approved: 0, approvedWindows: 0, windows: 1 }, { achievements: { CASES_SOLD: 50 } })));
    expect(no.points).toBe(0);
    expect(no.trace[0].detail).toMatch(/FAILED/);
  });

  it('absent visibility data (tenant has none) → the input nullAs applies (reject → SKIP, zero → 0)', () => {
    const skip = expectSkip(evaluateRule(samt, visCtx(undefined, { achievements: { CASES_SOLD: 50 } })));
    expect(skip.reason).toContain('visApproved (visibility:approved)');
    const zeroRule = rule({
      inputs: [
        { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
        { ref: 'visApproved', source: 'visibility:approved', type: 'number', nullAs: 'zero' },
      ],
      pipeline: samt.pipeline,
    });
    expect(expectOk(evaluateRule(zeroRule, visCtx(undefined, { achievements: { CASES_SOLD: 50 } }))).points).toBe(0);
  });

  // Unnati-style visibility payout: ₹500 Metro / ₹250 Non-Metro when visibility approved AND billing ≥ 4,000.
  const unnati: PointsRuleConfig = {
    ...rule({
      inputs: [
        { ref: 'TOTAL', kpiCode: 'TOTAL', type: 'number', nullAs: 'zero' },
        { ref: 'visApproved', source: 'visibility:approved', type: 'number', nullAs: 'reject' },
        { ref: 'metro', source: 'segment:metro', type: 'enum', nullAs: 'reject', values: ['Metro', 'Non Metro'] },
      ],
      pipeline: [
        { type: 'formula', id: 'f1', expr: "if(visApproved == 1 && TOTAL >= 4000, if(metro == 'Metro', 500, 250), 0)", output: 'set' },
      ],
    }),
    output: { awardType: 'PAYOUT', fieldId: 'cf_vis' },
  };

  it('Unnati payout: Metro 500 / Non Metro 250 / below threshold 0 / not approved 0', () => {
    const run = (metro: string, total: number, approved: number) =>
      evaluateRule(unnati, visCtx({ approved, approvedWindows: approved, windows: 1 }, { achievements: { TOTAL: total }, segment: { metro } }));
    expect(validateRule(unnati)).toEqual([]);
    expect(expectOk(run('Metro', 4000, 1)).points).toBe(500);
    expect(expectOk(run('Non Metro', 9000, 1)).points).toBe(250);
    expect(expectOk(run('Metro', 3999, 1)).points).toBe(0);
    expect(expectOk(run('Metro', 9000, 0)).points).toBe(0);
    // A metro spelling outside the enum list (e.g. "Non-Metro") is surfaced, never guessed.
    expect(expectSkip(run('Non-Metro', 9000, 1)).reason).toMatch(/not an allowed enum value/);
  });

  it('"every window approved" via approvedWindows vs windows', () => {
    const all = rule({
      inputs: [
        { ref: 'ok', source: 'visibility:approvedWindows', type: 'number', nullAs: 'reject' },
        { ref: 'n', source: 'visibility:windows', type: 'number', nullAs: 'reject' },
      ],
      pipeline: [{ type: 'milestone', id: 'm1', when: { all: [{ op: 'gte', left: { var: 'ok' }, right: { var: 'n' } }, { op: 'gt', left: { var: 'n' }, right: { lit: 0 } }] }, flat: 100 }],
    });
    expect(expectOk(evaluateRule(all, visCtx({ approvedWindows: 2, approved: 1, windows: 2 }))).points).toBe(100);
    expect(expectOk(evaluateRule(all, visCtx({ approvedWindows: 1, approved: 1, windows: 2 }))).points).toBe(0);
  });

  it('ruleWarnings: approvedWindows vs windows without inScope → a (non-blocking) warning; with inScope → none', () => {
    const base = (withInScope: boolean) =>
      rule({
        inputs: [
          { ref: 'ok', source: 'visibility:approvedWindows', type: 'number', nullAs: 'reject' },
          { ref: 'n', source: 'visibility:windows', type: 'number', nullAs: 'reject' },
          ...(withInScope ? [{ ref: 'in', source: 'visibility:inScope', type: 'number' as const, nullAs: 'reject' as const }] : []),
        ],
        pipeline: [{ type: 'milestone', id: 'm', when: { op: 'gte', left: { var: 'ok' }, right: { var: 'n' } }, flat: 1 }],
      });
    expect(validateRule(base(false))).toEqual([]); // valid — only a warning
    expect(ruleWarnings(base(false)).join(' ')).toMatch(/does not read “Outlet in the visibility programme/);
    expect(ruleWarnings(base(true))).toEqual([]);
    expect(ruleWarnings(samt)).toEqual([]);
  });

  it('inScope tells "not applicable" from "not approved"', () => {
    const r = rule({
      inputs: [
        { ref: 'inScope', source: 'visibility:inScope', type: 'number', nullAs: 'reject' },
        { ref: 'ok', source: 'visibility:approved', type: 'number', nullAs: 'reject' },
      ],
      pipeline: [{ type: 'formula', id: 'f', expr: 'if(inScope == 0, 100, if(ok == 1, 100, 0))', output: 'set' }],
    });
    expect(expectOk(evaluateRule(r, visCtx({ inScope: 0, approved: 0, approvedWindows: 0, windows: 0 }))).points).toBe(100);
    expect(expectOk(evaluateRule(r, visCtx({ inScope: 1, approved: 0, approvedWindows: 0, windows: 1 }))).points).toBe(0);
  });

  it('validateRule accepts the four visibility sources and rejects an unknown key / a non-number type', () => {
    const mk = (source: string, type: 'number' | 'enum' = 'number') =>
      rule({
        inputs: [{ ref: 'v', source, type, nullAs: 'reject', ...(type === 'enum' ? { values: ['1'] } : {}) }],
        pipeline: [{ type: 'rate', id: 'r1', measure: { lit: 1 }, rate: 1 }],
      });
    expect(validateRule(mk('visibility:approved'))).toEqual([]);
    expect(validateRule(mk('visibility:approvedWindows'))).toEqual([]);
    expect(validateRule(mk('visibility:windows'))).toEqual([]);
    expect(validateRule(mk('visibility:inScope'))).toEqual([]);
    expect(validateRule(mk('visibility:approvd')).join(' ')).toMatch(/unknown visibility source "visibility:approvd"/);
    expect(validateRule(mk('visibility:approved', 'enum')).join(' ')).toMatch(/visibility input must be type 'number'/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Gate failReason / failAs (opt-in, owner-approved 2026-11-25) + skipRule "No <KPI> target" reason
// ════════════════════════════════════════════════════════════════════════════

describe('gate failReason / failAs + missing-input reason', () => {
  // Archetype-style existing rule: gate value ≥ target (onFail zero) then a rate. NO opt-in fields.
  const existing = rule({
    inputs: [
      { ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
      { ref: 'target', source: 'target:CASES_SOLD', type: 'number', nullAs: 'reject' },
    ],
    pipeline: [
      { type: 'gate', id: 'g1', when: { op: 'gte', left: { var: 'value' }, right: { var: 'target' } }, onFail: 'zero' },
      { type: 'rate', id: 'r1', measure: { var: 'value' }, rate: 2 },
    ],
  });

  it('default unchanged: an existing rule without the opt-in fields yields the exact same outcome (snapshot)', () => {
    expect(evaluateRule(existing, ctx({ achievements: { CASES_SOLD: 80 }, targets: { CASES_SOLD: 100 } }))).toEqual({
      status: 'OK',
      points: 0,
      trace: [
        {
          nodeId: 'g1', type: 'gate', detail: "gate FAILED (value=80 ≥ target=100) → onFail 'zero', rule → 0",
          pointsBefore: 0, delta: 0, pointsAfter: 0,
        },
      ],
    });
    expect(evaluateRule(existing, ctx({ achievements: { CASES_SOLD: 120 }, targets: { CASES_SOLD: 100 } }))).toEqual({
      status: 'OK',
      points: 240,
      trace: [
        { nodeId: 'g1', type: 'gate', detail: 'gate passed: value=120 ≥ target=100', pointsBefore: 0, delta: 0, pointsAfter: 0 },
        { nodeId: 'r1', type: 'rate', detail: 'rate "r1": 120 × 2 → +240', pointsBefore: 0, delta: 240, pointsAfter: 240 },
      ],
    });
  });

  // Bajaj "target is 0": pay 0 and SAY so.
  const zeroTarget = rule({
    inputs: [
      { ref: 'value', kpiCode: 'ADHO', type: 'number', nullAs: 'zero' },
      { ref: 'target', source: 'target:ADHO', type: 'number', nullAs: 'skipRule' },
    ],
    pipeline: [
      { type: 'gate', id: 'g0', when: { op: 'gt', left: { var: 'target' }, right: { lit: 0 } }, onFail: 'zero', failReason: 'Target is 0', failAs: 'zero' },
      { type: 'rate', id: 'r1', measure: { var: 'value' }, rate: 1 },
    ],
  });

  it('failAs zero: target 0 → amount 0 with the reason', () => {
    const o = expectOk(evaluateRule(zeroTarget, ctx({ achievements: { ADHO: 50 }, targets: { ADHO: 0 } })));
    expect(o.points).toBe(0);
    expect(o.reason).toBe('Target is 0');
    expect(o.trace[0].detail).toMatch(/failAs 'zero', rule → 0: Target is 0/);
    // Passing → no reason.
    const ok = expectOk(evaluateRule(zeroTarget, ctx({ achievements: { ADHO: 50 }, targets: { ADHO: 10 } })));
    expect(ok.points).toBe(50);
    expect(ok.reason).toBeUndefined();
  });

  it('missing target under nullAs skipRule → 0 with "No ADHO target" (not an empty explanation)', () => {
    const o = expectOk(evaluateRule(zeroTarget, ctx({ achievements: { ADHO: 50 }, targets: {} })));
    expect(o.points).toBe(0);
    expect(o.reason).toBe('No ADHO target');
  });

  it('failAs skip: "NON ADHO below ₹400" → row SKIPPED (flagged) with that reason', () => {
    const r = rule({
      inputs: [{ ref: 'nonAdho', kpiCode: 'NON_ADHO', type: 'number', nullAs: 'zero' }],
      pipeline: [
        { type: 'gate', id: 'g', when: { op: 'gte', left: { var: 'nonAdho' }, right: { lit: 400 } }, onFail: 'zero', failReason: 'NON ADHO below ₹400', failAs: 'skip' },
        { type: 'rate', id: 'r', measure: { var: 'nonAdho' }, rate: 1 },
      ],
    });
    const s = expectSkip(evaluateRule(r, ctx({ achievements: { NON_ADHO: 399 } })));
    expect(s.reason).toBe('NON ADHO below ₹400');
    expect(expectOk(evaluateRule(r, ctx({ achievements: { NON_ADHO: 400 } }))).points).toBe(400);
  });

  it('failReason alone keeps onFail (zero → 0 + reason); on a SOFT gate it is refused by validateRule, never silently dropped', () => {
    const mk = (onFail: 'zero' | 'skipNode') =>
      rule({
        inputs: [{ ref: 'v', kpiCode: 'V', type: 'number', nullAs: 'zero' }],
        pipeline: [
          { type: 'gate', id: 'g', when: { op: 'gte', left: { var: 'v' }, right: { lit: 10 } }, onFail, failReason: 'Below 10' },
          { type: 'rate', id: 'r', measure: { var: 'v' }, rate: 1 },
        ],
      });
    expect(expectOk(evaluateRule(mk('zero'), ctx({ achievements: { V: 5 } })))).toMatchObject({ points: 0, reason: 'Below 10' });
    expect(validateRule(mk('zero'))).toEqual([]);
    expect(validateRule(mk('skipNode')).join(' ')).toMatch(/failReason is only shown when the gate pays 0 or skips the row/);
    // With an explicit failAs the onFail value no longer matters (failAs decides) → valid.
    const soft = mk('skipNode');
    (soft.pipeline[0] as { failAs?: string }).failAs = 'skip';
    expect(validateRule(soft)).toEqual([]);
  });

  it('validateRule: accepts the opt-in fields, rejects a bad failAs / an over-long failReason', () => {
    expect(validateRule(zeroTarget)).toEqual([]);
    const bad = rule({
      inputs: [{ ref: 'v', kpiCode: 'V', type: 'number', nullAs: 'zero' }],
      pipeline: [
        { type: 'gate', id: 'g', when: { op: 'gte', left: { var: 'v' }, right: { lit: 1 } }, onFail: 'zero', failAs: 'nope' as never, failReason: 'x'.repeat(201) },
      ],
    });
    const errs = validateRule(bad).join(' ');
    expect(errs).toMatch(/failAs must be 'zero' or 'skip'/);
    expect(errs).toMatch(/failReason must be text of at most 200 characters/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Returns exceeded sales — negative RATE points (owner 2026-12-21, tenant opt-in allowNegativeRatePoints)
// ════════════════════════════════════════════════════════════════════════════

describe('returns exceeded sales — negative rate points (tenant opt-in) + "held at 0" reason (every tenant)', () => {
  // Audit I2: only achievement inputs of Sales-Import AMOUNT / QUANTITY KPIs count as returns measures.
  const R = { returnsMeasureKpis: new Set(['CASES_SOLD']) };
  const ON = { ...R, allowNegativeRatePoints: true };
  const casesIn: RuleInput = { ref: 'cases', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' };
  const rateRule = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }] });
  const neg = ctx({ achievements: { CASES_SOLD: -10 } });

  it('setting OFF (default): −10 cases × 5 → held at 0 with the reason + would-be −50', () => {
    const o = expectOk(evaluateRule(rateRule, neg, R));
    expect(o.points).toBe(0);
    expect(o.reason).toBe('Held at 0 — returns exceeded sales');
    expect(o.negativeFromReturns).toEqual({ applied: false, wouldBe: -50 });
    // the trace shows the real maths, never "+-50"
    expect(o.trace[0].detail).toBe('rate "r1": -10 × 5 → -50');
  });

  it('setting ON: −10 cases × 5 = −50 (a deduction)', () => {
    const o = expectOk(evaluateRule(rateRule, neg, ON));
    expect(o.points).toBe(-50);
    expect(o.reason).toBe('Deduction — returns exceeded sales');
    expect(o.negativeFromReturns).toEqual({ applied: true, wouldBe: -50 });
  });

  it('positive measures are untouched by the setting (byte-identical outcome, no returns field)', () => {
    const pos = ctx({ achievements: { CASES_SOLD: 10 } });
    expect(evaluateRule(rateRule, pos, ON)).toEqual(evaluateRule(rateRule, pos, R));
    expect(expectOk(evaluateRule(rateRule, pos, ON)).negativeFromReturns).toBeUndefined();
  });

  it('a failed GATE stays 0 even with the setting ON — and says returns exceeded sales after its own reason', () => {
    const gated = rule({
      inputs: [casesIn, { ref: 'tgt', source: 'target:CASES_SOLD', type: 'number', nullAs: 'skipRule' }],
      pipeline: [
        { type: 'gate', id: 'g1', when: { op: 'gte', left: { var: 'cases' }, right: { var: 'tgt' } }, onFail: 'zero', failReason: 'Below target' } as PipelineNode,
        { type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 },
      ],
    });
    const c = ctx({ achievements: { CASES_SOLD: -10 }, targets: { CASES_SOLD: 100 } });
    for (const opts of [R, ON]) {
      const o = expectOk(evaluateRule(gated, c, opts));
      expect(o.points).toBe(0);
      expect(o.reason).toBe('Below target · Held at 0 — returns exceeded sales');
      expect(o.negativeFromReturns).toEqual({ applied: false });
    }
    // a gate failing on a POSITIVE measure keeps its plain reason (unchanged)
    const o2 = expectOk(evaluateRule(gated, ctx({ achievements: { CASES_SOLD: 10 }, targets: { CASES_SOLD: 100 } }), ON));
    expect(o2.reason).toBe('Below target');
    expect(o2.negativeFromReturns).toBeUndefined();
  });

  it('mixed rule: a positive milestone + a negative rate part → the sum (may be negative)', () => {
    const mixed = rule({
      inputs: [casesIn, { ref: 'lines', kpiCode: 'LINES', type: 'number', nullAs: 'zero' }],
      pipeline: [
        { type: 'milestone', id: 'm1', when: { op: 'gte', left: { var: 'lines' }, right: { lit: 3 } }, flat: 20 },
        { type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 },
      ],
    });
    expect(expectOk(evaluateRule(mixed, ctx({ achievements: { CASES_SOLD: -10, LINES: 3 } }), ON)).points).toBe(-30);
    // the milestone outweighs the returns → positive, no returns marker
    const o = expectOk(evaluateRule(mixed, ctx({ achievements: { CASES_SOLD: -2, LINES: 3 } }), ON));
    expect(o.points).toBe(10);
    expect(o.negativeFromReturns).toBeUndefined();
  });

  it('rounding: negatives round TOWARD ZERO (never a deduction larger than the maths), whatever the rule mode', () => {
    for (const mode of ['half_up', 'half_even', 'floor', 'ceil'] as const) {
      const r = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 2.5 }], rounding: { mode, scale: 0 } });
      // −3 × 2.5 = −7.5 → −7 ; −5 × 2.5 = −12.5 → −12
      expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: -3 } }), ON)).points).toBe(-7);
      expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: -5 } }), ON)).points).toBe(-12);
    }
    // float noise does not shave a whole point: −0.1 × 30 = −3.0000000000000004 → −3
    const r = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 30 }] });
    expect(expectOk(evaluateRule(r, ctx({ achievements: { CASES_SOLD: -0.1 } }), ON)).points).toBe(-3);
    // a magnitude that rounds to 0 (−0.4) is 0 — and still says why (audit N5), with no would-be amount
    const tiny = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 0.1 }] });
    const o = expectOk(evaluateRule(tiny, ctx({ achievements: { CASES_SOLD: -4 } }), ON));
    expect(o.points).toBe(0);
    expect(o.reason).toBe('Held at 0 — returns exceeded sales');
    expect(o.negativeFromReturns).toEqual({ applied: false });
  });

  it('₹ PAYOUT rule: stays 0 even with the setting ON, with the would-be amount for the note', () => {
    const payout: PointsRuleConfig = { ...rateRule, output: { awardType: 'PAYOUT', fieldId: 'cf_pay' } };
    const o = expectOk(evaluateRule(payout, neg, ON));
    expect(o.points).toBe(0);
    expect(o.reason).toBe('Held at 0 — returns exceeded sales');
    expect(o.negativeFromReturns).toEqual({ applied: false, wouldBe: -50 });
  });

  it('formula multiplying a negative measure → negative (ON) / held (OFF); a formula going negative WITHOUT a negative input stays clamped silently', () => {
    const f = rule({
      inputs: [casesIn, { ref: 'tgt', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' }],
      pipeline: [{ type: 'formula', id: 'f1', expr: '5 * cases * min(1, 1.2 * tgt / 100)', output: 'add' }],
    });
    const c = ctx({ achievements: { CASES_SOLD: -10 }, targets: { CASES_SOLD: 100 } });
    expect(expectOk(evaluateRule(f, c, ON)).points).toBe(-50);
    expect(expectOk(evaluateRule(f, c, R)).reason).toBe('Held at 0 — returns exceeded sales');
    const cfg = rule({ inputs: [casesIn], pipeline: [{ type: 'formula', id: 'f1', expr: 'cases - 100', output: 'add' }] });
    const o = expectOk(evaluateRule(cfg, ctx({ achievements: { CASES_SOLD: 40 } }), ON));
    expect(o.points).toBe(0); // config maths, not returns → the old clamp, no reason
    expect(o.reason).toBeUndefined();
    expect(o.negativeFromReturns).toBeUndefined();
  });

  it('slabs add 0 below the first band (unchanged); a floor of 0 holds a returns-negative result with the reason; a cap never lifts it', () => {
    const slab = rule({
      inputs: [casesIn],
      pipeline: [{ type: 'slab', id: 's1', basis: 'absolute', apply: 'marginal', measure: { var: 'cases' }, bands: [{ from: 0, to: null, rate: 5 }] } as PipelineNode],
    });
    const os = expectOk(evaluateRule(slab, neg, ON));
    expect(os.points).toBe(0);
    expect(os.negativeFromReturns).toBeUndefined();
    const floored = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }, { type: 'floor', id: 'f', min: 0 }] });
    const of = expectOk(evaluateRule(floored, neg, ON));
    expect(of.points).toBe(0);
    expect(of.reason).toBe('Held at 0 — returns exceeded sales');
    expect(of.negativeFromReturns).toEqual({ applied: false });
    const capped = rule({ inputs: [casesIn], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }, { type: 'cap', id: 'c', max: 1000 }] });
    expect(expectOk(evaluateRule(capped, neg, ON)).points).toBe(-50);
  });

  it('audit I1: only the returns-driven part is deducted — an unrelated negative formula part clamps as before', () => {
    const mixed = rule({
      inputs: [casesIn, { ref: 'gap', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' }],
      pipeline: [
        { type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }, // −10 × 5 = −50 (returns)
        { type: 'formula', id: 'f1', expr: '0 - gap', output: 'add' }, // −30 (a target number — NOT returns)
      ],
    });
    const c = ctx({ achievements: { CASES_SOLD: -10 }, targets: { CASES_SOLD: 30 } });
    const o = expectOk(evaluateRule(mixed, c, ON));
    expect(o.points).toBe(-50); // −80 in total, but returns caused only −50
    expect(o.negativeFromReturns).toEqual({ applied: true, wouldBe: -50 });
    // a positive part offsets the returns: −50 + 20 = −30 → −30 (less than returns caused)
    const offset = rule({
      inputs: [casesIn, { ref: 'bonus', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }, { type: 'formula', id: 'f1', expr: 'bonus', output: 'add' }],
    });
    expect(expectOk(evaluateRule(offset, ctx({ achievements: { CASES_SOLD: -10 }, targets: { CASES_SOLD: 20 } }), ON)).points).toBe(-30);
  });

  it('re-audit #1: inside ONE formula only the part the returns input caused is deducted (NETSALES * 0.01 - 50 → −10, not −60)', () => {
    const ns: RuleInput = { ref: 'NETSALES', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' };
    const f = rule({ inputs: [ns], pipeline: [{ type: 'formula', id: 'f1', expr: 'NETSALES * 0.01 - 50', output: 'add' }] });
    const o = expectOk(evaluateRule(f, ctx({ achievements: { CASES_SOLD: -1000 } }), ON));
    expect(o.points).toBe(-10);
    expect(o.negativeFromReturns).toEqual({ applied: true, wouldBe: -10 });
    // OFF: held at 0, the would-be amount is the returns part
    expect(expectOk(evaluateRule(f, ctx({ achievements: { CASES_SOLD: -1000 } }), R)).negativeFromReturns).toEqual({ applied: false, wouldBe: -10 });
    // a max(…, 0) guard: returns cannot push it down → only the config part (−50), which clamps silently as before
    const g = rule({ inputs: [ns], pipeline: [{ type: 'formula', id: 'f1', expr: 'max(NETSALES, 0) * 0.01 - 50', output: 'add' }] });
    const og = expectOk(evaluateRule(g, ctx({ achievements: { CASES_SOLD: -1000 } }), ON));
    expect(og.points).toBe(0);
    expect(og.reason).toBeUndefined();
    expect(og.negativeFromReturns).toBeUndefined();
  });

  it('audit nit #4: a returns share that cannot be worked out (÷0 with returns at 0) is held at 0 with a visible reason', () => {
    const f = rule({ inputs: [casesIn], pipeline: [{ type: 'formula', id: 'f1', expr: '100 / cases', output: 'add' }] });
    const o = expectOk(evaluateRule(f, ctx({ achievements: { CASES_SOLD: -50 } }), ON));
    expect(o.points).toBe(0);
    expect(o.reason).toBe("Held at 0 — returns share couldn't be worked out");
    expect(o.negativeFromReturns).toEqual({ applied: false });
    // round 4 nit: a tenant WITHOUT the setting keeps the plain clamp (no new reason)
    const off = expectOk(evaluateRule(f, ctx({ achievements: { CASES_SOLD: -50 } }), R));
    expect(off.points).toBe(0);
    expect(off.reason).toBeUndefined();
    expect(off.negativeFromReturns).toBeUndefined();
  });

  it('audit I2: a negative value that is NOT a Sales-Import sales / returns measure never counts (target gap, %, other KPI)', () => {
    const gapRule = rule({
      inputs: [{ ref: 'gap', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' }],
      pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'gap' }, rate: 5 }],
    });
    const og = expectOk(evaluateRule(gapRule, ctx({ targets: { CASES_SOLD: -10 } }), ON));
    expect(og.points).toBe(0);
    expect(og.reason).toBeUndefined();
    expect(og.negativeFromReturns).toBeUndefined();
    // an achievement KPI that is not a returns measure (e.g. an uploaded growth %) → old silent clamp
    const growth = rule({ inputs: [{ ref: 'g', kpiCode: 'GROWTH_PCT', type: 'number', nullAs: 'reject' }], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'g' }, rate: 5 }] });
    expect(expectOk(evaluateRule(growth, ctx({ achievements: { GROWTH_PCT: -10 } }), ON))).toMatchObject({ points: 0 });
    expect(expectOk(evaluateRule(growth, ctx({ achievements: { GROWTH_PCT: -10 } }), ON)).negativeFromReturns).toBeUndefined();
    // no returns KPI set at all → inert (every tenant without Sales Import)
    expect(expectOk(evaluateRule(rateRule, neg, { allowNegativeRatePoints: true })).negativeFromReturns).toBeUndefined();
    // achievement:<kpi> sources count like kpiCode
    const viaSource = rule({ inputs: [{ ref: 'cases', source: 'achievement:CASES_SOLD', type: 'number', nullAs: 'reject' }], pipeline: [{ type: 'rate', id: 'r1', measure: { var: 'cases' }, rate: 5 }] });
    expect(expectOk(evaluateRule(viaSource, neg, ON)).points).toBe(-50);
  });

  it('audit I2: a gated rule whose formula guards with max(x, 0) does NOT say "Held at 0 — returns exceeded sales"', () => {
    const guarded = rule({
      inputs: [casesIn, { ref: 'tgt', source: 'target:CASES_SOLD', type: 'number', nullAs: 'zero' }],
      pipeline: [
        { type: 'gate', id: 'g1', when: { op: 'gte', left: { var: 'cases' }, right: { var: 'tgt' } }, onFail: 'zero', failReason: 'Below target' } as PipelineNode,
        { type: 'formula', id: 'f1', expr: '5 * max(cases, 0)', output: 'add' },
      ],
    });
    const o = expectOk(evaluateRule(guarded, ctx({ achievements: { CASES_SOLD: -10 }, targets: { CASES_SOLD: 100 } }), ON));
    expect(o.reason).toBe('Below target');
    expect(o.negativeFromReturns).toBeUndefined();
  });
});
