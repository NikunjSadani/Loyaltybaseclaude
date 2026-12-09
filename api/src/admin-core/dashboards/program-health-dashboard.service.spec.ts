// Unit tests for ProgramHealthDashboardService — the admin Program Health dashboard.
// Run: npx jest src/admin-core/dashboards/program-health-dashboard.service.spec.ts
//
// Covers, with a mocked PrismaService:
//  - activation funnel counts (registered / kycApproved / firstEarn / firstRedeem)
//  - participation active rate + the /0 guard (no addressable outlets)
//  - points-economy period breakage formula (EXPIRE÷EARN) + its /0 guard
//  - target rollup: Σ over addressable outlets, primary selection, pct (null on target≤0)
//  - redemption mode grouping honouring the completed-status filter
//  - tenant scoping is present on the outlet + ledger + wallet queries

import { Test, TestingModule } from '@nestjs/testing';
import { ProgramHealthDashboardService } from './program-health-dashboard.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';

// A fixed "now" so month-window math is deterministic. June 2026.
const FIXED_NOW = new Date(2026, 5, 15, 12, 0, 0); // 2026-06-15
const PERIOD = '2026-06';

const mockPrisma = {
  outlet: { findMany: jest.fn() },
  outletType: { findMany: jest.fn() },
  pointsLedger: { findMany: jest.fn(), aggregate: jest.fn() },
  wallet: { aggregate: jest.fn() },
  kpiDef: { findMany: jest.fn() },
  outletTarget: { findMany: jest.fn() },
  outletSalesRecord: { findMany: jest.fn() },
  redemptionOrder: { findMany: jest.fn(), groupBy: jest.fn() },
  walletTransaction: { findMany: jest.fn() },
};

const mockTenant = { resolveClient: jest.fn() };
const mockTenantSettings = { getConversionRate: jest.fn() };

const user: JwtPayload = {
  sub: 'admin1',
  role: 'GIFSY_ADMIN',
  clientId: 'deoleo',
  phone: '',
  name: '',
};

/** Build an addressable-outlet row in the shape the service selects. */
function outlet(opts: {
  id: string;
  partnerId?: string | null;
  createdAt?: Date;
  approved?: boolean;
  approvedAt?: Date | null;
  earn?: boolean;
  redeemed?: boolean;
}) {
  const {
    id,
    partnerId = `p_${id}`,
    createdAt = new Date(2026, 5, 1),
    approved = false,
    approvedAt = null,
    earn = false,
    redeemed = false,
  } = opts;
  return {
    id,
    createdAt,
    partnerId,
    partner: partnerId
      ? {
          id: partnerId,
          kycSubmissions: approved ? [{ status: 'APPROVED', approvedAt }] : [{ status: 'DRAFT', approvedAt: null }],
          wallets: [{ pointsLedger: earn ? [{ id: 'l1' }] : [] }],
          redemptionOrders: redeemed ? [{ id: 'r1' }] : [],
        }
      : null,
  };
}

function aggSum(field: string, value: number | null) {
  return { _sum: { [field]: value } };
}

