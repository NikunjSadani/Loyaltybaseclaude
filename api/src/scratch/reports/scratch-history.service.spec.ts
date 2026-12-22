/**
 * 1b B3 / B4 — ScratchHistoryService with a mocked Prisma: who may download (ZNM / NSM / HO / Gifsy / MIS; other
 * SALES 403 in plain words), SALES masking in the history FILE (parsed back), the loud cap (refused, nothing read),
 * unclaimed = LINK_SENT / OPENED / UPI_CAPTURED only (SCRATCHING refused), MIS rows never resendable, audit rows.
 * Real-Postgres coverage (team scope, tenant isolation): test/scratch-history.e2e-spec.ts.
 */
import { BadRequestException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { ScratchReportsService } from './scratch-reports.service';
import { ScratchHistoryService, SCRATCH_HISTORY_MAX_CARDS } from './scratch-history.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const NOW = Date.now();
const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const CAMPAIGN = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };

const PEOPLE = [
  { id: 'su-N', reportingToId: null, code: 'NSM' },
  { id: 'su-Z', reportingToId: 'su-N', code: 'ZNM' },
  { id: 'su-A', reportingToId: 'su-Z', code: 'ASM' },
  { id: 'su-S', reportingToId: 'su-A', code: 'SO' },
  { id: 'su-X', reportingToId: 'su-S', code: 'XSR' },
].map((p) => ({ ...p, userId: `u-${p.id}`, isActive: true, deletedAt: null, employeeCode: `E-${p.id}`, user: { name: `Person ${p.id}` }, hierarchyLevel: { code: p.code } }));
const ME: Record<string, string> = { 'u-SALES_HO': 'su-N', 'u-SALES_STATE_HEAD': 'su-Z', 'u-SALES_ASM': 'su-A', 'u-SALES_SO': 'su-S', 'u-SALES_ISR': 'su-X' };

const row = (over: Record<string, any> = {}) => ({
  id: 'r1',
  ref: 'SC-DIW-000001',
  createdAt: new Date(NOW - 60_000),
  cardCount: 2,
  casesBefore: '0',
  casesAfter: '12.5',
  outletMobile: '9876543210',
  outletProgress: 'OPENED',
  firstOpenedAt: new Date(NOW - 50_000),
  upiCapturedAt: null,
  scratchCompletedAt: null,
  linkIssuedAt: new Date(NOW - 60_000),
  linkSendCount: 1,
  linkTokenHash: 'h-cur',
  zoneKey: 'su-Z',
  redeemedBySalesUser: { id: 'su-X', employeeCode: 'E-su-X', deletedAt: null, user: { name: 'Rep X' }, hierarchyLevel: { code: 'XSR', name: 'XSR' } },
  outlet: { outletCode: '123456', name: 'Sharma Stores', inList: true },
  club: { id: 'club1', name: 'Gold' },
  cards: [
    { id: 'c1', cardNumber: 'PL-A', slot: 1, amountPaise: 5_000n, revealedAt: new Date(NOW - 30_000), approvalStatus: 'APPROVED', payoutStatus: 'PAID', approvedAt: new Date(NOW), approvalRemark: null, approvalSubRemark: null, utr: 'UTR9', paidAt: new Date(NOW), payoutFailureReason: null },
    { id: 'c2', cardNumber: 'PL-B', slot: 2, amountPaise: 777_700n, revealedAt: null, approvalStatus: 'PENDING', payoutStatus: 'NONE', approvedAt: null, approvalRemark: null, approvalSubRemark: null, utr: null, paidAt: null, payoutFailureReason: null },
  ],
  messages: [{ id: 'm1', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'WHATSAPP', status: 'FAILED', error: 'DLT refused', createdAt: new Date(NOW - 60_000), sentAt: null, attemptedAt: new Date(NOW - 60_000), receiptId: null }],
  ...over,
});

