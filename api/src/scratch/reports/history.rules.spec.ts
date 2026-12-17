/**
 * 1b B3 / B4 pure rules — unclaimed progress filter, delivery words (never-sent / not delivered / no report /
 * no message at all), manager chain (removed managers kept, tenant rung names), one-row-per-card history rows with
 * the masked amount, unclaimed rows without amounts; "Paid on" is a DATE (the stored IST day start), never "12:00 am".
 */
import {
  amountCell,
  deliveryText,
  HIDDEN_AMOUNT_TEXT,
  HISTORY_HEADERS,
  historyHeadersFor,
  historyRows,
  istDateOnlyText,
  istText,
  managerChainText,
  NO_MESSAGE_TEXT,
  SheetRedemption,
  UNCLAIMED_HEADERS,
  unclaimedDeliveryProblem,
  unclaimedProgressFilter,
  unclaimedHeadersFor,
  unclaimedRow,
} from './history.rules';

const NOW = Date.UTC(2026, 11, 2, 6, 30);

describe('unclaimedProgressFilter', () => {
  it('defaults to link sent / opened / UPI given', () => {
    expect(unclaimedProgressFilter(undefined)).toEqual({ progress: 'LINK_SENT,OPENED,UPI_CAPTURED' });
  });
  it('accepts a subset', () => {
    expect(unclaimedProgressFilter('OPENED')).toEqual({ progress: 'OPENED' });
  });
  it('refuses SCRATCHING / SCRATCHED loudly (never silently widened)', () => {
    const r = unclaimedProgressFilter('OPENED,SCRATCHED');
    expect(r).toEqual({ error: expect.stringContaining('Scratched') });
  });
});

describe('deliveryText / unclaimedDeliveryProblem', () => {
  it('plain words with the reason for problems', () => {
    expect(deliveryText({ status: 'DELIVERED', error: null })).toBe('Delivered');
    expect(deliveryText({ status: 'FAILED', error: 'Not delivered: Number blocked' })).toBe('Failed — Not delivered: Number blocked');
    expect(deliveryText({ status: 'NEVER_SENT', error: 'Never sent (x)' })).toBe('Never sent — Never sent (x)');
    expect(deliveryText({ status: 'NO_REPORT', error: 'Sent, but no delivery report' })).toMatch(/^No delivery report after 24 h — /);
    expect(deliveryText({ status: 'SENT_UNTRACKED', error: null })).toBe('Sent — delivery not tracked');
    expect(deliveryText(undefined)).toBe(NO_MESSAGE_TEXT);
  });
  it('owner 2026-12-07: a problem only when the current link reached the outlet on NO channel', () => {
    // reached on one channel (the other skipped by a single-channel resend, or failed) ⇒ fine
    expect(unclaimedDeliveryProblem([{ channel: 'WHATSAPP', problem: false }])).toBe(false);
    expect(unclaimedDeliveryProblem([{ channel: 'WHATSAPP', problem: false }, { channel: 'SMS', problem: false }])).toBe(false);
    expect(unclaimedDeliveryProblem([{ channel: 'WHATSAPP', problem: false }, { channel: 'SMS', problem: true }])).toBe(false);
    // every channel failed, or nothing carried the current link ⇒ problem
    expect(unclaimedDeliveryProblem([{ channel: 'WHATSAPP', problem: true }, { channel: 'SMS', problem: true }])).toBe(true);
    expect(unclaimedDeliveryProblem([{ channel: 'SMS', problem: true }])).toBe(true);
    expect(unclaimedDeliveryProblem([])).toBe(true);
  });
});

describe('managerChainText', () => {
  const edges = [
    { id: 'N', reportingToId: null, isActive: true, deletedAt: null },
    { id: 'Z', reportingToId: 'N', isActive: true, deletedAt: null },
    { id: 'A', reportingToId: 'Z', isActive: false, deletedAt: new Date() },
    { id: 'X', reportingToId: 'A', isActive: true, deletedAt: null },
  ];
  const people = new Map(
    [
      ['N', 'NSM', null],
      ['Z', 'ZNM', null],
      ['A', 'ASM', new Date()],
      ['X', 'XSR', null],
    ].map(([id, code, del]) => [id as string, { id: id as string, employeeCode: `E-${id}`, deletedAt: del as Date | null, user: { name: `Person ${id}` }, hierarchyLevel: { code: code as string } }]),
  );
  it('nearest first, removed managers kept and marked', () => {
    expect(managerChainText('acme', 'X', edges, people)).toBe('ASM: Person A (E-A) (removed) › ZNM: Person Z (E-Z) › NSM: Person N (E-N)');
  });
  it("the tenant's rung names (Bajaj: ZNM ⇒ ZH)", () => {
    expect(managerChainText('bajaj', 'X', edges, people)).toContain('ZH: Person Z (E-Z)');
  });
  it('nobody above ⇒ empty', () => {
    expect(managerChainText('acme', 'N', edges, people)).toBe('');
  });
});

