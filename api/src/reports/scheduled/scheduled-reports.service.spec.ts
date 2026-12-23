import { Prisma } from '@prisma/client';
import { ScheduledReportsService, TIME_BUDGET_SKIP } from './scheduled-reports.service';
import { loadHolidaySet } from '../../common/holiday-calendar';
import { loadBillingProgress } from '../../admin-core/dashboards/billing-progress';
import { digestWindow } from './daily-ops-digest-report';
import { HUBBLE_NO_ORDER_REFUND_REASON } from '../../rewards/rewards.service';
import { blockedWalletsWhere, unsequencedWithHistoryWhere } from '../../wallet/wallet.service';

jest.mock('../../common/holiday-calendar', () => ({ loadHolidaySet: jest.fn().mockResolvedValue(new Set<string>()) }));
// The dashboard loader has its own spec; here only its wiring is checked (the real summarize maps it).
jest.mock('../../admin-core/dashboards/billing-progress', () => ({
  ...jest.requireActual('../../admin-core/dashboards/billing-progress'),
  loadBillingProgress: jest.fn(),
}));

/** A minimal BillingProgressData: 3 outlets with a target (2 not started), 1 without, 1 not covered. */
function billingData() {
  const row = (code: string, target: number, achieved: number, bucket: string | null) => ({
    outletCode: code, outletName: code, program: null, outletType: null, soName: null, asmName: null,
    target, achieved, pct: null, note: null, rawPct: 0, bucket, behindPace: false,
  });
  return {
    month: '2026-11', kpi: { code: 'TOTAL', label: 'Total Sales', unit: '' }, asOf: '2026-11-12',
    monthStatus: 'CURRENT', daysInMonth: 30, daysElapsed: 12, pacePct: 40, paceAsOf: '2026-11-12', fullMonth: false,
    inScope: [row('A', 100, 0, 'NOT_STARTED'), row('B', 100, 0, 'NOT_STARTED'), row('C', 100, 50, 'P40_60')],
    noTarget: [row('D', 0, 0, null)],
    notCovered: [row('E', 0, 0, null)],
    targetsOutsideRoster: 1,
    kycScope: 'APPROVED', kycNotApproved: 4, kycExcluded: { inScope: [], noTarget: [], notCovered: [] },
    managerName: null, availablePrograms: [], availableOutletTypes: [], availableManagers: [],
  };
}

const IST = 330 * 60 * 1000;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 13, 9, 30) - IST; // Fri 13 Nov 2026, 09:30 IST — fixed report clock (the spec's own fixture)
const WIN = digestWindow(NOW);
const zeroAgg = { _count: { _all: 0 }, _sum: { totalPoints: null, totalPayoutPaise: null, totalOutlets: null, amountPaise: null } };
const RUN_KEY = 'dailyDigestRunState';

/**
 * An in-memory `program_settings` table with the semantics the runner relies on: findUnique by the compound
 * key, updateMany as a compare-and-set on (id, updatedAt) that bumps updatedAt, create that P2002s on a
 * duplicate key. Values are deep-copied in and out (no shared references).
 */
function makeSettingsStore() {
  let tick = 1_000;
  const rows = new Map<string, { id: string; clientId: string; settingKey: string; settingValue: unknown; updatedAt: Date }>();
  const key = (c: string, k: string) => `${c}|${k}`;
  const copy = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const put = (clientId: string, settingKey: string, settingValue: unknown) => {
    const existing = rows.get(key(clientId, settingKey));
    rows.set(key(clientId, settingKey), {
      id: existing?.id ?? `ps-${settingKey}`,
      clientId,
      settingKey,
      settingValue: copy(settingValue),
      updatedAt: new Date(++tick),
    });
  };
  return {
    rows,
    put,
    /** The stored run state (a copy). */
    state: () => copy(rows.get(key('gifsy', RUN_KEY))?.settingValue) as Record<string, any> | undefined, // eslint-disable-line @typescript-eslint/no-explicit-any
    findFirst: jest.fn(async ({ where }: { where: { clientId: string; settingKey: string } }) => {
      const r = rows.get(key(where.clientId, where.settingKey));
      return r ? { settingValue: copy(r.settingValue) } : null;
    }),
    findUnique: jest.fn(async ({ where }: { where: { clientId_settingKey: { clientId: string; settingKey: string } } }) => {
      const r = rows.get(key(where.clientId_settingKey.clientId, where.clientId_settingKey.settingKey));
      return r ? { id: r.id, updatedAt: new Date(r.updatedAt), settingValue: copy(r.settingValue) } : null;
    }),
    findMany: jest.fn().mockImplementation(({ where }: { where: { settingKey: unknown } }) =>
      Promise.resolve(where.settingKey === 'visibilityEnabled' ? [{ clientId: 'bajaj', settingValue: true }] : []),
    ),
    updateMany: jest.fn(async ({ where, data }: { where: { id: string; updatedAt: Date }; data: { settingValue: unknown } }) => {
      for (const r of rows.values()) {
        if (r.id === where.id && r.updatedAt.getTime() === new Date(where.updatedAt).getTime()) {
          r.settingValue = copy(data.settingValue);
          r.updatedAt = new Date(++tick);
          return { count: 1 };
        }
      }
      return { count: 0 };
    }),
    create: jest.fn(async ({ data }: { data: { clientId: string; settingKey: string; settingValue: unknown } }) => {
      if (rows.has(key(data.clientId, data.settingKey))) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
      }
      put(data.clientId, data.settingKey, data.settingValue);
      return {};
    }),
  };
}