function makePrisma(opts: { rows?: any[]; cards?: number; count?: number } = {}) {
  const rows = opts.rows ?? [row()];
  return {
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => {
        const id = ME[where.userId];
        if (!id || where.clientId !== T) return null;
        const p = PEOPLE.find((x) => x.id === id)!;
        return { id, employeeCode: p.employeeCode, user: p.user, hierarchyLevel: { code: p.code, name: p.code } };
      }),
      findMany: jest.fn(async ({ where }: any) => (where.clientId !== T ? [] : where.id?.in ? PEOPLE.filter((p) => where.id.in.includes(p.id)) : PEOPLE)),
    },
    // Gifsy hand-over lookup (receiptsFor): no ROTATE tokens unless a test says so.
    scratchLinkToken: { findMany: jest.fn(async () => []) },
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === T ? CAMPAIGN : null)) },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    scratchRedemption: {
      findMany: jest.fn(async (args: any) => (args.cursor ? [] : rows)),
      findFirst: jest.fn(async () => ({ id: 'r1' })),
      count: jest.fn(async () => opts.count ?? rows.length),
    },
    scratchCard: { count: jest.fn(async () => opts.cards ?? rows.reduce((n, r) => n + r.cards.length, 0)) },
    scratchMessage: { updateMany: jest.fn(async () => ({ count: 0 })) },
    messageDeliveryReceipt: { findMany: jest.fn(async () => []) },
    user: { findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
  } as any;
}
const svcOf = (p = makePrisma()) => new ScratchHistoryService(p, new ScratchReportsService(p, { removedHolders: jest.fn() } as any));
const sheet = (buf: Buffer, name: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(XLSX.read(buf, { type: 'buffer' }).Sheets[name]);

describe('B3 history Excel — "Paid on" is a date, not "12:00 am"', () => {
  it('a card paid on 3 Dec 2026 (stored as the IST day start by the payout import) reads "3 Dec 2026" in the file', async () => {
    const paidAt = new Date(Date.UTC(2026, 11, 3) - 330 * 60_000);
    const r = row();
    const p = makePrisma({ rows: [{ ...r, cards: [{ ...r.cards[0], paidAt }, r.cards[1]] }] });
    const out = await svcOf(p).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {});
    const rows = sheet(out.buffer, 'Card history');
    expect(rows[0]['Paid on (IST)']).toBe('3 Dec 2026');
    expect(String(rows[0]['Paid on (IST)'])).not.toMatch(/am|pm/i);
    expect(rows[1]['Paid on (IST)'] ?? '').toBe('');
  });
});

