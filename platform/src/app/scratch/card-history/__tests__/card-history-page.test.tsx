/// <reference types="vitest/globals" />
/**
 * /scratch/card-history: search + filters reach the API, results list, click a card → its trail (oldest first, plain
 * words), SALES masking is shown as the server sent it, a rep with nobody below gets a plain message (no request),
 * honest empty / error states; plus the pure plain-words helpers.
 * Run: npx vitest run src/app/scratch/card-history --maxWorkers=2 --minWorkers=1
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import {
  amountText,
  cardHistoryQuery,
  eventText,
  LONE_REP_TEXT,
  ZONE_NOT_SET_TEXT,
  personLabel,
  stageLabel,
  type CardActionRow,
  type CardHistoryDetail,
  type CardHistoryRow,
  type TrailEvent,
} from '@/lib/scratch/card-history';

const SEARCH = 'Card number, person, outlet ID or ref';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const nav = { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: true, cardHistory: true };
const meOf = (over: Partial<ScratchMe>): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [campaign], nav, ...over,
});
const salesMe = (hasTeam: boolean) =>
  meOf({ role: 'SALES_SO', kind: 'SALES', seesAmounts: false, canExport: false, sales: { salesUserId: 'su-S', name: 'Sam', employeeCode: 'E-S', levelCode: 'SO', levelName: 'SO', hasTeam, teamSize: hasTeam ? 2 : 0 } });

const P = (id: string, name: string, removed = false) => ({ id, name, employeeCode: `E-${id}`, levelCode: null, removed });
const row = (over: Partial<CardHistoryRow> = {}): CardHistoryRow => ({
  id: 'c1', cardNumber: 'DIW-AAAA1111', club: { id: 'club1', name: 'Gold' }, status: 'ISSUED', stage: 'WITH_OUTLET', holder: null,
  outlet: { code: '123456', name: 'Sharma Stores' }, ref: 'SC-DIW-000001', amountPaise: '5000', amountHidden: false,
  createdAt: '2026-12-01T05:00:00.000Z', lastChangedAt: '2026-12-02T05:00:00.000Z', ...over,
});
const trail: TrailEvent[] = [
  { type: 'CREATED', at: '2026-12-01T05:00:00.000Z', dateOnly: false, by: 'Gifsy (Gita)', batch: { source: 'FORM', fileName: null } },
  { type: 'ALLOCATED', at: '2026-12-01T06:00:00.000Z', dateOnly: false, by: 'Hema (head office)', from: null, to: P('X', 'Ravi'), route: [null, P('N', 'Nina'), P('S', 'Sam'), P('X', 'Ravi')], routeKnown: true },
  { type: 'RETRIEVED', at: '2026-12-01T07:00:00.000Z', dateOnly: false, by: 'Sam', from: P('X', 'Ravi'), to: P('S', 'Sam'), route: [P('X', 'Ravi'), P('S', 'Sam')], routeKnown: true },
  { type: 'REDEEMED', at: '2026-12-01T08:00:00.000Z', dateOnly: false, by: 'Sam', rep: P('S', 'Sam'), outlet: { code: '123456', name: 'Sharma Stores' }, ref: 'SC-DIW-000001', amountPaise: '5000', amountHidden: false },
  { type: 'SCRATCHED', at: '2026-12-01T09:00:00.000Z', dateOnly: false, by: null, amountPaise: '5000', amountHidden: false },
  { type: 'APPROVED', at: '2026-12-01T10:00:00.000Z', dateOnly: false, by: 'Hema (head office)', remark: 'Checked' },
  { type: 'PAYMENT_FILE', at: '2026-12-02T05:00:00.000Z', dateOnly: false, by: 'Gifsy (Gita)', file: 'PAY-DIW-3' },
  { type: 'PAID', at: '2026-12-02T06:00:00.000Z', dateOnly: false, by: 'Gifsy (Gita)', file: 'PAY-DIW-3', utr: 'UTR123', paidOn: '2026-12-01T18:30:00.000Z' },
];

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
let items: CardHistoryRow[];
let detail: CardHistoryDetail;
let listFails = false;
let detailFails = false;
let detailGate: Promise<void> | null = null;
let actions: CardActionRow[] = [];
let actionTypes: string[] = [];
const page = (me: ScratchMe) => (
  <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => {} }}>
    <Page />
  </ScratchMeContext.Provider>
);

beforeEach(() => {
  items = [row(), row({ id: 'c2', cardNumber: 'DIW-BBBB2222', stage: 'HELD', status: 'HELD', holder: P('X', 'Ravi'), outlet: null, ref: null, amountPaise: null })];
  detail = { campaign: { id: 'camp1', name: 'Diwali', code: 'DIW' }, seesAmounts: true, card: row({ stage: 'PAID' }), trail };
  listFails = false;
  detailFails = false;
  detailGate = null;
  actions = [];
  actionTypes = [];
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string) => {
    if (url.includes('/card-history/actions')) {
      return json({ campaign: detail.campaign, scope: 'all', types: actionTypes, items: actions, nextCursor: null });
    }
    if (/\/card-history\/[^?]+/.test(url)) {
      if (detailGate) await detailGate;
      return detailFails ? json('That card is not in this campaign, or it was never with you or your team.', false, 404) : json(detail);
    }
    if (url.includes('/card-history')) {
      if (listFails) return json('Database timeout', false, 500);
      return json({ campaign: detail.campaign, scope: 'all', seesAmounts: true, total: items.length, items, nextCursor: null });
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

describe('/scratch/card-history', () => {
  it('lists cards with where each one is now; clicking a card shows its trail, oldest first, in plain words', async () => {
    render(page(meOf({})));
    const first = await screen.findByTestId('card-DIW-AAAA1111');
    expect(first).toHaveTextContent('With an outlet (not scratched)');
    expect(first).toHaveTextContent('Sharma Stores (123456) · SC-DIW-000001');
    expect(screen.getByTestId('card-DIW-BBBB2222')).toHaveTextContent('With Ravi (E-X)');
    expect(screen.getByText(/2 cards · showing 2/)).toBeInTheDocument();

    fireEvent.click(first);
    const panel = await screen.findByTestId('card-trail');
    await waitFor(() => expect(within(panel).getAllByTestId('trail-step')).toHaveLength(8));
    const steps = within(panel).getAllByTestId('trail-step').map((s) => s.textContent ?? '');
    expect(steps[0]).toMatch(/Card created.*by Gifsy \(Gita\).*Created in the portal/);
    expect(steps[1]).toMatch(/Given to Ravi \(E-X\).*by Hema \(head office\).*From Campaign pool.*Passed through: Campaign pool → Nina \(E-N\) → Sam \(E-S\) → Ravi \(E-X\)/);
    expect(steps[2]).toMatch(/Taken back from Ravi \(E-X\).*Now with Sam \(E-S\)/);
    expect(steps[3]).toMatch(/Sent to outlet Sharma Stores \(123456\).*Ref SC-DIW-000001 · redeemed by Sam/);
    expect(steps[4]).toMatch(/The outlet scratched the card.*Won ₹50/);
    expect(steps[5]).toMatch(/Approved for payment.*Remark: Checked/);
    expect(steps[6]).toMatch(/Put in payment file PAY-DIW-3/);
    expect(steps[7]).toMatch(/Paid to the outlet.*UTR UTR123 · Paid on 2 Dec 2026/);
    expect(urls().some((u) => u.endsWith('/api/scratch/campaigns/camp1/card-history/c1'))).toBe(true);
    expect(within(panel).getByRole('heading', { name: 'DIW-AAAA1111' })).toHaveFocus();
  });

  it('search + filters reach the API; a search that finds one card opens it straight away', async () => {
    render(page(meOf({})));
    await screen.findByTestId('card-DIW-AAAA1111');
    items = [row()];
    const cards = screen.getByRole('tabpanel', { name: 'Cards' });
    fireEvent.change(within(cards).getByLabelText(SEARCH), { target: { value: 'AAAA1111' } });
    fireEvent.change(within(cards).getByLabelText('Club'), { target: { value: 'club1' } });
    fireEvent.change(within(cards).getByLabelText('Where the card is now'), { target: { value: 'WITH_OUTLET' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(urls().some((u) => u.includes('q=AAAA1111') && u.includes('clubId=club1') && u.includes('stage=WITH_OUTLET'))).toBe(true));
    expect(await screen.findByTestId('card-trail')).toBeInTheDocument();
  });

  it('SALES: an amount the server withheld reads "Hidden until scratched" — the page never shows a value it was not sent', async () => {
    items = [row({ amountPaise: null, amountHidden: true })];
    detail = {
      ...detail,
      seesAmounts: false,
      card: row({ amountPaise: null, amountHidden: true }),
      trail: [{ ...trail[3], amountPaise: null, amountHidden: true }],
    };
    render(page(salesMe(true)));
    const r = await screen.findByTestId('card-DIW-AAAA1111');
    expect(r).toHaveTextContent('Hidden until scratched');
    expect(screen.getByText(/Cards that are or were with you or your team/)).toBeInTheDocument();
    fireEvent.click(r);
    const panel = await screen.findByTestId('card-trail');
    expect(await within(panel).findByText('Prize value: hidden until the outlet scratches.')).toBeInTheDocument();
    expect(panel).not.toHaveTextContent('₹');
  });

  it('a rep with nobody below them is told plainly and nothing is requested', async () => {
    render(page(salesMe(false)));
    expect(await screen.findByText(LONE_REP_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('honest empty and error states (list + one card)', async () => {
    items = [];
    const { unmount } = render(page(meOf({})));
    expect(await screen.findByText('No cards have been created in this campaign yet.')).toBeInTheDocument();
    unmount();

    listFails = true;
    const second = render(page(meOf({})));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database timeout');
    listFails = false;
    items = [row()];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('card-DIW-AAAA1111')).toBeInTheDocument();
    second.unmount();

    items = [row(), row({ id: 'c2', cardNumber: 'DIW-BBBB2222' })];
    detailFails = true;
    render(page(meOf({})));
    fireEvent.click(await screen.findByTestId('card-DIW-AAAA1111'));
    const panel = await screen.findByTestId('card-trail');
    expect(await within(panel).findByRole('alert')).toHaveTextContent('never with you or your team');
  });

  it('a search that matches nothing says so', async () => {
    render(page(meOf({})));
    await screen.findByTestId('card-DIW-AAAA1111');
    items = [];
    fireEvent.change(screen.getByLabelText(SEARCH), { target: { value: 'ZZZ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText(/No cards match this search/)).toBeInTheDocument();
  });
});

describe('card-history helpers', () => {
  it('query string carries only the filled filters', () => {
    expect(cardHistoryQuery({ q: '  ', clubId: '', stage: '' })).toBe('');
    expect(cardHistoryQuery({ q: ' Asha ', stage: 'PAID' }, { cursor: 'DIW-A', limit: 25 })).toBe('?q=Asha&stage=PAID&cursor=DIW-A&limit=25');
  });

  it('people, pool and amounts in plain words', () => {
    expect(personLabel(null)).toBe('Campaign pool');
    expect(personLabel(P('R', 'Rita', true))).toBe('Rita (E-R) — removed from the team');
    expect(personLabel({ ...P('R', 'Ravi'), levelCode: 'SO', levelLabel: 'SO' })).toBe('Ravi (E-R) · SO');
    expect(personLabel({ ...P('', 'x'), outside: true })).toBe('Outside your team');
    expect(stageLabel('WITH_MANAGERS')).toBe('Outside your team (with a manager above you)');
    expect(amountText({ amountPaise: null, amountHidden: true, ref: 'SC-1' })).toBe('Hidden until scratched');
    expect(amountText({ amountPaise: null, amountHidden: true })).toMatch(/^Not drawn yet/); // no outlet yet
    expect(amountText({ amountPaise: null, amountHidden: false, ref: 'SC-1' })).toBe('Not recorded');
    expect(amountText({ amountPaise: '12345', amountHidden: false })).toBe('₹123.45');
  });

  it('a retrieval whose route was not recorded says so; a failed payment shows the reason + returned UTR', () => {
    const r = eventText({ type: 'RETRIEVED', at: '', dateOnly: false, by: null, from: P('X', 'Ravi'), to: null, route: [P('X', 'Ravi'), null], routeKnown: false });
    expect(r.title).toBe('Taken back from Ravi (E-X)');
    expect(r.lines.join(' ')).toMatch(/Back in the campaign pool\. The exact route was not recorded/);
    const a = eventText({ type: 'ALLOCATED', at: '', dateOnly: false, by: null, from: null, to: P('X', 'Ravi'), route: [null, P('X', 'Ravi')], routeKnown: false });
    expect(a.lines.join(' ')).toMatch(/The exact route was not recorded/);
    const salesFailed = eventText({ type: 'PAYMENT_FAILED', at: '', dateOnly: false, by: null, file: 'PAY-DIW-2', reason: null }, { internal: false });
    expect(salesFailed.lines).toEqual(['Reason visible to head office only.']);
    expect(eventText({ type: 'OUTSIDE_TEAM', at: '', dateOnly: false, noTime: true, by: null, outsideKind: 'OTHER_TEAM' }).title).toBe('Moved to another team');
    expect(eventText({ type: 'OUTSIDE_TEAM', at: '', dateOnly: false, noTime: true, by: null, outsideKind: 'BEFORE' }).title).toBe('Before it reached your team');
    expect(eventText({ type: 'OUTSIDE_TEAM', at: '', dateOnly: false, noTime: true, by: null, outsideKind: 'MANAGERS' }).title).toBe('Outside your team');
    const ret = eventText({ type: 'PAYMENT_RETURNED', at: '', dateOnly: false, by: null, file: 'PAY-DIW-1', utr: 'UTR1', reason: null }, { internal: false });
    expect(ret).toEqual({ title: 'Paid, then returned by the bank (PAY-DIW-1)', lines: ['Returned UTR UTR1', 'Reason visible to head office only.'] });
    const cor = eventText({ type: 'PAYMENT_CORRECTED', at: '', dateOnly: false, by: null, utr: 'UTR2', paidOn: '2026-12-02' });
    expect(cor).toEqual({ title: 'Payment failed earlier — corrected to paid', lines: ['UTR UTR2', 'Paid on 2 Dec 2026'] });
    const f = eventText({ type: 'PAYMENT_FAILED', at: '', dateOnly: false, by: null, file: 'PAY-DIW-2', reason: 'Invalid UPI', utr: 'R1' });
    expect(f).toEqual({ title: 'Payment failed (PAY-DIW-2)', lines: ['Reason: Invalid UPI', 'Returned UTR R1'] });
  });
});

describe('/scratch/card-history — audit fixes', () => {
  it('closing the trail while it is still loading never lets the late reply reopen it; focus goes back to the row', async () => {
    let release!: () => void;
    detailGate = new Promise<void>((r) => (release = r));
    render(page(meOf({})));
    const first = await screen.findByTestId('card-DIW-AAAA1111');
    fireEvent.click(first);
    const panel = await screen.findByTestId('card-trail');
    expect(first).toHaveAttribute('aria-current', 'true');
    fireEvent.click(within(panel).getByRole('button', { name: /Back to the list/ }));
    expect(screen.queryByTestId('card-trail')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('card-DIW-AAAA1111')).toHaveFocus());
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('card-trail')).not.toBeInTheDocument();
  });

  it('a new search also closes an open trail', async () => {
    render(page(meOf({})));
    fireEvent.click(await screen.findByTestId('card-DIW-AAAA1111'));
    await screen.findByTestId('card-trail');
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.queryByTestId('card-trail')).not.toBeInTheDocument();
  });

  it('SALES: a card now with another team says only that; its trail ends with "Moved to another team"', async () => {
    items = [row({ stage: 'OTHER_TEAM', otherTeam: true, status: null, outlet: null, ref: null, amountPaise: null, amountHidden: true, lastChangedAt: null })];
    detail = {
      ...detail,
      seesAmounts: false,
      card: items[0],
      trail: [trail[0], trail[1], { type: 'OUTSIDE_TEAM', at: '2026-12-01T06:00:00.000Z', dateOnly: false, noTime: true, by: null, outsideKind: 'OTHER_TEAM' }],
    };
    render(page(salesMe(true)));
    const r = await screen.findByTestId('card-DIW-AAAA1111');
    expect(r).toHaveTextContent('With another team');
    expect(r).not.toHaveTextContent(/Hidden|Not drawn|Last change|Outlet/);
    fireEvent.click(r);
    const panel = await screen.findByTestId('card-trail');
    const steps = await within(panel).findAllByTestId('trail-step');
    expect(steps[2]).toHaveTextContent('Moved to another team');
    // B1: no date / time on the hidden step (it would tell when another team acted)
    expect(steps[2]).not.toHaveTextContent(/\d{4}|\d:\d\d/);
    expect(steps[2].querySelector('time')).toBeNull();
    expect(panel).not.toHaveTextContent('Amount');
  });

  it('whitespace-only search = no search (the "no cards yet" message, no q sent); the count region stays mounted', async () => {
    items = [];
    render(page(meOf({})));
    expect(screen.getByTestId('card-count')).toBeInTheDocument();
    await screen.findByText('No cards have been created in this campaign yet.');
    fireEvent.change(screen.getByLabelText(SEARCH), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('No cards have been created in this campaign yet.');
    expect(urls().some((u) => u.includes('q='))).toBe(false);
  });

  it('each row shows its last change and the sort is stated', async () => {
    render(page(meOf({})));
    const first = await screen.findByTestId('card-DIW-AAAA1111');
    expect(first).toHaveTextContent('Last change 2 Dec 2026');
    expect(screen.getByTestId('card-count')).toHaveTextContent('sorted by card number');
  });
});

describe('/scratch/card-history — All actions tab', () => {
  const act = (over: Partial<CardActionRow> = {}): CardActionRow => ({
    key: 'M:m1:c1', at: '2026-12-01T06:00:00.000Z', type: 'ALLOCATED', card: { id: 'c1', cardNumber: 'DIW-AAAA1111' }, club: { id: 'club1', name: 'Gold' },
    from: { kind: 'PERSON', person: { ...P('', 'x'), outside: true } }, to: { kind: 'PERSON', person: { ...P('X', 'Ravi'), levelCode: 'SO', levelLabel: 'SO' } },
    by: 'Hema (head office)', utr: null, ...over,
  });

  it('the old columns, newest first; filters reach the API; a card number opens its trail', async () => {
    actions = [act(), act({ key: 'O:l1', type: 'PAID', from: { kind: 'FILE', file: 'PAY-DIW-3' }, to: { kind: 'OUTLET', code: '123456', name: 'Sharma Stores', ref: 'SC-DIW-000001' }, by: null, utr: 'UTR9' })];
    render(page(meOf({})));
    await screen.findByTestId('card-DIW-AAAA1111');
    expect(urls().some((u) => u.includes('/actions'))).toBe(false); // not loaded until opened
    fireEvent.click(screen.getByRole('tab', { name: 'All actions' }));
    const rows = await screen.findAllByTestId('action-row');
    expect(rows[0]).toHaveTextContent('DIW-AAAA1111');
    expect(rows[0]).toHaveTextContent('Given');
    expect(rows[0]).toHaveTextContent('Outside your team → Ravi (E-X) · SO');
    expect(rows[0]).toHaveTextContent('Hema (head office)');
    expect(rows[1]).toHaveTextContent('Payment file PAY-DIW-3 → Outlet Sharma Stores (123456) · SC-DIW-000001');
    expect(rows[1]).toHaveTextContent('UTR UTR9');
    const panel = screen.getByRole('tabpanel', { name: 'All actions' });
    fireEvent.change(within(panel).getByLabelText('Action'), { target: { value: 'PAID' } });
    fireEvent.change(within(panel).getByLabelText('Person (name or employee code)'), { target: { value: 'Ravi' } });
    fireEvent.change(within(panel).getByLabelText('From'), { target: { value: '2026-12-01' } });
    fireEvent.change(within(panel).getByLabelText('To'), { target: { value: '2026-12-02' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(urls().some((u) => u.includes('/actions?') && u.includes('type=PAID') && u.includes('person=Ravi') && u.includes('from=2026-12-01') && u.includes('to=2026-12-02'))).toBe(true));
    const fresh = await screen.findAllByTestId('action-row');
    fireEvent.click(within(fresh[0]).getByRole('button', { name: 'DIW-AAAA1111' }));
    expect(await screen.findByTestId('card-trail')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Cards' })).toHaveAttribute('aria-selected', 'true');
  });

  it('reversed dates are refused inline; SALES get no "Created" action', async () => {
    render(page(salesMe(true)));
    fireEvent.click(await screen.findByRole('tab', { name: 'All actions' }));
    const panel = screen.getByRole('tabpanel', { name: 'All actions' });
    const options = within(within(panel).getByLabelText('Action')).getAllByRole('option').map((o) => o.textContent);
    expect(options).not.toContain('Created');
    fireEvent.change(within(panel).getByLabelText('From'), { target: { value: '2026-12-05' } });
    fireEvent.change(within(panel).getByLabelText('To'), { target: { value: '2026-12-01' } });
    expect(within(panel).getByRole('alert')).toHaveTextContent('“From” is after “To”');
    expect(await within(panel).findByText('No card has been with you or your team yet.')).toBeInTheDocument();
  });

  it('Gifsy redemption fixes: the feed shows "Deleted / Edited by Gifsy" with the note, and the filter offers them once the server lists them', async () => {
    actionTypes = ['ALLOCATED', 'REDEMPTION_DELETED', 'REDEMPTION_EDITED'];
    actions = [
      act({ key: 'D:1', type: 'REDEMPTION_DELETED', from: { kind: 'OUTLET', code: '123456', name: 'Sharma Stores', ref: 'SC-DIW-000001' }, to: { kind: 'PERSON', person: P('X', 'Ravi') }, by: 'Gifsy (Gita)', note: 'Deleted by Gifsy: wrong outlet' }),
      act({ key: 'E:1', type: 'REDEMPTION_EDITED', by: 'Gifsy (Gita)', note: 'Edited by Gifsy: mobile typo' }),
      act({ key: 'M:2', note: null }),
    ];
    render(page(meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY' })));
    fireEvent.click(await screen.findByRole('tab', { name: 'All actions' }));
    const rows = await screen.findAllByTestId('action-row');
    expect(rows[0]).toHaveTextContent('Deleted by Gifsy');
    expect(within(rows[0]).getByTestId('action-note')).toHaveTextContent('Deleted by Gifsy: wrong outlet');
    expect(within(rows[1]).getByTestId('action-note')).toHaveTextContent('Edited by Gifsy: mobile typo');
    expect(within(rows[2]).queryByTestId('action-note')).toBeNull();
    const panel = screen.getByRole('tabpanel', { name: 'All actions' });
    const options = within(within(panel).getByLabelText('Action')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(expect.arrayContaining(['Deleted by Gifsy', 'Edited by Gifsy']));
  });

  it('the filter does not offer the Gifsy fixes when the server does not list them', async () => {
    render(page(meOf({})));
    fireEvent.click(await screen.findByRole('tab', { name: 'All actions' }));
    const panel = screen.getByRole('tabpanel', { name: 'All actions' });
    await within(panel).findByText('Nothing has happened to any card in this campaign yet.');
    const options = within(within(panel).getByLabelText('Action')).getAllByRole('option').map((o) => o.textContent);
    expect(options).not.toContain('Deleted by Gifsy');
  });
});

describe('card trail — Gifsy redemption fixes', () => {
  it('REDEMPTION_DELETED and REDEMPTION_EDITED render in plain words with the reason, ref, who it went back to and the change lines', async () => {
    detail = {
      ...detail,
      card: row({ stage: 'HELD', status: 'HELD', holder: P('X', 'Ravi'), outlet: null, ref: null, amountPaise: null }),
      trail: [
        trail[3],
        { type: 'REDEMPTION_EDITED', at: '2026-12-01T09:00:00.000Z', dateOnly: false, by: 'Gifsy (Gita)', reason: 'mobile typo', ref: 'SC-DIW-000001', changes: ['Mobile 98xxxxxx01 → 98xxxxxx02', 'Outlet 10001 → 10002'] },
        { type: 'REDEMPTION_DELETED', at: '2026-12-01T10:00:00.000Z', dateOnly: false, by: 'Gifsy (Gita)', reason: 'wrong outlet', ref: 'SC-DIW-000001', returnedTo: { name: 'Ravi Kumar' } },
      ],
    };
    render(page(meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY' })));
    fireEvent.click(await screen.findByTestId('card-DIW-AAAA1111'));
    const panel = await screen.findByTestId('card-trail');
    await waitFor(() => expect(within(panel).getAllByTestId('trail-step')).toHaveLength(3));
    const steps = within(panel).getAllByTestId('trail-step').map((s) => s.textContent ?? '');
    expect(steps[1]).toMatch(/Edited by Gifsy: mobile typo.*by Gifsy \(Gita\).*Mobile 98xxxxxx01 → 98xxxxxx02.*Outlet 10001 → 10002.*Ref SC-DIW-000001/);
    expect(steps[2]).toMatch(/Deleted by Gifsy: wrong outlet.*Card went back to Ravi Kumar\..*Ref SC-DIW-000001/);
  });

  it('eventText: a deletion with no reason / no returnedTo still reads honestly', () => {
    const t = eventText({ type: 'REDEMPTION_DELETED', at: '', dateOnly: false, by: null, reason: null, ref: 'R1', returnedTo: null });
    expect(t.title).toBe('Deleted by Gifsy: no reason recorded');
    expect(t.lines).toEqual(['Ref R1.']);
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin ───────────────────────────────────────────────────────────────
describe('card history — the zonal admin (ZTMSE)', () => {
  const zonalMe = (set: boolean) =>
    meOf({
      role: 'ZONAL_ADMIN', kind: 'SALES', seesAmounts: false,
      sales: {
        salesUserId: 't1', name: 'Tara', employeeCode: 'T1', levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: set, teamSize: set ? 3 : 0,
        zonal: set
          ? { znmId: 'z1', zoneStatus: 'OK', label: 'ZTMSE', znm: { id: 'z1', name: 'Zeb', employeeCode: 'Z9', removed: false } }
          : { znmId: null, zoneStatus: 'NO_ZONE', label: 'ZTMSE', znm: null },
      },
    });
  it('no zone set: told to ask head office (not the lone-rep text), nothing requested', async () => {
    render(page(zonalMe(false)));
    expect(await screen.findByText(ZONE_NOT_SET_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(LONE_REP_TEXT)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('a take-back by a ZTMSE reads "Taken back by ZTMSE Tara (T1) from …"; any other take-back is unchanged', () => {
    const z = { ...P('t1', 'Tara'), employeeCode: 'T1', levelCode: 'ZONAL', levelLabel: 'ZTMSE' };
    const r = eventText({ type: 'RETRIEVED', at: '', dateOnly: false, by: null, from: P('X', 'Ravi'), to: z, route: [P('X', 'Ravi'), z], routeKnown: true });
    expect(r.title).toBe('Taken back by ZTMSE Tara (T1) from Ravi (E-X)');
    expect(r.lines[0]).toBe('Now with Tara (T1) · ZTMSE.');
    const m = eventText({ type: 'RETRIEVED', at: '', dateOnly: false, by: null, from: P('X', 'Ravi'), to: { ...P('A', 'Asha'), levelCode: 'ASM', levelLabel: 'ASM' }, route: [], routeKnown: true });
    expect(m.title).toBe('Taken back from Ravi (E-X)');
    // A ZTMSE outside the viewer's team stays "Outside your team" — no name in the title.
    const o = eventText({ type: 'RETRIEVED', at: '', dateOnly: false, by: null, from: P('X', 'Ravi'), to: { ...z, outside: true }, route: [], routeKnown: true });
    expect(o.title).toBe('Taken back from Ravi (E-X)');
  });
});
