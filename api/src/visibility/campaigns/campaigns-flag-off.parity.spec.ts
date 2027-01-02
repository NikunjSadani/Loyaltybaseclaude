/**
 * Visibility campaigns — Lane A (scope + capture) parity + switch-on tests. VISIBILITY-CAMPAIGNS-DESIGN.md.
 *
 * FLAG-OFF PARITY: every scope consumer touched by the campaigns build must produce EXACTLY what it produced before when
 * `visibilityConfig.campaigns` is not strictly `true` (Bajaj and every other tenant). The expected where-objects below
 * are the pre-change shapes, recorded literally from the pre-change helpers (visibility-scope.helper.ts at Phase 1
 * commit 2ae1ba7e) — `toBe` where the old helper returned the caller's own object.
 *
 * SWITCH-ON: the scope clause (month-aware), capture stamping (0 / 1 / >1 membership), the campaign form, re-take hold
 * clearing, the sales payload keys and the out-of-campaign reason.
 *
 * Run: npx jest --no-coverage --maxWorkers=2 src/visibility/campaigns/campaigns-flag-off.parity.spec.ts
 */
import { Readable } from 'node:stream';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  OUT_OF_SCOPE_REASON_SELECT,
  campaignMonthOpts,
  outOfScopeReasonSelect,
  visibilityCampaignMembershipWhere,
  visibilityOutOfScopeReason,
  visibilityUniverseBase,
  visibilityUniverseWhere,
  visibilityWindowUniverseWhere,
  withVisibilityProgramWhere,
  withoutCampaignScope,
  VISIBILITY_NO_KYC_DATE_WHERE,
} from '../visibility-scope.helper';
import { appliesToOutletWhere } from '../../common/applies-to/applies-to.prisma';
import { normalizeAppliesTo } from '../../common/applies-to/applies-to';
import { istMonthKey } from '../../common/ist-date';
import { windowRangeUtc } from '../visibility-report-scope';
import {
  CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE,
  CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE,
  CAMPAIGNS_OFF_MESSAGE,
  campaignOnlyOutletMessage,
  outletNotInCampaignMessage,
} from './campaigns.contract';
import { loadVisibilityInputs, visibilityFactsFor } from '../../points-engine/points-engine-visibility.loader';
import { clearVisibilityGoLiveCache } from '../visibility-portal-go-live';
import { loadMonthStatusCounts } from '../visibility-metrics';
import {
  CAMPAIGN_CHANGED_MESSAGE,
  VisibilityCaptureService,
} from '../visibility-capture.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { VisibilityMediaService } from '../visibility-media.service';
import { VisibilityGuideService } from '../visibility-guide.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { windowKeyForDate } from '../visibility-window.helper';

const T = 'bajaj';
/** Bajaj-shaped stored visibility config (no `campaigns` key). */
const BAJAJ = { outletScope: ['SSS', 'WS'], programs: [] as string[], subPrograms: [] as string[] };
const BAJAJ_PROG = { outletScope: ['SSS'], programs: ['Unnati'], subPrograms: ['Elite'] };
// S3 (2027-01-02): the campaign rule applies only inside a recorded period (switch on with none → from the current
// month only), so the switch-on fixtures record a period that covers every month these tests read.
const ALWAYS = [{ fromMonth: '2020-01', toMonth: null }];
const ON = { ...BAJAJ, campaigns: true as const, campaignPeriods: ALWAYS };
const ON_PROG = { ...BAJAJ_PROG, campaigns: true as const, campaignPeriods: ALWAYS };
const M = '2027-01';
const campaignClause = (month: string) => ({
  visibilityCampaignOutlets: {
    some: { removedAt: null, fromMonth: { lte: month }, toMonth: { gte: month }, campaign: { archivedAt: null } },
  },
});

/** The pre-change base (recorded literally). */
const oldBase = (clientId: string, outletScope: string[]) => ({
  clientId,
  deletedAt: null,
  deactivatedAt: null,
  isActive: true,
  OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
  outletType: { code: { in: [...outletScope] } },
});
const oldProgramWhere = (cfg: { programs: string[]; subPrograms: string[] }) =>
  appliesToOutletWhere(normalizeAppliesTo({ programs: cfg.programs, subPrograms: cfg.subPrograms }));