describe('B3 history Excel — who may download (OQ-19)', () => {
  it.each(['SALES_ASM', 'SALES_SO', 'SALES_ISR'])('%s → 403 in plain words, nothing read or audited', async (role) => {
    const p = makePrisma();
    const err = await svcOf(p).historyXlsx(u(role), 'camp1', {}).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.message).toMatch(/Zonal \(ZNM\) and National \(NSM\) heads, head office, Gifsy and MIS/);
    expect(p.scratchRedemption.findMany).not.toHaveBeenCalled();
    expect(p.auditLog.create).not.toHaveBeenCalled();
  });

  it.each(['SALES_STATE_HEAD', 'SALES_HO'])('%s (ZNM / NSM) gets the file — unrevealed amounts are hidden', async (role) => {
    const p = makePrisma();
    const out = await svcOf(p).historyXlsx(u(role), 'camp1', {});
    const rows = sheet(out.buffer, 'Card history');
    expect(rows).toHaveLength(2);
    expect(rows[0]['Amount (₹)']).toBe(50);
    expect(rows[1]['Amount (₹)']).toBe('Hidden until scratched');
    expect(JSON.stringify(rows)).not.toMatch(/7777/);
    expect(rows[0]).toMatchObject({ 'Card number': 'PL-A', UTR: 'UTR9', Payout: 'Paid', 'Zone': 'Person su-Z · E-su-Z' });
    expect(rows[0]['Managers above']).toBe('SO: Person su-S (E-su-S) › ASM: Person su-A (E-su-A) › ZNM: Person su-Z (E-su-Z) › NSM: Person su-N (E-su-N)');
    // owner 2026-12-07: no WhatsApp / SMS delivery columns in a SALES file
    expect(Object.keys(rows[0])).not.toContain('WhatsApp link');
    expect(Object.keys(rows[0])).not.toContain('SMS link');
    expect(JSON.stringify(rows)).not.toMatch(/DLT refused|No message with the current link/);
    expect(sheet(out.buffer, 'About').map((r: any) => r.Item)).not.toContain('Delivery columns');
    // team scope: the redemption read is restricted to the caller's team
    const where = JSON.stringify(p.scratchRedemption.findMany.mock.calls[0][0].where);
    expect(where).toContain('su-X');
    expect(p.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'EXPORT', entityType: 'ScratchRedemptionHistoryExport', metadata: expect.objectContaining({ amountsMasked: true, scope: 'team' }) }) }),
    );
    expect(out.filename).toMatch(/^scratch-history-DIW-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });

  it.each([['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const)('%s sees every amount, brand-wide', async (role, extra) => {
    const p = makePrisma();
    const out = await svcOf(p).historyXlsx(u(role, extra), 'camp1', {});
    const rows = sheet(out.buffer, 'Card history');
    expect(rows.map((r) => r['Amount (₹)'])).toEqual([50, 7777]);
    expect(JSON.stringify(p.scratchRedemption.findMany.mock.calls[0][0].where)).not.toContain('redeemedBySalesUserId');
  });

  it('over the cap: refused with the count, nothing read, nothing audited (never truncated)', async () => {
    const p = makePrisma({ cards: SCRATCH_HISTORY_MAX_CARDS + 1, count: 50_001 });
    const err = await svcOf(p).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {}).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(err.message).toMatch(/1,00,001 cards .*Nothing was downloaded/);
    expect(p.scratchRedemption.findMany).not.toHaveBeenCalled();
    expect(p.auditLog.create).not.toHaveBeenCalled();
  });

  it('reads in batches until a short batch (cursor paging)', async () => {
    const p = makePrisma();
    await svcOf(p).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {});
    expect(p.scratchRedemption.findMany.mock.calls[0][0]).toMatchObject({ take: 1000, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  });

  it('no rows: a file with a plain note, not an empty sheet', async () => {
    const out = await svcOf(makePrisma({ rows: [] })).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {});
    expect(JSON.stringify(sheet(out.buffer, 'Card history'))).toContain('No redemptions match these filters.');
  });
});

describe('B4 unclaimed list', () => {
  it('defaults to link sent / opened / UPI given; SCRATCHING asked → 400', async () => {
    const p = makePrisma();
    await svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', {});
    expect(JSON.stringify(p.scratchRedemption.findMany.mock.calls[0][0].where)).toContain('"outletProgress":{"in":["LINK_SENT","OPENED","UPI_CAPTURED"]}');
    await expect(svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', { progress: 'SCRATCHING' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('SALES (any rung): team-scoped, unrevealed amounts masked, resend allowed; NO delivery status (owner 2026-12-07)', async () => {
    const out = await svcOf().unclaimed(u('SALES_SO'), 'camp1', {});
    expect(out.scope).toBe('team');
    expect(JSON.stringify(out)).not.toContain('777700');
    expect(out.items[0]).toMatchObject({ canResend: true, delivery: null, deliveryProblem: null, managers: expect.stringContaining('ASM: Person su-A') });
    expect(JSON.stringify(out)).not.toContain('DLT refused');
    expect(out.canExport).toBe(false);
    await expect(svcOf().unclaimed(u('SALES_SO'), 'camp1', { delivery: 'problem' })).rejects.toThrow('Delivery status is shown to head office, Gifsy and MIS only.');
  });

  it('HO: a link Gifsy handed over by hand (no message) is NOT "not delivered" (audit 2026-12-08)', async () => {
    const p = makePrisma({ rows: [row({ id: 'h', ref: 'R9', linkTokenHash: 'h-rot', messages: [] })] });
    p.scratchLinkToken.findMany = jest.fn(async () => [{ hash: 'h-rot' }]);
    const out = await svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ linkHandedOver: true, deliveryProblem: false });
  });

  it('HO: "link not delivered" = the current link reached the outlet on NO channel (owner 2026-12-07)', async () => {
    const m = (channel: string, status: string, error: string | null = null) => ({
      id: `m-${channel}-${status}`, kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel, status, error, createdAt: new Date(NOW - 60_000), sentAt: status === 'SENT' ? new Date(NOW - 59_000) : null, attemptedAt: new Date(NOW - 60_000), receiptId: null,
    });
    const rows = [
      row({ id: 'one-ok', ref: 'R1', messages: [m('WHATSAPP', 'FAILED', 'x'), m('SMS', 'SENT')] }), // SMS carried it ⇒ fine
      row({ id: 'skipped', ref: 'R2', messages: [m('SMS', 'SENT')] }), // WhatsApp skipped by an SMS-only resend ⇒ fine
      row({ id: 'none-ok', ref: 'R3', messages: [m('WHATSAPP', 'FAILED', 'x'), m('SMS', 'FAILED', 'y')] }), // ⇒ problem
      row({ id: 'nothing', ref: 'R4', messages: [] }), // no current-link message at all ⇒ problem
    ];
    const out = await svcOf(makePrisma({ rows })).unclaimed(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out.items.map((i: any) => [i.ref, i.deliveryProblem])).toEqual([
      ['R1', false],
      ['R2', false],
      ['R3', true],
      ['R4', true],
    ]);
  });

  it('MIS: read-only — rows never offer resend', async () => {
    const out = await svcOf().unclaimed(u('MIS_USER'), 'camp1', {});
    expect(out.readOnly).toBe(true);
    expect(out.items[0]).toMatchObject({ canResend: false, resendBlockedReason: expect.stringMatching(/View only/) });
  });
});

