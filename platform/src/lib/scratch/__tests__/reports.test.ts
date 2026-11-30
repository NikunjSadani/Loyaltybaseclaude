/// <reference types="vitest/globals" />
/**
 * lib/scratch/reports + lib/scratch/me (WP-W7): endpoint URLs, query building, the masked-amount labels (a hidden
 * amount is "Hidden until scratched" on screen AND in the Excel file — never a number), the Excel rows (one per card,
 * "NOT IN LIST" flagged, formula-safe), nav filtering by /scratch/me, campaign pick.
 * Run: npx vitest run src/lib/scratch/__tests__/reports.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';
import {
  amountLabel,
  buildTransactionsWorkbook,
  exportFileName,
  exportSheetRows,
  HIDDEN_AMOUNT_LABEL,
  scratchReportsApi,
  totalLabel,
  txQuery,
  type ScratchTxRow,
} from '../reports';
import { filterNavByMe, pickCampaignId, scratchMeApi, type ScratchMe } from '../me';

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

export const txRow = (over: Partial<ScratchTxRow> = {}): ScratchTxRow => ({
  id: 'r1',
  ref: 'SC-DIW-000001',
  createdAt: '2026-12-01T05:00:00.000Z',
  outletCode: '123456',
  outletName: '=HYPERLINK("http://x")',
  inList: false,
  outletMobile: '9876543210',
  club: { id: 'club1', name: 'Gold' },
  cardCount: 2,
  casesBefore: '0',
  casesAfter: '12.5',
  outletProgress: 'SCRATCHING',
  firstOpenedAt: null,
  upiCaptured: true,
  scratchCompletedAt: null,
  linkIssuedAt: '2026-12-01T05:00:00.000Z',
  linkSendCount: 1,
  zoneKey: 'NORTH',
  redeemedBy: { id: 'su1', name: 'Asha', employeeCode: 'E1', levelCode: 'XSR', removed: true },
  cards: [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, revealed: true, revealedAt: '2026-12-01T06:00:00.000Z', amountPaise: '5000', amountHidden: false, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, revealed: false, revealedAt: null, amountPaise: null, amountHidden: true, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ],
  totalAmountPaise: null,
  revealedAmountPaise: '5000',
  delivery: [
    { channel: 'WHATSAPP', status: 'SENT', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false },
    { channel: 'SMS', status: 'NEVER_SENT', error: 'Never sent', at: '2026-12-01T05:00:00.000Z', neverSent: true, problem: true },
  ],
  deliveryProblem: true,
  canResend: true,
  resendBlockedReason: null,
  canRotateLink: false,
  ...over,
});

describe('lib/scratch/reports — API', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(ok({}));
    vi.stubGlobal('fetch', fetchMock);
  });

  it('calls the documented endpoints', async () => {
    await scratchMeApi.me();
    await scratchReportsApi.dashboard('c 1');
    await scratchReportsApi.redemptions('c1', { scope: 'team', progress: 'OPENED', q: ' 123 ', inList: 'false', delivery: 'problem' }, 'cur');
    await scratchReportsApi.exportRows('c1', { from: '2026-12-01', to: '2026-12-02', clubId: '' });
    await scratchReportsApi.zones('c1');
    await scratchReportsApi.resend('r1', ['SMS']);
    await scratchReportsApi.rotateLink('c1', 'r1');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/scratch/me',
      '/api/scratch/campaigns/c%201/dashboard',
      '/api/scratch/campaigns/c1/redemptions?scope=team&progress=OPENED&q=123&inList=false&delivery=problem&cursor=cur&limit=25',
      '/api/scratch/campaigns/c1/redemptions/export?from=2026-12-01&to=2026-12-02',
      '/api/scratch/campaigns/c1/zones',
      '/api/scratch/redemptions/r1/resend',
      '/api/scratch/campaigns/c1/redemptions/r1/link',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[5][1].body)).toEqual({ channels: ['SMS'] });
    expect(fetchMock.mock.calls[6][1]).toMatchObject({ method: 'POST' });
  });

  it('txQuery drops blank filters', () => {
    expect(txQuery({})).toBe('');
    expect(txQuery({ q: '  ', progress: '' })).toBe('');
  });
});

describe('masked amounts (D1′)', () => {
  it('a hidden amount is the label, never a number', () => {
    expect(amountLabel({ amountPaise: null, amountHidden: true })).toBe(HIDDEN_AMOUNT_LABEL);
    expect(amountLabel({ amountPaise: '5000', amountHidden: false })).toBe('₹50.00');
  });
  it('total: the server total when sent; else revealed-so-far; else hidden', () => {
    expect(totalLabel(txRow({ totalAmountPaise: '15000' }))).toBe('₹150.00');
    expect(totalLabel(txRow())).toBe('₹50.00 revealed so far (1 of 2)');
    expect(totalLabel(txRow({ cards: [txRow().cards[1]], revealedAmountPaise: '0' }))).toBe(HIDDEN_AMOUNT_LABEL);
  });
});

describe('Excel export rows', () => {
  it('one row per card; NOT IN LIST + removed redeemer flagged; hidden amount as text', () => {
    const rows = exportSheetRows([txRow()]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ 'Card number': 'PL-AAAAAAAA', Amount: '₹50.00', 'In outlet list': 'NOT IN LIST', 'Redeemed by': 'Asha (removed)', 'SMS link': 'Never sent' });
    expect(rows[1]).toMatchObject({ 'Card number': 'PL-BBBBBBBB', Amount: HIDDEN_AMOUNT_LABEL, 'Scratched on (IST)': 'Not yet' });
  });

  it('outlet mobile goes in full (owner decision 2026-11-30, plan §2)', () => {
    const rows = exportSheetRows([txRow()]);
    expect(rows.map((r) => r['Outlet mobile'])).toEqual(['9876543210', '9876543210']);
  });

  it('the workbook is formula-safe and carries no hidden amount', () => {
    const bytes = buildTransactionsWorkbook({
      campaign: { id: 'c1', name: 'Diwali', code: 'DIW' },
      scope: 'team',
      seesAmounts: false,
      generatedAt: '2026-12-01T06:00:00.000Z',
      total: 1,
      items: [txRow()],
    });
    const wb = XLSX.read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Redemptions', 'About']);
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets.Redemptions);
    expect(rows[0]['Outlet name']).toBe('\'=HYPERLINK("http://x")');
    expect(rows.map((r) => r.Amount)).toEqual(['₹50.00', HIDDEN_AMOUNT_LABEL]);
  });

  it('file name carries the campaign code and the IST date', () => {
    expect(exportFileName('DIW', new Date('2026-12-01T20:00:00.000Z'))).toBe('scratch-redemptions-DIW-2026-12-02.xlsx');
  });
});

describe('lib/scratch/me', () => {
  const me = (nav: Partial<ScratchMe['nav']>): ScratchMe => ({
    role: 'SALES_ISR', kind: 'SALES', readOnly: false, seesAmounts: false, canExport: false, sales: null, campaigns: [],
    nav: { dashboard: true, allocate: false, redeem: true, transactions: true, setup: false, ...nav },
  });
  it('filterNavByMe keeps only the items /me says apply (items without a key stay)', () => {
    const items = [{ navKey: 'dashboard' as const }, { navKey: 'allocate' as const }, { navKey: 'redeem' as const }, {}];
    expect(filterNavByMe(items, me({}))).toEqual([{ navKey: 'dashboard' }, { navKey: 'redeem' }, {}]);
    expect(filterNavByMe(items, null)).toEqual(items);
  });
  it('pickCampaignId: remembered if it still exists, else first live, else newest', () => {
    const cs = [{ id: 'a', live: false }, { id: 'b', live: true }];
    expect(pickCampaignId(cs, 'a')).toBe('a');
    expect(pickCampaignId(cs, 'gone')).toBe('b');
    expect(pickCampaignId([{ id: 'a', live: false }], null)).toBe('a');
    expect(pickCampaignId([], null)).toBe('');
  });
});

describe('plain words (UI/UX audit)', () => {
  it('unknown status codes are spelled out, never shown raw; the no-zone bucket reads "No zone"', async () => {
    const r = await import('../reports');
    expect(r.humanEnum('PAYMENT_ON_HOLD')).toBe('Payment on hold');
    expect(r.payoutLabel('PAID')).toBe('Paid');
    expect(r.payoutLabel('ON_HOLD')).toBe('On hold');
    expect(r.approvalLabel('NEEDS_REVIEW')).toBe('Needs review');
    expect(r.progressLabel('SOMETHING_NEW')).toBe('Something new');
    expect(r.deliveryLabel({ status: 'RATE_LIMITED' })).toBe('Rate limited');
    expect(r.zoneLabel('UNZONED')).toBe('No zone');
    expect(r.zoneLabel('NORTH')).toBe('NORTH');
  });
});
