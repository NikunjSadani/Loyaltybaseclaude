/// <reference types="vitest/globals" />
/**
 * /scratch/dashboard (WP-W7): loud counters (failed / never sent / waiting), not-in-list, cards held by removed users,
 * no-zone + off-mix draws (HO view), the SALES view without stock / issued value, "nothing needs attention" only
 * when it is true, the /me loading / error / no-campaign states, and the campaign picker.
 * Run: npx vitest run src/app/scratch/dashboard/__tests__/dashboard-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));

import Page from '../page';
import { ScratchMeContext, type ScratchMe, type ScratchMeState } from '@/lib/scratch/me';
import type { ScratchDashboard } from '@/lib/scratch/reports';

const c1 = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [] };
const c2 = { ...c1, id: 'camp2', name: 'Holi', code: 'HOL', liveState: 'ENDED' as const, live: false, closedReason: 'This campaign has ended.' };
const meOf = (over: Partial<ScratchMe> = {}): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [c1, c2],
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false },
  ...over,
});
const zero = { failed: 0, neverSent: 0, sending: 0, sent: 0 };
const dash = (over: Partial<ScratchDashboard> = {}): ScratchDashboard => ({
  campaign: { ...c1, startsAt: '', endsAt: '' },
  kind: 'HO',
  scope: 'all',
  seesAmounts: true,
  clubs: [{ id: 'club1', name: 'Gold', created: 100, inPool: 40, held: 30, heldByTeam: null, issued: 30, revealed: 10, issuedValuePaise: '300000', revealedValuePaise: '100000' }],
  redemptions: { total: 12, pendingLinks: 7, byProgress: [{ progress: 'LINK_SENT', redemptions: 7, cards: 14 }] },
  messages: {
    failed: 2, neverSent: 1, sending: 0, sent: 20,
    byChannel: { WHATSAPP: { ...zero, failed: 2, sent: 10 }, SMS: { ...zero, neverSent: 1, sent: 10 } },
    waiting: { total: 5, approval: 5, payment: 0, approvalCards: 9, unpaidCards: 0 },
    otpFailed: 3,
  },
  notInList: { redemptions: 4, outlets: 3 },
  zones: { unzonedRedemptions: 2, unzonedCards: 3, forcedOffRatio: 1 },
  removedHolders: { total: 6, byClub: [], rows: [{ salesUserId: 'su9', name: 'Ravi', employeeCode: 'E9', clubId: 'club1', clubName: 'Gold', count: 6 }] },
  needsAttention: { selfDealing: null },
  ...over,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
let payload: ScratchDashboard;
const page = (state: ScratchMeState) => (
  <ScratchMeContext.Provider value={{ ...state, retry: vi.fn() }}>
    <Page />
  </ScratchMeContext.Provider>
);

beforeEach(() => {
  payload = dash();
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/dashboard')) return json(payload);
    if (url.endsWith('/zones')) return json({ campaign: c1, zones: [{ zoneKey: 'NORTH', salesUsers: 5, redemptions: 10, cards: 20 }], unzoned: { salesUsers: 2, redemptions: 2, cards: 3 }, forcedOffRatio: 1 });
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/dashboard', () => {
  it('HO: every loud counter, with links to the matching transactions', async () => {
    render(page({ status: 'ready', me: meOf() }));
    const att = await screen.findByTestId('attention');
    expect(att).toHaveTextContent('2 messages failed');
    expect(att).toHaveTextContent('1 message never sent');
    expect(att).toHaveTextContent('5 messages waiting');
    expect(att).toHaveTextContent('head-office approval of 9 cards');
    expect(att).toHaveTextContent('3 outlets not in the outlet list');
    expect(att).toHaveTextContent('Cards held by removed users: 6');
    expect(att).toHaveTextContent('Ravi (E9) — 6 Gold');
    expect(att).toHaveTextContent('2 redemptions drawn with no zone (3 cards)');
    expect(att).toHaveTextContent("1 draw made outside the zone's planned mix of card values");
    // plain words for HO / MIS (UI/UX audit): no vendor names or internal codes
    expect(att).not.toHaveTextContent(/MSG91|UNZONED|forced off the target mix|Use Resend/);
    expect(att).toHaveTextContent('3 outlet OTPs could not be sent');
    expect(screen.getAllByRole('link', { name: 'See them' })[0]).toHaveAttribute('href', '/scratch/transactions?delivery=problem');
    // each removed holder opens Allocate with that person (and club) pre-selected
    expect(screen.getByRole('link', { name: 'Retrieve Gold cards from Ravi' })).toHaveAttribute(
      'href',
      '/scratch/allocate?campaign=camp1&club=club1&retrieveFrom=su9',
    );
    expect(screen.getByText('Issued value')).toBeInTheDocument();
    expect(screen.getByText('₹3,000.00')).toBeInTheDocument();
  });

  it('SALES view: no created / pool / issued value columns; scratched value only', async () => {
    payload = dash({
      kind: 'SALES', scope: 'team', seesAmounts: false, zones: null,
      clubs: [{ id: 'club1', name: 'Gold', created: null, inPool: null, held: 4, heldByTeam: 6, issued: 3, revealed: 1, issuedValuePaise: null, revealedValuePaise: '5000' }],
      messages: { ...dash().messages, otpFailed: null },
    });
    render(page({ status: 'ready', me: meOf({ role: 'SALES_ISR', kind: 'SALES', seesAmounts: false, canExport: false, nav: { dashboard: true, allocate: false, redeem: true, transactions: true, setup: false } }) }));
    await screen.findByTestId('attention');
    expect(screen.getByText('You hold')).toBeInTheDocument();
    expect(screen.queryByText('Issued value')).not.toBeInTheDocument();
    expect(screen.queryByText('In pool')).not.toBeInTheDocument();
    expect(screen.queryByText(/UNZONED/)).not.toBeInTheDocument();
    // no Allocate for this rep → the removed-holders tile has no Retrieve link
    expect(screen.queryByRole('link', { name: /^Retrieve/ })).not.toBeInTheDocument();
  });

  it('"Nothing needs attention" only when every counter is zero', async () => {
    payload = dash({
      messages: { failed: 0, neverSent: 0, sending: 0, sent: 3, byChannel: { WHATSAPP: zero, SMS: zero }, waiting: { total: 0, approval: 0, payment: 0, approvalCards: 0, unpaidCards: 0 }, otpFailed: 0 },
      notInList: { redemptions: 0, outlets: 0 },
      zones: { unzonedRedemptions: 0, unzonedCards: 0, forcedOffRatio: 0 },
      removedHolders: { total: 0, byClub: [], rows: [] },
    });
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByText('Nothing needs attention right now.')).toBeInTheDocument();
  });

  it('counts use Indian digit grouping', async () => {
    payload = dash({ clubs: [{ ...dash().clubs[0], created: 1234567 }] });
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByText('12,34,567')).toBeInTheDocument();
  });

  it('zones on demand (HO / Gifsy / MIS) incl. the no-zone row in plain words', async () => {
    render(page({ status: 'ready', me: meOf() }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show zones' }));
    const t = await screen.findByRole('table', { name: 'Zones' });
    expect(t).toHaveTextContent('NORTH');
    expect(t).toHaveTextContent('No zone');
    expect(t).not.toHaveTextContent('UNZONED');
  });

  it('campaign picker switches campaign and shows the closed banner for an ended one', async () => {
    render(page({ status: 'ready', me: meOf() }));
    await screen.findByTestId('attention');
    fireEvent.change(screen.getByLabelText('Campaign'), { target: { value: 'camp2' } });
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/scratch/campaigns/camp2/dashboard'));
    expect(screen.getByText(/This campaign has ended\./)).toBeInTheDocument();
  });

  it('/me error → loud box with Retry; no campaign → clear card; dashboard error → loud box', async () => {
    const { unmount } = render(page({ status: 'error', message: 'Bad Gateway' }));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your scratch-card profile: Bad Gateway");
    unmount();
    const u2 = render(page({ status: 'ready', me: meOf({ campaigns: [] }) }));
    expect(screen.getByText('No campaign yet')).toBeInTheDocument();
    u2.unmount();
    fetchMock.mockImplementationOnce(async () => json('Scratch cards are not switched on for this brand.', false, 404));
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Scratch cards are not switched on for this brand.');
  });

  describe('possible self-dealing (audit 2026-11-30 — HO / Gifsy / MIS only)', () => {
    const RULES = [
      'Outlet mobile is the phone of a staff member of this brand (active, inactive or removed).',
      'The UPI ID is a phone number (e.g. 98xxxxxxxx@ybl) that is the phone of a staff member.',
      'One rep redeemed to 3 or more different outlets that are not in the uploaded list.',
      "2 or more of one rep's outlets use UPI IDs with the same name before the \"@\" (any bank).",
    ];
    const flagged = { redemptions: 3, byRule: { STAFF_MOBILE: 2, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 1, REP_SHARED_UPI_NAME: 1 }, rules: RULES };

    it('HO: counts per rule in plain words, the rules text, and a link to the flagged transactions', async () => {
      payload = dash({ needsAttention: { selfDealing: flagged } });
      render(page({ status: 'ready', me: meOf() }));
      const att = await screen.findByTestId('attention');
      const item = screen.getByTestId('attention-self-dealing');
      expect(item).toHaveTextContent('Possible self-dealing: 3 redemptions');
      expect(item).toHaveTextContent('Outlet mobile is a staff phone: 2');
      expect(item).toHaveTextContent('Rep has many not-in-list outlets: 1');
      expect(item).toHaveTextContent("Shares a UPI name with this rep's other outlets: 1");
      expect(item).not.toHaveTextContent('UPI looks like a staff phone'); // zero counts are not listed
      for (const r of RULES) expect(item).toHaveTextContent(r);
      expect(att).not.toHaveTextContent(/STAFF_MOBILE|REP_MANY_NEW_OUTLETS|REP_SHARED_UPI_NAME/);
      expect(screen.getByRole('link', { name: 'See flagged redemptions' })).toHaveAttribute('href', '/scratch/transactions?flagged=true');
    });

    it('HO with nothing flagged: no self-dealing item', async () => {
      payload = dash({ needsAttention: { selfDealing: { ...flagged, redemptions: 0, byRule: { STAFF_MOBILE: 0, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 0, REP_SHARED_UPI_NAME: 0 } } } });
      render(page({ status: 'ready', me: meOf() }));
      await screen.findByTestId('attention');
      expect(screen.queryByTestId('attention-self-dealing')).not.toBeInTheDocument();
    });

    it('SALES never see it (the server sends null; even a stray payload is not shown to a sales view)', async () => {
      payload = dash({ kind: 'SALES', scope: 'team', seesAmounts: false, zones: null, needsAttention: { selfDealing: flagged } });
      render(page({ status: 'ready', me: meOf({ role: 'SALES_ISR', kind: 'SALES', seesAmounts: false, canExport: false }) }));
      await screen.findByTestId('attention');
      expect(screen.queryByTestId('attention-self-dealing')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/self-dealing/i);
    });
  });
});
