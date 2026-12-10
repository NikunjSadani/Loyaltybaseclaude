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
  nav: { dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, unclaimed: true, reports: false, approvals: false, cardHistory: true },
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
    expect(within(item).getByTestId('tx-rep-SC-DIW-000001')).toHaveTextContent('Asha (removed)');
    // compact row: no delivery badges — only a red "Message failed" note (SMS failed), reasons in the tooltip
    expect(item).not.toHaveTextContent('SMS: Failed');
    const alert = within(item).getByTestId('tx-alert-SC-DIW-000001');
    expect(alert).toHaveTextContent('Message failed');
    expect(alert).toHaveAttribute('title', 'SMS: Failed — DLT refused');
    expect(alert.className).toMatch(/text-red-700/);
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
    // SALES: the "link not delivered" deep link is dropped (owner 2026-12-07 — no delivery status for sales; the API refuses it)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=team&inList=false&limit=25');
    expect(screen.queryByLabelText('Link not delivered only')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Whose'), { target: { value: 'mine' } });
    fireEvent.change(screen.getByLabelText('Outlet progress'), { target: { value: 'OPENED' } });
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=mine&progress=OPENED&q=1234&inList=false&limit=25'));
  });

  it('resend: confirm, then the real per-channel outcome (amber — SMS failed with its reason)', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(within(item).getByText(/went out on some channels only/)).toBeInTheDocument());
    expect(within(item).getByText('SMS: Failed — DLT refused', { selector: 'div[role="alert"] p' })).toBeInTheDocument();
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/scratch/redemptions/r1/resend')!;
    expect(JSON.parse(call[1].body)).toEqual({ channels: ['WHATSAPP', 'SMS'] });
  });

  it('delivery (§10A): the row says nothing unless a message went wrong; the opened row has the REAL status per channel', async () => {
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
    expect(first).not.toHaveTextContent('WhatsApp:');
    fireEvent.click(within(first).getByRole('button', { expanded: false }));
    expect(within(first).getByRole('list', { name: 'Link delivery by channel' })).toHaveTextContent('WhatsApp: Sent — waiting for delivery report');
    const second = screen.getByTestId('tx-SC-DIW-000002');
    expect(within(second).getByTestId('tx-alert-SC-DIW-000002')).toHaveAttribute('title', 'SMS: Failed — Not delivered: Number blocked');
    expect(second).not.toHaveTextContent('WhatsApp: Read');
    fireEvent.click(within(second).getByRole('button', { expanded: false }));
    const lines = within(second).getByRole('list', { name: 'Link delivery by channel' });
    expect(lines).toHaveTextContent('WhatsApp: Read');
    expect(within(lines).getByText('SMS: Failed — Not delivered: Number blocked').className).toMatch(/text-red-700/);
    const third = screen.getByTestId('tx-SC-DIW-000003');
    expect(within(third).queryByTestId('tx-alert-SC-DIW-000003')).not.toBeInTheDocument(); // delivered: nothing to say
    expect(third).not.toHaveTextContent(/failed/i);
    fireEvent.click(within(third).getByRole('button', { expanded: false }));
    expect(third).toHaveTextContent('WhatsApp: Delivered');
    expect(third).toHaveTextContent('SMS: no message with the current link');
  });

  it('MIS: no action buttons (read-only) — the reason is shown instead', async () => {
    listItems = [hoRow()];
    listItems[0] = { ...listItems[0], canResend: false, resendBlockedReason: 'View only — MIS users cannot send links.' };
    render(page(meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, seesAmounts: true, canExport: true, nav: { dashboard: true, allocate: false, redeem: false, transactions: true, setup: false, unclaimed: true, reports: false, approvals: false, cardHistory: true } })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).queryByRole('button', { name: /Resend/ })).not.toBeInTheDocument();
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
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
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
      // ONE amber marker (not a pill per flag) — the reasons are its tooltip (and read out to screen readers)
      const marker = within(item).getByTestId('tx-check-SC-DIW-000001');
      expect(marker).toHaveTextContent('⚠ Check');
      expect(marker.className).toMatch(/text-amber-700/);
      expect(marker.getAttribute('title')).toBe(
        'Outlet mobile is a staff phone: Outlet mobile is the phone of staff member Asha (inactive / removed).\n' +
          'Rep has many not-in-list outlets: This rep redeemed to 4 outlets that are not in the uploaded list in this campaign.\n' +
          'Not in list: the outlet is not in the uploaded outlet list.',
      );
      expect(marker).toHaveTextContent('Outlet mobile is a staff phone; Rep has many not-in-list outlets; not in the outlet list');
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      const why = within(item).getByRole('list', { name: 'Why this redemption is flagged' });
      expect(why).toHaveTextContent('Outlet mobile is a staff phone: Outlet mobile is the phone of staff member Asha (inactive / removed).');
      expect(why).toHaveTextContent('This rep redeemed to 4 outlets');
      expect(document.body.textContent).not.toMatch(/STAFF_MOBILE|REP_MANY_NEW_OUTLETS/);
      const clean = screen.getByTestId('tx-SC-DIW-000002');
      expect(clean).not.toHaveTextContent('staff phone');
      expect(within(clean).getByTestId('tx-check-SC-DIW-000002')).toHaveTextContent('⚠ Not in list'); // not-in-list only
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
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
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
    const alert = within(item).getByTestId('tx-alert-SC-DIW-000001');
    expect(alert).toHaveTextContent('No delivery report');
    expect(alert).toHaveAttribute('title', 'WhatsApp: No delivery report after 24 h — Sent, but no delivery report came back within 24 hours.');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(item).toHaveTextContent('WhatsApp: No delivery report after 24 h');
  });

  it('resend cap (429): the server message is shown verbatim on the row', async () => {
    const CAP = 'A new link was already sent 5 times today for SC-DIW-000001 — the most allowed per day is 5. Try again tomorrow, or ask Gifsy to issue a link by hand.';
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => (url.includes('/resend') ? json(CAP, false, 429) : base(url, init)));
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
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
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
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

// ── Compact row (owner 2026-12-07: "very cluttered … check how earlier it was being shown") + resend channel choice ──
describe('/scratch/transactions — compact table row', () => {
  const HO = () => meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true });

  it('desktop: a real table — column headers with scope, ONE plain line per redemption, ONE status word', async () => {
    listItems = [hoRow()];
    render(page(HO()));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    const table = screen.getByRole('table', { name: 'Redemptions' });
    const heads = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads.slice(1, 9)).toEqual(['Date', 'Ref', 'Outlet', 'Rep', 'Club', 'Cards', 'Amount', 'Status']);
    within(table).getAllByRole('columnheader').forEach((h) => expect(h).toHaveAttribute('scope', 'col'));
    const cells = within(within(item).getByTestId('tx-summary-SC-DIW-000001')).getAllByRole('cell');
    // expand · Date · Ref · Outlet · Rep · Club · Cards · Amount · Status · (phone cell)
    expect(cells[1]).toHaveTextContent(/^1 Dec 2026/);
    expect(cells[2]).toHaveTextContent('SC-DIW-000001');
    expect(cells[3]).toHaveTextContent('123456 – Sharma Stores');
    expect(cells[4]).toHaveTextContent('Asha (removed)');
    expect(cells[5]).toHaveTextContent('Gold');
    expect(cells[6]).toHaveTextContent(/^2$/);
    expect(cells[7]).toHaveTextContent('₹7,827.00');
    expect(within(item).getByTestId('tx-status-SC-DIW-000001').firstChild).toHaveTextContent(/^Scratching$/);
    // no badge soup: no pill per delivery channel, no "by <rep>" line
    expect(within(item).getByTestId('tx-summary-SC-DIW-000001')).not.toHaveTextContent(/WhatsApp|SMS:|by Asha/);
  });

  it('phone (< md): desktop cells + header hide, a 2-line cell shows instead (outlet · amount · status / date · ref · club · cards)', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    const table = screen.getByRole('table', { name: 'Redemptions' });
    expect(table.querySelector('thead')!.className).toMatch(/\bhidden md:table-header-group\b/);
    expect(within(item).getByTestId('tx-outlet-SC-DIW-000001').className).toMatch(/\bhidden md:table-cell\b/);
    expect(within(item).getByTestId('tx-status-SC-DIW-000001').className).toMatch(/\bhidden md:table-cell\b/);
    const phone = within(item).getByTestId('tx-phone-SC-DIW-000001');
    expect(phone.className).toMatch(/\bmd:hidden\b/);
    const [line1, line2] = Array.from(phone.children);
    expect(line1).toHaveTextContent('Sharma Stores');
    expect(line1).toHaveTextContent('₹50.00 revealed so far (1 of 2) · Scratching');
    expect(line2).toHaveTextContent('1 Dec 2026');
    expect(line2).toHaveTextContent('SC-DIW-000001 · Gold · 2 cards');
    expect(line2).toHaveTextContent('⚠ Not in list');
    expect(line2).toHaveTextContent('Message failed');
  });

  it('phone (UAT 2026-12-10): the outlet name wraps (never truncated by a long status); the opened detail is capped at the screen width, buttons wrap', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    const name = within(item).getByTestId('tx-phone-outlet-SC-DIW-000001');
    expect(name.className).not.toMatch(/\btruncate\b/);
    expect(name.className).toMatch(/\bbreak-words\b/);
    const statusHalf = name.nextElementSibling as HTMLElement;
    expect(statusHalf.className).not.toMatch(/\bshrink-0\b/);
    expect(statusHalf.className).toMatch(/max-w-\[50%\]/);
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    const body = within(item).getByTestId('tx-detail-body-SC-DIW-000001');
    // A definite cap below md (viewport minus page + cell padding) so the card table scrolls INSIDE it; none on desktop.
    expect(body.className).toMatch(/max-w-\[calc\(100vw-3\.75rem\)\]/);
    expect(body.className).toMatch(/\bmd:max-w-none\b/);
    expect(body).toContainElement(within(item).getByTestId('cards-scroll-SC-DIW-000001'));
    const resend = within(item).getByRole('button', { name: 'Resend on both' });
    expect(body).toContainElement(resend);
    expect(resend.closest('div.flex-wrap')).not.toBeNull();
  });

  it('SALES masking: the amount cell never shows a number for unscratched cards', async () => {
    listItems = [row({ cards: row().cards.map((c) => ({ ...c, revealed: false, revealedAt: null, amountPaise: null, amountHidden: true })), revealedAmountPaise: '0' })];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    const amount = within(item).getByTestId('tx-amount-SC-DIW-000001');
    expect(amount).toHaveTextContent('Hidden until scratched');
    expect(amount.className).toMatch(/italic/);
    expect(within(item).getByTestId('tx-summary-SC-DIW-000001')).not.toHaveTextContent(/₹/);
  });

  it('expand: the chevron button (aria-expanded + aria-controls) or a click anywhere on the row opens the full detail', async () => {
    listItems = [{ ...hoRow(), canRotateLink: true }];
    render(page(meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY', seesAmounts: true })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    const btn = within(item).getByRole('button', { name: /Details of SC-DIW-000001 — Sharma Stores/ });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(within(item).queryByTestId('tx-detail-SC-DIW-000001')).not.toBeInTheDocument();
    fireEvent.click(within(item).getByTestId('tx-outlet-SC-DIW-000001')); // the row itself
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    const detail = within(item).getByTestId('tx-detail-SC-DIW-000001');
    expect(btn).toHaveAttribute('aria-controls', detail.id);
    expect(within(detail).getByRole('table', { name: 'Cards of SC-DIW-000001' })).toBeInTheDocument();
    expect(detail).toHaveTextContent('Outlet mobile 9876543210');
    expect(detail).toHaveTextContent('Not in list — this outlet is not in the uploaded outlet list.');
    expect(detail).toHaveTextContent('Redeemed by Asha (E1 · XSR) — removed from the team since');
    expect(within(detail).getByRole('list', { name: 'Link delivery by channel' })).toHaveTextContent('SMS: Failed — DLT refused');
    expect(within(detail).getByRole('group', { name: 'Send a new link' })).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: 'Get link (Gifsy)' })).toBeInTheDocument();
    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(within(item).queryByTestId('tx-detail-SC-DIW-000001')).not.toBeInTheDocument();
  });

  it('no flags + in list + delivered: no marker and no delivery note at all', async () => {
    listItems = [row({ inList: true, flags: [], deliveryProblem: false, delivery: [{ channel: 'WHATSAPP', status: 'SENT_UNTRACKED', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false }, { channel: 'SMS', status: 'DELIVERED', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false }] })];
    render(page(HO()));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).queryByTestId('tx-check-SC-DIW-000001')).not.toBeInTheDocument();
    expect(within(item).queryByTestId('tx-alert-SC-DIW-000001')).not.toBeInTheDocument();
    expect(item).not.toHaveTextContent('⚠');
  });

  it('no message on record: the row says "No message sent" in red', async () => {
    listItems = [row({ delivery: [] })];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).getByTestId('tx-alert-SC-DIW-000001')).toHaveTextContent('No message sent');
  });

  describe('resend channel choice (owner 2026-12-07)', () => {
    it('three choices; "Resend by SMS" confirms channel + mobile + the WhatsApp link stopping, sends channels=[SMS]', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
        url.includes('/resend')
          ? json({ allSent: true, anySent: true, failures: [], messages: [{ channel: 'SMS', status: 'SENT', error: null }] })
          : base(url, init),
      );
      render(page(meOf({})));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      const group = within(item).getByRole('group', { name: 'Send a new link' });
      expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Resend on WhatsApp', 'Resend by SMS', 'Resend on both']);
      fireEvent.click(within(group).getByRole('button', { name: 'Resend by SMS' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Send a new link by SMS?');
      expect(dialog).toHaveTextContent('To Sharma Stores (123456, ref SC-DIW-000001) on 9876543210. A new link goes by SMS.');
      expect(dialog).toHaveTextContent("The outlet's current link stops working — including the one they got by WhatsApp; no new WhatsApp message is sent.");
      fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
      await waitFor(() => expect(within(item).getByText(/A new link was sent by SMS — delivery is confirmed when the delivery report arrives/)).toBeInTheDocument());
      const call = fetchMock.mock.calls.find((c) => c[0] === '/api/scratch/redemptions/r1/resend')!;
      expect(JSON.parse(call[1].body)).toEqual({ channels: ['SMS'] });
      // the WhatsApp message carried the OLD (now dead) link — never shown as current
      const lines = within(item).getByRole('list', { name: 'Link delivery by channel' });
      expect(lines).toHaveTextContent('WhatsApp: no message with the current link');
      expect(lines).toHaveTextContent('SMS: Sent — waiting for delivery report');
      expect(within(item).queryByTestId('tx-alert-SC-DIW-000001')).not.toBeInTheDocument();
    });

    it('"Resend on WhatsApp" sends channels=[WHATSAPP] and says the SMS link stops too', async () => {
      render(page(meOf({})));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      fireEvent.click(within(item).getByRole('button', { name: 'Resend on WhatsApp' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Send a new link on WhatsApp?');
      expect(dialog).toHaveTextContent('including the one they got by SMS; no new SMS message is sent.');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
      await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0] === '/api/scratch/redemptions/r1/resend')).toBe(true));
      const call = fetchMock.mock.calls.find((c) => c[0] === '/api/scratch/redemptions/r1/resend')!;
      expect(JSON.parse(call[1].body)).toEqual({ channels: ['WHATSAPP'] });
    });

    it.each([
      ['fully scratched', 'The outlet has scratched every card — no new link is needed.'],
      ['campaign closed', 'The campaign has ended. Links can no longer be sent.'],
      ['MIS', 'View only — MIS users cannot send links.'],
    ])('hidden when %s — the server reason is shown instead', async (_why, reason) => {
      listItems = [row({ canResend: false, resendBlockedReason: reason, outletProgress: 'SCRATCHED' })];
      render(page(meOf({})));
      const item = await screen.findByTestId('tx-SC-DIW-000001');
      fireEvent.click(within(item).getByRole('button', { expanded: false }));
      expect(within(item).queryByRole('group', { name: 'Send a new link' })).not.toBeInTheDocument();
      expect(within(item).queryByRole('button', { name: /Resend/ })).not.toBeInTheDocument();
      expect(item).toHaveTextContent(reason);
    });
  });
});

// ── Owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team" ──
describe('/scratch/transactions — no delivery status for SALES', () => {
  const salesRow = () => row({ delivery: null, deliveryProblem: null });

  it('SALES row: no delivery note, no per-channel lines when opened — only the outlet progress', async () => {
    listItems = [salesRow()];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).queryByTestId('tx-alert-SC-DIW-000001')).not.toBeInTheDocument();
    expect(within(item).getByTestId('tx-status-SC-DIW-000001')).toHaveTextContent(/^Scratching$/);
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).queryByRole('list', { name: 'Link delivery by channel' })).not.toBeInTheDocument();
    expect(item).not.toHaveTextContent(/WhatsApp:|SMS:|No link message|Message failed|delivered/i);
    // the resend choice stays (owner asked for it)
    expect(within(item).getByRole('group', { name: 'Send a new link' })).toBeInTheDocument();
  });

  it('SALES resend: says only which channel the new link went to — never delivered / failed', async () => {
    listItems = [salesRow()];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('/resend') ? json({ redemption: {}, channels: ['SMS'], deliveryHidden: true }) : base(url, init),
    );
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    fireEvent.click(within(item).getByRole('button', { name: 'Resend by SMS' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('New link sent by SMS. The old link no longer works.'));
    expect(item).not.toHaveTextContent(/WhatsApp:|SMS:|waiting for delivery|delivered|failed/i);
  });

  it('SALES (ZNM) Excel: no WhatsApp / SMS link columns', async () => {
    listItems = [salesRow()];
    render(page(meOf({ role: 'SALES_STATE_HEAD', canExport: true })));
    await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const buf = await new Promise<ArrayBuffer>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result as ArrayBuffer);
      fr.readAsArrayBuffer(downloads[0].blob);
    });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.read(new Uint8Array(buf), { type: 'array' }).Sheets.Redemptions);
    expect(Object.keys(rows[0])).not.toContain('WhatsApp link');
    expect(Object.keys(rows[0])).not.toContain('SMS link');
  });

  it('HO keeps the "Link not delivered only" filter and the delivery note', async () => {
    searchRef.current = 'delivery=problem';
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/redemptions?scope=all&delivery=problem&limit=25');
    expect(screen.getByLabelText('Link not delivered only')).toBeChecked();
    expect(within(item).getByTestId('tx-alert-SC-DIW-000001')).toHaveTextContent('Message failed');
  });
});

