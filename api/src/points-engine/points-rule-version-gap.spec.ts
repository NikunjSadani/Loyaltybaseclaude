// VERSION HAND-OVER (owner-approved 2026-12-10; replaces the 2026-11-26 VERSION_GAP confirm).
// Publishing a version that starts LATER than a prior published version CLOSES the prior the day before and KEEPS it
// published, so already-paid months still resolve to the version that paid them (real case: Bajaj December SAMT
// versions with a visibility gate while November — already paid — must keep its no-visibility version). A version
// starting on/before the prior's start replaces it (archived). Gap-making / quarter-splitting shapes are refused.
// Run: npx jest --no-coverage src/points-engine/points-rule-version-gap.spec.ts

import { BadRequestException } from '@nestjs/common';
import { PointsEngineService, planSupersede, notCoveringReason } from './points-engine.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PointsRule } from '@prisma/client';

jest.mock('./points-engine.helper', () => ({ validateRule: jest.fn(() => []) }));

const clientAdmin: JwtPayload = { sub: 'u_client', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '1', name: 'CA' };
const D = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

function row(p: Partial<PointsRule>): PointsRule {
  return {
    id: 'row_v3', ruleId: 'rule_samt', name: 'SAMT', clientId: 'bajaj', version: 3, status: 'draft',
    effectiveFrom: D('2026-12-01'), effectiveTo: null, evaluationBasis: 'PERIOD_AGGREGATE',
    attachsTo: { scope: 'program_kpi', program: 'UNNATI', programCategory: null, kpiCode: 'CASES_SOLD' } as never,
    output: { awardType: 'PAYOUT', fieldId: 'cf1' } as never, rounding: { mode: 'half_up', scale: 0 } as never,
    inputs: [] as never, pipeline: [] as never, kpiCode: 'CASES_SOLD', program: 'UNNATI', programCategory: null,
    createdAt: new Date(), updatedAt: new Date(), createdBy: 'u1',
    ...p,
  } as PointsRule;
}

// ── a tiny in-memory Prisma for pointsRule (supports the where shapes publish / resolution use) ─────────────────
type Where = Record<string, unknown>;
function matchField(v: unknown, cond: unknown): boolean {
  if (cond === null) return v === null;
  if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
  if (typeof cond === 'object') {
    const c = cond as Record<string, unknown>;
    if ('not' in c) return !matchField(v, c.not);
    if ('in' in c) return (c.in as unknown[]).includes(v);
    if ('lte' in c) return v instanceof Date && v.getTime() <= (c.lte as Date).getTime();
    if ('gte' in c) return v instanceof Date && v.getTime() >= (c.gte as Date).getTime();
  }
  return v === cond;
}
function matches(r: Record<string, unknown>, w: Where): boolean {
  return Object.entries(w).every(([k, c]) => {
    if (k === 'OR') return (c as Where[]).some((x) => matches(r, x));
    if (k === 'AND') return (c as Where[]).every((x) => matches(r, x));
    return matchField(r[k], c);
  });
}
function memPrisma(rows: PointsRule[]) {
  const store = rows.map((r) => ({ ...r }));
  const prisma = {
    store,
    pointsRule: {
      findFirst: jest.fn(async ({ where }: { where: Where }) => store.find((r) => matches(r as never, where)) ?? null),
      findMany: jest.fn(async ({ where }: { where: Where }) => store.filter((r) => matches(r as never, where)).map((r) => ({ ...r }))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<PointsRule> }) => {
        const r = store.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return { ...r };
      }),
    },
    kpiDef: { findMany: jest.fn(async () => [{ code: 'CASES_SOLD' }]) },
    outlet: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
  };
  return prisma;
}
const byId = (p: ReturnType<typeof memPrisma>, id: string) => p.store.find((r) => r.id === id)!;