const red = (over: Partial<SheetRedemption> = {}): SheetRedemption => ({
  ref: 'SC-DIW-000001',
  createdAt: new Date(NOW - 3 * 86_400_000),
  outletCode: '=HYPERLINK("x")',
  outletName: 'Sharma',
  inList: false,
  outletMobile: '9876543210',
  club: { name: 'Gold' },
  cardCount: 2,
  casesBefore: '0',
  casesAfter: '12.5',
  outletProgress: 'OPENED',
  firstOpenedAt: new Date(NOW - 86_400_000),
  upiCaptured: false,
  scratchCompletedAt: null,
  linkIssuedAt: new Date(NOW - 3 * 86_400_000),
  linkSendCount: 2,
  zoneLabel: 'Person Z · E-Z',
  redeemedBy: { name: 'Rep', employeeCode: 'E-X', levelCode: 'XSR', removed: true },
  managers: 'ASM: A',
  cards: [
    { id: 'c1', cardNumber: 'PL-1', slot: 1, revealedAt: new Date(NOW), amountPaise: '5000', amountHidden: false, approvalStatus: 'APPROVED', payoutStatus: 'PAID' },
    { id: 'c2', cardNumber: 'PL-2', slot: 2, revealedAt: null, amountPaise: null, amountHidden: true, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ],
  delivery: [{ channel: 'WHATSAPP', status: 'DELIVERED', error: null }],
  ...over,
});

/** How the payout import stores a "Paid on" date: the start of that IST day (tds.helpers istDayStartInstant). */
const istDayStart = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d) - 330 * 60_000);

describe('istDateOnlyText', () => {
  it('an IST day start → the date only (no made-up 12:00 am)', () => {
    expect(istDateOnlyText(istDayStart(2026, 12, 3))).toBe('3 Dec 2026');
    expect(istDateOnlyText(istDayStart(2026, 12, 3).toISOString())).toBe('3 Dec 2026');
    expect(istText(istDayStart(2026, 12, 3))).toMatch(/12:00\s*am/i); // what the column used to say
  });
  it('a real time of day is never hidden — the full date + time is kept', () => {
    const t = new Date(Date.UTC(2026, 11, 3, 6, 34)); // 3 Dec 2026, 12:04 pm IST
    expect(istDateOnlyText(t)).toBe(istText(t));
    expect(istDateOnlyText(t)).toMatch(/12:04/);
  });
  it('none / invalid → empty', () => {
    expect(istDateOnlyText(null)).toBe('');
    expect(istDateOnlyText(undefined)).toBe('');
    expect(istDateOnlyText('not a date')).toBe('');
  });
});