const oldPast = (clientId: string, outletScope: string[], start: Date, end: Date) => ({
  clientId,
  deletedAt: null,
  createdAt: { lt: end },
  outletType: { code: { in: [...outletScope] } },
  AND: [
    { OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }] },
    { OR: [{ isActive: true, deactivatedAt: null }, { deactivatedAt: { gt: start } }] },
    { OR: [{ partner: { kycSubmissions: { some: { approvedAt: { lt: end } } } } }, VISIBILITY_NO_KYC_DATE_WHERE] },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Scope helper — switch OFF parity
// ─────────────────────────────────────────────────────────────────────────────
describe('scope helper — switch OFF is byte-identical', () => {
  const offVariants: Array<[string, Record<string, unknown>]> = [
    ['absent (Bajaj)', {}],
    ['false', { campaigns: false }],
    ['malformed "true" string', { campaigns: 'true' }],
    ['malformed 1', { campaigns: 1 }],
  ];

  it.each(offVariants)('withVisibilityProgramWhere returns the SAME base object when unscoped — campaigns %s', (_n, extra) => {
    const base = { clientId: T, id: { in: ['o1'] } };
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never)).toBe(base);
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never, { month: M })).toBe(base);
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never, undefined)).toBe(base);
  });

  it.each(offVariants)('withVisibilityProgramWhere scoped = { AND: [base, programWhere] } — campaigns %s', (_n, extra) => {
    const base = { clientId: T };
    const got = withVisibilityProgramWhere(base, { ...BAJAJ_PROG, ...extra } as never, { month: M });
    expect(got).toEqual({ AND: [base, oldProgramWhere(BAJAJ_PROG)] });
    expect((got.AND as unknown[])[0]).toBe(base);
    expect((got.AND as unknown[]).length).toBe(2);
  });

  it('visibilityUniverseWhere (today) = the pre-change base / scoped shape', () => {
    expect(visibilityUniverseWhere(T, BAJAJ)).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(visibilityUniverseWhere(T, BAJAJ, { month: M })).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(visibilityUniverseWhere(T, BAJAJ_PROG)).toEqual({
      AND: [oldBase(T, BAJAJ_PROG.outletScope), oldProgramWhere(BAJAJ_PROG)],
    });
    expect(JSON.stringify(visibilityUniverseWhere(T, BAJAJ))).not.toContain('visibilityCampaignOutlets');
  });

  it('visibilityUniverseWhere (closed period) = the pre-change past-period shape', () => {
    const { start, end } = windowRangeUtc('2026-11-P1', 1);
    expect(visibilityUniverseWhere(T, BAJAJ, { activeDuring: { start, end } })).toEqual(
      oldPast(T, BAJAJ.outletScope, start, end),
    );
    expect(visibilityUniverseWhere(T, BAJAJ_PROG, { activeDuring: { start, end } })).toEqual({
      AND: [oldPast(T, BAJAJ_PROG.outletScope, start, end), oldProgramWhere(BAJAJ_PROG)],
    });
  });

  it('visibilityWindowUniverseWhere = the pre-change closed / open calls', () => {
    const r = windowRangeUtc('2026-11-P2', 2);
    expect(visibilityWindowUniverseWhere(T, BAJAJ, { ...r, closed: true })).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
    expect(visibilityWindowUniverseWhere(T, BAJAJ, { ...r, closed: false })).toEqual(oldBase(T, BAJAJ.outletScope));
  });

  it('outOfScopeReasonSelect is the SAME constant; reason / helpers unchanged', () => {
    expect(outOfScopeReasonSelect(BAJAJ)).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(outOfScopeReasonSelect({ ...BAJAJ, campaigns: false })).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(withoutCampaignScope(BAJAJ)).toBe(BAJAJ);
    expect(campaignMonthOpts(BAJAJ, M)).toBeUndefined();
    const live = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };
    expect(visibilityOutOfScopeReason(live, BAJAJ)).toBeNull();
    expect(visibilityOutOfScopeReason(live, BAJAJ, { month: M })).toBeNull();
    expect(visibilityOutOfScopeReason({ ...live, outletType: { code: 'XX' } }, BAJAJ)).toBe(
      'Outlet type XX is not part of the visibility programme.',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Scope helper — switch ON
// ─────────────────────────────────────────────────────────────────────────────
/** The campaign branch of the ADDITIVE scope: the base WITHOUT its outlet-type facet AND the month's membership. */
const campaignBranch = (base: Record<string, unknown>, month: string) => {
  const { outletType: _t, ...guards } = base;
  void _t;
  return { AND: [guards, campaignClause(month)] };
};

describe('scope helper — campaigns ON (ADDITIVE: standing OR campaign members, owner 2027-01-01)', () => {
  it('unscoped: { OR: [base (standing, unchanged), campaign branch] }', () => {
    const base = { clientId: T };
    const got = withVisibilityProgramWhere(base, ON, { month: M });
    expect(got).toEqual({ OR: [base, campaignBranch(base, M)] });
    expect((got.OR as unknown[])[0]).toBe(base);
  });

  it('scoped: standing keeps the programme narrowing; the campaign branch does NOT (campaigns add outlets)', () => {
    const base = { clientId: T };
    expect(withVisibilityProgramWhere(base, ON_PROG, { month: M })).toEqual({
      OR: [{ AND: [base, oldProgramWhere(BAJAJ_PROG)] }, campaignBranch(base, M)],
    });
  });

  it('the campaign branch keeps every guard of the base (tenant / active / KYC / intent) but drops the outlet-type facet', () => {
    const b = oldBase(T, ON.outletScope);
    const branch = campaignBranch(b, M).AND[0] as Record<string, unknown>;
    expect(branch).toEqual({ clientId: T, deletedAt: null, deactivatedAt: null, isActive: true, OR: b.OR });
    expect(branch).not.toHaveProperty('outletType');
  });

  it('month defaults to the current IST month', () => {
    const now = istMonthKey(new Date());
    const b = oldBase(T, ON.outletScope);
    expect(visibilityUniverseWhere(T, ON)).toEqual({ OR: [b, campaignBranch(b, now)] });
  });

  it('a closed period uses ITS month (IST start day), an explicit month wins', () => {
    const { start, end } = windowRangeUtc('2026-11-P1', 1);
    const p = oldPast(T, ON.outletScope, start, end);
    expect(visibilityUniverseWhere(T, ON, { activeDuring: { start, end } })).toEqual({ OR: [p, campaignBranch(p, '2026-11')] });
    expect(visibilityUniverseWhere(T, ON, { activeDuring: { start, end }, month: '2026-12' })).toEqual({
      OR: [p, campaignBranch(p, '2026-12')],
    });
  });

  it('per-window universe: closed AND open windows judge the WINDOW month (never today)', () => {
    const past = windowRangeUtc('2026-03-P1', 1);
    const p = oldPast(T, ON.outletScope, past.start, past.end);
    expect(visibilityWindowUniverseWhere(T, ON, { ...past, closed: true })).toEqual({ OR: [p, campaignBranch(p, '2026-03')] });
    const future = windowRangeUtc('2030-05-P1', 1);
    const b = oldBase(T, ON.outletScope);
    expect(visibilityWindowUniverseWhere(T, ON, { ...future, closed: false })).toEqual({ OR: [b, campaignBranch(b, '2030-05')] });
  });

  it('membership where + reason select + config helpers', () => {
    expect(visibilityCampaignMembershipWhere(M)).toEqual(campaignClause(M).visibilityCampaignOutlets.some);
    expect(outOfScopeReasonSelect(ON, { month: M })).toEqual({
      ...OUT_OF_SCOPE_REASON_SELECT,
      visibilityCampaignOutlets: { where: campaignClause(M).visibilityCampaignOutlets.some, select: { id: true }, take: 1 },
    });
    expect(withoutCampaignScope(ON)).toEqual(BAJAJ);
    expect(withoutCampaignScope(ON)).not.toHaveProperty('campaigns');
    expect(campaignMonthOpts(ON, M)).toEqual({ month: M });
  });

  it('reason: standing-only, campaign-only, both, neither', () => {
    const live = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };
    const off = { ...live, outletType: { code: 'XX' } }; // not a standing type
    // standing only → in scope (no campaign reason any more)
    expect(visibilityOutOfScopeReason({ ...live, visibilityCampaignOutlets: [] }, ON, { month: M })).toBeNull();
    // campaign only (type not standing) → in scope
    expect(visibilityOutOfScopeReason({ ...off, visibilityCampaignOutlets: [{ id: 'm1' }] }, ON, { month: M })).toBeNull();
    // both → in scope
    expect(visibilityOutOfScopeReason({ ...live, visibilityCampaignOutlets: [{ id: 'm1' }] }, ON, { month: M })).toBeNull();
    // neither → today's standing reason
    expect(visibilityOutOfScopeReason({ ...off, visibilityCampaignOutlets: [] }, ON, { month: M })).toBe(
      'Outlet type XX is not part of the visibility programme.',
    );
    // a membership never lifts the outlet-level guards
    expect(visibilityOutOfScopeReason({ ...off, isActive: false, visibilityCampaignOutlets: [{ id: 'm1' }] }, ON, { month: M })).toMatch(
      /not KYC-approved/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Points-engine visibility loader — Q6 (owner 2027-01-01): points use ONLY the STANDING stream
// ─────────────────────────────────────────────────────────────────────────────
describe('points-engine visibility loader', () => {
  const lp = {
    visibilityCapture: { findMany: jest.fn() },
    outlet: { findMany: jest.fn() },
    outletVisibilityRecord: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
  };
  const NOW = new Date('2026-11-25T06:00:00.000Z');
  const LIVE = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null };
  beforeEach(() => {
    jest.clearAllMocks();
    clearVisibilityGoLiveCache();
    lp.visibilityCapture.findMany.mockResolvedValue([]);
    lp.outlet.findMany.mockResolvedValue([]);
    lp.$queryRaw.mockImplementation((q: { strings?: string[]; sql?: string }) => {
      const text = q.sql ?? (q.strings ?? []).join('?');
      return Promise.resolve(text.includes('MIN(') ? [{ goLive: new Date('2026-08-01T00:00:00Z') }] : []);
    });
  });
  const load = (config: Record<string, unknown>) =>
    loadVisibilityInputs(lp as never, T, '2026-10', { enabled: true, mode: 'PHOTO_APPROVAL', config: config as never, now: NOW });

  const r = windowRangeUtc('2026-10-P1', 1);
  const OLD_SELECT_KEYS = [
    'outletCode', 'programName', 'programCategory', 'outletType', 'deletedAt', 'deactivatedAt', 'isActive', 'kycIntent',
  ];
  const STANDING_SCOPE = { outletScope: BAJAJ.outletScope, programs: [], subPrograms: [] };
  /** The SAME month's stored captures of BOTH streams; the mock applies the loader's `campaignId` filter like the DB. */
  const bothStreams = [
    // S1 = a standing outlet ALSO in a live campaign → captured twice: standing APPROVED, campaign still waiting.
    { campaignId: null, windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'S1', programName: null, programCategory: null, outletType: { code: 'SSS' }, ...LIVE } },
    { campaignId: 'c1', windowKey: '2026-10-P1', status: 'SUBMITTED', outlet: { outletCode: 'S1', programName: null, programCategory: null, outletType: { code: 'SSS' }, ...LIVE } },
    // C1 = campaign-only outlet (type not in the standing scope), its campaign capture APPROVED.
    { campaignId: 'c1', windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'C1', programName: null, programCategory: null, outletType: { code: 'XX' }, ...LIVE } },
  ];
  /** The row as the loader's select returns it (campaignId is a filter column, not selected). */
  const selected = (c: (typeof bothStreams)[number]) => {
    const { campaignId: _c, ...row } = c;
    void _c;
    return row;
  };
  const mockStreams = () =>
    lp.visibilityCapture.findMany.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(
        bothStreams.filter((c) => !('campaignId' in where) || c.campaignId === where.campaignId).map(selected),
      ),
    );
  const ON_IN_PERIOD = { ...BAJAJ, frequencyPerMonth: 1, campaigns: true, campaignPeriods: [{ fromMonth: '2026-09', toMonth: null }] };

  it('Bajaj (no switch, no periods): capture query, select, scopeConfig and window universe are exactly the pre-change ones', async () => {
    const data = await load({ ...BAJAJ, frequencyPerMonth: 1 });
    expect(data.scopeConfig).toEqual(STANDING_SCOPE);
    expect(Object.keys(data.scopeConfig!)).toEqual(['outletScope', 'programs', 'subPrograms']);
    const args = lp.visibilityCapture.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ clientId: T, windowKey: { startsWith: '2026-10-P' } });
    expect(Object.keys(args.where)).toEqual(['clientId', 'windowKey']); // no campaignId key at all
    expect(Object.keys(args.select.outlet.select)).toEqual(OLD_SELECT_KEYS);
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
  });

  it('campaign tenant, campaign month: STANDING universe (no campaign branch) + only standing captures (campaignId: null)', async () => {
    mockStreams();
    lp.outlet.findMany.mockResolvedValue([{ outletCode: 'S1' }]);
    const data = await load(ON_IN_PERIOD);
    expect(data.scopeConfig).toEqual(STANDING_SCOPE);
    for (const k of ['campaigns', 'campaignPeriods', 'campaignsFromMonth']) expect(data.scopeConfig).not.toHaveProperty(k);
    const args = lp.visibilityCapture.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ clientId: T, windowKey: { startsWith: '2026-10-P' }, campaignId: null });
    expect(Object.keys(args.select.outlet.select)).toEqual(OLD_SELECT_KEYS); // no membership read
    const universe = lp.outlet.findMany.mock.calls[0][0].where;
    expect(universe).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
    expect(JSON.stringify(universe)).not.toContain('visibilityCampaignOutlets');
    // S1's STANDING approval counts (its campaign capture, still waiting, never overwrites it); the campaign-only
    // outlet C1 is not in points at all (not counted, not excluded — its capture is not read).
    expect(data.byOutlet.get('S1')).toMatchObject({ approvedWindows: 1, approved: 1, waitingWindows: 0, inScope: 1 });
    expect(data.byOutlet.has('C1')).toBe(false);
    expect(data.excludedByOutlet.has('C1')).toBe(false);
    expect(visibilityFactsFor(data, { outletCode: 'C1', outletType: { code: 'XX' } })).toMatchObject({ approved: 0, inScope: 0, scope: 'NOT_IN_SCOPE' });
  });

  it('a campaign month does NOT change points: in-period = out-of-period = switched-off-with-periods = Bajaj (standing rows only)', async () => {
    const run = async (config: Record<string, unknown>, standingRowsOnly = false) => {
      jest.clearAllMocks();
      clearVisibilityGoLiveCache();
      if (standingRowsOnly) {
        lp.visibilityCapture.findMany.mockResolvedValue(
          bothStreams.filter((c) => c.campaignId === null).map(selected),
        );
      } else mockStreams();
      lp.outlet.findMany.mockResolvedValue([{ outletCode: 'S1' }]);
      const d = await load(config);
      return {
        byOutlet: [...d.byOutlet.entries()],
        excluded: [...d.excludedByOutlet.entries()],
        counted: [...d.countedOutsideByOutlet.entries()],
        scopeConfig: d.scopeConfig,
        universe: lp.outlet.findMany.mock.calls[0][0].where,
        captureWhere: lp.visibilityCapture.findMany.mock.calls[0][0].where,
      };
    };
    const inPeriod = await run(ON_IN_PERIOD);
    const outOfPeriod = await run({ ...BAJAJ, frequencyPerMonth: 1, campaigns: true, campaignPeriods: [{ fromMonth: '2026-11', toMonth: null }] });
    const switchedOff = await run({ ...BAJAJ, frequencyPerMonth: 1, campaignPeriods: [{ fromMonth: '2026-09', toMonth: '2026-10' }] });
    const legacyOn = await run({ ...BAJAJ, frequencyPerMonth: 1, campaigns: true }); // on, no periods (legacy)
    const bajaj = await run({ ...BAJAJ, frequencyPerMonth: 1 }, true);
    expect(outOfPeriod).toEqual(inPeriod);
    expect(switchedOff).toEqual(inPeriod);
    expect(legacyOn).toEqual(inPeriod);
    // Bajaj's only difference is the capture query (no campaignId key) — the points facts are identical.
    const { captureWhere: bajajWhere, ...bajajRest } = bajaj;
    const { captureWhere: campaignWhere, ...inRest } = inPeriod;
    expect(bajajRest).toEqual(inRest);
    expect(bajajWhere).not.toHaveProperty('campaignId');
    expect(campaignWhere).toEqual({ clientId: T, windowKey: { startsWith: '2026-10-P' }, campaignId: null });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Metrics (loadMonthStatusCounts — PER CAPTURE STREAM on campaign tenants, owner 2027-01-01; Bajaj unchanged)
// ─────────────────────────────────────────────────────────────────────────────
describe('visibility metrics — loadMonthStatusCounts', () => {
  const standingRows = [
    { status: 'APPROVED', windowKey: '2026-10-P1', _count: { _all: 3 } },
    { status: 'SUBMITTED', windowKey: '2026-10-P1', _count: { _all: 2 } },
  ];
  // Campaign captures grouped per (outlet, campaign): o1/K1 is a live membership, o2/K1 is not (removed), o3/K2 is.
  const campaignRows = [
    { status: 'APPROVED', windowKey: '2026-10-P1', outletId: 'o1', campaignId: 'K1', _count: { _all: 1 } },
    { status: 'APPROVED', windowKey: '2026-10-P1', outletId: 'o2', campaignId: 'K1', _count: { _all: 1 } },
    { status: 'SUBMITTED', windowKey: '2026-10-P1', outletId: 'o3', campaignId: 'K2', _count: { _all: 1 } },
  ];
  const queueRows = [{ windowKey: '2026-10-P1', _count: { _all: 4 } }];
  const mp = {
    visibilityCapture: {
      groupBy: jest.fn(async (a: { by: string[]; where: { status?: string } }) =>
        a.by.includes('campaignId') ? campaignRows : a.where.status === 'SUBMITTED' ? queueRows : standingRows,
      ),
    },
    visibilityCampaignOutlet: {
      findMany: jest.fn(async () => [
        { outletId: 'o1', campaignId: 'K1' },
        { outletId: 'o3', campaignId: 'K2' },
      ]),
    },
  };
  const NOW_DEC = new Date('2026-12-05T06:30:00Z'); // October is closed
  beforeEach(() => jest.clearAllMocks());

  it('OFF (Bajaj): both queries use the SAME pre-change universe object; no campaign key, no membership read', async () => {
    await loadMonthStatusCounts(mp as never, T, BAJAJ, '2026-10', { now: NOW_DEC, freq: 1 });
    const calls = mp.visibilityCapture.groupBy.mock.calls.map((c) => c[0] as { where: Record<string, unknown> });
    expect(calls).toHaveLength(2);
    const [a, b] = calls.map((c) => c.where.outlet);
    expect(a).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(b).toBe(a);
    expect(JSON.stringify(calls)).not.toContain('campaignId');
    expect(mp.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
  });

  it('ON: standing stream = standing captures of standing outlets; campaign stream = captures of a LIVE membership of that campaign', async () => {
    const res = await loadMonthStatusCounts(mp as never, T, ON, '2026-10', { now: NOW_DEC, freq: 1 });
    const [standing, campaign, queue] = mp.visibilityCapture.groupBy.mock.calls.map((c) => c[0] as any);
    expect(standing.where).toEqual({ clientId: T, windowKey: { startsWith: '2026-10-P' }, campaignId: null, outlet: oldBase(T, ON.outletScope) });
    expect(mp.visibilityCampaignOutlet.findMany).toHaveBeenCalledWith({
      where: { clientId: T, ...campaignClause('2026-10').visibilityCampaignOutlets.some },
      select: { outletId: true, campaignId: true },
    });
    expect(campaign.by).toEqual(['status', 'windowKey', 'outletId', 'campaignId']);
    expect(campaign.where.campaignId).toEqual({ not: null });
    const { outletType: _t, ...guards } = oldBase(T, ON.outletScope);
    void _t;
    expect(campaign.where.outlet).toEqual({ OR: [oldBase(T, ON.outletScope), { AND: [guards, campaignClause('2026-10')] }] });
    // Queue (any month): standing captures of standing outlets + campaign captures of outlets passing the guards.
    expect(queue.where).toEqual({
      clientId: T,
      status: 'SUBMITTED',
      OR: [{ campaignId: null, outlet: oldBase(T, ON.outletScope) }, { campaignId: { not: null }, outlet: guards }],
    });
    // o2/K1 (no live membership) is NOT counted; o1/K1 + o3/K2 are.
    expect(res).toMatchObject({ approved: 4, waiting: 3, submitted: 7, waitingAllMonths: 4 });
  });

  it('ON, a month outside every campaign period → the standing stream only (no membership read, no campaign groupBy)', async () => {
    const res = await loadMonthStatusCounts(
      mp as never,
      T,
      { ...ON, campaignPeriods: [{ fromMonth: '2026-11', toMonth: null }] } as never,
      '2026-10',
      { now: NOW_DEC, freq: 1 },
    );
    expect(mp.visibilityCapture.groupBy).toHaveBeenCalledTimes(2);
    expect(mp.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    expect(res).toMatchObject({ approved: 3, waiting: 2, submitted: 5 });
  });

  it('switched OFF with a recorded period covering the month → that month keeps its campaign stream', async () => {
    const res = await loadMonthStatusCounts(
      mp as never,
      T,
      { ...BAJAJ, campaignPeriods: [{ fromMonth: '2026-09', toMonth: '2026-10' }] } as never,
      '2026-10',
      { now: NOW_DEC, freq: 1 },
    );
    expect(mp.visibilityCampaignOutlet.findMany).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ approved: 4, waiting: 3 });
  });

  it('includeOutlet keeps only the chosen outlets in both streams', async () => {
    const res = await loadMonthStatusCounts(mp as never, T, ON, '2026-10', {
      now: NOW_DEC,
      freq: 1,
      includeOutlet: (id) => id === 'o3',
    });
    // Standing rows carry no outletId in this fake → dropped; only o3/K2 stays.
    expect(res).toMatchObject({ approved: 0, waiting: 1, submitted: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Capture service — OFF parity + ON behaviour
// ─────────────────────────────────────────────────────────────────────────────
describe('VisibilityCaptureService — campaigns', () => {
  const prisma = {
    client: { findUnique: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
    salesUserAssignment: { findMany: jest.fn() },
    outlet: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    channelPartner: { findFirst: jest.fn() },
    visibilityForm: { findUnique: jest.fn() },
    visibilityFormVersion: { findMany: jest.fn().mockResolvedValue([]) },
    visibilityCapture: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    visibilityCaptureSubmission: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    visibilityReviewEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    visibilityCampaignOutlet: { findMany: jest.fn(), findFirst: jest.fn() },
    visibilityCampaign: { findFirst: jest.fn() },
    visibilityCampaignForm: { findUnique: jest.fn() },
    visibilityCampaignFormVersion: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    $transaction: jest.fn((arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
    // S1: the shared campaign lock a campaign capture takes inside its transaction (switch on only).
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const tenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
  const settings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };
  const storage = { openBoundedObject: jest.fn() };
  const media = { computeImageHashFromStream: jest.fn(), recordImageHashes: jest.fn(), uploadMedia: jest.fn() };
  const user: JwtPayload = { sub: 'u1', role: 'SALES_SO', clientId: 't1', phone: '9', name: 'Rep' };
  const OFF_CFG = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } };
  const ON_CFG = { ...OFF_CFG, campaigns: true };
  const CUR = windowKeyForDate(new Date(), 1);
  const CUR_MONTH = CUR.slice(0, 7);
  const tenantForm = {
    clientId: 't1',
    version: 3,
    formSchema: { fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 }] },
  };
  const campaignSchema = {
    fields: [
      { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
      { id: 'endcap', type: 'CAMERA', label: 'End cap', required: true, order: 2 },
    ],
  };
  const outletRow = { id: 'o1', outletCode: 'OC1', name: 'Shop 1', partnerId: 'p1', outletType: { code: 'SSS' } };
  const camp = (id: string, name: string) => ({
    outletId: 'o1',
    campaignId: id,
    campaign: { id, name, startMonth: CUR_MONTH, endMonth: CUR_MONTH, instructions: 'Show the end cap', sampleImageKeys: ['visibility-media/t1/ref.jpg'] },
  });
  const values = { photo: 'visibility-media/t1/a.jpg', endcap: 'visibility-media/t1/b.jpg' };
  let service: VisibilityCaptureService;

  beforeEach(async () => {
    jest.clearAllMocks();
    tenant.resolveVisibilityEnabled.mockResolvedValue(true);
    tenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    settings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: OFF_CFG });
    prisma.client.findUnique.mockResolvedValue({ features: { requireLocation: false } });
    prisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'SO' }, subordinates: [] });
    prisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null, isActive: true, deletedAt: null }]);
    prisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', salesUser: { userId: 'u1' } }]);
    prisma.outlet.findFirst.mockResolvedValue(outletRow);
    prisma.outlet.findMany.mockResolvedValue([outletRow]);
    prisma.outlet.count.mockResolvedValue(4);
    prisma.channelPartner.findFirst.mockResolvedValue(null);
    prisma.visibilityForm.findUnique.mockResolvedValue(tenantForm);
    prisma.visibilityCapture.findFirst.mockResolvedValue(null);
    prisma.visibilityCapture.findUnique.mockResolvedValue(null);
    prisma.visibilityCapture.findMany.mockResolvedValue([]);
    prisma.visibilityCapture.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'cap1', ...data, campaignId: data.campaignId ?? null, holdAt: null, holdByUserId: null, holdReason: null,
    }));
    prisma.visibilityCapture.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'cap1', ...data }));
    prisma.visibilityCaptureSubmission.create.mockResolvedValue({ id: 'sub1' });
    prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([camp('camp1', 'Diwali endcaps')]);
    prisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: 't1', publishedVersion: 2 });
    prisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({ version: 2, formSchema: campaignSchema });
    storage.openBoundedObject.mockResolvedValue({ stream: Readable.from([Buffer.from('img')]), size: 3, contentType: 'image/jpeg' });
    media.computeImageHashFromStream.mockResolvedValue('h');
    media.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityCaptureService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: TenantService, useValue: tenant },
        { provide: TenantSettingsService, useValue: settings },
        { provide: VisibilityMediaService, useValue: media },
        { provide: VisibilityGuideService, useValue: { isGuideEnabled: jest.fn(), resolveForOutlet: jest.fn() } },
      ],
    }).compile();
    service = module.get(VisibilityCaptureService);
  });
  const on = () => settings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: ON_CFG });

  // ── OFF parity ──
  describe('switch OFF (Bajaj) — identical writes, reads and payloads', () => {
    it('submit: tenant form, no campaignId key in capture / submission data, no campaign reads, response without new columns', async () => {
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      const capData = prisma.visibilityCapture.create.mock.calls[0][0].data;
      const subData = prisma.visibilityCaptureSubmission.create.mock.calls[0][0].data;
      expect(capData).not.toHaveProperty('campaignId');
      expect(subData).not.toHaveProperty('campaignId');
      expect(prisma.$executeRaw).not.toHaveBeenCalled(); // S1: no campaign lock when the switch is off
      expect(capData.formVersion).toBe(3);
      expect(prisma.visibilityForm.findUnique).toHaveBeenCalledWith({ where: { clientId: 't1' } });
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
      expect(prisma.visibilityCampaignForm.findUnique).not.toHaveBeenCalled();
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(res.capture).not.toHaveProperty(k);
      expect(res.capture).toMatchObject({ id: 'cap1', status: 'SUBMITTED', formVersion: 3 });
    });

    it('submit: a row without the new columns is returned AS IS (same object)', async () => {
      const row = { id: 'cap1', currentVersion: 1 };
      prisma.visibilityCapture.create.mockResolvedValue(row);
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      expect(res.capture).toBe(row);
    });

    it('resubmit: no campaignId / hold keys in the update', async () => {
      const capRow = { id: 'cap1', outletId: 'o1', windowKey: CUR, status: 'REJECTED', currentVersion: 1, formValues: {}, photoReviews: null, formVersion: 3, updatedAt: new Date(), campaignId: null, holdAt: null, holdByUserId: null, holdReason: null };
      prisma.visibilityCapture.findFirst.mockResolvedValueOnce(capRow).mockResolvedValueOnce(null);
      prisma.visibilityCapture.findUnique.mockResolvedValue(capRow);
      const res = await service.resubmitCapture(user, 'cap1', { formValues: { photo: 'visibility-media/t1/c.jpg' } });
      const data = prisma.visibilityCapture.update.mock.calls[0][0].data;
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(data).not.toHaveProperty(k);
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(res.capture).not.toHaveProperty(k);
    });

    it('eligible: no campaign / notInCampaign keys, the pre-change outlet where + capture select', async () => {
      const res = await service.getSalesEligible(user);
      expect(res).not.toHaveProperty('notInCampaign');
      expect(res.outlets[0]).not.toHaveProperty('campaign');
      expect(prisma.outlet.findMany.mock.calls[0][0].where).toEqual({ ...oldBase('t1', ['SSS']), id: { in: ['o1'] } });
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].select).not.toHaveProperty('campaignId');
      expect(prisma.outlet.count).not.toHaveBeenCalled();
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });

    it('S2 (2027-01-02): switched off with THIS month kept as a campaign month → the rep list / outlet status never add campaign outlets', async () => {
      settings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...OFF_CFG, campaignHistory: true, campaignPeriods: [{ fromMonth: CUR_MONTH, toMonth: CUR_MONTH }] },
      });
      await service.getSalesEligible(user);
      // The live rep scope is the standing one (no campaign membership clause), exactly the switch-off where.
      expect(prisma.outlet.findMany.mock.calls[0][0].where).toEqual({ ...oldBase('t1', ['SSS']), id: { in: ['o1'] } });
      // Standing captures only (the campaign capture taken earlier this month is not this list's row).
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].where).toMatchObject({ campaignId: null });
      await service.getOutletStatus(user, 'o1');
      expect(prisma.outlet.findFirst.mock.calls[0][0].select).toEqual({
        id: true, outletCode: true, name: true, ...OUT_OF_SCOPE_REASON_SELECT, outletType: { select: { code: true, name: true } },
      });
      // A campaign-stream capture is refused after the switch-off.
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' } as never),
      ).rejects.toThrow(CAMPAIGNS_OFF_MESSAGE);
    });

    it('outlet status: the pre-change outlet select; no campaign key', async () => {
      const res = await service.getOutletStatus(user, 'o1');
      expect(prisma.outlet.findFirst.mock.calls[0][0].select).toEqual({
        id: true, outletCode: true, name: true, ...OUT_OF_SCOPE_REASON_SELECT, outletType: { select: { code: true, name: true } },
      });
      expect(res).not.toHaveProperty('campaign');
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });

    it('sales form: the tenant form (outletId ignored)', async () => {
      expect(await service.getSalesForm(user, 'o1')).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(await service.getSalesForm(user)).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });

    it('two streams: eligible rows carry no rowKey / campaignId; the submit lookups are the 3-key where', async () => {
      const res = await service.getSalesEligible(user);
      expect(res.outlets[0]).not.toHaveProperty('rowKey');
      expect(res.outlets[0]).not.toHaveProperty('campaignId');
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].where).toEqual({
        clientId: 't1', windowKey: CUR, outletId: { in: ['o1'] },
      });
      await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      const wheres = prisma.visibilityCapture.findFirst.mock.calls.map((c) => (c[0] as { where: object }).where);
      expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR });
      for (const w of wheres) expect(w).not.toHaveProperty('campaignId');
      const status = await service.getOutletStatus(user, 'o1');
      expect(status).not.toHaveProperty('campaignId');
      expect(status).not.toHaveProperty('campaigns');
      expect(prisma.visibilityCapture.findMany.mock.calls.at(-1)![0].where).not.toHaveProperty('campaignId');
    });

    it('two streams: a campaign stream is refused with the switch off (submit / sales form / outlet status) → 400 CAMPAIGNS_OFF_MESSAGE', async () => {
      const off = new BadRequestException(CAMPAIGNS_OFF_MESSAGE);
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' })).rejects.toThrow(off);
      await expect(service.getSalesForm(user, 'o1', 'camp1')).rejects.toThrow(off);
      await expect(service.getOutletStatus(user, 'o1', 'camp1')).rejects.toThrow(off);
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
      // An empty / null stream is exactly today's call.
      expect(await service.getSalesForm(user, 'o1', '')).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
    });
  });

  // ── ON behaviour ──
  describe('switch ON', () => {
    beforeEach(on);

    // A small in-memory model of the tenant (routes the mocked reads by their where-clause, like the DB would):
    //   o1 — STANDING outlet (type SSS) AND a live member of camp1 "Diwali endcaps" → TWO streams;
    //   o2 — campaign-only outlet (type WS, not in the standing scope), live member of camp1 → the campaign stream only;
    //   camp2 "Winter shelf" exists, nobody is in it.
    type Cap = { id: string; outletId: string; windowKey: string; campaignId: string | null; status: string; currentVersion: number; [k: string]: unknown };
    const o2Row = { id: 'o2', outletCode: 'OC2', name: 'Shop 2', partnerId: 'p2', outletType: { code: 'WS' } };
    const outlets: Record<string, typeof outletRow> = { o1: outletRow, o2: o2Row };
    const STANDING = new Set(['o1']);
    let members: Array<{ outletId: string; campaignId: string; name: string }>;
    let caps: Cap[];
    const campaigns: Record<string, string> = { camp1: 'Diwali endcaps', camp2: 'Winter shelf' };
    const card = (id: string) => ({
      id, name: campaigns[id], startMonth: CUR_MONTH, endMonth: CUR_MONTH, instructions: 'Show the end cap',
      sampleImageKeys: ['visibility-media/t1/ref.jpg'],
    });
    const isMember = (outletId: string, campaignId: string) => members.some((m) => m.outletId === outletId && m.campaignId === campaignId);
    const reasonRow = (id: string) => ({
      ...outlets[id], deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, programName: null, programCategory: null,
      visibilityCampaignOutlets: members.some((m) => m.outletId === id) ? [{ id: 'm' }] : [],
    });
    /** The outlet a where-clause selects: a campaign-stream clause, the additive union, or the standing rule. */
    const outletMatches = (id: string, where: unknown): boolean => {
      const s = JSON.stringify(where);
      const stream = /"some":\{"campaignId":"([^"]+)"/.exec(s);
      if (stream) return isMember(id, stream[1]);
      if (s.includes('visibilityCampaignOutlets')) return STANDING.has(id) || members.some((m) => m.outletId === id);
      return STANDING.has(id);
    };
    const newCapId = () => `cap${caps.length + 1}`;
    const model = () => {
      members = [
        { outletId: 'o1', campaignId: 'camp1', name: 'Diwali endcaps' },
        { outletId: 'o2', campaignId: 'camp1', name: 'Diwali endcaps' },
      ];
      caps = [];
      prisma.salesUserAssignment.findMany.mockResolvedValue([
        { outletId: 'o1', salesUser: { userId: 'u1' } },
        { outletId: 'o2', salesUser: { userId: 'u1' } },
      ]);
      prisma.outlet.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        if (Array.isArray(where.AND)) {
          const id = (where.AND[0] as { id: string }).id;
          return outlets[id] && outletMatches(id, where.AND.slice(1)) ? outlets[id] : null;
        }
        return outlets[where.id as string] ? reasonRow(where.id as string) : null;
      });
      prisma.outlet.findMany.mockImplementation(async ({ where }: { where: unknown }) => {
        const ids = Object.keys(outlets).filter((id) => outletMatches(id, where));
        return ids.map((id) => outlets[id]);
      });
      prisma.visibilityCampaignOutlet.findMany.mockImplementation(async ({ where }: { where: { outletId: { in: string[] } } }) =>
        members.filter((m) => where.outletId.in.includes(m.outletId)).map((m) => ({ outletId: m.outletId, campaignId: m.campaignId, campaign: card(m.campaignId) })),
      );
      prisma.visibilityCampaignOutlet.findFirst.mockImplementation(async ({ where }: { where: { outletId: string; campaignId: string } }) =>
        isMember(where.outletId, where.campaignId) ? { id: 'm' } : null,
      );
      prisma.visibilityCampaign.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
        campaigns[where.id] ? card(where.id) : null,
      );
      const capMatches = (c: Cap, w: Record<string, unknown>) =>
        (w.id === undefined || c.id === w.id) &&
        (w.outletId === undefined || (typeof w.outletId === 'string' ? c.outletId === w.outletId : (w.outletId as { in: string[] }).in.includes(c.outletId))) &&
        (w.windowKey === undefined || (typeof w.windowKey === 'string' ? c.windowKey === w.windowKey : (w.windowKey as { in: string[] }).in.includes(c.windowKey))) &&
        (w.status === undefined || c.status === w.status) &&
        (!('campaignId' in w) || c.campaignId === w.campaignId);
      prisma.visibilityCapture.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
        caps.find((c) => capMatches(c, where)) ?? null,
      );
      prisma.visibilityCapture.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        caps.find((c) => c.id === where.id) ?? null,
      );
      prisma.visibilityCapture.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
        caps.filter((c) => capMatches(c, where)),
      );
      prisma.visibilityCapture.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: newCapId(), ...data, campaignId: (data.campaignId as string | undefined) ?? null, holdAt: null, holdByUserId: null, holdReason: null } as unknown as Cap;
        caps.push(row);
        return row;
      });
    };
    const capture = (over: Partial<Cap>): Cap => {
      const row: Cap = {
        id: newCapId(), outletId: 'o1', windowKey: CUR, campaignId: null, status: 'SUBMITTED', currentVersion: 1,
        formValues: {}, photoReviews: null, formVersion: 3, updatedAt: new Date(), rejectionReason: null, rejectionReasonCode: null,
        holdAt: null, holdByUserId: null, holdReason: null, ...over,
      };
      caps.push(row);
      return row;
    };
    beforeEach(model);

    it('STANDING capture for an outlet with NO campaign stream asked: tenant form, no campaignId key, no membership re-check', async () => {
      members = [];
      await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      const capData = prisma.visibilityCapture.create.mock.calls[0][0].data;
      expect(capData).not.toHaveProperty('campaignId');
      expect(capData.formVersion).toBe(3);
      expect(prisma.visibilityCaptureSubmission.create.mock.calls[0][0].data).not.toHaveProperty('campaignId');
      expect(prisma.visibilityCampaignForm.findUnique).not.toHaveBeenCalled();
      expect(prisma.visibilityCampaignOutlet.findFirst).not.toHaveBeenCalled();
      // The standing stream's lookups filter campaignId: null (never the campaign capture of the same window).
      const wheres = prisma.visibilityCapture.findFirst.mock.calls.map((c) => (c[0] as { where: object }).where);
      expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR, campaignId: null });
      expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR, status: 'APPROVED', campaignId: null });
    });

    it('a standing outlet that is ALSO in a live campaign: the default (no campaignId) is still its STANDING capture', async () => {
      await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      expect(prisma.visibilityCapture.create.mock.calls[0][0].data).not.toHaveProperty('campaignId');
      expect(prisma.visibilityCapture.create.mock.calls[0][0].data.formVersion).toBe(3);
    });

    it('CAMPAIGN stream: stamps that campaign, validates against + stores its published form; membership re-checked in-tx under the shared lock', async () => {
      await service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' });
      const capData = prisma.visibilityCapture.create.mock.calls[0][0].data;
      expect(capData).toMatchObject({ campaignId: 'camp1', formVersion: 2 });
      expect(prisma.visibilityCaptureSubmission.create.mock.calls[0][0].data).toMatchObject({ campaignId: 'camp1', formVersion: 2 });
      expect(prisma.visibilityForm.findUnique).not.toHaveBeenCalledWith({ where: { clientId: 't1' } });
      const lockCall = prisma.$executeRaw.mock.calls.find((c: unknown[]) =>
        (c[0] as string[]).join('?').includes('pg_advisory_xact_lock_shared'),
      );
      expect(lockCall).toBeDefined();
      expect((lockCall![0] as string[]).join('?')).toBe("SELECT pg_advisory_xact_lock_shared(hashtext('viscamp:' || ?::text))");
      expect(lockCall![1]).toBe('t1');
      expect(prisma.visibilityCampaignOutlet.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.visibilityCampaignOutlet.findFirst.mock.calls[0][0].where).toEqual({
        clientId: 't1', outletId: 'o1', campaignId: 'camp1', ...visibilityCampaignMembershipWhere(CUR_MONTH),
      });
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.visibilityCampaignOutlet.findFirst.mock.invocationCallOrder[0],
      );
      const wheres = prisma.visibilityCapture.findFirst.mock.calls.map((c) => (c[0] as { where: object }).where);
      expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR, campaignId: 'camp1' });
    });

    it('BOTH streams for one outlet in one window: a standing capture does not block the campaign one (and vice versa)', async () => {
      capture({ status: 'SUBMITTED', campaignId: null });
      await service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' });
      expect(prisma.visibilityCapture.create).toHaveBeenCalledTimes(1);
      // …the standing stream still has its own capture awaiting review → a second standing submit is refused.
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } }),
      ).rejects.toThrow('This outlet already has a capture awaiting review for the current window.');
      // An APPROVED standing capture never satisfies the campaign stream.
      caps = [];
      capture({ status: 'APPROVED', campaignId: null });
      await service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' });
      expect(prisma.visibilityCapture.create).toHaveBeenCalledTimes(2);
    });

    it('stream validation: not a member of that campaign → 400; unknown campaign → 404; campaign-only outlet has no standing stream → 400', async () => {
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp2' })).rejects.toThrow(
        new BadRequestException(outletNotInCampaignMessage('Winter shelf')),
      );
      expect(outletNotInCampaignMessage('Winter shelf')).toBe('This outlet is not in the campaign "Winter shelf" this month.');
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'nope' })).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        service.submitCapture(user, { outletId: 'o2', formValues: { photo: 'visibility-media/t1/a.jpg' } }),
      ).rejects.toThrow(new BadRequestException(campaignOnlyOutletMessage('Diwali endcaps')));
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
      // The campaign-only outlet IS captured under its campaign.
      await service.submitCapture(user, { outletId: 'o2', formValues: values, campaignId: 'camp1' });
      expect(prisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ outletId: 'o2', campaignId: 'camp1' });
    });

    it('membership gone between form load and save (removed / ended inside the lock) → 409 CAMPAIGN_CHANGED_MESSAGE, nothing written', async () => {
      prisma.visibilityCampaignOutlet.findFirst.mockResolvedValueOnce(null);
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' })).rejects.toThrow(
        new ConflictException(CAMPAIGN_CHANGED_MESSAGE),
      );
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('campaign form is enforced on the campaign stream; unpublished → 400 CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE', async () => {
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' }, campaignId: 'camp1' }),
      ).rejects.toThrow(/Form validation failed/);
      prisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: 't1', publishedVersion: null });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' })).rejects.toThrow(
        CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE,
      );
      // The standing stream never needs the campaign form.
      await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      expect(prisma.visibilityCapture.create).toHaveBeenCalledTimes(1);
    });

    it('S2: the switch is read FRESH — a campaign-stream form / capture right after switch-on (stale cache said OFF) works', async () => {
      let fresh = false;
      settings.invalidate.mockImplementation(() => { fresh = true; });
      settings.getEffectiveSettings.mockImplementation(async () => {
        const cfg = fresh ? ON_CFG : OFF_CFG;
        fresh = false;
        return { visibilityConfig: cfg };
      });
      expect(await service.getSalesForm(user, 'o1', 'camp1')).toEqual({ formSchema: campaignSchema, version: 2, campaignId: 'camp1' });
      await service.submitCapture(user, { outletId: 'o1', formValues: values, campaignId: 'camp1' });
      expect(prisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ campaignId: 'camp1', formVersion: 2 });
      expect(settings.invalidate).toHaveBeenCalledWith('t1');
    });

    it("resubmit takes the stream from the capture row: a campaign capture keeps its campaign + form and clears a hold ONLY when set", async () => {
      const held = capture({ status: 'REJECTED', campaignId: 'camp1', formVersion: 2, holdAt: new Date(), holdByUserId: 'aud1', holdReason: 'Blurry' });
      await service.resubmitCapture(user, held.id, { formValues: values });
      expect(prisma.visibilityCapture.update.mock.calls[0][0].data).toMatchObject({
        campaignId: 'camp1', holdAt: null, holdByUserId: null, holdReason: null, status: 'SUBMITTED', formVersion: 2,
      });
      const clean = capture({ outletId: 'o2', status: 'REJECTED', campaignId: 'camp1', formVersion: 2 });
      await service.resubmitCapture(user, clean.id, { formValues: values });
      const data = prisma.visibilityCapture.update.mock.calls[1][0].data;
      expect(data.campaignId).toBe('camp1');
      for (const k of ['holdAt', 'holdByUserId', 'holdReason']) expect(data).not.toHaveProperty(k);
    });

    it('resubmit of a STANDING capture of a campaign outlet: tenant form, no campaignId key; removed from the campaign → still re-takeable', async () => {
      members = [];
      const std = capture({ status: 'REJECTED', campaignId: null, formVersion: 3 });
      await service.resubmitCapture(user, std.id, { formValues: { photo: 'visibility-media/t1/c.jpg' } });
      const data = prisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('campaignId');
      expect(data.formVersion).toBe(3);
    });

    it('resubmit of a campaign capture after the outlet left the campaign → 400 not in the campaign', async () => {
      const c = capture({ status: 'REJECTED', campaignId: 'camp1', formVersion: 2 });
      members = [];
      await expect(service.resubmitCapture(user, c.id, { formValues: values })).rejects.toThrow(
        outletNotInCampaignMessage('Diwali endcaps'),
      );
    });

    it('eligible: one row PER STREAM — o1 twice (standing + campaign), o2 once (campaign); each row its own capture + rowKey', async () => {
      const std = capture({ outletId: 'o1', campaignId: null, status: 'APPROVED' });
      const cmp = capture({ outletId: 'o1', campaignId: 'camp1', status: 'SUBMITTED', formVersion: 2 });
      const res = (await service.getSalesEligible(user)) as unknown as {
        outlets: Array<{ rowKey: string; campaignId: string | null; outletId: string; captureId: string | null; status: string | null; campaign: { id: string } | null }>;
      };
      expect(res.outlets.map((r) => [r.rowKey, r.campaignId, r.captureId, r.status])).toEqual([
        ['o1', null, std.id, 'APPROVED'],
        ['o1:camp1', 'camp1', cmp.id, 'SUBMITTED'],
        ['o2:camp1', 'camp1', null, null],
      ]);
      expect(res.outlets[0].campaign).toBeNull();
      expect(res.outlets[1].campaign).toEqual({
        id: 'camp1',
        name: 'Diwali endcaps',
        startMonth: CUR_MONTH,
        endMonth: CUR_MONTH,
        instructions: 'Show the end cap',
        sampleImages: [{ key: 'visibility-media/t1/ref.jpg', url: '/v1/visibility/captures/media?key=visibility-media%2Ft1%2Fref.jpg' }],
      });
      expect(res).not.toHaveProperty('notInCampaign');
      // The listed outlets = the additive union; the standing rows = THE standing rule (no campaign branch).
      expect(prisma.outlet.findMany.mock.calls[0][0].where).toEqual({
        OR: [{ ...oldBase('t1', ['SSS']), id: { in: ['o1', 'o2'] } }, { AND: [{ ...visibilityCampaignGuards(), id: { in: ['o1', 'o2'] } }, campaignClause(CUR_MONTH)] }],
      });
      expect(prisma.outlet.findMany.mock.calls[1][0]).toEqual({
        where: { ...oldBase('t1', ['SSS']), id: { in: ['o1', 'o2'] } },
        select: { id: true },
      });
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].select).toHaveProperty('campaignId', true);
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].where).not.toHaveProperty('campaignId');
    });

    it('outlet status per stream: standing (default) vs ?campaignId; a campaign-only outlet has no standing stream', async () => {
      capture({ outletId: 'o1', campaignId: null, status: 'APPROVED' });
      const cmp = capture({ outletId: 'o1', campaignId: 'camp1', status: 'SUBMITTED', formVersion: 2 });
      type S = { inScope: boolean; notInScopeReason: string | null; notApplicable: boolean; campaignId: string | null; campaign: { id: string } | null; campaigns: Array<{ id: string }>; windows: Array<{ captureId: string | null; status: string | null }> };
      const std = (await service.getOutletStatus(user, 'o1')) as unknown as S;
      expect(std).toMatchObject({ inScope: true, notInScopeReason: null, campaignId: null, campaign: null });
      expect(std.campaigns.map((c) => c.id)).toEqual(['camp1']);
      expect(std.windows[0].status).toBe('APPROVED');
      expect(prisma.visibilityCapture.findMany.mock.calls.at(-1)![0].where).toMatchObject({ campaignId: null });

      const c1 = (await service.getOutletStatus(user, 'o1', 'camp1')) as unknown as S;
      expect(c1).toMatchObject({ inScope: true, campaignId: 'camp1', campaign: { id: 'camp1' } });
      expect(c1.windows[0]).toMatchObject({ captureId: cmp.id, status: 'SUBMITTED' });
      expect(prisma.visibilityCapture.findMany.mock.calls.at(-1)![0].where).toMatchObject({ campaignId: 'camp1' });

      const o2std = (await service.getOutletStatus(user, 'o2')) as unknown as S;
      expect(o2std).toMatchObject({ inScope: false, notInScopeReason: campaignOnlyOutletMessage('Diwali endcaps'), notApplicable: true });
      const o2c = (await service.getOutletStatus(user, 'o2', 'camp1')) as unknown as S;
      expect(o2c).toMatchObject({ inScope: true, notApplicable: false, campaignId: 'camp1' });
      const notIn = (await service.getOutletStatus(user, 'o1', 'camp2')) as unknown as S;
      expect(notIn).toMatchObject({
        inScope: false, notInScopeReason: outletNotInCampaignMessage('Winter shelf'), notApplicable: false, campaign: { id: 'camp2' },
      });
      await expect(service.getOutletStatus(user, 'o1', 'nope')).rejects.toThrow(NotFoundException);
    });

    it('sales form per stream: standing → tenant form; campaign → its published form (outlet + membership required)', async () => {
      expect(await service.getSalesForm(user, 'o1')).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(await service.getSalesForm(user)).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(await service.getSalesForm(user, 'o1', 'camp1')).toEqual({ formSchema: campaignSchema, version: 2, campaignId: 'camp1' });
      expect(await service.getSalesForm(user, 'o2', 'camp1')).toEqual({ formSchema: campaignSchema, version: 2, campaignId: 'camp1' });
      await expect(service.getSalesForm(user, undefined, 'camp1')).rejects.toThrow(CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE);
      await expect(service.getSalesForm(user, 'o1', 'camp2')).rejects.toThrow(outletNotInCampaignMessage('Winter shelf'));
      prisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: 't1', publishedVersion: null });
      await expect(service.getSalesForm(user, 'o1', 'camp1')).rejects.toThrow(CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE);
    });
  });
});

/** The campaign branch's guards: the pre-change base WITHOUT its outlet-type facet (visibilityCampaignBranchWhere). */
function visibilityCampaignGuards() {
  const { outletType: _t, ...guards } = oldBase('t1', ['SSS']);
  void _t;
  return guards;
}