describe('B4 unclaimed Excel', () => {
  it('SO → 403; ZNM → file with no amounts + audit row', async () => {
    await expect(svcOf().unclaimedXlsx(u('SALES_SO'), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    const p = makePrisma();
    const out = await svcOf(p).unclaimedXlsx(u('SALES_STATE_HEAD'), 'camp1', {});
    const rows = sheet(out.buffer, 'Unclaimed links');
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).some((k) => /amount/i.test(k))).toBe(false);
    expect(rows[0]).toMatchObject({ 'Outlet progress': 'Opened' });
    // owner 2026-12-07: no delivery columns in a SALES (ZNM) file …
    expect(Object.keys(rows[0])).not.toContain('WhatsApp link');
    expect(Object.keys(rows[0])).not.toContain('SMS link');
    expect(JSON.stringify(rows)).not.toContain('DLT refused');
    // … HO keeps them
    const ho = sheet((await svcOf(makePrisma()).unclaimedXlsx(u('CLIENT_ADMIN'), 'camp1', {})).buffer, 'Unclaimed links');
    expect(ho[0]).toMatchObject({ 'WhatsApp link': 'Failed — DLT refused' });
    expect(p.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entityType: 'ScratchUnclaimedExport' }) }));
  });
  it('over the redemption cap → refused loudly', async () => {
    const p = makePrisma({ count: 20_001 });
    await expect(svcOf(p).unclaimedXlsx(u('CLIENT_ADMIN'), 'camp1', {})).rejects.toThrow(/20,001 unclaimed links .*Nothing was downloaded/);
  });
});