describe('historyRows (B3)', () => {
  const extras = new Map([
    ['c1', { approvedAt: new Date(NOW), approvalRemark: 'ok', approvalSubRemark: 'checked', utr: 'UTR123', paidAt: new Date(NOW), payoutFailureReason: null }],
  ]);
  it('one row per card, header-aligned; hidden amount is text, visible amount is ₹ number', () => {
    const rows = historyRows('acme', red(), extras);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toHaveLength(HISTORY_HEADERS.length);
    const col = (h: (typeof HISTORY_HEADERS)[number]) => HISTORY_HEADERS.indexOf(h);
    expect(rows[0][col('Amount (₹)')]).toBe(50);
    expect(rows[1][col('Amount (₹)')]).toBe(HIDDEN_AMOUNT_TEXT);
    expect(rows[0][col('UTR')]).toBe('UTR123');
    expect(rows[0][col('Approval remark')]).toBe('ok — checked');
    expect(rows[1][col('UTR')]).toBe('');
    expect(rows[1][col('Scratched on (IST)')]).toBe('Not yet');
    expect(rows[0][col('In outlet list')]).toBe('NOT IN LIST');
    expect(rows[0][col('Redeemed by')]).toBe('Rep (removed)');
    expect(rows[0][col('SMS link')]).toBe(NO_MESSAGE_TEXT);
    expect(rows[0][col('WhatsApp link')]).toBe('Delivered');
  });
  it('"Paid on (IST)" is the paid DATE only; other date columns keep their time', () => {
    const x = new Map([['c1', { approvedAt: new Date(NOW), approvalRemark: null, approvalSubRemark: null, utr: 'U', paidAt: istDayStart(2026, 12, 3), payoutFailureReason: null }]]);
    const rows = historyRows('acme', red(), x);
    const col = (h: (typeof HISTORY_HEADERS)[number]) => HISTORY_HEADERS.indexOf(h);
    expect(rows[0][col('Paid on (IST)')]).toBe('3 Dec 2026');
    expect(rows[0][col('Approved / rejected on (IST)')]).toBe(istText(new Date(NOW)));
    expect(String(rows[0][col('Approved / rejected on (IST)')])).toMatch(/\d:\d\d/);
    expect(rows[1][col('Paid on (IST)')]).toBe('');
  });
  it('SALES rows leave out the head-office-only columns (approval remark, payout failure reason), aligned to their headers', () => {
    const x = new Map([['c1', { approvedAt: new Date(NOW), approvalRemark: 'HO only', approvalSubRemark: null, utr: 'U', paidAt: null, payoutFailureReason: 'frozen' }]]);
    const headers = historyHeadersFor(false);
    expect(headers).not.toContain('Approval remark');
    expect(headers).not.toContain('Payout failure reason');
    expect(historyHeadersFor(true)).toEqual([...HISTORY_HEADERS]);
    const rows = historyRows('acme', red(), x, { internal: false });
    for (const r of rows) expect(r).toHaveLength(headers.length);
    expect(JSON.stringify(rows)).not.toMatch(/HO only|frozen/);
    expect(rows[0][headers.indexOf('UTR')]).toBe('U');
  });
  it('B5b: the 194R column carries the card state (head-office only — SALES files leave it out)', () => {
    const x = new Map([['c1', { approvedAt: null, approvalRemark: null, approvalSubRemark: null, utr: 'U', paidAt: null, payoutFailureReason: null, tds194R: '194R row voided outside scratch — the card is still paid' }]]);
    const rows = historyRows('acme', red(), x);
    expect(rows[0][HISTORY_HEADERS.indexOf('194R (Off-portal payments)')]).toMatch(/voided outside scratch/);
    expect(historyHeadersFor(false)).not.toContain('194R (Off-portal payments)');
    expect(JSON.stringify(historyRows('acme', red(), x, { internal: false }))).not.toMatch(/voided outside/);
  });
  it('a redemption with no cards still gets one loud row', () => {
    const rows = historyRows('acme', red({ cards: [] }), new Map());
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).toBe('No card on record');
  });
  it('amountCell never shows a hidden amount even if a value slipped through', () => {
    expect(amountCell({ amountPaise: '777700', amountHidden: true })).toBe(HIDDEN_AMOUNT_TEXT);
  });
});

describe('unclaimedRow (B4)', () => {
  it('no amount column at all; days waiting since the REDEMPTION (not the last resend); never-sent channel spelled out', () => {
    const r = unclaimedRow('acme', red({ createdAt: new Date(NOW - 5 * 86_400_000), linkIssuedAt: new Date(NOW - 1000) }), NOW);
    expect(Object.keys(r)).toEqual([...UNCLAIMED_HEADERS]);
    expect(Object.keys(r).some((k) => /amount/i.test(k))).toBe(false);
    expect(r['Days waiting (since redeemed)']).toBe(5);
    expect(r['SMS link']).toBe(NO_MESSAGE_TEXT);
    expect(r['Outlet progress']).toBe('Opened');
  });
  it('SALES (owner 2026-12-07): no WhatsApp / SMS delivery columns — in the headers or the row', () => {
    expect(unclaimedHeadersFor(false)).not.toContain('WhatsApp link');
    expect(unclaimedHeadersFor(false)).not.toContain('SMS link');
    expect(unclaimedHeadersFor(true)).toEqual([...UNCLAIMED_HEADERS]);
    const r = unclaimedRow('acme', red({ delivery: null }), NOW, { internal: false });
    expect(Object.keys(r)).toEqual(unclaimedHeadersFor(false));
  });
});