// ── "Hide the tier from reps and outlets" (owner 2026-12-07) ──
describe('/scratch/transactions — tier hidden (SALES_ISR + switch ON)', () => {
  it('no Club filter, no Club column, no club in the phone line; SO keeps them', async () => {
    listItems = [row({ club: null })];
    render(page(meOf({ role: 'SALES_ISR', tierHidden: true, campaigns: [{ ...campaign, clubs: [] }] })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(screen.queryByLabelText('Club')).toBeNull();
    const heads = within(screen.getByRole('table', { name: 'Redemptions' })).getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).not.toContain('Club');
    expect(within(item).getByTestId('tx-phone-SC-DIW-000001')).toHaveTextContent('SC-DIW-000001 · 2 cards');
    expect(item).not.toHaveTextContent(/Gold/);
  });

  it('SO (switch ON for the tenant, not hidden for this rung): Club filter + column as today', async () => {
    render(page(meOf({ role: 'SALES_SO' })));
    await screen.findByTestId('tx-SC-DIW-000001');
    expect(screen.getByLabelText('Club')).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Redemptions' })).getAllByRole('columnheader').map((h) => h.textContent)).toContain('Club');
  });
});

describe('/scratch/transactions — "Outlet beats + ISR mapping" (owner 2026-12-08)', () => {
  it('ON: the row detail shows Beat + Mapped ISR; a no-ID outlet reads "Name (new outlet, no ID yet)"', async () => {
    listItems = [row({ outletCode: '', outletName: 'Ravi Kirana', beatName: 'Andheri Mon', mappedIsr: 'Ravi · ISR1' })];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).getByTestId('tx-outlet-SC-DIW-000001')).toHaveTextContent('Ravi Kirana (new outlet, no ID yet)');
    expect(item.textContent).not.toMatch(/— \(new, no ID yet\)/);
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).getByTestId('mapping-SC-DIW-000001')).toHaveTextContent('Beat Andheri Mon · Mapped ISR Ravi · ISR1');
  });

  it('a no-ID outlet with no name either reads "New outlet, no ID yet"', async () => {
    listItems = [row({ outletCode: '', outletName: null })];
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).getByTestId('tx-outlet-SC-DIW-000001')).toHaveTextContent('New outlet, no ID yet');
  });

  it('OFF: no Beat / ISR line', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).queryByTestId('mapping-SC-DIW-000001')).toBeNull();
  });
});

// ── Gifsy "Get link" hand-over (audit 2026-12-08): not a delivery problem, said in plain words ──
describe('/scratch/transactions — link handed over by Gifsy', () => {
  it('no red "No message sent" note; the opened row says the link was handed over by Gifsy', async () => {
    listItems = [row({ delivery: [], deliveryProblem: false, linkHandedOver: true })];
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true })));
    const item = await screen.findByTestId('tx-SC-DIW-000001');
    expect(within(item).queryByTestId('tx-alert-SC-DIW-000001')).not.toBeInTheDocument();
    fireEvent.click(within(item).getByRole('button', { expanded: false }));
    expect(within(item).getByTestId('handed-over-SC-DIW-000001')).toHaveTextContent('Link handed over by Gifsy (no message with the current link)');
    expect(item).not.toHaveTextContent('No link message was recorded');
  });
});
