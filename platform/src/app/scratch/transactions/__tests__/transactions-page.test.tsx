/// <reference types="vitest/globals" />
/**
 * /scratch/transactions (WP-W7): SALES see "Hidden until scratched" for unscratched cards (the server masks; the page
 * never shows a number for them), HO sees amounts; expandable cards; filters + dashboard deep links reach the API;
 * resend shows the real per-channel outcome; MIS has no action buttons; Excel only when /me allows it (ZNM / NSM SALES,
 * HO / Gifsy / MIS) and the file carries the masked label.
 * Run: npx vitest run src/app/scratch/transactions/__tests__/transactions-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import * as XLSX from 'xlsx';

const searchRef = { current: '' };
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(searchRef.current),
  usePathname: () => '/scratch/transactions',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const downloads: { blob: Blob; name: string }[] = [];
vi.mock('@/lib/download', () => ({ downloadBlob: (blob: Blob, name: string) => downloads.push({ blob, name }) }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { ScratchTxRow } from '@/lib/scratch/reports';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe => ({
  role: 'SALES_ASM', kind: 'SALES', readOnly: false, seesAmounts: false, canExport: false, sales: null, campaigns: [campaign],
  nav: { dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, unclaimed: true, reports: false },
  ...over,
});

const row = (over: Partial<ScratchTxRow> = {}): ScratchTxRow => ({
  id: 'r1', ref: 'SC-DIW-000001', createdAt: '2026-12-01T05:00:00.000Z', outletCode: '123456', outletName: 'Sharma Stores', inList: false,
  outletMobile: '9876543210', club: { id: 'club1', name: 'Gold' }, cardCount: 2, casesBefore: '0', casesAfter: '12.5', outletProgress: 'SCRATCHING',
  firstOpenedAt: null, upiCaptured: true, scratchCompletedAt: null, linkIssuedAt: '2026-12-01T05:00:00.000Z', linkSendCount: 1, zoneKey: 'su-znm-n', zoneLabel: 'Test ZNM North · PLD-ZNM',
  redeemedBy: { id: 'su1', name: 'Asha', employeeCode: 'E1', levelCode: 'XSR', removed: true },
  cards: [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, revealed: true, revealedAt: '2026-12-01T06:00:00.000Z', amountPaise: '5000', amountHidden: false, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, revealed: false, revealedAt: null, amountPaise: null, amountHidden: true, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ],
  totalAmountPaise: null, revealedAmountPaise: '5000',
  delivery: [
    { channel: 'WHATSAPP', status: 'SENT', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false },
    { channel: 'SMS', status: 'FAILED', error: 'DLT refused', at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: true },
  ],
  deliveryProblem: true, canResend: true, resendBlockedReason: null, canRotateLink: false, flags: null,
  ...over,
});
const hoRow = () => row({
  cards: row().cards.map((c) => ({ ...c, amountPaise: c.id === 'c2' ? '777700' : c.amountPaise, amountHidden: false })),
  totalAmountPaise: '782700',
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
let listItems: ScratchTxRow[];
const page = (me: ScratchMe) => (
  <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => {} }}>
    <Page />
  </ScratchMeContext.Provider>
);

beforeEach(() => {
  searchRef.current = '';
  downloads.length = 0;
  listItems = [row()];
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/redemptions/export')) return json({ campaign: { id: 'camp1', name: 'Diwali', code: 'DIW' }, scope: 'team', seesAmounts: false, generatedAt: '2026-12-01T06:00:00.000Z', total: 1, items: listItems });
    if (url.includes('/redemptions?') || url.endsWith('/redemptions')) {
      return json({ campaign, scope: 'team', seesAmounts: false, canExport: false, total: listItems.length, items: listItems, nextCursor: null });
    }
    if (url.includes('/resend') && init?.method === 'POST') {
      return json({ allSent: false, anySent: true, failures: [{ channel: 'SMS', status: 'FAILED', error: 'DLT refused' }], messages: [{ channel: 'WHATSAPP', status: 'SENT', error: null }, { channel: 'SMS', status: 'FAILED', error: 'DLT refused' }] });
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/transactions', () => {
  it('SALES: unscratched amount shows "Hidden until scratched"; the total waits; not-in-list + removed rep flagged', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(item).toHaveTextContent('Not in list');
    expect(item).toHaveTextContent('₹50.00 revealed so far (1 of 2)');
    expect(item).toHaveTextContent('Asha (removed)');
    expect(item).toHaveTextContent('SMS: Failed');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    const cards = within(item).getByRole('table', { name: 'Cards of SC-DIW-000001' });
    expect(cards).toHaveTextContent('₹50.00');
    expect(cards).toHaveTextContent('Hidden until scratched');
    expect(item).toHaveTextContent('SMS: Failed — DLT refused');
    // owner decision 2026-11-30 (plan §2): staff see the outlet mobile in full
    expect(item).toHaveTextContent('Outlet mobile 9876543210');
    expect(screen.queryByRole('button', { name: /Download Excel/ })).not.toBeInTheDocument();
  });

  it('HO: every amount and the total', async () => {
    listItems = [hoRow()];
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(item).toHaveTextContent('₹7,827.00');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).getByRole('table')).toHaveTextContent('₹7,777.00');
    expect(within(item).queryByText('Hidden until scratched')).not.toBeInTheDocument();
  });

  it('dashboard deep link (?delivery=problem&inList=false) and the filter form reach the API', async () => {
    searchRef.current = 'delivery=problem&inList=false';
    render(page(meOf({})));
    await screen.findByTestId('tx-SC-DIW-000001');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=team&inList=false&delivery=problem&limit=25');
    fireEvent.change(screen.getByLabelText('Whose'), { target: { value: 'mine' } });
    fireEvent.change(screen.getByLabelText('Outlet progress'), { target: { value: 'OPENED' } });
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=mine&progress=OPENED&q=1234&inList=false&delivery=problem&limit=25'));
  });

  it('resend: confirm, then the real per-channel outcome (amber — SMS failed with its reason)', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: /Send a new link/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(within(item).getByText(/went out on some channels only/)).toBeInTheDocument());
    expect(within(item).getByText('SMS: Failed — DLT refused', { selector: 'div[role="alert"] p' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/scratch/redemptions/r1/resend')).toBe(true);
  });

  it('delivery badges show the REAL status (§10A): waiting / delivered / read / not delivered with the reason', async () => {
    listItems = [
      row(),
      row({
        id: 'r2',
        ref: 'SC-DIW-000002',
        delivery: [
          { channel: 'WHATSAPP', status: 'READ', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false },
          { channel: 'SMS', status: 'FAILED', error: 'Not delivered: Number blocked', at: '2026-12-01T05:00:00.000Z', neverSent: false, deliveryFailed: true, problem: true },
        ],
      }),
      row({ id: 'r3', ref: 'SC-DIW-000003', delivery: [{ channel: 'WHATSAPP', status: 'DELIVERED', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false }], deliveryProblem: false }),
    ];
    render(page(meOf({})));
    const first = await screen.findByTestId('tx-SC-DIW-000001');
    expect(first).toHaveTextContent('WhatsApp: Sent — waiting for delivery report');
    const second = screen.getByTestId('tx-SC-DIW-000002');
    expect(second).toHaveTextContent('WhatsApp: Read');
    expect(second).toHaveTextContent('SMS: Failed');
    fireEvent.click(within(second).getByRole('button', { expanded: false }));
    expect(second).toHaveTextContent('SMS: Failed — Not delivered: Number blocked');
    expect(screen.getByTestId('tx-SC-DIW-000003')).toHaveTextContent('WhatsApp: Delivered');
  });

  it('MIS: no action buttons (read-only) — the reason is shown instead', async () => {
    listItems = [hoRow()];
    listItems[0] = { ...listItems[0], canResend: false, resendBlockedReason: 'View only — MIS users cannot send links.' };
    render(page(meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, seesAmounts: true, canExport: true, nav: { dashboard: true, allocate: false, redeem: false, transactions: true, setup: false, unclaimed: true, reports: false } })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).queryByRole('button', { name: /Send a new link/ })).not.toBeInTheDocument();
    expect(item).toHaveTextContent('View only — MIS users cannot send links.');
  });

  it('ZNM (canExport): Excel downloads with the masked label, never the hidden amount', async () => {
    render(page(meOf({ role: 'SALES_STATE_HEAD', canExport: true })));
    await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toMatch(/^scratch-redemptions-DIW-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const buf = await new Promise<ArrayBuffer>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result as ArrayBuffer);
      fr.readAsArrayBuffer(downloads[0].blob);
    });
    const wb = XLSX.read(new Uint8Array(buf), { type: 'array' });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets.Redemptions);
    expect(rows.map((r) => r.Amount)).toEqual(['₹50.00', 'Hidden until scratched']);
    expect(screen.getByText(/Downloaded 1 redemption \(2 card rows\)/)).toBeInTheDocument();
  });

  it('a failed list read is loud, with Retry', async () => {
    fetchMock.mockImplementationOnce(async () => json('Campaign not found.', false, 404));
    render(page(meOf({})));
    expect(await screen.findByRole('alert')).toHaveTextContent('Campaign not found.');
  });

  it('UI/UX audit: card table scrolls on a phone; plain words; the resend dialog names the outlet and ref', async () => {
    listItems = [row({ zoneKey: 'UNZONED', zoneLabel: 'No zone', cards: [{ ...row().cards[0], payoutStatus: 'ON_HOLD' }] })];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    const scroller = within(item).getByTestId('cards-scroll-SC-DIW-000001');
    expect(scroller.className).toMatch(/overflow-x-auto/);
    expect(scroller).toContainElement(within(item).getByRole('table', { name: 'Cards of SC-DIW-000001' }));
    expect(item).toHaveTextContent('zone No zone');
    expect(item).not.toHaveTextContent('UNZONED');
    expect(item).toHaveTextContent('On hold');
    expect(item).not.toHaveTextContent('ON_HOLD');
    fireEvent.click(within(item).getByRole('button', { name: /send a new link/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Sharma Stores (123456, ref SC-DIW-000001)');
  });

  describe('self-dealing flags (audit 2026-11-30 — HO / Gifsy / MIS only)', () => {
    const HO = () => meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true });
    const FLAGS = [
      { code: 'STAFF_MOBILE' as const, message: 'Outlet mobile is the phone of staff member Asha (inactive / removed).' },
      { code: 'REP_MANY_NEW_OUTLETS' as const, message: 'This rep redeemed to 4 outlets that are not in the uploaded list in this campaign.' },
    ];

    it('HO: plain-language badges with the reason as a tooltip, and the reasons spelled out when opened — never a rule code', async () => {
      listItems = [{ ...hoRow(), flags: FLAGS }, { ...hoRow(), id: 'r2', ref: 'SC-DIW-000002', flags: [] }];
      render(page(HO()));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      const badge = within(item).getByText('Outlet mobile is a staff phone');
      expect(badge).toHaveAttribute('title', 'Outlet mobile is the phone of staff member Asha (inactive / removed).');
      expect(within(item).getByText('Rep has many not-in-list outlets')).toBeInTheDocument();
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      const why = within(item).getByRole('list', { name: 'Why this redemption is flagged' });
      expect(why).toHaveTextContent('Outlet mobile is a staff phone: Outlet mobile is the phone of staff member Asha (inactive / removed).');
      expect(why).toHaveTextContent('This rep redeemed to 4 outlets');
      expect(document.body.textContent).not.toMatch(/STAFF_MOBILE|REP_MANY_NEW_OUTLETS/);
      const clean = screen.getByTestId('tx-SC-DIW-000002');
      expect(clean).not.toHaveTextContent('staff phone');
    });

    it('opened row: red "possible self-dealing" only when a staff rule matched; the not-in-list rule alone is amber "to check"', async () => {
      listItems = [
        { ...hoRow(), flags: FLAGS },
        { ...hoRow(), id: 'r2', ref: 'SC-DIW-000002', flags: [FLAGS[1]] },
      ];
      render(page(HO()));
      const red = await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(within(red).getByRole('button', { expanded: false }));
      expect(red).toHaveTextContent('Possible self-dealing — check this redemption before approving it.');
      const amber = screen.getByTestId('tx-SC-DIW-000002');
      fireEvent.click(within(amber).getByRole('button', { expanded: false }));
      expect(amber).toHaveTextContent(/no staff phone or UPI matched, but it fits a pattern worth checking/);
      expect(amber).not.toHaveTextContent(/self-dealing/i);
    });

    it('HO: "Flagged only" sends flagged=true; the dashboard deep link (?flagged=true) pre-ticks it', async () => {
      searchRef.current = 'flagged=true';
      render(page(HO()));
      await screen.findByTestId('tx-SC-DIW-000001');
      expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=all&flagged=true&limit=25');
      const box = screen.getByRole('checkbox', { name: /Flagged to check only/ });
      expect(box).toBeChecked();
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
      await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=all&limit=25'));
      fireEvent.click(screen.getByRole('checkbox', { name: /Flagged to check only/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
      await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=all&flagged=true&limit=25'));
    });

    it('SALES: no filter, no badges, and a ?flagged=true link is ignored (the API would refuse it)', async () => {
      searchRef.current = 'flagged=true';
      render(page(meOf({})));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=team&limit=25');
      expect(screen.queryByRole('checkbox', { name: /Flagged to check|self-dealing/ })).not.toBeInTheDocument();
      expect(item).not.toHaveTextContent(/staff phone|self-dealing/i);
      expect(screen.queryByText(/permission/i)).not.toBeInTheDocument();
    });

    it('HO Excel carries the "Flags to check" column', async () => {
      listItems = [{ ...hoRow(), flags: FLAGS }];
      render(page(HO()));
      await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
      await waitFor(() => expect(downloads).toHaveLength(1));
      const buf = await new Promise<ArrayBuffer>((res) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result as ArrayBuffer);
        fr.readAsArrayBuffer(downloads[0].blob);
      });
      const rows = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.read(new Uint8Array(buf), { type: 'array' }).Sheets.Redemptions);
      expect(rows[0]['Flags to check']).toMatch(/^Outlet mobile is a staff phone — Outlet mobile is the phone of staff member Asha/);
      expect(rows[0]['Flags to check']).toMatch(/Rep has many not-in-list outlets — This rep redeemed to 4 outlets/);
    });
  });

  it('resend with delivery tracking OFF: says delivery cannot be confirmed — never promises a report (§10A)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('/resend')
        ? json({ allSent: true, anySent: true, failures: [], messages: [{ channel: 'WHATSAPP', status: 'SENT_UNTRACKED', error: null }, { channel: 'SMS', status: 'SENT_UNTRACKED', error: null }] })
        : base(url, init),
    );
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: /Send a new link/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(within(item).getByText(/Delivery reports are not switched on, so delivery can't be confirmed here\./)).toBeInTheDocument());
    expect(within(item).queryByText(/when the delivery report arrives/)).not.toBeInTheDocument();
    expect(item).toHaveTextContent('WhatsApp: Sent — delivery not tracked');
  });

  it('a link with no delivery report after 24 h is shown as a problem with its reason', async () => {
    listItems = [
      row({
        delivery: [{ channel: 'WHATSAPP', status: 'NO_REPORT', error: 'Sent, but no delivery report came back within 24 hours.', at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: true }],
        deliveryProblem: true,
      }),
    ];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(item).toHaveTextContent('No delivery report after 24 h');
  });

  it('resend cap (429): the server message is shown verbatim on the row', async () => {
    const CAP = 'A new link was already sent 5 times today for SC-DIW-000001 — the most allowed per day is 5. Try again tomorrow, or ask Gifsy to issue a link by hand.';
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => (url.includes('/resend') ? json(CAP, false, 429) : base(url, init)));
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: /Send a new link/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(within(item).getByRole('alert')).toHaveTextContent(CAP));
  });
});

// ── UI defects (2026-12-04): latest request wins, Get-link copy + honest badges, date range, resend copy ──
describe('/scratch/transactions — UI defect fixes', () => {
  type Deferred = { promise: Promise<unknown>; resolve: (v: unknown) => void };
  const deferred = (): Deferred => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };
  const listOf = (items: ScratchTxRow[], nextCursor: string | null = null) =>
    json({ campaign, scope: 'team', seesAmounts: false, canExport: false, total: items.length + (nextCursor ? 1 : 0), items, nextCursor });

  it('a slow "Load more" reply that lands after new filters were applied is dropped — the newer list wins', async () => {
    const more = deferred();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('cursor=')) return more.promise;
      if (url.includes('q=Gupta')) return listOf([row({ id: 'r9', ref: 'SC-DIW-000009', outletName: 'Gupta Mart' })]);
      return listOf([row()], 'c2');
    });
    render(page(meOf({})));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'Gupta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await screen.findByTestId('tx-SC-DIW-000009');
    // The old page-2 reply arrives late — it must not be appended to (or replace) the Gupta list.
    more.resolve(listOf([row({ id: 'r2', ref: 'SC-DIW-000002' })]));
    await waitFor(() => expect(screen.getByText(/showing 1$/)).toBeInTheDocument());
    expect(screen.queryByTestId('tx-SC-DIW-000002')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tx-SC-DIW-000001')).not.toBeInTheDocument();
  });

  it('two quick Applies: the older reply resolving last never wins', async () => {
    const first = deferred();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('q=Old')) return first.promise;
      if (url.includes('q=New')) return listOf([row({ id: 'rN', ref: 'SC-DIW-000077', outletName: 'New Stores' })]);
      return listOf([row()]);
    });
    render(page(meOf({})));
    await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'Old' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await screen.findByTestId('tx-SC-DIW-000077');
    first.resolve(listOf([row({ id: 'rO', ref: 'SC-DIW-000066', outletName: 'Old Stores' })]));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('tx-SC-DIW-000066')).not.toBeInTheDocument();
    expect(screen.getByTestId('tx-SC-DIW-000077')).toBeInTheDocument();
  });

  it('Load more appends (functional update) without duplicating a row that moved between pages', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('cursor=c2')) return listOf([row(), row({ id: 'r2', ref: 'SC-DIW-000002' })]);
      return listOf([row()], 'c2');
    });
    render(page(meOf({})));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByTestId('tx-SC-DIW-000002');
    expect(screen.getAllByTestId('tx-SC-DIW-000001')).toHaveLength(1);
  });

  it('From after To: inline error, filters are not applied (no request)', async () => {
    render(page(meOf({})));
    await screen.findByTestId('tx-SC-DIW-000001');
    const calls = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-05' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByText(/“From” is after “To”/)).toBeInTheDocument();
    expect(screen.getByLabelText('From')).toHaveAttribute('aria-invalid', 'true');
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.length).toBe(calls);
    // Fixing the range applies normally.
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-06' } });
    expect(screen.queryByText(/“From” is after “To”/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('from=2026-12-05') && String(c[0]).includes('to=2026-12-06'))).toBe(true));
  });

  it('resend that reached no channel: no promise of "another channel" (none exists)', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/resend') && init?.method === 'POST')
        return json({ allSent: false, anySent: false, failures: [{ channel: 'WHATSAPP', status: 'FAILED', error: 'x' }, { channel: 'SMS', status: 'FAILED', error: 'y' }], messages: [{ channel: 'WHATSAPP', status: 'FAILED', error: 'x' }, { channel: 'SMS', status: 'FAILED', error: 'y' }] });
      return listOf([row()]);
    });
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: /Send a new link/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await within(item).findByText(/did NOT reach the outlet/)).toBeInTheDocument();
    expect(item).not.toHaveTextContent(/another channel/);
  });

  describe('Get link (Gifsy)', () => {
    const setup = () => {
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/redemptions/r1/link') && init?.method === 'POST') return json({ link: 'https://x.test/s/NEWLINK', warning: 'Shown once — pass it on yourself.' });
        return listOf([row({ canRotateLink: true })]);
      });
    };
    const rotate = async () => {
      render(page(meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY', seesAmounts: true })));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      fireEvent.click(within(item).getByRole('button', { name: 'Get link (Gifsy)' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Get new link' }));
      await within(item).findByTestId('rotated-link');
      return item;
    };

    it('after rotating, the old delivery badges are replaced by a "handed over manually" note', async () => {
      setup();
      const item = await rotate();
      expect(within(item).getByTestId('manual-link-SC-DIW-000001')).toHaveTextContent('New link handed over manually — not sent by WhatsApp/SMS');
      expect(item).not.toHaveTextContent('SMS: Failed');
      expect(item).not.toHaveTextContent(/WhatsApp: Sent/);
    });

    it('Copy link writes the link to the clipboard and announces "Copied"', async () => {
      setup();
      const writeText = vi.fn(async () => {});
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
      const item = await rotate();
      fireEvent.click(within(item).getByRole('button', { name: 'Copy link' }));
      expect(await within(item).findByText('Copied')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith('https://x.test/s/NEWLINK');
    });

    it('Copy link failure is said plainly (copy by hand) — never silent', async () => {
      setup();
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => { throw new Error('denied'); }) } });
      const item = await rotate();
      fireEvent.click(within(item).getByRole('button', { name: 'Copy link' }));
      expect(await within(item).findByText(/Could not copy/)).toBeInTheDocument();
    });
  });
});