/** A Prisma double where every query a quiet tenant needs resolves to "nothing". */
function makePrisma() {
  return {
    client: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'bajaj', internalName: 'bajaj', status: 'ACTIVE', branding: { displayName: 'Bajaj' }, features: { hubbleVoucherEnabled: true, salesImport: true } },
        { id: 'deoleo', internalName: 'Deoleo', status: 'ACTIVE', branding: {}, features: {} },
      ]),
    },
    programSetting: makeSettingsStore(),
    outlet: { findMany: jest.fn().mockResolvedValue([]) },
    // findMany = the field-stage KYCs for the live-hierarchy "no active manager" count (none by default).
    kycSubmission: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    kycStatusHistory: { count: jest.fn().mockResolvedValue(0) },
    pointsLedger: { groupBy: jest.fn().mockResolvedValue([]) },
    // upload deductions (L3): Σ deducted / given back in the window — none by default (section unchanged)
    walletTransaction: { aggregate: jest.fn().mockResolvedValue({ _sum: { points: null } }) },
    wallet: {
      aggregate: jest.fn().mockResolvedValue({ _count: { _all: 0 }, _sum: { redeemablePoints: null } }),
      // reversal readiness (engine retired 2026-11-21): un-sequenced-with-history + BLOCKED counts
      count: jest.fn().mockResolvedValue(0),
    },
    redemptionOrder: { count: jest.fn().mockResolvedValue(0) },
    redemptionStatusHistory: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    creditBatch: { aggregate: jest.fn().mockResolvedValue(zeroAgg) },
    creditPayoutEntry: { aggregate: jest.fn().mockResolvedValue(zeroAgg), count: jest.fn().mockResolvedValue(0) },
    payoutTransaction: {
      aggregate: jest.fn().mockResolvedValue(zeroAgg),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    messageDeliveryReceipt: { groupBy: jest.fn().mockResolvedValue([]) },
    otpCode: { count: jest.fn().mockResolvedValue(0) },
    // Notification outbox backlog check (incident 2026-12-23): nothing stuck by default.
    notificationOutbox: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    whatsappBroadcastRecipient: { count: jest.fn().mockResolvedValue(0) },
    visibilityCapture: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
    visibilityCaptureSubmission: { count: jest.fn().mockResolvedValue(0) },
    // Location line: recorded "outside the fence" refusals (LOCATION_FENCE_BLOCK audit rows).
    // + "Invoices without GST" (INVOICE_GST_FLAGS audit rows) — none by default → no section.
    auditLog: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    salesImport: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    salesMonthStatus: { findMany: jest.fn().mockResolvedValue([]) },
    salesKpiDefinition: { count: jest.fn().mockResolvedValue(0) },
    outletTarget: { groupBy: jest.fn().mockResolvedValue([]) },
    voucherDispersalRow: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
    voucherDispersalCampaign: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    voucherDispersalOrderAlert: { count: jest.fn().mockResolvedValue(0), groupBy: jest.fn().mockResolvedValue([]) },
    // Digest TDS pre-check: does the tenant have ANY 194R ledger row this FY? Default: none.
    tdsDeductionEntry: { findFirst: jest.fn().mockResolvedValue(null) },
    // Held opening balances: no rows on any tenant → no section.
    heldOpeningBalance: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

const emailed = (endMs: number, status: 'sent' | 'degraded' = 'sent', startMs = endMs - DAY, failedSections?: string[]) => ({
  windowStartMs: startMs,
  windowEndMs: endMs,
  sentAt: new Date(endMs).toISOString(),
  recipients: 1,
  status,
  ...(failedSections ? { failedSections } : {}),
});

/** 194R report used by the digest's TDS section (owner 2026-11-18: over-withholding is flagged). */
// Visibility digest lines (PHOTO_APPROVAL tenants) read the tenant's visibilityConfig for the in-scope rule.
const tenantSettingsMock = {
  getEffectiveSettings: jest.fn().mockResolvedValue({
    visibilityConfig: { outletScope: ['SSS'], frequencyPerMonth: 1, programs: [], subPrograms: [], geoFence: { enabled: true, radiusMeters: 200 } },
  }),
};
/** Fund reconciliation: no client has a fund set-up in these fixtures (null = no line); no low-balance e-mails. */
const fundMock = {
  digestAndAlert: jest.fn(async (..._a: unknown[]) => ({ figures: null }) as { figures: unknown; alert?: unknown }),
  runLowBalanceAlerts: jest.fn(async (..._a: unknown[]) => ({ results: new Map() }) as { results: Map<string, unknown>; error?: string }),
};
const tdsMock = {
  report194R: jest.fn().mockResolvedValue({ rows: [], summary: { totalExcessDeductedPaise: 0n, excessRetailerCount: 0 } }),
};

// The Gifsy-wide sign-in security line flags a missing INTERNAL_PROXY_SECRET; these digest tests run with it set
// (the missing-secret line itself is covered in auth-events-digest.spec.ts).
process.env.INTERNAL_PROXY_SECRET = process.env.INTERNAL_PROXY_SECRET || 'test-internal-secret-0123456789';

describe('ScheduledReportsService — Daily Operations Digest', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let store: ReturnType<typeof makeSettingsStore>;
  let sendEmail: jest.Mock;
  let svc: ScheduledReportsService;
  const setRecipients = (value: unknown) => store.put('gifsy', 'reportRecipients', value);
  const setState = (value: unknown) => store.put('gifsy', RUN_KEY, value);

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REPORTS_RECIPIENT_DOMAINS;
    (loadHolidaySet as jest.Mock).mockResolvedValue(new Set<string>());
    (loadBillingProgress as jest.Mock).mockResolvedValue(billingData());
    prisma = makePrisma();
    store = prisma.programSetting;
    sendEmail = jest.fn().mockResolvedValue(undefined);
    svc = new ScheduledReportsService(prisma as never, { sendEmail } as never, tdsMock as never, tenantSettingsMock as never, fundMock as never);
  });

  describe('Location line (LOCATION-GATE.md)', () => {
    it('DEFAULT ON (2026-11-21): a tenant with NO requireLocation key shows the Location line', async () => {
      prisma.client.findMany.mockResolvedValue([
        { id: 'acme', internalName: 'acme', status: 'ACTIVE', branding: { displayName: 'Acme' }, features: {} },
      ]);
      setRecipients({ dailyDigest: ['ops@gifsy.in'] });
      await svc.runDailyReports(NOW);
      const html: string = sendEmail.mock.calls[0][0].html;
      expect(html.slice(html.indexOf('data-tenant="acme"'))).toContain('data-section="Location"');
      const locCalls = prisma.auditLog.count.mock.calls.filter(([a]: any) => a.where.entityType === 'LOCATION_FENCE_BLOCK');
      expect(locCalls).toHaveLength(1);
      expect(locCalls[0][0].where.metadata).toEqual({ path: ['clientId'], equals: 'acme' });
    });

    it('loads per tenant, scoped to the tenant: shown for the requireLocation tenant, hidden for an emergency-off (explicit false) Deoleo', async () => {
      prisma.client.findMany.mockResolvedValue([
        { id: 'bajaj', internalName: 'bajaj', status: 'ACTIVE', branding: { displayName: 'Bajaj' }, features: { requireLocation: true } },
        { id: 'deoleo', internalName: 'Deoleo', status: 'ACTIVE', branding: {}, features: { requireLocation: false } },
      ]);
      prisma.auditLog.count.mockImplementation(async ({ where }: any) => (where.metadata.equals === 'bajaj' ? 2 : 0));
      setRecipients({ dailyDigest: ['ops@gifsy.in'] });
      await svc.runDailyReports(NOW);
      const html: string = sendEmail.mock.calls[0][0].html;
      const bajaj = html.slice(html.indexOf('data-tenant="bajaj"'), html.indexOf('data-tenant="deoleo"'));
      const deoleo = html.slice(html.indexOf('data-tenant="deoleo"'));
      expect(bajaj).toContain('data-section="Location"');
      expect(bajaj).toContain('blocked outside the 200 m fence <strong style="color:#b45309;">2</strong>');
      // Emergency-off Deoleo with NO activity in the window → no Location section (loaded, but nothing to show).
      expect(deoleo).not.toContain('data-section="Location"');
      // Audit 2026-11-21 #4: loaded for EVERY tenant (an emergency off never hides history), each scoped to its own
      // tenant. (Other auditLog counts — the Gifsy-wide sign-in security line — are not tenant-scoped; excluded.)
      const locCalls = prisma.auditLog.count.mock.calls.filter(
        ([a]: any) => a.where.entityType !== 'SECURITY_EVENT' && a.where.entityType !== 'AUTH_EVENT',
      );
      expect(locCalls).toHaveLength(2);
      expect(locCalls.map(([a]: any) => a.where.metadata.equals).sort()).toEqual(['bajaj', 'deoleo']);
      for (const [arg] of locCalls) expect(arg.where.entityType).toBe('LOCATION_FENCE_BLOCK');
      // Audit #7: visibility captures counted from sales reps only (same as the KYC counts).
      // The Location section's 3 capture counts per tenant (captures / no GPS / poor accuracy) — the Visibility
      // section's own counts are separate and unchanged.
      const locVis = prisma.visibilityCaptureSubmission.count.mock.calls.filter(([a]: any) => a.where?.submittedBy);
      expect(locVis).toHaveLength(6);
      for (const [arg] of locVis) expect((arg as any).where.submittedBy).toEqual({ is: { clientId: (arg as any).where.clientId } });
      const locKyc = prisma.kycSubmission.count.mock.calls.filter(([a]: any) => a.where?.user?.role);
      expect(locKyc).toHaveLength(6); // 3 KYC counts × 2 tenants, each pinned to its own tenant
      expect([...new Set(locKyc.map(([a]: any) => a.where.user.clientId))].sort()).toEqual(['bajaj', 'deoleo']);
      for (const [arg] of locKyc) {
        expect((arg as any).where.user.role.in).toEqual(expect.arrayContaining(['SALES_ISR', 'SALES_SO']));
      }
    });
  });

  describe('Points: redemption refunds aggregate (owner 2026-12-09, audit minor)', () => {
    it('Σ CREDIT_REVERSAL / REDEMPTION_ORDER in the window, per tenant → "refunded" line; deduction undo never counted', async () => {
      prisma.walletTransaction.aggregate.mockImplementation(async ({ where }: any) => {
        const tenant = where.wallet.partner.clientId;
        if (where.referenceType === 'REDEMPTION_ORDER') return { _sum: { points: tenant === 'bajaj' ? 48201 : null } };
        // the upload-deduction undo is ALSO a CREDIT_REVERSAL — a different line, never the refund figure
        if (where.metadata?.equals === 'UPLOAD_DEDUCTION_UNDO') return { _sum: { points: tenant === 'bajaj' ? 777 : null } };
        return { _sum: { points: null } };
      });
      setRecipients({ dailyDigest: ['ops@gifsy.in'] });
      await svc.runDailyReports(NOW);
      const html: string = sendEmail.mock.calls[0][0].html;
      const bajaj = html.slice(html.indexOf('data-tenant="bajaj"'), html.indexOf('data-tenant="deoleo"'));
      const deoleo = html.slice(html.indexOf('data-tenant="deoleo"'));
      expect(bajaj).toContain('refunded (failed / cancelled / returned redemptions)');
      expect(bajaj).toContain('48,201');
      expect(bajaj).toContain('777'); // the give-back keeps its own line
      expect(deoleo).not.toContain('refunded (failed / cancelled / returned redemptions)');
      // The query: the refund marker, windowed, tenant-scoped; NOT filtered on referenceId (a null-reference refund
      // still counts — never silently dropped).
      const calls = prisma.walletTransaction.aggregate.mock.calls.filter(([a]: any) => a.where.referenceType === 'REDEMPTION_ORDER');
      expect(calls).toHaveLength(2);
      expect([...new Set(calls.map(([a]: any) => a.where.wallet.partner.clientId))].sort()).toEqual(['bajaj', 'deoleo']);
      for (const [a] of calls as any[]) {
        expect(a.where.transactionType).toBe('CREDIT_REVERSAL');
        expect(a.where.createdAt).toEqual({ gte: expect.any(Date), lt: expect.any(Date) });
        expect(a.where.referenceId).toBeUndefined();
        expect(a._sum).toEqual({ points: true });
      }
    });
  });

  describe('recipients', () => {
    it('legacy fallback: no dailyDigest key → ONE email to the union of creditsPayouts + kycActionables', async () => {
      setRecipients({ creditsPayouts: ['Finance@gifsy.in', 'ops@gifsy.in'], kycActionables: ['ops@gifsy.in', 'kyc@gifsy.in'] });
      const out = await svc.runDailyReports(NOW);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendEmail.mock.calls[0][0].to).toEqual(['finance@gifsy.in', 'ops@gifsy.in', 'kyc@gifsy.in']);
      expect(sendEmail.mock.calls[0][0].subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — all quiet');
      expect(out.reports[0]).toMatchObject({ key: 'dailyDigest', status: 'sent', recipients: 3, tenants: 2, tenantsNeedingAttention: 0 });
    });

    it('a saved dailyDigest list wins over the legacy lists', async () => {
      setRecipients({ dailyDigest: ['digest@gifsy.in'], creditsPayouts: ['old@gifsy.in'] });
      await svc.runDailyReports(NOW);
      expect(sendEmail.mock.calls[0][0].to).toEqual(['digest@gifsy.in']);
    });

    it('non-internal addresses are DROPPED at send time and named in the footer + the outcome', async () => {
      setRecipients({ creditsPayouts: ['ops@gifsy.in', 'cfo@acme.com'] });
      const out = await svc.runDailyReports(NOW);
      expect(sendEmail.mock.calls[0][0].to).toEqual(['ops@gifsy.in']);
      expect(sendEmail.mock.calls[0][0].html).toContain('Not sent to cfo@acme.com');
      expect(out.reports[0].droppedRecipients).toEqual(['cfo@acme.com']);
    });

    it('only non-internal addresses → no-recipients (nothing sent, dropped list reported)', async () => {
      setRecipients({ dailyDigest: ['cfo@acme.com'] });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0]).toMatchObject({ status: 'no-recipients', droppedRecipients: ['cfo@acme.com'] });
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('no recipients → nothing sent, no data queried, ONLY lastAttempt is recorded', async () => {
      setRecipients({ dailyDigest: [] });
      const ls = emailed(NOW - 2 * DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('no-recipients');
      expect(sendEmail).not.toHaveBeenCalled();
      expect(prisma.client.findMany).not.toHaveBeenCalled();
      expect(store.state()).toMatchObject({ lastSuccess: ls, lastAttempt: { status: 'no-recipients' } });
    });

    it('a recipient READ failure is an error — never mistaken for "no recipients"', async () => {
      store.findFirst.mockRejectedValueOnce(new Error('conn reset'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('error');
      expect(out.reports[0].error).toContain('conn reset');
      expect(sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('run state: window since the last COMPLETE send, same-day guard, lease', () => {
    beforeEach(() => setRecipients({ dailyDigest: ['ops@gifsy.in'] }));

    it('first run (no state): the fixed rule window; records lastSuccess = lastAttempted, lease released', async () => {
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].window).toEqual(WIN);
      const st = store.state()!;
      expect(st.running).toBeNull();
      expect(st.lastSuccess).toMatchObject({ windowStartMs: WIN.startMs, windowEndMs: NOW, status: 'sent', recipients: 1 });
      expect(st.lastAttempted).toEqual(st.lastSuccess);
      expect(st.failStreaks).toEqual({});
    });

    it('next window starts at the last complete window end (here 30 h back)', async () => {
      const lastEnd = NOW - 30 * HOUR;
      const ls = emailed(lastEnd);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('sent');
      expect(out.reports[0].window!.startMs).toBe(lastEnd);
      expect(prisma.redemptionOrder.count.mock.calls[0][0].where.createdAt).toEqual({ gte: new Date(lastEnd), lt: new Date(NOW) });
    });

    it('an email already went out today → skipped, nothing queried or sent', async () => {
      const ls = emailed(NOW - 2 * HOUR);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0]).toMatchObject({ status: 'skipped', skipped: 'already-sent', lastSentAt: ls.sentAt });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(prisma.client.findMany).not.toHaveBeenCalled();
    });

    it('force=true re-runs today, re-covering today\'s window up to now', async () => {
      const ls = emailed(NOW - 2 * HOUR);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const out = await svc.runDailyReports(NOW, { force: true });
      expect(out.reports[0].status).toBe('sent');
      expect(out.reports[0].window!.startMs).toBe(ls.windowStartMs);
      expect(sendEmail.mock.calls[0][0].html).toContain('manual re-run');
      expect(store.state()!.lastSuccess).toMatchObject({ forced: true, windowEndMs: NOW });
    });

    it('window capped at 7 days; a span never emailed is named "NOT in any digest"', async () => {
      const ls = emailed(NOW - 10 * DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].window!.startMs).toBe(NOW - 7 * DAY);
      expect(out.reports[0].status).toBe('sent'); // complete for what it covers
      expect(sendEmail.mock.calls[0][0].subject).toContain('INCOMPLETE');
      expect(sendEmail.mock.calls[0][0].html).toContain('is NOT in any digest');
    });

    it('another run holds a live lease → in-progress, nothing sent, the lease untouched', async () => {
      const running = { startedAt: new Date(NOW - 60_000).toISOString(), token: 'other' };
      setState({ running });
      svc.clock = () => NOW;
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('in-progress');
      expect(sendEmail).not.toHaveBeenCalled();
      expect(store.state()!.running).toEqual(running);
    });

    it('D3: a lease older than the 6-min TTL is taken over; force breaks one older than the 240 s budget', async () => {
      svc.clock = () => NOW;
      setState({ running: { startedAt: new Date(NOW - 7 * 60_000).toISOString(), token: 'dead' } });
      expect((await svc.runDailyReports(NOW)).reports[0].status).toBe('sent');

      prisma = makePrisma();
      store = prisma.programSetting;
      setRecipients({ dailyDigest: ['ops@gifsy.in'] });
      svc = new ScheduledReportsService(prisma as never, { sendEmail } as never, tdsMock as never, tenantSettingsMock as never, fundMock as never);
      svc.clock = () => NOW;
      setState({ running: { startedAt: new Date(NOW - 5 * 60_000).toISOString(), token: 'slow' } });
      expect((await svc.runDailyReports(NOW)).reports[0].status).toBe('in-progress');
      expect((await svc.runDailyReports(NOW, { force: true })).reports[0].status).toBe('sent');
    });

    it('a send failure → error; lastSuccess untouched, lease cleared, attempt recorded', async () => {
      const ls = emailed(NOW - DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      sendEmail.mockRejectedValue(new Error('smtp down'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0]).toMatchObject({ key: 'dailyDigest', status: 'error', error: 'smtp down' });
      const st = store.state()!;
      expect(st.lastSuccess).toEqual(ls);
      expect(st.lastAttempted).toEqual(ls);
      expect(st.running).toBeNull();
      expect(st.lastAttempt).toMatchObject({ status: 'error', error: 'smtp down' });
    });

    it('run-state READ failure: still sends on the fixed window, DEGRADED, and never writes the state back', async () => {
      store.findUnique.mockRejectedValueOnce(new Error('timeout'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('degraded');
      expect(out.reports[0].window).toEqual(WIN);
      expect(sendEmail.mock.calls[0][0].html).toContain('Couldn&#39;t read the digest run history (timeout)');
      expect(store.updateMany).not.toHaveBeenCalled();
      expect(store.create).not.toHaveBeenCalled();
    });

    it('the email went out but the state write failed → reported as error (loud)', async () => {
      store.updateMany.mockRejectedValue(new Error('write denied'));
      const out = await svc.runDailyReports(NOW);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(out.reports[0].status).toBe('error');
      expect(out.reports[0].error).toContain('WAS sent');
    });

    it('D3 stale snapshot: the outcome is written on the FRESH state (CAS), never on the run-start snapshot', async () => {
      const start = emailed(NOW - 2 * DAY);
      setState({ lastSuccess: start, lastAttempted: start });
      const newer = emailed(NOW - DAY);
      // A degraded run never touches lastSuccess — so whatever is there at the end must be the fresh value.
      prisma.pointsLedger.groupBy.mockRejectedValue(new Error('db timeout'));
      sendEmail.mockImplementation(async () => {
        const cur = store.state()!;
        setState({ ...cur, lastSuccess: newer }); // someone wrote after our lease was taken (bumps updatedAt)
      });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('degraded');
      const st = store.state()!;
      expect(st.lastSuccess).toEqual(newer); // not reverted to the snapshot's value
      expect(st.lastAttempted).toMatchObject({ status: 'degraded', windowEndMs: NOW });
      expect(st.running).toBeNull();
      // Every state write was a compare-and-set on (id, updatedAt).
      for (const [args] of store.updateMany.mock.calls) expect(Object.keys(args.where).sort()).toEqual(['id', 'updatedAt']);
    });

    it('D3 expired lease: a runner whose lease was taken over writes NOTHING and never clears the newer lease', async () => {
      const ls = emailed(NOW - DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      const newer = { startedAt: new Date(NOW).toISOString(), token: 'newer-run' };
      sendEmail.mockImplementation(async () => {
        const cur = store.state()!;
        setState({ ...cur, running: newer }); // our lease expired; another run claimed it
      });
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('error');
      expect(out.reports[0].error).toContain('no longer holds the run lease');
      const st = store.state()!;
      expect(st.running).toEqual(newer);
      expect(st.lastSuccess).toEqual(ls);
    });
  });

  describe('D2: any failed section → DEGRADED; the window is repeated; persistent failure escalates', () => {
    beforeEach(() => setRecipients({ dailyDigest: ['ops@gifsy.in'] }));
    const failPoints = () =>
      prisma.pointsLedger.groupBy.mockImplementation((args: { where: { wallet: { partner: { clientId: string } } } }) =>
        args.where.wallet.partner.clientId === 'bajaj' ? Promise.reject(new Error('db timeout')) : Promise.resolve([]),
      );

    it('a tenant section failure: email sent, run degraded, lastSuccess NOT advanced, lastAttempted recorded', async () => {
      const ls = emailed(NOW - DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      failPoints();
      const out = await svc.runDailyReports(NOW);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(out.reports[0]).toMatchObject({ status: 'degraded', failedSections: ['Bajaj: Points'] });
      expect(sendEmail.mock.calls[0][0].subject).toContain('INCOMPLETE — ');
      const st = store.state()!;
      expect(st.lastSuccess).toEqual(ls);
      expect(st.lastAttempted).toMatchObject({ status: 'degraded', windowEndMs: NOW, failedSections: ['Bajaj: Points'] });
      expect(st.failStreaks).toEqual({ 'bajaj/points': 1 });
    });

    it('D2b: after a degraded send the same IST day is NOT re-sent without force', async () => {
      failPoints();
      await svc.runDailyReports(NOW);
      sendEmail.mockClear();
      const again = await svc.runDailyReports(NOW + 2 * HOUR);
      expect(again.reports[0].status).toBe('skipped');
      expect(sendEmail).not.toHaveBeenCalled();
      const forced = await svc.runDailyReports(NOW + 2 * HOUR, { force: true });
      expect(forced.reports[0].status).toBe('degraded');
    });

    it('D2a: the next day re-covers from the last complete send and says so at the top', async () => {
      const ls = emailed(NOW - DAY);
      setState({ lastSuccess: ls, lastAttempted: ls });
      failPoints();
      await svc.runDailyReports(NOW);
      prisma.pointsLedger.groupBy.mockResolvedValue([]);
      sendEmail.mockClear();
      const next = await svc.runDailyReports(NOW + DAY);
      expect(next.reports[0].status).toBe('sent');
      expect(next.reports[0].window!.startMs).toBe(ls.windowEndMs);
      const html = sendEmail.mock.calls[0][0].html as string;
      expect(html).toContain('data-repeat-notice="1"');
      expect(html).toContain('because the 13 Nov 2026 digest was incomplete (Bajaj: Points). Don&#39;t add these figures to that day&#39;s.');
      expect(store.state()!.lastSuccess).toMatchObject({ windowStartMs: ls.windowEndMs, windowEndMs: NOW + DAY });
    });

    it('D2c: the same section failing 3 runs in a row → "INCOMPLETE 3 days" in the subject', async () => {
      failPoints();
      await svc.runDailyReports(NOW);
      await svc.runDailyReports(NOW + DAY);
      const third = await svc.runDailyReports(NOW + 3 * DAY); // Mon (Sun skipped by the schedule)
      expect(third.reports[0].status).toBe('degraded');
      expect(sendEmail.mock.calls[2][0].subject).toContain('INCOMPLETE 3 days — ');
      expect(sendEmail.mock.calls[1][0].subject).not.toContain('days');
      expect(store.state()!.failStreaks).toEqual({ 'bajaj/points': 3 });
    });

    it('Gifsy-wide voucher dispersal / OTP section failures degrade the run too', async () => {
      prisma.voucherDispersalRow.count.mockRejectedValue(new Error('relation does not exist'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0]).toMatchObject({ status: 'degraded', failedSections: ['Voucher dispersal'] });
      expect(sendEmail.mock.calls[0][0].html).toContain('Couldn&#39;t load the Voucher dispersal section');
    });

    it('D3 time budget: sections not STARTED by 240 s are "not loaded (time budget)", the run sends and is degraded', async () => {
      let t = 0;
      svc.clock = () => t;
      // The first Bajaj section that touches pointsLedger burns 250 s of wall time.
      prisma.pointsLedger.groupBy.mockImplementation(async () => {
        t += 250_000;
        return [];
      });
      const input = await svc.collect(NOW, '13 Nov 2026', WIN, 240_000);
      const bajaj = input.tenants.find((x) => x.clientId === 'bajaj')!;
      expect(bajaj.points.ok).toBe(true); // started in time, finished late
      expect(bajaj.redemptions).toEqual({ ok: false, error: TIME_BUDGET_SKIP });
      expect(input.voucherDispersal).toEqual({ ok: false, error: TIME_BUDGET_SKIP });

      t = 0;
      const out = await svc.runDailyReports(NOW);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(out.reports[0].status).toBe('degraded');
      expect(out.reports[0].failedSections).toEqual(expect.arrayContaining(['Bajaj: Redemptions', 'Voucher dispersal']));
      expect(store.state()!.lastSuccess).toBeUndefined();
    });
  });

  describe('shared loaders (H2): a failure still sends, loudly, and degrades the run', () => {
    beforeEach(() => setRecipients({ dailyDigest: ['ops@gifsy.in'] }));

    it('tenant list failure → email with the "incomplete" notice and Gifsy-wide figures; degraded; window not advanced', async () => {
      prisma.client.findMany.mockRejectedValue(new Error('pool exhausted'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0]).toMatchObject({ status: 'degraded', failedSections: ['tenant list'] });
      const mail = sendEmail.mock.calls[0][0];
      expect(mail.subject).toContain('INCOMPLETE');
      expect(mail.html).toContain('Couldn&#39;t load the tenant list (pool exhausted)');
      const st = store.state()!;
      expect(st.lastSuccess).toBeUndefined();
      expect(st.lastAttempt).toMatchObject({ status: 'degraded' });
    });

    it('holiday calendar failure → weekends-only SLA + notice; degraded', async () => {
      (loadHolidaySet as jest.Mock).mockRejectedValue(new Error('bad json'));
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('degraded');
      expect(sendEmail.mock.calls[0][0].html).toContain('national holiday calendar (bad json)');
    });

    it('SLA targets failure → defaults + notice; degraded', async () => {
      store.findMany.mockImplementation(({ where }: { where: { settingKey: unknown } }) =>
        where.settingKey === 'visibilityEnabled' ? Promise.resolve([]) : Promise.reject(new Error('nope')),
      );
      const out = await svc.runDailyReports(NOW);
      expect(out.reports[0].status).toBe('degraded');
      expect(sendEmail.mock.calls[0][0].html).toContain('per-tenant KYC SLA targets (nope)');
    });
  });

  it('re-audit B2: the client low-balance step runs BEFORE and independent of the digest — even when the digest has no recipients', async () => {
    setRecipients({ dailyDigest: [] });
    fundMock.runLowBalanceAlerts.mockClear();
    const out = await svc.runDailyReports(NOW);
    expect(out.reports[0].status).toBe('no-recipients');
    expect(fundMock.runLowBalanceAlerts).toHaveBeenCalledTimes(1);
  });

  it('re-audit B2: the digest reuses the step\'s figures + outcome (no second send); others are computed without sending; a step error is a notice', async () => {
    const figures = { balancePaise: 100n, committedPaise: 0n, thresholdPaise: 1_000n, isLow: true, hasOpening: true, missingRates: 0, recipients: 1, lastAlertSentOn: null, lastAlertError: null };
    fundMock.digestAndAlert.mockClear();
    const input = await svc.collect(NOW, '13 Nov 2026', WIN, Infinity, {
      results: new Map([['bajaj', { figures, alert: { clientId: 'bajaj', status: 'sent', recipients: 1 } }]]) as never,
    });
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    expect(bajaj.fund).toMatchObject({ ok: true, data: { isLow: true, alert: { status: 'sent', recipients: 1 } } });
    // Only the OTHER tenants were computed here — and never with sending on.
    expect(fundMock.digestAndAlert.mock.calls.every((c) => (c[2] as { send?: boolean })?.send === false)).toBe(true);
    expect(fundMock.digestAndAlert.mock.calls.some((c) => c[0] === 'bajaj')).toBe(false);
    const failed = await svc.collect(NOW, '13 Nov 2026', WIN, Infinity, { results: new Map(), error: 'conn reset' });
    expect(failed.runNotices!.join(' ')).toContain('The client low-balance e-mail step could not run (conn reset)');
  });

  it('section failure is isolated: that tenant shows "couldn\'t load", everything else renders and sends (degraded)', async () => {
    setRecipients({ dailyDigest: ['ops@gifsy.in'] });
    // pointsLedger blows up for Deoleo only.
    prisma.pointsLedger.groupBy.mockImplementation((args: { where: { wallet: { partner: { clientId: string } } } }) =>
      args.where.wallet.partner.clientId === 'deoleo' ? Promise.reject(new Error('db timeout')) : Promise.resolve([]),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const deoleo = input.tenants.find((t) => t.clientId === 'deoleo')!;
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    expect(deoleo.points).toEqual({ ok: false, error: 'db timeout' });
    expect(deoleo.kyc.ok).toBe(true);
    expect(bajaj.points.ok).toBe(true);

    const out = await svc.runDailyReports(NOW);
    expect(out.reports[0].status).toBe('degraded');
    expect(out.reports[0].tenantsNeedingAttention).toBe(1);
    expect(sendEmail.mock.calls[0][0].html).toContain("Couldn't load this section (db timeout).");
  });

  it('loads every non-gifsy tenant incl. ONBOARDING/INACTIVE; vouchers for all; gates visibility / sales import', async () => {
    prisma.client.findMany.mockResolvedValue([
      { id: 'bajaj', internalName: 'bajaj', status: 'ACTIVE', branding: {}, features: { hubbleVoucherEnabled: true, salesImport: true } },
      { id: 'deoleo', internalName: 'Deoleo', status: 'ACTIVE', branding: {}, features: {} },
      { id: 'newco', internalName: 'NewCo', status: 'ONBOARDING', branding: {}, features: {} },
    ]);
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(prisma.client.findMany.mock.calls[0][0].where).toEqual({ id: { not: 'gifsy' } });
    const by = (id: string) => input.tenants.find((t) => t.clientId === id)!;
    expect(by('newco').status).toBe('ONBOARDING');
    expect(by('deoleo').vouchers).toBeDefined(); // live Hubble problems show even with the flag off
    expect(by('deoleo').hubbleEnabled).toBe(false);
    expect(by('bajaj').hubbleEnabled).toBe(true);
    expect(by('bajaj').salesImport).toBeDefined();
    expect(by('deoleo').salesImport).toBeUndefined();
    expect(by('deoleo').visibility).toBeUndefined();
  });

  describe('Visibility lines (VISIBILITY-POSM-DESIGN.md §17)', () => {
    const visOn = (features: Record<string, unknown>) => {
      prisma.client.findMany.mockResolvedValue([
        { id: 'bajaj', internalName: 'bajaj', status: 'ACTIVE', branding: {}, features },
      ]);
    };

    it('PHOTO_APPROVAL: reviews = one per capture per day (a rejection then same-day resubmit still counts); waiting = EVERY month', async () => {
      visOn({}); // absent mode = PHOTO_APPROVAL
      const t = new Date(WIN.startMs + 60 * 60_000).toISOString();
      prisma.visibilityCaptureSubmission.count.mockResolvedValue(3);
      prisma.visibilityCapture.findMany.mockResolvedValue([
        {
          id: 'c1', status: 'SUBMITTED', reviewedAt: new Date(t), photoReviews: {},
          submissions: [{ photoReviews: { w1: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: t, reviewedByUserId: 'g' } } }],
        },
        { id: 'c2', status: 'APPROVED', reviewedAt: new Date(t), photoReviews: { w1: { status: 'APPROVED', reviewedAt: t, reviewedByUserId: 'g' } } },
      ]);
      // NOW = 13 Nov 2026 (frequency 1 → the November window is still open). October's 1 capture is still waiting.
      prisma.visibilityCapture.groupBy.mockImplementation((args: { by: string[] }) =>
        Promise.resolve(
          args.by.includes('status')
            ? [
                { status: 'SUBMITTED', windowKey: '2026-11-P1', _count: { _all: 4 } },
                { status: 'CHANGES_REQUESTED', windowKey: '2026-11-P1', _count: { _all: 2 } },
              ]
            : [
                { windowKey: '2026-10-P1', _count: { _all: 1 } },
                { windowKey: '2026-11-P1', _count: { _all: 4 } },
              ],
        ),
      );
      const input = await svc.collect(NOW, '13 Nov 2026', WIN);
      const v = input.tenants[0].visibility!;
      expect(v).toEqual({
        ok: true,
        data: {
          submitted: 3, approved: 1, rejected: 1,
          // Everything still open: 5 waiting for review (any month) + 2 waiting on reps.
          pending: 7, month: '2026-11', reviewActions: 2,
          waiting: 4, waitingAllMonths: 5, waitingEarlierMonths: 1, needsRetake: 2, waitingOnReps: 2, closedNotApproved: 0,
        },
      });
      // Review actions read the capture trail (updatedAt superset); pending = this month, in-scope outlets.
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', updatedAt: { gte: new Date(WIN.startMs) } });
      const g = prisma.visibilityCapture.groupBy.mock.calls[0][0].where;
      expect(g.windowKey.startsWith).toMatch(/^\d{4}-\d{2}-P$/);
      expect(g.outlet).toMatchObject({ clientId: 'bajaj', isActive: true });
      // The legacy status-count queries are not used for a photo tenant.
      expect(prisma.visibilityCapture.count).not.toHaveBeenCalled();
    });

    it('AMOUNT_UPLOAD: the exact previous lines (no month, no review-action reconstruction)', async () => {
      visOn({ visibilityCaptureMode: 'AMOUNT_UPLOAD' });
      prisma.visibilityCapture.count.mockResolvedValue(1);
      const input = await svc.collect(NOW, '13 Nov 2026', WIN);
      const v = input.tenants[0].visibility!;
      expect(v).toEqual({ ok: true, data: { submitted: 0, approved: 1, rejected: 1, pending: 1 } });
      expect(prisma.visibilityCapture.findMany).not.toHaveBeenCalled();
      expect(prisma.visibilityCapture.groupBy).not.toHaveBeenCalled();
    });
  });

  it('payouts (H1): credit payouts PAID/FAILED by the RECORDED time (updatedAt), never paidAt; outlets + still-open', async () => {
    prisma.creditBatch.aggregate.mockResolvedValue({ _count: { _all: 2 }, _sum: { totalPoints: 900, totalPayoutPaise: 90000n, totalOutlets: 37 } });
    prisma.creditPayoutEntry.aggregate.mockImplementation(({ where }: { where: { status: string; updatedAt?: unknown } }) =>
      Promise.resolve(
        where.status === 'PROCESSING'
          ? { _count: { _all: 4 }, _sum: { amountPaise: 80000n } }
          : where.status === 'FAILED'
            ? { _count: { _all: 3 }, _sum: { amountPaise: 30000n } }
            : { _count: { _all: 2 }, _sum: { amountPaise: 150000n } },
      ),
    );
    prisma.payoutTransaction.findMany.mockResolvedValue([{ redemptionOrderId: 'o1' }, { redemptionOrderId: 'o2' }, { redemptionOrderId: null }]);
    prisma.redemptionOrder.count.mockImplementation(({ where }: { where: { id?: unknown } }) => Promise.resolve(where.id ? 1 : 0));
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    const paidWhere = prisma.creditPayoutEntry.aggregate.mock.calls.find((c: [{ where: { status: string } }]) => c[0].where.status === 'PAID')[0].where;
    expect(paidWhere).toEqual({
      clientId: 'bajaj',
      status: 'PAID',
      updatedAt: { gte: new Date(WIN.startMs), lt: new Date(NOW) },
      // B-L2: a NULL utr is paid money too (SQL NOT(utr LIKE …) is NULL for a NULL utr → OR-wrapped).
      OR: [{ utr: null }, { NOT: { utr: { startsWith: 'TDS-WITHHELD-' } } }],
    });
    expect(paidWhere.paidAt).toBeUndefined();
    expect(bajaj.payouts.ok && bajaj.payouts.data).toMatchObject({
      batchOutlets: 37,
      creditPaid: 2,
      creditPaidPaise: 150000n,
      awaitingUtr: 4,
      openFailedCredit: 3,
      openFailedCreditPaise: 30000n,
      openFailedRedemption: 2, // 3 failed txns, 1 whose order was failed/refunded
    });
  });

  it('payouts (A-M3/B-M1): a payout settled by TDS withholding is NOT counted as paid money; paid = NET of TDS; shown separately', async () => {
    prisma.creditPayoutEntry.aggregate.mockImplementation(
      ({ where }: { where: { status: string; utr?: { startsWith?: string }; NOT?: unknown } }) =>
        Promise.resolve(
          where.status === 'PAID' && where.utr?.startsWith === 'TDS-WITHHELD-'
            ? { _count: { _all: 1 }, _sum: { amountPaise: 500000n, tdsDeductedPaise: 500000n } }
            : where.status === 'PAID'
              ? { _count: { _all: 2 }, _sum: { amountPaise: 300000n, tdsDeductedPaise: 20000n } }
              : { _count: { _all: 0 }, _sum: { amountPaise: 0n } },
        ),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    const paidWhere = prisma.creditPayoutEntry.aggregate.mock.calls
      .map((c: [{ where: Record<string, unknown> }]) => c[0].where)
      .find((w: Record<string, unknown>) => w.status === 'PAID' && w.OR)!;
    expect(paidWhere.OR).toEqual([{ utr: null }, { NOT: { utr: { startsWith: 'TDS-WITHHELD-' } } }]);
    expect(bajaj.payouts.ok && bajaj.payouts.data).toMatchObject({
      creditPaid: 2,
      creditPaidPaise: 280000n, // ₹3,000 gross − ₹200 TDS withheld = what actually went to retailers
      creditSettledByTds: 1,
      creditSettledByTdsPaise: 500000n,
    });
  });

  it('payouts (B-L3): "awaiting UTR" is the money the bank will actually pay — NET of TDS withheld', async () => {
    prisma.creditPayoutEntry.aggregate.mockImplementation(({ where }: { where: { status: string } }) =>
      Promise.resolve(
        where.status === 'PROCESSING'
          ? { _count: { _all: 4 }, _sum: { amountPaise: 80000n, tdsDeductedPaise: 8000n } }
          : { _count: { _all: 0 }, _sum: { amountPaise: 0n, tdsDeductedPaise: 0n } },
      ),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    const awaitingCall = prisma.creditPayoutEntry.aggregate.mock.calls.find((c: [{ where: { status: string } }]) => c[0].where.status === 'PROCESSING')[0];
    expect(awaitingCall._sum).toEqual({ amountPaise: true, tdsDeductedPaise: true });
    expect(bajaj.payouts.ok && bajaj.payouts.data).toMatchObject({ awaitingUtr: 4, awaitingUtrPaise: 72000n });
  });

  it('TDS cost: the 194R report runs ONLY for tenants with a 194R ledger row this FY (cheap pre-check); others get an empty section', async () => {
    prisma.tdsDeductionEntry.findFirst.mockImplementation(async ({ where }: { where: { clientId: string; section: string; fyLabel: string } }) =>
      where.clientId === 'bajaj' && where.section === 'SEC_194R' ? { id: 'l1' } : null,
    );
    tdsMock.report194R.mockClear();
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(tdsMock.report194R).toHaveBeenCalledTimes(1);
    expect(tdsMock.report194R.mock.calls[0][0]).toBe('bajaj');
    const fy = prisma.tdsDeductionEntry.findFirst.mock.calls[0][0].where.fyLabel;
    expect(fy).toMatch(/^\d{4}-\d{2}$/);
    const deoleo = input.tenants.find((t) => t.clientId === 'deoleo')!;
    expect(deoleo.tds?.ok && deoleo.tds.data).toMatchObject({ excessRetailerCount: 0, totalExcessPaise: 0n, sample: [] });
  });

  it("TDS: each tenant's 194R excess (current FY) feeds the digest — count, total, largest first", async () => {
    prisma.tdsDeductionEntry.findFirst.mockResolvedValue({ id: 'l1' });
    tdsMock.report194R.mockImplementation(async (clientId: string) => ({
      rows:
        clientId === 'bajaj'
          ? [
              { panNumber: 'AAAAA1111A', excessDeductedPaise: 100000n },
              { panNumber: 'BBBBB2222B', excessDeductedPaise: 300000n },
              { panNumber: 'CCCCC3333C', excessDeductedPaise: 0n },
            ]
          : [],
      summary: {},
    }));
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    expect(bajaj.tds?.ok && bajaj.tds.data).toMatchObject({
      excessRetailerCount: 2,
      totalExcessPaise: 400000n,
      sample: [{ retailer: 'BBBBB2222B', excessPaise: 300000n }, { retailer: 'AAAAA1111A', excessPaise: 100000n }],
    });
  });

  it('messages + sales months mapped; Sales Import FAILED by finishedAt; failedOpen = FAILED after the last READY', async () => {
    prisma.messageDeliveryReceipt.groupBy.mockResolvedValue([{ channel: 'WHATSAPP', _count: { _all: 3 } }]);
    prisma.salesKpiDefinition.count.mockResolvedValue(1);
    prisma.salesMonthStatus.findMany.mockResolvedValue([
      { month: '2026-10', state: 'OPEN', closedAt: null, reopenedAt: null, lastAppliedAt: new Date(NOW - 5 * DAY) },
    ]);
    prisma.outletTarget.groupBy.mockResolvedValue([{ month: '2026-10', _max: { updatedAt: new Date(NOW - DAY) } }]);
    const lastReady = new Date(NOW - 3 * DAY);
    prisma.salesImport.findFirst.mockResolvedValue({ createdAt: lastReady });
    prisma.salesImport.count.mockImplementation(({ where }: { where: { status: string; createdAt?: unknown } }) =>
      Promise.resolve(where.status === 'FAILED' && where.createdAt ? 2 : 0),
    );

    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    expect(bajaj.messages.ok && bajaj.messages.data).toEqual({ otpFailed: 0, smsFailed: 0, whatsappFailed: 3, broadcastFailed: 0 });
    const s = bajaj.salesImport!.ok && bajaj.salesImport!.data;
    expect(s && s.failedOpen).toBe(2);
    expect(s && s.openMonths).toEqual([
      { month: '2026-11', lastAppliedAtMs: null, targetsChangedSinceApply: false },
      { month: '2026-10', lastAppliedAtMs: NOW - 5 * DAY, targetsChangedSinceApply: true },
    ]);
    const wheres = prisma.salesImport.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
    const win = { gte: new Date(WIN.startMs), lt: new Date(NOW) };
    expect(wheres).toContainEqual({ clientId: 'bajaj', status: 'FAILED', finishedAt: win });
    expect(wheres).toContainEqual({ clientId: 'bajaj', status: 'FAILED', createdAt: { gt: lastReady } });
    expect(wheres.some((w: Record<string, unknown>) => 'updatedAt' in w)).toBe(false);
  });

  it('points (owner D1, round 5): negative wallets AND the points they owe come from ONE aggregate', async () => {
    prisma.wallet.aggregate.mockResolvedValue({ _count: { _all: 8 }, _sum: { redeemablePoints: -3549 } });
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const p = input.tenants[0].points;
    expect(p.ok && p.data).toMatchObject({ negativeWallets: 8, owedPoints: 3549 });
    expect(prisma.wallet.aggregate.mock.calls[0][0]).toEqual({
      where: { redeemablePoints: { lt: 0 }, partner: { clientId: 'bajaj' } },
      _count: { _all: true },
      _sum: { redeemablePoints: true },
    });
    // no readiness figures when both counts are 0 (section unchanged)
    expect(p.ok && p.data).not.toHaveProperty('walletsNotSequenced');
    expect(p.ok && p.data).not.toHaveProperty('walletsBlocked');
  });

  it('points (engine retired 2026-11-21): reversal readiness — un-sequenced-with-history and BLOCKED wallet counts', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prisma.wallet.count.mockImplementation(({ where }: any) =>
      Promise.resolve(where.backfillStatus === 'BLOCKED' ? 2 : 12),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const p = input.tenants[0].points;
    expect(p.ok && p.data).toMatchObject({ walletsNotSequenced: 12, walletsBlocked: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wheres = prisma.wallet.count.mock.calls.map((c: any[]) => c[0].where);
    // both counts are tenant-scoped and only un-sequenced wallets (the readiness predicates)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bajaj = wheres.filter((w: any) => w.partner?.clientId === 'bajaj');
    expect(bajaj).toEqual(expect.arrayContaining([unsequencedWithHistoryWhere('bajaj'), blockedWalletsWhere('bajaj')]));
  });

  it('redemptions: still-open = FAILED orders still holding points', async () => {
    prisma.redemptionOrder.count.mockImplementation(({ where }: { where: { status?: string } }) =>
      Promise.resolve(where.status === 'FAILED' ? 1 : 0),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const r = input.tenants[0].redemptions;
    expect(r.ok && r.data.failedNotRefunded).toBe(1);
    const call = prisma.redemptionOrder.count.mock.calls.find((c: [{ where: { status?: string } }]) => c[0].where.status === 'FAILED')[0];
    expect(call.where).toEqual({ partner: { clientId: 'bajaj' }, status: 'FAILED', pointsDeducted: { gt: 0 } });
  });

  it('vouchers: Hubble failures include the unstamped no-order refund; stuck measured from the PROCESSING history row', async () => {
    await svc.collect(NOW, '13 Nov 2026', WIN);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const failedCall: any = prisma.redemptionStatusHistory.count.mock.calls
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((c: any[]) => c[0].where)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .find((w: any) => w.toStatus === 'FAILED' && w.order.OR);
    expect(failedCall.order.OR).toEqual([
      { voucherProvider: { equals: 'hubble', mode: 'insensitive' } },
      { cancelReason: HUBBLE_NO_ORDER_REFUND_REASON },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stuck: any = prisma.redemptionOrder.count.mock.calls
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((c: any[]) => c[0].where)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .find((w: any) => w.status === 'PROCESSING');
    const cutoff = new Date(NOW - 30 * 60_000);
    expect(stuck.statusHistory).toEqual({ none: { toStatus: 'PROCESSING', createdAt: { gte: cutoff } } });
    expect(stuck.OR).toEqual([
      { statusHistory: { some: { toStatus: 'PROCESSING', createdAt: { lt: cutoff } } } },
      { statusHistory: { none: { toStatus: 'PROCESSING' } }, updatedAt: { lt: cutoff } },
    ]);
    expect(stuck.updatedAt).toBeUndefined();
  });

  it('KYC: the dashboard population (addressable outlets → latest submission) and unrounded SLA', async () => {
    prisma.outlet.findMany.mockImplementation(({ where }: { where: { clientId: string } }) =>
      Promise.resolve(
        where.clientId === 'bajaj'
          ? [
              {
                partner: {
                  kycSubmissions: [
                    {
                      status: 'PENDING_GIFSY',
                      submittedAt: new Date(NOW - 20 * DAY),
                      createdAt: new Date(NOW - 20 * DAY),
                      statusHistory: [
                        { fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', metadata: { fastTrack: 'GIFSY_REJECT_RESUBMISSION' }, createdAt: new Date(NOW - HOUR) },
                      ],
                    },
                  ],
                },
              },
              { partner: { kycSubmissions: [] } }, // not started → not pending
              { partner: null },
            ]
          : [],
      ),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const where = prisma.outlet.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      clientId: 'bajaj',
      deletedAt: null,
      deactivatedAt: null,
      OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
    });
    const k = input.tenants.find((t) => t.clientId === 'bajaj')!.kyc;
    expect(k.ok && k.data).toMatchObject({
      field: { pending: 0, within: 0, nearing: 0, breached: 0 },
      gifsy: { pending: 1, within: 1, nearing: 0, breached: 0 },
      gifsyFastTracked: 1,
    });
  });

  it('Gifsy-wide OTP failures: pre-login + Gifsy staff users', async () => {
    prisma.otpCode.count.mockImplementation(({ where }: { where: { userId?: null; user?: { clientId: string } } }) =>
      Promise.resolve(where.userId === null ? 3 : where.user?.clientId === 'gifsy' ? 2 : 0),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.gifsyOtpFailed).toEqual({ ok: true, data: { preLogin: 3, gifsyStaff: 2 } });
  });

  it('billing progress: Sales-Import tenants only, the dashboard loader unfiltered for the current month, mapped', async () => {
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    const deoleo = input.tenants.find((t) => t.clientId === 'deoleo')!;
    expect(deoleo.billing).toBeUndefined();
    expect(loadBillingProgress).toHaveBeenCalledTimes(1);
    expect((loadBillingProgress as jest.Mock).mock.calls[0].slice(1)).toEqual([
      'bajaj',
      { month: null, program: null, outletType: null, managerId: null },
      new Date(NOW),
      // Owner 2026-12-09 "approved only everywhere": the digest uses the card's approved-KYC scope.
      { kycScope: 'APPROVED' },
    ]);
    expect(bajaj.billing).toEqual({
      ok: true,
      data: { month: '2026-11', kpiLabel: 'Total Sales', asOf: '2026-11-12', withTarget: 3, notStarted: 2, noTarget: 1, notCovered: 1, targetsOutsideRoster: 1, kycNotApproved: 4 },
    });
  });

  it('billing failure is isolated: Sales Import still loads, billing says "couldn\'t load"', async () => {
    (loadBillingProgress as jest.Mock).mockRejectedValue(new Error('pool exhausted'));
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    const bajaj = input.tenants.find((t) => t.clientId === 'bajaj')!;
    expect(bajaj.salesImport!.ok).toBe(true);
    expect(bajaj.billing).toEqual({ ok: false, error: 'pool exhausted' });
  });

  it('voucher dispersal: campaigns over budget (spent + with Hubble + failed-may-complete, NOT queued), failing status updates, late completions in the window', async () => {
    prisma.voucherDispersalRow.groupBy.mockResolvedValue([
      { campaignId: 'c1', _sum: { amountPaise: 1_050_000n } }, // ₹10,500 vs ₹10,000 → over
      { campaignId: 'c2', _sum: { amountPaise: 50_000n } }, // ₹500 vs ₹10,000 → fine
    ]);
    prisma.voucherDispersalCampaign.findMany.mockResolvedValue([
      { id: 'c1', budgetPaise: 1_000_000n },
      { id: 'c2', budgetPaise: 1_000_000n },
    ]);
    prisma.voucherDispersalCampaign.count.mockResolvedValue(2);
    prisma.voucherDispersalRow.count.mockImplementation(({ where }: { where: { lateCompletedAt?: unknown } }) => Promise.resolve(where.lateCompletedAt ? 3 : 0));
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toMatchObject({ ok: true, data: { overBudgetCampaigns: 1, settleErrorCampaigns: 2, lateCompleted: 3 } });
    const g = prisma.voucherDispersalRow.groupBy.mock.calls[0][0];
    expect(JSON.stringify(g.where)).not.toContain('QUEUED');
    expect(prisma.voucherDispersalCampaign.count).toHaveBeenCalledWith({ where: { settleFailures: { gte: 3 } } });
    const late = prisma.voucherDispersalRow.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where).find((w: Record<string, unknown>) => w.lateCompletedAt);
    expect(late).toEqual({ lateCompletedAt: { gte: new Date(WIN.startMs), lt: new Date(NOW) } });
  });

  it('voucher dispersal: OPEN earlier-order alerts created OR worsened in the window, split by kind / "couldn\'t check"; resolved apart; never "over budget"', async () => {
    prisma.voucherDispersalRow.groupBy.mockResolvedValue([{ campaignId: 'c1', _sum: { amountPaise: 900_000n } }]); // ₹9,000
    prisma.voucherDispersalCampaign.findMany.mockResolvedValue([{ id: 'c1', budgetPaise: 1_000_000n }]); // ₹10,000
    prisma.voucherDispersalOrderAlert.groupBy.mockResolvedValue([
      { kind: 'SUPERSEDED', hubbleStatus: 'SUCCESS', _count: { _all: 2 } },
      { kind: 'SUPERSEDED', hubbleStatus: 'ON_HOLD', _count: { _all: 1 } },
      { kind: 'MARKED_NOT_BOUGHT', hubbleStatus: 'PROCESSING', _count: { _all: 1 } },
      { kind: 'NOT_APPLIED', hubbleStatus: 'SUCCESS', _count: { _all: 1 } },
      { kind: 'SUPERSEDED', hubbleStatus: '__LOOKUP_FAILED', _count: { _all: 3 } },
      { kind: 'SUPERSEDED', hubbleStatus: 'LOOKUP_FAILED', _count: { _all: 1 } }, // a RAW Hubble status → unrecognised activity
      { kind: 'NOT_APPLIED', hubbleStatus: '__NO_ORDER_UNVERIFIED', _count: { _all: 2 } },
    ]);
    prisma.voucherDispersalOrderAlert.count.mockResolvedValue(4);
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toMatchObject({
      ok: true,
      data: { overBudgetCampaigns: 0, earlierOrderAlerts: 11, earlierOrderAlertsBy: { superseded: 4, marked: 1, notApplied: 1, couldNotCheck: 3, noOrderUnverified: 2 }, earlierOrderAlertsResolved: 4 },
    });
    const win = { gte: new Date(WIN.startMs), lt: new Date(NOW) };
    expect(prisma.voucherDispersalOrderAlert.groupBy).toHaveBeenCalledWith({
      by: ['kind', 'hubbleStatus'],
      where: { resolvedAt: null, OR: [{ createdAt: win }, { statusChangedAt: win }] },
      _count: { _all: true },
    });
    expect(prisma.voucherDispersalOrderAlert.count).toHaveBeenCalledWith({ where: { resolvedAt: win } });
  });

  it('voucher dispersal: OPEN alerts NOW (any age), by kind — the "still open" figure', async () => {
    prisma.voucherDispersalOrderAlert.groupBy.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(
        where.OR
          ? [] // nothing new in the window
          : [
              { kind: 'SUPERSEDED', hubbleStatus: 'SUCCESS', _count: { _all: 1 } },
              { kind: 'NOT_APPLIED', hubbleStatus: '__LOOKUP_FAILED', _count: { _all: 2 } },
            ],
      ),
    );
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toMatchObject({
      ok: true,
      data: { earlierOrderAlerts: 0, earlierOrderAlertsOpen: 3, earlierOrderAlertsOpenBy: { superseded: 1, marked: 0, notApplied: 0, couldNotCheck: 2, noOrderUnverified: 0 } },
    });
    expect(prisma.voucherDispersalOrderAlert.groupBy).toHaveBeenCalledWith({ by: ['kind', 'hubbleStatus'], where: { resolvedAt: null }, _count: { _all: true } });
  });

  it('voucher dispersal (L8): FAILED rows (not marked) whose latest lookup was an undocumented status count as "not recognised"', async () => {
    prisma.voucherDispersalRow.count.mockImplementation(({ where }: { where: Record<string, any> }) =>
      Promise.resolve(where.lastReconcileResult ? 2 : 0),
    );
    prisma.voucherDispersalRow.findMany.mockResolvedValue([
      { placeAttemptAt: new Date(NOW - 3 * HOUR), pendingSince: null, pendingReason: 'HUBBLE_UNKNOWN_STATUS:ON_HOLD' },
    ]);
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toMatchObject({ ok: true, data: { unrecognisedStatus: 3 } });
    const calls = prisma.voucherDispersalRow.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
    expect(calls).toContainEqual({
      status: 'BUY_FAILED',
      OR: [{ buyFailureSource: null }, { buyFailureSource: { not: 'MARKED_NOT_BOUGHT' } }],
      lastReconcileResult: { startsWith: 'HUBBLE_', notIn: ['HUBBLE_SUCCESS', 'HUBBLE_PROCESSING', 'HUBBLE_FAILED'] },
    });
  });

  it('voucher dispersal: rows marked "not bought" are CLOSED (not "still failed"); unrecognised-status pending rows are counted apart from "unconfirmed > 2 h"', async () => {
    prisma.voucherDispersalRow.count.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(where.buyFailureSource === 'MARKED_NOT_BOUGHT' ? 4 : 0),
    );
    prisma.voucherDispersalRow.findMany.mockResolvedValue([
      { placeAttemptAt: new Date(NOW - 3 * HOUR), pendingSince: null, pendingReason: 'HUBBLE_INDETERMINATE' }, // retryable
      { placeAttemptAt: new Date(NOW - 3 * HOUR), pendingSince: null, pendingReason: 'HUBBLE_UNKNOWN_STATUS:ON_HOLD' }, // needs tech
    ]);
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toMatchObject({ ok: true, data: { markedClosed: 4, pendingRetryable: 1, unrecognisedStatus: 1 } });
    const calls = prisma.voucherDispersalRow.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
    const notMarked = { OR: [{ buyFailureSource: null }, { buyFailureSource: { not: 'MARKED_NOT_BOUGHT' } }] };
    expect(calls).toContainEqual({ status: 'BUY_FAILED', ...notMarked });
    expect(calls).toContainEqual({ status: 'BUY_FAILED', updatedAt: { gte: new Date(WIN.startMs), lt: new Date(NOW) }, ...notMarked });
  });

  it('voucher dispersal: window counts, the 2 h retry gate, and the still-open counts', async () => {
    prisma.voucherDispersalRow.count.mockImplementation(({ where }: { where: { status: unknown; OR?: unknown; updatedAt?: unknown; boughtAt?: unknown; lateCompletedAt?: unknown } }) => {
      if (where.lateCompletedAt || (where as { lastReconcileResult?: unknown }).lastReconcileResult) return Promise.resolve(0);
      if (where.status === 'BOUGHT' && where.OR) return Promise.resolve(where.updatedAt ? 4 : 6);
      if (where.status === 'BOUGHT') return Promise.resolve(180);
      if (where.status === 'BUY_FAILED') return Promise.resolve(where.updatedAt ? 2 : 5);
      return Promise.resolve(12); // pending
    });
    prisma.voucherDispersalRow.findMany.mockResolvedValue([
      { placeAttemptAt: new Date(NOW - 3 * HOUR), pendingSince: null }, // > 2 h → retryable
      { placeAttemptAt: new Date(NOW - 3 * HOUR), pendingSince: new Date(NOW - 30 * 60000) }, // latest anchor 30 min
      { placeAttemptAt: null, pendingSince: null }, // no anchor → not retryable (same as the service)
    ]);
    const input = await svc.collect(NOW, '13 Nov 2026', WIN);
    expect(input.voucherDispersal).toEqual({
      ok: true,
      data: {
        bought: 180, buyFailed: 2, messageFailed: 4, pending: 12, pendingRetryable: 1, buyFailedOpen: 5, messageFailedOpen: 6,
        overBudgetCampaigns: 0, settleErrorCampaigns: 0, lateCompleted: 0, earlierOrderAlerts: 0,
        earlierOrderAlertsBy: { superseded: 0, marked: 0, notApplied: 0, couldNotCheck: 0, noOrderUnverified: 0 }, earlierOrderAlertsResolved: 0,
        earlierOrderAlertsOpen: 0, earlierOrderAlertsOpenBy: { superseded: 0, marked: 0, notApplied: 0, couldNotCheck: 0, noOrderUnverified: 0 }, markedClosed: 5,
        unrecognisedStatus: 0,
      },
    });
    const calls = prisma.voucherDispersalRow.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
    const win = { gte: new Date(WIN.startMs), lt: new Date(NOW) };
    expect(calls).toContainEqual({ status: 'BOUGHT', boughtAt: win });
    const notMarked = { OR: [{ buyFailureSource: null }, { buyFailureSource: { not: 'MARKED_NOT_BOUGHT' } }] };
    expect(calls).toContainEqual({ status: 'BUY_FAILED', updatedAt: win, ...notMarked });
    expect(calls).toContainEqual({ status: 'BUY_FAILED', ...notMarked });
    expect(calls).toContainEqual({ status: { in: ['QUEUED', 'BUYING', 'PENDING_RECONCILE'] } });
  });

  it('voucher dispersal with "Add more people" batches: row-based, so a campaign re-opened by a new batch is counted per row (an unconfirmed batch preview never counts)', async () => {
    await svc.collect(NOW, '13 Nov 2026', WIN);
    const calls: Record<string, unknown>[] = prisma.voucherDispersalRow.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
    // Never keyed on the campaign status (COMPLETED → PROCESSING → COMPLETED again cannot double-count) …
    expect(JSON.stringify(calls)).not.toContain('campaign');
    // … and an unconfirmed batch's VALID / INVALID / DUPLICATE preview rows are in none of the counted statuses.
    expect(JSON.stringify(calls)).not.toMatch(/"(VALID|INVALID|DUPLICATE)"/);
    // Per-row window anchors (boughtAt / updatedAt), so a batch-2 purchase counts once, in the window it happened.
    expect(calls).toContainEqual({ status: 'BOUGHT', boughtAt: { gte: new Date(WIN.startMs), lt: new Date(NOW) } });
  });
});