describe('audit 2026-12-02 fixes', () => {
  const remarkRow = () =>
    row({
      cards: [
        { id: 'c1', cardNumber: 'PL-A', slot: 1, amountPaise: 5_000n, revealedAt: new Date(NOW - 30_000), approvalStatus: 'REJECTED', payoutStatus: 'FAILED', approvedAt: new Date(NOW), approvalRemark: 'HO private: suspected fake', approvalSubRemark: null, utr: null, paidAt: null, payoutFailureReason: 'Bank says account frozen' },
      ],
    });

  it('SALES (ZNM) history file leaves OUT the approval remark + payout failure reason columns; HO keeps them', async () => {
    const zn = await svcOf(makePrisma({ rows: [remarkRow()] })).historyXlsx(u('SALES_STATE_HEAD'), 'camp1', {});
    const zr = sheet(zn.buffer, 'Card history');
    expect(Object.keys(zr[0])).not.toEqual(expect.arrayContaining(['Approval remark']));
    expect(Object.keys(zr[0])).not.toContain('Payout failure reason');
    expect(JSON.stringify(zr)).not.toMatch(/suspected fake|account frozen/);
    expect(zr[0]).toMatchObject({ Approval: 'Rejected', Payout: 'Payment failed' });
    const ho = await svcOf(makePrisma({ rows: [remarkRow()] })).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {});
    expect(sheet(ho.buffer, 'Card history')[0]).toMatchObject({ 'Approval remark': 'HO private: suspected fake', 'Payout failure reason': 'Bank says account frozen' });
  });

  it('history EXPORT audit row is written only after the file is built (a failed read leaves none)', async () => {
    const p = makePrisma();
    p.scratchRedemption.findMany = jest.fn(async () => {
      throw new Error('db gone');
    });
    await expect(svcOf(p).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {})).rejects.toThrow('db gone');
    expect(p.auditLog.create).not.toHaveBeenCalled();
    const ok = makePrisma();
    await svcOf(ok).historyXlsx(u('CLIENT_ADMIN'), 'camp1', {});
    expect(ok.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ newValues: { redemptions: 1, cards: 2 } }) }));
  });

  it('unclaimed: ordered by createdAt + id (immutable); days waiting counts from the redemption, not the last resend', async () => {
    const p = makePrisma({ rows: [row({ createdAt: new Date(NOW - 3 * 86_400_000 - 1000), linkIssuedAt: new Date(NOW - 1000) })] });
    const out = await svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', {});
    expect(p.scratchRedemption.findMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(out.items[0]).toMatchObject({ daysWaiting: 3 });
    expect(out.items[0]).not.toHaveProperty('daysSinceLink');
  });

  it('unclaimed reads only the people in the page’s manager chains (not the whole tenant’s people)', async () => {
    const p = makePrisma();
    const out = await svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', {});
    // (the zone-label read of the page's ZNM ids is separate — it selects isActive)
    const byId = p.salesUser.findMany.mock.calls.filter((c: any[]) => c[0].where.id?.in && c[0].select?.hierarchyLevel);
    // …and no whole-tenant read of people's display data: the only whole-tenant read is the shared reporting-edge loader,
    // whose login join is limited to the vacancy fields the approver walks need (vacant logins, 2026-12-22) — never
    // the level / employee code / anything this report renders.
    const tenantWide = p.salesUser.findMany.mock.calls.filter((c: any[]) => !c[0].where.id && c[0].select?.user);
    for (const c of tenantWide) {
      expect(c[0].select.user).toEqual({ select: { name: true, phone: true, status: true } });
      expect(c[0].select.hierarchyLevel).toBeUndefined();
    }
    expect(byId).toHaveLength(1);
    expect(byId[0][0].where.id.in.sort()).toEqual(['su-A', 'su-N', 'su-S', 'su-Z']);
    expect(out.items[0].managers).toContain('ZNM: Person su-Z');
  });

  it('"Link not delivered only" on unclaimed = no channel carried the current link (owner 2026-12-07, same rule as the rows)', async () => {
    const p = makePrisma();
    await svcOf(p).unclaimed(u('CLIENT_ADMIN'), 'camp1', { delivery: 'problem' });
    const sqls = p.$queryRaw.mock.calls.map((c: any[]) => (c[0] as string[]).join('?'));
    const sql = sqls.find((s: string) => s.includes('NOT EXISTS'))!;
    expect(sql).toBeDefined();
    expect(sql).toContain('SELECT r.id FROM scratch_redemptions r');
    expect(sql).toContain(`m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash"`);
    expect(sql).toContain('WHERE NOT COALESCE(');
    // a link Gifsy handed over by hand is not a delivery problem (audit 2026-12-08)
    expect(sql).toContain(`NOT EXISTS (SELECT 1 FROM scratch_link_tokens h WHERE h."clientId" = ? AND h.hash = r."linkTokenHash" AND h.source = 'ROTATE')`);
    // The transactions list keeps its own rule (no "no channel reached" query).
    const t = makePrisma();
    await new ScratchReportsService(t, { removedHolders: jest.fn() } as any).redemptions(u('CLIENT_ADMIN'), 'camp1', { delivery: 'problem' });
    expect(t.$queryRaw.mock.calls.map((c: any[]) => (c[0] as string[]).join('?')).some((s: string) => s.includes('NOT EXISTS'))).toBe(false);
  });
});