describe('history SALES files: no delivery columns (owner 2026-12-07)', () => {
  it('historyHeadersFor(false) drops WhatsApp / SMS link; rows stay aligned', () => {
    const headers = historyHeadersFor(false);
    expect(headers).not.toContain('WhatsApp link');
    expect(headers).not.toContain('SMS link');
    const rows = historyRows('acme', red({ delivery: null }), new Map(), { internal: false });
    for (const row of rows) expect(row).toHaveLength(headers.length);
    expect(JSON.stringify(rows)).not.toContain(NO_MESSAGE_TEXT);
  });
});

describe('"Outlet beats + ISR mapping" columns (owner 2026-12-08)', () => {
  it('switch ON: "Beat name" + "Mapped ISR" right after "Outlet name", for internal and SALES files; OFF unchanged', () => {
    for (const internal of [true, false]) {
      const off = historyHeadersFor(internal);
      const on = historyHeadersFor(internal, true);
      const at = off.indexOf('Outlet name');
      expect(on).toEqual([...off.slice(0, at + 1), 'Beat name', 'Mapped ISR', ...off.slice(at + 1)]);
      const r = red({ beatName: 'Andheri Mon', mappedIsr: 'Ravi · ISR1' });
      const rows = historyRows('acme', r, new Map(), { internal, mapping: true });
      expect(rows[0]).toHaveLength(on.length);
      expect(rows[0][on.indexOf('Beat name')]).toBe('Andheri Mon');
      expect(rows[0][on.indexOf('Mapped ISR')]).toBe('Ravi · ISR1');
      // the cells after the insert are unchanged (still line up with their headers)
      const plain = historyRows('acme', r, new Map(), { internal });
      expect(rows[0][on.indexOf('Link last sent (IST)')]).toBe(plain[0][off.indexOf('Link last sent (IST)')]);
      expect(plain[0]).toHaveLength(off.length);
    }
    expect(historyRows('acme', red({ beatName: null, mappedIsr: null }), new Map(), { internal: true, mapping: true })[0][historyHeadersFor(true, true).indexOf('Mapped ISR')]).toBe('Unmapped');
  });

  it('a no-ID outlet reads "— (new, no ID yet)" in the Outlet ID cell', () => {
    expect(historyRows('acme', red({ outletCode: '' }), new Map())[0][HISTORY_HEADERS.indexOf('Outlet ID')]).toBe('— (new, no ID yet)');
  });
});

describe('history Excel follows the campaign measure (scratch/measure.ts, owner 2026-12-17)', () => {
  it('CASES (default): the headers and cells are exactly as before', () => {
    expect(historyHeadersFor(true)).toEqual(historyHeadersFor(true, false, 'CASES'));
    expect(historyHeadersFor(true)).toContain('Cases before');
    const h = historyHeadersFor(true);
    const row = historyRows('acme', red(), new Map())[0];
    expect(row[h.indexOf('Cases before')]).toBe('0');
    expect(row[h.indexOf('Cases after')]).toBe('12.5');
  });
  it('VALUE_INR: "Purchase value before / after (₹)" in the same columns, written as numbers', () => {
    for (const internal of [true, false]) {
      for (const mapping of [false, true]) {
        const h = historyHeadersFor(internal, mapping, 'VALUE_INR');
        expect(h).not.toContain('Cases before');
        expect(h.length).toBe(historyHeadersFor(internal, mapping).length);
        const b = h.indexOf('Purchase value before (₹)');
        expect(b).toBe(historyHeadersFor(internal, mapping).indexOf('Cases before'));
        expect(h[b + 1]).toBe('Purchase value after (₹)');
        const row = historyRows('acme', red({ casesBefore: '15000', casesAfter: '100000.5' }), new Map(), { internal, mapping, measure: 'VALUE_INR' })[0];
        expect(row.length).toBe(h.length);
        expect(row[b]).toBe(15000);
        expect(row[b + 1]).toBe(100000.5);
      }
    }
  });
});