describe('publish — version hand-over', () => {
  it('Bajaj case: v3 from 1 Dec over v2 from 1 Nov (open) → v2 STAYS published, closed 30 Nov; v3 published', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({})]);
    const svc = new PointsEngineService(p as unknown as PrismaService);
    await svc.publish(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2')).toMatchObject({ status: 'published' });
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-11-30');
    expect(byId(p, 'row_v3')).toMatchObject({ status: 'published', effectiveTo: null });
  });

  it('compute resolution after the hand-over: November → v2, December (and later) → v3, October → nothing', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({})]);
    const svc = new PointsEngineService(p as unknown as PrismaService);
    await svc.publish(clientAdmin, 'row_v3');
    const at = (d: string) => svc.getActiveForAttachment('bajaj', 'UNNATI', null, 'CASES_SOLD', D(d));
    expect((await at('2026-11-01'))?.version).toBe(2);
    expect((await at('2026-12-01'))?.version).toBe(3);
    expect((await at('2027-03-01'))?.version).toBe(3);
    expect(await at('2026-10-01')).toBeNull();
  });

  it('same start date → the prior is fully replaced (archived, as before)', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({ effectiveFrom: D('2026-11-01') })]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2').status).toBe('archived');
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-11-01'); // unchanged legacy marker for a replaced version
  });

  it('earlier (back-dated) start → the prior is archived', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({ effectiveFrom: D('2026-10-01') })]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2').status).toBe('archived');
  });

  it('never leaves two published versions overlapping (chain v1 closed, v2 closed, v3 open)', async () => {
    const p = memPrisma([
      row({ id: 'row_v1', version: 1, status: 'published', effectiveFrom: D('2026-10-01'), effectiveTo: D('2026-10-31') }),
      row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }),
      row({}),
    ]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    const pub = p.store.filter((r) => r.status === 'published').sort((a, b) => a.version - b.version);
    expect(pub.map((r) => [r.version, ymd(r.effectiveFrom), ymd(r.effectiveTo)])).toEqual([
      [1, '2026-10-01', '2026-10-31'], // untouched (no overlap)
      [2, '2026-11-01', '2026-11-30'],
      [3, '2026-12-01', null],
    ]);
  });

  it('a prior that is already closed before the new start is untouched', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01'), effectiveTo: D('2026-11-30') }), row({})]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(p.pointsRule.update).toHaveBeenCalledTimes(1); // only v3 itself
    expect(byId(p, 'row_v2')).toMatchObject({ status: 'published' });
  });

  it('a prior closed AFTER the new start is closed earlier (and kept)', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01'), effectiveTo: D('2026-12-31') }), row({})]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-11-30');
    expect(byId(p, 'row_v2').status).toBe('published');
  });

  it('REFUSES a version with an end date when the prior ran on past it (would leave a gap) — nothing written', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({ effectiveTo: D('2026-12-31') })]);
    const err = await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('Version 2 runs from 1 Nov 2026 with no end date, but this version ends 31 Dec 2026');
    expect(err.message).toContain('1 Jan 2027 onwards would have no rule');
    expect(err.message).toContain('Leave this version\'s "Effective to" blank');
    expect(p.pointsRule.update).not.toHaveBeenCalled();
    expect(byId(p, 'row_v3').status).toBe('draft');
  });

  it('REFUSES a same-start version that ends before the prior ends (archiving would drop the tail)', async () => {
    const p = memPrisma([
      row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01'), effectiveTo: D('2027-03-31') }),
      row({ effectiveFrom: D('2026-11-01'), effectiveTo: D('2026-12-31') }),
    ]);
    const err = await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3').catch((e) => e);
    expect(err.message).toMatch(/1 Jan 2027 to 31 Mar 2027 would have no rule \(version 2 would be archived\)/);
    expect(err.message).toContain('Set this version\'s "Effective to" to 31 Mar 2027 or later');
    expect(p.pointsRule.update).not.toHaveBeenCalled();
  });

  it('accepts an end date that reaches the prior\'s end', async () => {
    const p = memPrisma([
      row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01'), effectiveTo: D('2027-03-31') }),
      row({ effectiveTo: D('2027-03-31') }),
    ]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-11-30');
  });

  it('REFUSES a MONTHLY version starting mid-month over an earlier prior (runs resolve on the 1st) — nothing written', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({ effectiveFrom: D('2026-12-10') })]);
    const err = await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('This version starts 10 Dec 2026, in the middle of a month');
    expect(err.message).toContain('version 2 would still pay all of Dec 2026');
    expect(err.message).toContain('Start this version on 1 Jan 2027 (or 1 Dec 2026 to take over that month too).');
    expect(p.pointsRule.update).not.toHaveBeenCalled();
  });

  it('a mid-month start that fully REPLACES the prior (on/before its start) is not refused', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-15') }), row({ effectiveFrom: D('2026-11-10') })]);
    await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2').status).toBe('archived');
  });

  it('cross-rule clash check still sees a CLOSED window: another ruleId over Nov only blocks a Nov version, not a Dec one', async () => {
    const other = row({ id: 'row_other', ruleId: 'rule_other', version: 1, status: 'published', effectiveFrom: D('2026-11-01'), effectiveTo: D('2026-11-30') });
    const pDec = memPrisma([other, row({ version: 1 })]);
    await expect(new PointsEngineService(pDec as unknown as PrismaService).publish(clientAdmin, 'row_v3')).resolves.toBeDefined();
    const pNov = memPrisma([other, row({ version: 1, effectiveFrom: D('2026-11-15') })]);
    await expect(new PointsEngineService(pNov as unknown as PrismaService).publish(clientAdmin, 'row_v3')).rejects.toThrow(
      'Another rule (rule_other v1, from 1 Nov 2026 to 30 Nov 2026) already governs UNNATI × CASES_SOLD for an overlapping period — archive that version',
    );
  });

  it('archiving the later version does NOT reopen the earlier one (December is left with no rule)', async () => {
    const p = memPrisma([row({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-11-01') }), row({})]);
    const svc = new PointsEngineService(p as unknown as PrismaService);
    await svc.publish(clientAdmin, 'row_v3');
    await svc.archive(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2')).toMatchObject({ status: 'published' });
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-11-30');
    expect(await svc.getActiveForAttachment('bajaj', 'UNNATI', null, 'CASES_SOLD', D('2026-12-01'))).toBeNull();
    expect((await svc.getActiveForAttachment('bajaj', 'UNNATI', null, 'CASES_SOLD', D('2026-11-01')))?.version).toBe(2);
  });
});

describe('publish — quarterly hand-over', () => {
  const q = (p: Partial<PointsRule>) => row({ evaluationBasis: 'QUARTER', ...p });

  it('a quarterly version starting on a quarter start closes the prior; each quarter is covered by exactly one', async () => {
    const p = memPrisma([q({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-04-01') }), q({ effectiveFrom: D('2026-10-01') })]);
    const svc = new PointsEngineService(p as unknown as PrismaService);
    await svc.publish(clientAdmin, 'row_v3');
    expect(byId(p, 'row_v2')).toMatchObject({ status: 'published' });
    expect(ymd(byId(p, 'row_v2').effectiveTo)).toBe('2026-09-30');
    const res = (s: string, e: string) => svc.getQuarterRuleForAttachment('bajaj', 'UNNATI', null, 'CASES_SOLD', D(s), D(e));
    const jul = await res('2026-07-01', '2026-09-30');
    expect(jul.rule?.version).toBe(2);
    expect(jul.conflict).toBeUndefined();
    const oct = await res('2026-10-01', '2026-12-31');
    expect(oct.rule?.version).toBe(3); // v2 (ended 30 Sep) does not double-pay Oct–Dec
    expect(oct.conflict).toBeUndefined();
  });

  it('REFUSES a quarterly version starting mid-quarter over an earlier prior (the split quarter would be paid by neither)', async () => {
    const p = memPrisma([q({ id: 'row_v2', version: 2, status: 'published', effectiveFrom: D('2026-04-01') }), q({ effectiveFrom: D('2026-11-15') })]);
    const err = await new PointsEngineService(p as unknown as PrismaService).publish(clientAdmin, 'row_v3').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('not the first day of a quarter');
    expect(err.message).toContain('Start this version on 1 Jan 2027 (or 1 Oct 2026');
    expect(p.pointsRule.update).not.toHaveBeenCalled();
  });

  it('notCoveringReason names a version that ENDED before the quarter (closed by a later version) without fix advice', () => {
    expect(notCoveringReason({ ruleId: 'r', version: 2, effectiveFrom: D('2026-04-01'), effectiveTo: D('2026-09-30') }, D('2026-10-01'), D('2026-12-31')))
      .toBe('Rule r v2 ended 30 Sep 2026, before the quarter began 1 Oct 2026.');
  });
});

describe('planSupersede (pure)', () => {
  const v = (version: number, from: string, to: string | null, basis = 'PERIOD_AGGREGATE') =>
    ({ version, effectiveFrom: D(from), effectiveTo: to ? D(to) : null, evaluationBasis: basis }) as Pick<PointsRule, 'version' | 'effectiveFrom' | 'effectiveTo' | 'evaluationBasis'>;
  const next = (from: string, to: string | null = null, basis = 'PERIOD_AGGREGATE') =>
    ({ effectiveFrom: D(from), effectiveTo: to ? D(to) : null, evaluationBasis: basis });

  it('behaviour table', () => {
    const plan = (n: ReturnType<typeof next>, ...ps: ReturnType<typeof v>[]) => {
      const r = planSupersede(n, ps);
      return { actions: r.actions.map((a) => [a.prior.version, a.kind, ymd(a.effectiveTo)]), refused: r.refusals.length };
    };
    expect(plan(next('2026-12-01'), v(2, '2026-11-01', null))).toEqual({ actions: [[2, 'close', '2026-11-30']], refused: 0 });
    expect(plan(next('2026-11-01'), v(2, '2026-11-01', null))).toEqual({ actions: [[2, 'archive', '2026-11-01']], refused: 0 });
    expect(plan(next('2026-10-01'), v(2, '2026-11-01', null))).toEqual({ actions: [[2, 'archive', '2026-11-01']], refused: 0 });
    expect(plan(next('2026-12-01'), v(2, '2026-11-01', '2026-11-30'))).toEqual({ actions: [], refused: 0 });
    expect(plan(next('2026-12-01', '2026-12-31'), v(2, '2026-11-01', null))).toEqual({ actions: [], refused: 1 });
    expect(plan(next('2026-12-01', '2026-12-31'), v(2, '2026-11-01', '2026-12-31'))).toEqual({ actions: [[2, 'close', '2026-11-30']], refused: 0 });
    expect(plan(next('2026-10-01', null, 'QUARTER'), v(2, '2026-04-01', null, 'QUARTER'))).toEqual({ actions: [[2, 'close', '2026-09-30']], refused: 0 });
    expect(plan(next('2026-11-01', null, 'QUARTER'), v(2, '2026-04-01', null, 'QUARTER'))).toEqual({ actions: [], refused: 1 });
    expect(plan(next('2026-12-15'), v(2, '2026-11-01', null))).toEqual({ actions: [], refused: 1 }); // monthly mid-month
    // coordinator case: new 1 Oct – 15 Dec over v3 from 1 Dec (open) → refused (15 Dec onwards would lose its rule)
    expect(plan(next('2026-10-01', '2026-12-15'), v(3, '2026-12-01', null))).toEqual({ actions: [], refused: 1 });
    // mid-quarter start that fully REPLACES the prior is not a split (the prior goes away) — allowed, as before
    expect(plan(next('2026-04-15', null, 'QUARTER'), v(2, '2026-05-01', null, 'QUARTER'))).toEqual({ actions: [[2, 'archive', '2026-05-01']], refused: 0 });
  });
});