describe('ProgramHealthDashboardService', () => {
  let service: ProgramHealthDashboardService;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(FIXED_NOW);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProgramHealthDashboardService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
      ],
    }).compile();
    service = module.get(ProgramHealthDashboardService);

    // Sensible empty defaults; individual tests override what they assert on.
    mockTenant.resolveClient.mockResolvedValue({ slug: 'Deoleo' });
    mockTenantSettings.getConversionRate.mockResolvedValue(10); // 10 points = ₹1

    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.outletType.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.aggregate.mockResolvedValue(aggSum('points', 0));
    mockPrisma.wallet.aggregate.mockResolvedValue(aggSum('redeemablePoints', 0));
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.groupBy.mockResolvedValue([]);
    mockPrisma.walletTransaction.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('computes the activation funnel counts from addressable outlets', async () => {
    mockPrisma.outlet.findMany.mockImplementation((args: { select?: unknown }) => {
      // The rich select (with partner) is the universe pull; the bare {outletCode} select
      // is the target-rollup roster pull. Return the rich rows only for the former.
      const sel = (args as { select?: Record<string, unknown> }).select ?? {};
      if ('partner' in sel) {
        return Promise.resolve([
          outlet({ id: 'a', approved: true, approvedAt: new Date(2026, 5, 6), earn: true, redeemed: true }), // 5 days
          outlet({ id: 'b', approved: true, approvedAt: new Date(2026, 5, 4), earn: true }), // 3 days
          outlet({ id: 'c', approved: false, earn: false }),
        ]);
      }
      return Promise.resolve([{ outletCode: 'a' }, { outletCode: 'b' }, { outletCode: 'c' }]);
    });

    const res = await service.programHealth(user, PERIOD);

    expect(res.activation.registered).toBe(3);
    expect(res.activation.kycApproved).toBe(2);
    expect(res.activation.firstEarn).toBe(2);
    expect(res.activation.firstRedeem).toBe(1);
    // median of [5, 3] days = 4
    expect(res.activation.medianTimeToActivateDays).toBe(4);
  });

  it('participation active rate uses period EARN earners over addressable, guarding /0', async () => {
    // 4 addressable outlets, partners p_a..p_d.
    mockPrisma.outlet.findMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args.select && 'partner' in args.select) {
        return Promise.resolve([
          outlet({ id: 'a' }),
          outlet({ id: 'b' }),
          outlet({ id: 'c' }),
          outlet({ id: 'd' }),
        ]);
      }
      return Promise.resolve([]);
    });
    // 2 distinct partners earned in June; one earned in May (out of period); one duplicate.
    mockPrisma.pointsLedger.findMany.mockResolvedValue([
      { createdAt: new Date(2026, 5, 3), wallet: { partnerId: 'p_a' } },
      { createdAt: new Date(2026, 5, 9), wallet: { partnerId: 'p_a' } }, // dup → still 1 distinct
      { createdAt: new Date(2026, 5, 10), wallet: { partnerId: 'p_b' } },
      { createdAt: new Date(2026, 4, 20), wallet: { partnerId: 'p_c' } }, // May → not in June bucket
    ]);

    const res = await service.programHealth(user, PERIOD);

    expect(res.participation.addressable).toBe(4);
    expect(res.participation.activeEarnersThisMonth).toBe(2); // p_a, p_b
    expect(res.participation.activeRatePct).toBe(50); // 2/4
    expect(res.participation.trend).toHaveLength(6);

    // /0 guard: no addressable outlets → rate 0, not NaN.
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.findMany.mockResolvedValue([]);
    const empty = await service.programHealth(user, PERIOD);
    expect(empty.participation.activeRatePct).toBe(0);
  });

  it('owner D1/D2: liability = Σ POSITIVE balances only; "points owed" = Σ |negative balances| + wallet count, separate', async () => {
    mockPrisma.pointsLedger.aggregate.mockResolvedValue(aggSum('points', 0));
    mockPrisma.wallet.aggregate
      .mockResolvedValueOnce(aggSum('redeemablePoints', 5000)) // positive wallets only
      .mockResolvedValueOnce({ _sum: { redeemablePoints: -2986 }, _count: { _all: 2 } }); // negative wallets
    const res = await service.programHealth(user, PERIOD);
    expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where.redeemablePoints).toEqual({ gt: 0 });
    expect(mockPrisma.wallet.aggregate.mock.calls[1][0].where.redeemablePoints).toEqual({ lt: 0 });
    expect(res.pointsEconomy.outstandingLiabilityPoints).toBe(5000);
    expect(res.pointsEconomy).toMatchObject({ owedPoints: 2986, owedWallets: 2 });
  });

  it('points-economy breakage = period EXPIRE ÷ EARN, with a /0 guard', async () => {
    // aggregate() is called 5×: EARN, REDEEM, EXPIRE, wallet-liability, expiring-30d.
    mockPrisma.pointsLedger.aggregate
      .mockResolvedValueOnce(aggSum('points', 1000)) // issued (EARN)
      .mockResolvedValueOnce(aggSum('points', -400)) // redeemed (REDEEM, negative)
      .mockResolvedValueOnce(aggSum('points', -50)) // expired (EXPIRE, negative)
      .mockResolvedValueOnce(aggSum('remainingPoints', 120)); // expiring-30d = Σ remainingPoints of spendable lots
    mockPrisma.wallet.aggregate.mockResolvedValue(aggSum('redeemablePoints', 5000));

    const res = await service.programHealth(user, PERIOD);

    expect(res.pointsEconomy.issued).toBe(1000);
    expect(res.pointsEconomy.redeemed).toBe(400); // abs
    expect(res.pointsEconomy.breakagePct).toBe(5); // 50/1000
    expect(res.pointsEconomy.outstandingLiabilityPoints).toBe(5000);
    expect(res.pointsEconomy.outstandingLiabilityRupees).toBe(500); // 5000 / rate 10
    expect(res.pointsEconomy.expiringIn30dPoints).toBe(120);

    // /0 guard: zero EARN in the period → breakage 0 (not NaN/Infinity).
    jest.clearAllMocks();
    mockTenant.resolveClient.mockResolvedValue({ slug: 'Deoleo' });
    mockTenantSettings.getConversionRate.mockResolvedValue(10);
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.pointsLedger.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.findMany.mockResolvedValue([]);
    mockPrisma.redemptionOrder.groupBy.mockResolvedValue([]);
    mockPrisma.wallet.aggregate.mockResolvedValue(aggSum('redeemablePoints', 0));
    mockPrisma.pointsLedger.aggregate
      .mockResolvedValueOnce(aggSum('points', 0)) // issued
      .mockResolvedValueOnce(aggSum('points', 0)) // redeemed
      .mockResolvedValueOnce(aggSum('points', -10)) // expired but no earn
      .mockResolvedValueOnce(aggSum('points', 0)); // expiring
    const guarded = await service.programHealth(user, PERIOD);
    expect(guarded.pointsEconomy.breakagePct).toBe(0);
  });

  describe('Redeemed = NET of redemption refunds, attributed to the DEDUCTION month (owner 2026-12-09 + audit fix)', () => {
    const d = (m: number, day: number) => new Date(Date.UTC(2026, m - 1, day, 6, 0, 0)); // mid-day IST, no boundary
    type L = { id: string; walletId: string; transactionType: string; points: number; notes: string | null; createdAt: Date };
    type T = {
      transactionType: string; referenceType: string | null; referenceId: string | null; walletId: string;
      points: number; createdAt: Date; description?: string | null; pointsLedgerId?: string | null;
    };
    type O = { id: string; status: string; createdAt: Date; orderNumber: string };
    let LEDGER: L[] = [];
    let TXS: T[] = [];
    let ORDERS: O[] = [];
    const inRange = (at: Date, r?: { gte?: Date; lt?: Date }) => !r || ((!r.gte || at >= r.gte) && (!r.lt || at < r.lt));

    /** Prisma-like doubles over the three fixtures (the service's where clauses applied as Prisma would). */
    function wire() {
      mockPrisma.walletTransaction.findMany.mockImplementation((args: { where: any }) => {
        const w = args.where;
        return Promise.resolve(
          TXS.filter(
            (t) =>
              t.transactionType === w.transactionType &&
              t.referenceType === w.referenceType &&
              inRange(t.createdAt, w.createdAt) &&
              (!w.referenceId?.in || (t.referenceId !== null && w.referenceId.in.includes(t.referenceId))),
          ).map((t) => {
            const l = t.pointsLedgerId ? LEDGER.find((x) => x.id === t.pointsLedgerId) : undefined;
            return { ...t, pointsLedger: l ? { id: l.id, createdAt: l.createdAt, points: l.points, transactionType: l.transactionType } : null };
          }),
        );
      });
      mockPrisma.redemptionOrder.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(args.where.id ? ORDERS.filter((o) => args.where.id!.in.includes(o.id)) : []),
      );
      mockPrisma.pointsLedger.aggregate.mockImplementation((args: { where: any }) => {
        const pts =
          args.where.transactionType === 'REDEEM'
            ? LEDGER.filter((l) => l.transactionType === 'REDEEM' && inRange(l.createdAt, args.where.createdAt)).reduce((n, l) => n + l.points, 0)
            : 0;
        return Promise.resolve({ _sum: { points: pts, remainingPoints: 0 } });
      });
      mockPrisma.pointsLedger.findMany.mockImplementation((args: { where: any }) => {
        const w = args.where;
        if (w.transactionType !== 'REDEEM' || !w.notes) return Promise.resolve([]);
        return Promise.resolve(
          LEDGER.filter(
            (l) => l.transactionType === 'REDEEM' && l.points < 0 && w.walletId.in.includes(l.walletId) && w.notes.in.includes(l.notes),
          ).sort((a, b) => +a.createdAt - +b.createdAt),
        );
      });
    }

    /** A confirmed redemption: the DEBIT_REDEMPTION txn + its REDEEM ledger row (linked unless `legacy`). */
    function deduct(orderId: string, num: string, pts: number, at: Date, legacy = false) {
      const lid = `L_${orderId}`;
      LEDGER.push({ id: lid, walletId: 'w1', transactionType: 'REDEEM', points: -pts, notes: `Redemption ${num}`, createdAt: at });
      TXS.push({
        transactionType: 'DEBIT_REDEMPTION', referenceType: 'REDEMPTION_ORDER', referenceId: orderId, walletId: 'w1',
        points: -pts, createdAt: at, description: `Redemption ${num}`, pointsLedgerId: legacy ? null : lid,
      });
    }
    const refund = (orderId: string | null, pts: number, at: Date) =>
      TXS.push({ transactionType: 'CREDIT_REVERSAL', referenceType: 'REDEMPTION_ORDER', referenceId: orderId, walletId: 'w1', points: pts, createdAt: at });

    function fixture() {
      LEDGER = []; TXS = []; ORDERS = [];
      const order = (id: string, status: string, createdAt: Date) => ORDERS.push({ id, status, createdAt, orderNumber: `R_${id}` });
      // June orders deducted + refunded in June
      order('o1', 'FAILED', d(6, 9)); deduct('o1', 'R_o1', 300, d(6, 9)); refund('o1', 300, d(6, 10));
      order('o2', 'FAILED', d(6, 10)); deduct('o2', 'R_o2', 200, d(6, 10)); refund('o2', 200, d(6, 11));
      // a LEGACY (un-paired) debit: no pointsLedgerId → matched by (wallet, notes)
      order('o3', 'CANCELLED', d(6, 11)); deduct('o3', 'R_o3', 100, d(6, 11), true); refund('o3', 100, d(6, 12));
      // THE AUDIT CASE: created 30 May, confirmed (deducted) 2 June, failed 5 June → JUNE, never May
      order('oX', 'FAILED', d(5, 30)); deduct('oX', 'R_oX', 400, d(6, 2)); refund('oX', 400, d(6, 5));
      // a May deduction refunded in June → May
      order('oMay', 'RETURNED', d(5, 20)); deduct('oMay', 'R_oMay', 999, d(5, 20)); refund('oMay', 999, d(6, 2));
      // the order row is gone but its deduction is known → netted, status UNKNOWN
      deduct('oGone', 'R_oGone', 50, d(6, 13)); refund('oGone', 50, d(6, 14));
      // refund ABOVE its deduction (should never happen) → only the deduction is netted, the excess reported
      order('o5', 'RETURNED', d(6, 14)); deduct('o5', 'R_o5', 70, d(6, 14)); refund('o5', 80, d(6, 15));
      // no deduction record at all → NOT netted, reported (order month = June)
      order('oNoDed', 'FAILED', d(6, 12)); refund('oNoDed', 60, d(6, 15));
      // a refund with NO order reference → NOT netted, reported (own date = June)
      refund(null, 25, d(6, 14));
      // UNRELATED REVERSE: an upload-deduction undo (also CREDIT_REVERSAL) — never a redemption refund
      TXS.push({ transactionType: 'CREDIT_REVERSAL', referenceType: 'CREDIT_REVERSAL', referenceId: 'cr1', walletId: 'w1', points: 5000, createdAt: d(6, 13) });
      // April deduction refunded 1 May → never read for June
      order('oApr', 'FAILED', d(4, 20)); deduct('oApr', 'R_oApr', 7, d(4, 20)); refund('oApr', 7, d(5, 1));
      // an imported vendor burn with no order (gross only)
      LEDGER.push({ id: 'Lburn', walletId: 'w1', transactionType: 'REDEEM', points: -1000, notes: 'vendor burn', createdAt: d(6, 3) });
    }

    it('month: refunds come off the month of their DEDUCTION; not-netted refunds reported, never dropped', async () => {
      fixture(); wire();
      const res = await service.programHealth(user, PERIOD);
      expect(res.pointsEconomy).toMatchObject({
        redeemedGross: 300 + 200 + 100 + 400 + 50 + 70 + 1000, // 2120 — June REDEEM rows
        refunded: 300 + 200 + 100 + 400 + 50 + 70, // 1120 — incl. oX (May order, June deduction); not oMay / oApr / undo
        redeemed: 1000,
        refundedOrders: 6,
        refundedOrdersByStatus: { FAILED: 3, CANCELLED: 1, RETURNED: 1, UNKNOWN: 1 },
        refundMatchedBy: { linkedLedgerRow: 5, ledgerNoteMatch: 1 },
        refundsNotNetted: {
          count: 3,
          points: 60 + 25 + 10,
          noDeductionRecord: { count: 1, points: 60 },
          noOrderReference: { count: 1, points: 25 },
          exceedsDeduction: { count: 1, points: 10 },
        },
      });
      // The refund marker + tenant scope + "on/after the month start" window; null references are READ (not filtered).
      const w = mockPrisma.walletTransaction.findMany.mock.calls[0][0].where;
      expect(w).toMatchObject({
        transactionType: 'CREDIT_REVERSAL',
        referenceType: 'REDEMPTION_ORDER',
        wallet: { partner: { user: { clientId: 'deoleo' } } },
      });
      expect(w.referenceId).toBeUndefined();
      expect(w.createdAt.lt).toBeUndefined();
      // The deduction lookup: DEBIT_REDEMPTION of those orders, same tenant scope.
      const dw = mockPrisma.walletTransaction.findMany.mock.calls.find((c: any) => c[0].where.transactionType === 'DEBIT_REDEMPTION')![0].where;
      expect(dw).toMatchObject({ referenceType: 'REDEMPTION_ORDER', wallet: { partner: { user: { clientId: 'deoleo' } } } });
      // Order + note-match lookups are tenant-scoped.
      const ow = mockPrisma.redemptionOrder.findMany.mock.calls.find((c: [{ where: { id?: unknown } }]) => c[0].where.id)![0].where;
      expect(ow.partner).toEqual({ user: { clientId: 'deoleo' } });
      const lw = mockPrisma.pointsLedger.findMany.mock.calls.find((c: any) => c[0].where.notes)![0].where;
      expect(lw).toMatchObject({ transactionType: 'REDEEM', points: { lt: 0 }, wallet: { partner: { user: { clientId: 'deoleo' } } } });
    });

    it('the audit case: the month an order was CREATED but not deducted is never pushed down (May net ≥ 0)', async () => {
      fixture(); wire();
      const res = await service.programHealth(user, '2026-05');
      // May: only oMay was deducted (999) and it was refunded; oX (created 30 May) was deducted in June.
      expect(res.pointsEconomy).toMatchObject({ redeemedGross: 999, refunded: 999, redeemed: 0, refundedOrders: 1 });
      // Under the superseded "order month" rule May would read 999 − 999 − 400 = −400.
      expect(res.pointsEconomy.redeemed).toBeGreaterThanOrEqual(0);
    });

    it('All time: every netted refund ever; the not-netted ones still reported', async () => {
      fixture(); wire();
      const res = await service.programHealth(user, 'all');
      expect(mockPrisma.walletTransaction.findMany.mock.calls[0][0].where.createdAt).toBeUndefined();
      expect(res.pointsEconomy).toMatchObject({
        redeemedGross: 2120 + 999 + 7,
        refunded: 1120 + 999 + 7,
        redeemed: 1000,
        refundedOrders: 8,
        refundsNotNetted: { count: 3, points: 95 },
      });
    });

    it('STRUCTURAL: for random create / deduct / refund dates across months, every month and All time has 0 ≤ refunded ≤ gross', async () => {
      let seed = 42;
      const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
      for (let run = 0; run < 25; run++) {
        LEDGER = []; TXS = []; ORDERS = [];
        for (let i = 0; i < 12; i++) {
          const id = `r${run}_${i}`;
          const created = d(3 + rnd(4), 1 + rnd(28));
          const deducted = new Date(+created + rnd(5) * 86_400_000); // confirm 0–4 days after creation
          const pts = 1 + rnd(500);
          ORDERS.push({ id, status: 'FAILED', createdAt: created, orderNumber: `N${id}` });
          deduct(id, `N${id}`, pts, deducted, rnd(3) === 0);
          if (rnd(2) === 0) refund(id, pts + (rnd(6) === 0 ? 5 : 0), new Date(+deducted + rnd(20) * 86_400_000));
        }
        if (rnd(2) === 0) refund(null, 10, d(5, 15));
        wire();
        for (const m of ['2026-03', '2026-04', '2026-05', '2026-06', 'all']) {
          jest.clearAllMocks(); wire();
          mockPrisma.outlet.findMany.mockResolvedValue([]);
          const pe = (await service.programHealth(user, m)).pointsEconomy;
          expect(pe.refunded).toBeLessThanOrEqual(pe.redeemedGross);
          expect(pe.redeemed).toBeGreaterThanOrEqual(0);
          expect(pe.redeemed).toBe(pe.redeemedGross - pe.refunded);
        }
      }
    });

    it('no refunds → net = gross, zero refund fields, no order / deduction lookup', async () => {
      mockPrisma.pointsLedger.aggregate.mockResolvedValue({ _sum: { points: -400, remainingPoints: 0 } });
      const res = await service.programHealth(user, PERIOD);
      expect(res.pointsEconomy).toMatchObject({
        redeemed: 400, redeemedGross: 400, refunded: 0, refundedOrders: 0, refundedOrdersByStatus: {},
        refundsNotNetted: { count: 0, points: 0 },
      });
      expect(mockPrisma.redemptionOrder.findMany.mock.calls.some((c: [{ where: { id?: unknown } }]) => c[0].where.id)).toBe(false);
      expect(mockPrisma.walletTransaction.findMany).toHaveBeenCalledTimes(1);
    });
  });

  it('rolls up targets over addressable outlets, selects primary, and nulls pct on target≤0', async () => {
    mockPrisma.outlet.findMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args.select && 'partner' in args.select) {
        return Promise.resolve([outlet({ id: 'a' }), outlet({ id: 'b' })]);
      }
      // addressable roster (outletCodes) — note 'ZZZ' is NOT addressable.
      return Promise.resolve([{ outletCode: 'O1' }, { outletCode: 'O2' }]);
    });
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'VOL', label: 'Volume', unit: 'cases', isPrimary: true },
      { code: 'NEW', label: 'New Outlets', unit: '', isPrimary: false },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([
      { outletCode: 'O1', targetValues: { VOL: 100, NEW: 0 } },
      { outletCode: 'O2', targetValues: { VOL: 100 } },
      { outletCode: 'ZZZ', targetValues: { VOL: 999 } }, // non-addressable → ignored
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { VOL: 60, NEW: 5 } },
      { outletCode: 'O2', kpiValues: { VOL: 90 } },
      { outletCode: 'ZZZ', kpiValues: { VOL: 999 } }, // ignored
    ]);

    const res = await service.programHealth(user, PERIOD);

    const vol = res.targetAchievement.kpis.find((k) => k.kpiCode === 'VOL')!;
    expect(vol.target).toBe(200); // 100+100 (ZZZ excluded)
    expect(vol.achieved).toBe(150); // 60+90
    expect(vol.pct).toBe(75); // 150/200
    expect(vol.kpiName).toBe('Volume');
    expect(vol.unit).toBe('cases');

    const newK = res.targetAchievement.kpis.find((k) => k.kpiCode === 'NEW')!;
    expect(newK.target).toBe(0); // 0 + (absent)
    expect(newK.pct).toBeNull(); // target ≤ 0 → null

    expect(res.targetAchievement.primary?.kpiCode).toBe('VOL');
  });

  it('round-6 #1: targeted-only achievement, untargeted apart, null when no data; floored snapped pct', async () => {
    mockPrisma.outlet.findMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args.select && 'partner' in args.select) return Promise.resolve([outlet({ id: 'a' })]);
      return Promise.resolve([{ outletCode: 'O1' }, { outletCode: 'O2' }]);
    });
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'VOL', label: 'Volume', unit: 'cases', isPrimary: true },
      { code: 'NODATA', label: 'No data', unit: 'INR', isPrimary: false },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([
      { outletCode: 'O1', targetValues: { VOL: 100, NODATA: 50 } }, // O2 has NO VOL target
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { VOL: 99.6 } },
      { outletCode: 'O2', kpiValues: { VOL: 900 } }, // untargeted → apart
    ]);
    const res = await service.programHealth(user, PERIOD);
    const vol = res.targetAchievement.kpis.find((k) => k.kpiCode === 'VOL')!;
    expect(vol).toMatchObject({ target: 100, achieved: 99.6, pct: 99, untargetedAchieved: 900 });
    const nd = res.targetAchievement.kpis.find((k) => k.kpiCode === 'NODATA')!;
    expect(nd).toMatchObject({ target: 50, achieved: null, pct: null });
  });

  describe('APPLIES-TO: out-of-scope (outlet, KPI) values are excluded from the rollup', () => {
    const roster = [
      { outletCode: 'O1', programName: 'RLP', programCategory: null, outletType: { code: 'SSS' } },
      { outletCode: 'O2', programName: 'BSC', programCategory: null, outletType: { code: 'WHOLESALER' } },
    ];
    function wire(kpis: unknown[]) {
      const rosterSelects: Record<string, unknown>[] = [];
      mockPrisma.outlet.findMany.mockImplementation((args: { select?: Record<string, unknown>; distinct?: unknown }) => {
        if (args.select && 'partner' in args.select) return Promise.resolve([]);
        // availablePrograms dropdown query (distinct programName) — not a roster pull.
        if (args.distinct) return Promise.resolve([]);
        rosterSelects.push(args.select ?? {});
        // Unscoped path asks for { outletCode } only — return just that, like Prisma would.
        return Promise.resolve(
          args.select && 'programName' in args.select ? roster : roster.map((o) => ({ outletCode: o.outletCode })),
        );
      });
      mockPrisma.kpiDef.findMany.mockResolvedValue(kpis);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { K: 100 } },
        { outletCode: 'O2', targetValues: { K: 50 } }, // stale value on an out-of-scope outlet
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { K: 60 } },
        { outletCode: 'O2', kpiValues: { K: 50 } },
      ]);
      return rosterSelects;
    }

    it('legacy single-outlet-type KPI (SSS) → the WHOLESALER outlet\'s values are not summed', async () => {
      wire([{ code: 'K', label: 'K', unit: '', isPrimary: true, outletType: 'SSS', outletTypes: [], programs: [], subPrograms: [] }]);
      const res = await service.programHealth(user, PERIOD);
      const k = res.targetAchievement.kpis[0];
      expect(k).toMatchObject({ target: 100, achieved: 60, pct: 60 });
    });

    it('program-scoped KPI (rlp, ci) → only the RLP outlet counts', async () => {
      wire([{ code: 'K', label: 'K', unit: '', isPrimary: true, outletType: null, outletTypes: [], programs: ['rlp'], subPrograms: [] }]);
      const res = await service.programHealth(user, PERIOD);
      expect(res.targetAchievement.kpis[0]).toMatchObject({ target: 100, achieved: 60 });
    });

    it('UNSCOPED tenant: every stored value summed and the roster query stays { outletCode } only', async () => {
      const selects = wire([{ code: 'K', label: 'K', unit: '', isPrimary: true, outletType: null, outletTypes: [], programs: [], subPrograms: [] }]);
      const res = await service.programHealth(user, PERIOD);
      expect(res.targetAchievement.kpis[0]).toMatchObject({ target: 150, achieved: 110 });
      expect(selects).toEqual([{ outletCode: true }]);
    });
  });

  it('groups completed redemptions by mode, excluding pending/failed/cancelled/returned', async () => {
    // The service's findMany WHERE already excludes the non-completed statuses, so the mock
    // returns only completed orders — we assert the grouping + value math.
    mockPrisma.redemptionOrder.findMany.mockImplementation((args: { where?: Record<string, unknown> }) => {
      // Assert the completed-status filter is on the query.
      const status = (args.where as { status?: { notIn?: string[] } } | undefined)?.status;
      expect(status?.notIn).toEqual(
        expect.arrayContaining(['PENDING', 'FAILED', 'CANCELLED', 'RETURNED']),
      );
      return Promise.resolve([
        { redemptionMode: 'UPI', pointsDeducted: 1000, valuePaise: BigInt(10000) }, // ₹100
        { redemptionMode: 'UPI', pointsDeducted: 500, valuePaise: null }, // fallback 500/10 = ₹50
        { redemptionMode: 'GIFT_CARD', pointsDeducted: 200, valuePaise: BigInt(2000) }, // ₹20
      ]);
    });
    mockPrisma.redemptionOrder.groupBy.mockResolvedValue([
      { status: 'DELIVERED', _count: { _all: 2 } },
      { status: 'PENDING', _count: { _all: 3 } },
    ]);

    const res = await service.programHealth(user, PERIOD);

    const upi = res.redemptions.byMode.find((m) => m.mode === 'UPI')!;
    expect(upi.count).toBe(2);
    expect(upi.points).toBe(1500);
    expect(upi.valueRupees).toBe(150); // 100 + 50 (fallback via conversionRate)

    const gc = res.redemptions.byMode.find((m) => m.mode === 'GIFT_CARD')!;
    expect(gc.valueRupees).toBe(20);

    // modes with zero completed orders are dropped
    expect(res.redemptions.byMode.find((m) => m.mode === 'BANK_TRANSFER')).toBeUndefined();

    // fulfilment is the full status distribution (PENDING visible here)
    expect(res.redemptions.fulfilment).toEqual(
      expect.arrayContaining([
        { status: 'DELIVERED', count: 2 },
        { status: 'PENDING', count: 3 },
      ]),
    );
  });

  it('tenant-scopes the outlet, ledger, and wallet queries by clientId', async () => {
    await service.programHealth(user, PERIOD);

    // Outlet universe: clientId + addressable filter, never isActive:true.
    const outletWhere = mockPrisma.outlet.findMany.mock.calls[0][0].where;
    expect(outletWhere.clientId).toBe('deoleo');
    expect(outletWhere.deletedAt).toBeNull();
    expect(outletWhere.deactivatedAt).toBeNull();
    expect('isActive' in outletWhere).toBe(false);
    // kycIntent `not` is wrapped in OR so NULL-intent outlets survive (trap 2).
    expect(outletWhere.OR).toEqual([
      { kycIntent: null },
      { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } },
    ]);

    // PointsLedger joins to the tenant via wallet→partner→user.clientId.
    const ledgerWhere = mockPrisma.pointsLedger.findMany.mock.calls[0][0].where;
    expect(ledgerWhere.wallet.partner.user.clientId).toBe('deoleo');

    // Wallet liability is scoped to the tenant's partners.
    const walletWhere = mockPrisma.wallet.aggregate.mock.calls[0][0].where;
    expect(walletWhere.partner.user.clientId).toBe('deoleo');
  });

  describe('program filter', () => {
    const gold = { outlets: { some: { programName: { in: ['Gold', 'Gold '] }, deletedAt: null, deactivatedAt: null, OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }] } } };
    /** The universe pull = the first NON-distinct outlet.findMany. */
    const universeWhere = () =>
      mockPrisma.outlet.findMany.mock.calls.find((c: [{ distinct?: unknown }]) => !c[0].distinct)![0].where;

    it('absent / blank program → the pre-filter where clauses exactly + availablePrograms', async () => {
      mockPrisma.outlet.findMany.mockImplementation((args: { distinct?: unknown }) =>
        Promise.resolve(args.distinct ? [{ programName: 'Gold' }, { programName: 'Silver' }] : []),
      );
      for (const p of [undefined, '', '  ']) {
        jest.clearAllMocks();
        const res = await service.programHealth(user, PERIOD, p);
        expect(res.availablePrograms).toEqual(['Gold', 'Silver']);
        expect(res.notProgramScoped).toEqual([]);
        expect(res.scope.program).toBeNull();
        expect(mockPrisma.outlet.findMany.mock.calls[0][0].where).toEqual({
          clientId: 'deoleo',
          deletedAt: null,
          deactivatedAt: null,
          OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
        });
        expect(mockPrisma.pointsLedger.findMany.mock.calls[0][0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' } } });
        expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where).toEqual({ partner: { user: { clientId: 'deoleo' } }, redeemablePoints: { gt: 0 } }); // audit item 1: positive balances only
        expect(mockPrisma.redemptionOrder.findMany.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' } });
      }
    });

    it('N5/N6 a program scopes the universe, ledger, liability and redemptions through LIVE outlets (all variants)', async () => {
      mockPrisma.outlet.findMany.mockImplementation((args: { distinct?: unknown }) =>
        Promise.resolve(args.distinct ? [{ programName: 'Gold' }, { programName: 'Gold ' }, { programName: 'Silver' }] : []),
      );
      const res = await service.programHealth(user, PERIOD, ' Gold ');
      expect(res.scope.program).toBe('Gold');
      expect(res.availablePrograms).toEqual(['Gold', 'Silver']);
      expect(universeWhere().programName).toEqual({ in: ['Gold', 'Gold '] });
      for (const call of mockPrisma.pointsLedger.aggregate.mock.calls) {
        expect(call[0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' }, ...gold } });
      }
      expect(mockPrisma.pointsLedger.findMany.mock.calls[0][0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' }, ...gold } });
      expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where).toEqual({ partner: { user: { clientId: 'deoleo' }, ...gold }, redeemablePoints: { gt: 0 } });
      expect(mockPrisma.redemptionOrder.findMany.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' }, ...gold });
      expect(mockPrisma.redemptionOrder.groupBy.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' }, ...gold });
    });

    it('target rollup only counts outlets of the selected program', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'TOTAL', label: 'Total', unit: '', isPrimary: true, outletType: null, outletTypes: [], programs: [], subPrograms: [] },
      ]);
      // The DB applies the program filter; emulate it on the roster pull (incl. a whitespace variant).
      mockPrisma.outlet.findMany.mockImplementation((args: { where?: { programName?: { in: string[] } }; select?: Record<string, unknown>; distinct?: unknown }) => {
        if (args.distinct) return Promise.resolve([{ programName: 'Gold' }, { programName: ' Gold' }, { programName: 'Silver' }]);
        if (args.select && 'partner' in args.select) return Promise.resolve([]);
        const all = [
          { outletCode: 'g1', programName: 'Gold' },
          { outletCode: 'g2', programName: ' Gold' },
          { outletCode: 's1', programName: 'Silver' },
        ];
        return Promise.resolve(all.filter((o) => !args.where?.programName || args.where.programName.in.includes(o.programName)));
      });
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'g1', targetValues: { TOTAL: 100 } },
        { outletCode: 'g2', targetValues: { TOTAL: 7 } },
        { outletCode: 's1', targetValues: { TOTAL: 50 } },
      ]);
      const all = await service.programHealth(user, PERIOD);
      expect(all.targetAchievement.primary?.target).toBe(157);
      const g = await service.programHealth(user, PERIOD, 'Gold');
      expect(g.targetAchievement.primary?.target).toBe(107); // 'Gold' + ' Gold'
      const unknown = await service.programHealth(user, PERIOD, 'Nope');
      expect(unknown.targetAchievement.primary?.target).toBe(0);
    });
  });

  describe('outletType filter', () => {
    const LIVE = { deletedAt: null, deactivatedAt: null, OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }] };
    const sss = { outlets: { some: { outletType: { code: 'SSS' }, ...LIVE } } };
    const TYPE_ROWS = [{ code: 'WHOLESALER' }, { code: 'SSS' }, { code: 'SSS' }, { code: '' }];
    const universeWhere = () =>
      mockPrisma.outlet.findMany.mock.calls.find((c: [{ distinct?: unknown }]) => !c[0].distinct)![0].where;

    /** A roster the mocked DB filters by the where's program variants + outlet-type code (as Prisma would). */
    const ROSTER = [
      { id: 'a', outletCode: 'a', programName: 'Gold', type: 'SSS', approved: true },
      { id: 'b', outletCode: 'b', programName: 'Gold', type: 'WHOLESALER', approved: true },
      { id: 'c', outletCode: 'c', programName: 'Silver', type: 'SSS', approved: false },
    ];
    function wireRoster() {
      mockPrisma.outletType.findMany.mockResolvedValue(TYPE_ROWS);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'TOTAL', label: 'Total', unit: '', isPrimary: true, outletType: null, outletTypes: [], programs: [], subPrograms: [] },
      ]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'a', targetValues: { TOTAL: 100 } },
        { outletCode: 'b', targetValues: { TOTAL: 10 } },
        { outletCode: 'c', targetValues: { TOTAL: 1 } },
      ]);
      mockPrisma.outlet.findMany.mockImplementation(
        (args: { distinct?: unknown; select?: Record<string, unknown>; where?: { programName?: { in: string[] }; outletType?: { code: string } } }) => {
          if (args.distinct) return Promise.resolve([{ programName: 'Gold' }, { programName: 'Silver' }]);
          const w = args.where ?? {};
          const rows = ROSTER.filter(
            (o) => (!w.programName || w.programName.in.includes(o.programName)) && (!w.outletType || o.type === w.outletType.code),
          );
          if (args.select && 'partner' in args.select) {
            return Promise.resolve(rows.map((o) => outlet({ id: o.id, approved: o.approved, approvedAt: new Date(2026, 5, 3) })));
          }
          return Promise.resolve(rows.map((o) => ({ outletCode: o.outletCode })));
        },
      );
    }

    it('scopes every section: universe (activation/participation/targets) + ledger, liability, owed, expiring, redemptions', async () => {
      wireRoster();
      const res = await service.programHealth(user, PERIOD, undefined, 'SSS');
      expect(universeWhere().outletType).toEqual({ code: 'SSS' });
      expect('isActive' in universeWhere()).toBe(false);
      expect(res.activation.registered).toBe(2); // a + c
      expect(res.activation.kycApproved).toBe(1);
      expect(res.participation.addressable).toBe(2);
      expect(res.targetAchievement.primary?.target).toBe(101); // a + c (b is WHOLESALER)
      expect(mockPrisma.pointsLedger.findMany.mock.calls[0][0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' }, ...sss } });
      expect(mockPrisma.pointsLedger.aggregate.mock.calls.length).toBe(4); // issued, redeemed, expired, expiring
      for (const call of mockPrisma.pointsLedger.aggregate.mock.calls) {
        expect(call[0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' }, ...sss } });
      }
      expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where).toEqual({ partner: { user: { clientId: 'deoleo' }, ...sss }, redeemablePoints: { gt: 0 } });
      expect(mockPrisma.wallet.aggregate.mock.calls[1][0].where).toEqual({ partner: { user: { clientId: 'deoleo' }, ...sss }, redeemablePoints: { lt: 0 } });
      expect(mockPrisma.redemptionOrder.findMany.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' }, ...sss });
      expect(mockPrisma.redemptionOrder.groupBy.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' }, ...sss });
      expect(res.notOutletTypeScoped).toEqual([]);
      expect(res.notProgramScoped).toEqual([]);
    });

    it('All time: the lifetime redemption groupBys are type-scoped too', async () => {
      wireRoster();
      await service.programHealth(user, 'all', undefined, 'SSS');
      expect(mockPrisma.redemptionOrder.groupBy.mock.calls.length).toBe(3); // valued, unvalued, fulfilment
      for (const call of mockPrisma.redemptionOrder.groupBy.mock.calls) {
        expect(call[0].where.partner).toEqual({ user: { clientId: 'deoleo' }, ...sss });
      }
    });

    it('program + outletType = AND on the SAME outlet', async () => {
      wireRoster();
      const res = await service.programHealth(user, PERIOD, 'Gold', 'SSS');
      expect(universeWhere()).toMatchObject({ programName: { in: ['Gold'] }, outletType: { code: 'SSS' } });
      expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where.partner).toEqual({
        user: { clientId: 'deoleo' },
        outlets: { some: { programName: { in: ['Gold'] }, outletType: { code: 'SSS' }, ...LIVE } },
      });
      expect(res.activation.registered).toBe(1); // only 'a'
      expect(res.targetAchievement.primary?.target).toBe(100);
    });

    it('an unknown outlet type matches nothing → zeros, never an error', async () => {
      wireRoster();
      const res = await service.programHealth(user, PERIOD, undefined, 'NOPE');
      expect(universeWhere().outletType).toEqual({ code: 'NOPE' });
      expect(res.activation).toMatchObject({ registered: 0, kycApproved: 0, firstEarn: 0, firstRedeem: 0 });
      expect(res.participation.addressable).toBe(0);
      expect(res.targetAchievement.primary?.target).toBe(0);
      expect(res.availableOutletTypes).toEqual(['SSS', 'WHOLESALER']);
    });

    it('availableOutletTypes = distinct non-blank live-outlet type codes, sorted, unaffected by the filters', async () => {
      for (const [p, t] of [[undefined, undefined], ['Gold', 'SSS'], [undefined, 'NOPE']] as const) {
        jest.clearAllMocks();
        wireRoster();
        const res = await service.programHealth(user, PERIOD, p, t);
        expect(res.availableOutletTypes).toEqual(['SSS', 'WHOLESALER']);
        expect(mockPrisma.outletType.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.outletType.findMany.mock.calls[0][0]).toEqual({
          where: { outlets: { some: { clientId: 'deoleo', ...LIVE } } },
          select: { code: true },
        });
      }
    });

    it('absent / blank outletType → the pre-filter where clauses exactly and the same response', async () => {
      const responses: unknown[] = [];
      for (const t of [undefined, '', '  ']) {
        jest.clearAllMocks();
        wireRoster();
        const res = await service.programHealth(user, PERIOD, undefined, t);
        responses.push({ ...res, scope: { ...res.scope, generatedAt: 'X' } });
        expect(mockPrisma.outlet.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', ...LIVE });
        expect(mockPrisma.pointsLedger.findMany.mock.calls[0][0].where.wallet).toEqual({ partner: { user: { clientId: 'deoleo' } } });
        expect(mockPrisma.wallet.aggregate.mock.calls[0][0].where).toEqual({ partner: { user: { clientId: 'deoleo' } }, redeemablePoints: { gt: 0 } });
        expect(mockPrisma.redemptionOrder.findMany.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' } });
        expect(mockPrisma.redemptionOrder.groupBy.mock.calls[0][0].where.partner).toEqual({ user: { clientId: 'deoleo' } });
      }
      expect(responses[1]).toEqual(responses[0]);
      expect(responses[2]).toEqual(responses[0]);
      const r0 = responses[0] as { activation: { registered: number }; targetAchievement: { primary: { target: number } } };
      expect(r0.activation.registered).toBe(3);
      expect(r0.targetAchievement.primary.target).toBe(111);
      // The only additions to the payload are the two new keys (after notProgramScoped).
      expect(Object.keys(responses[0] as object)).toEqual([
        'scope', 'monthFilter', 'availablePrograms', 'notProgramScoped', 'availableOutletTypes', 'notOutletTypeScoped',
        'activation', 'participation', 'pointsEconomy', 'targetAchievement', 'redemptions',
      ]);
    });

    it('a repeated or over-long outletType → 400 before any query runs', async () => {
      await expect(service.programHealth(user, PERIOD, undefined, ['SSS', 'WHOLESALER'])).rejects.toThrow(/outletType/);
      await expect(service.programHealth(user, PERIOD, undefined, 'x'.repeat(201))).rejects.toThrow(/outletType/);
      expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    });
  });
});
