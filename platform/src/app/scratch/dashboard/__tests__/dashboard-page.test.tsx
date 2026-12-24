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
import type { ScratchDashboard, ScratchZones } from '@/lib/scratch/reports';

const c1 = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [] };
const c2 = { ...c1, id: 'camp2', name: 'Holi', code: 'HOL', liveState: 'ENDED' as const, live: false, closedReason: 'This campaign has ended.' };
const meOf = (over: Partial<ScratchMe> = {}): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [c1, c2],
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: false, approvals: true, cardHistory: true },
  ...over,
});
const zero = { failed: 0, deliveryFailed: 0, neverSent: 0, sending: 0, sent: 0, noReport: 0, untracked: 0, reportGone: 0, delivered: 0 };
const dash = (over: Partial<ScratchDashboard> = {}): ScratchDashboard => ({
  campaign: { ...c1, startsAt: '', endsAt: '' },
  kind: 'HO',
  scope: 'all',
  seesAmounts: true,
  clubs: [{ id: 'club1', name: 'Gold', created: 100, inPool: 40, held: 30, heldByTeam: null, issued: 30, revealed: 10, issuedValuePaise: '300000', revealedValuePaise: '100000' }],
  redemptions: { total: 12, pendingLinks: 7, byProgress: [{ progress: 'LINK_SENT', redemptions: 7, cards: 14 }] },
  messages: {
    ...zero, failed: 2, neverSent: 1, sent: 20,
    byChannel: { WHATSAPP: { ...zero, failed: 2, sent: 10 }, SMS: { ...zero, neverSent: 1, sent: 10 } },
    link: { ...zero, failed: 2, neverSent: 1, sent: 20 },
    other: zero,
    waiting: { total: 5, approval: 5, payment: 0, approvalCards: 9, unpaidCards: 0 },
    otpFailed: 3,
  },
  notInList: { redemptions: 4, outlets: 3 },
  zones: { unzonedRedemptions: 2, unzonedCards: 3, forcedOffRatio: 1, zoneLevelLabel: 'ZNM' },
  removedHolders: { total: 6, byClub: [], rows: [{ salesUserId: 'su9', name: 'Ravi', employeeCode: 'E9', clubId: 'club1', clubName: 'Gold', count: 6 }] },
  needsAttention: { selfDealing: null },
  ...over,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
let payload: ScratchDashboard;
const zonesOf = (over: Partial<ScratchZones> = {}): ScratchZones => ({
  campaign: c1,
  zoneLevelLabel: 'ZNM',
  zones: [{ zoneKey: 'su-znm-n', zoneLabel: 'Test ZNM North · PLD-ZNM', salesUsers: 5, redemptions: 10, cards: 20 }],
  unzoned: { salesUsers: 2, redemptions: 2, cards: 3 },
  brokenChains: { total: 0, items: [], truncated: false },
  forcedOffRatio: 1,
  ...over,
});
let zonesPayload: ScratchZones;
const page = (state: ScratchMeState) => (
  <ScratchMeContext.Provider value={{ ...state, retry: vi.fn() }}>
    <Page />
  </ScratchMeContext.Provider>
);

beforeEach(() => {
  payload = dash();
  zonesPayload = zonesOf();
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/dashboard')) return json(payload);
    if (url.endsWith('/zones')) return json(zonesPayload);
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/dashboard', () => {
  it('HO: every loud counter, with links to the matching transactions', async () => {
    render(page({ status: 'ready', me: meOf() }));
    const att = await screen.findByTestId('attention');
    expect(att).toHaveTextContent('2 link messages failed');
    expect(att).toHaveTextContent('1 link message never sent');
    expect(att).not.toHaveTextContent('did not reach the outlet'); // no other-kind problems
    expect(att).toHaveTextContent('5 messages waiting');
    expect(att).toHaveTextContent('head-office approval of 9 cards');
    expect(att).toHaveTextContent('3 outlets not in the outlet list');
    expect(att).toHaveTextContent('Cards held by removed users: 6');
    expect(att).toHaveTextContent('Ravi (E9) — 6 Gold');
    expect(att).toHaveTextContent('2 redemptions drawn with no zone (3 cards)');
    expect(att).toHaveTextContent('no ZNM above them in the sales hierarchy, or their reporting chain was broken');
    expect(att).toHaveTextContent('Add the missing ZNM in the Employee Hierarchy');
    // stored zone keys are snapshots — fixing the hierarchy only helps redemptions made AFTER the fix
    expect(att).toHaveTextContent('redemptions after that will be balanced by zone; cards already drawn keep no zone.');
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
    expect(screen.getByText('₹3,000.00')).toBeInTheDocument();    // renamed in the menu (owner 2026-12-07): the landing is the tile Home; this page is "Summary"
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Summary$/);
  });

  it.each([
    ['HO', 'SWITCHED_OFF', 1, /switched off.*head office and Gifsy can still allocate/],
    ['MIS', 'SWITCHED_OFF', 1, /switched off.*head office and Gifsy can still allocate/],
    ['SALES', 'SWITCHED_OFF', 1, /switched off.*Redemption, allocation and new links are closed/],
    ['HO', 'SWITCHED_OFF', -1, /has ended.*Redemption, allocation and new links are closed/], // ended AND switched off
  ] as const)('closed banner for %s, %s, end date %i day(s) away', async (kind, liveState, days, re) => {
    const c = { ...c1, liveState, live: false, closedReason: 'This campaign is switched off.', endsAt: new Date(Date.now() + days * 86_400_000).toISOString() };
    render(page({ status: 'ready', me: meOf({ kind, campaigns: [c] }) }));
    expect((await screen.findByText(re)).textContent).toMatch(re);
  });

  it('SALES view: no created / pool / issued value columns; scratched value only', async () => {
    payload = dash({
      kind: 'SALES', scope: 'team', seesAmounts: false, zones: null,
      clubs: [{ id: 'club1', name: 'Gold', created: null, inPool: null, held: 4, heldByTeam: 6, issued: 3, revealed: 1, issuedValuePaise: null, revealedValuePaise: '5000' }],
      // owner 2026-12-07: the server sends SALES no message counters at all
      messages: null,
    });
    render(page({ status: 'ready', me: meOf({ role: 'SALES_ISR', kind: 'SALES', seesAmounts: false, canExport: false, nav: { dashboard: true, allocate: false, redeem: true, transactions: true, setup: false, unclaimed: true, reports: false, approvals: false, cardHistory: true } }) }));
    await screen.findByTestId('attention');
    expect(screen.getByText('In hand (you)')).toBeInTheDocument();
    expect(screen.getByText('In hand (your team)')).toBeInTheDocument();
    expect(screen.queryByText('You hold')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^My summary$/);
    expect(screen.queryByText('Issued value')).not.toBeInTheDocument();
    expect(screen.queryByText('In pool')).not.toBeInTheDocument();
    expect(screen.queryByText(/UNZONED/)).not.toBeInTheDocument();
    // no Allocate for this rep → the removed-holders tile has no Retrieve link
    expect(screen.queryByRole('link', { name: /^Retrieve/ })).not.toBeInTheDocument();
    // owner 2026-12-07: no WhatsApp / SMS delivery status for the sales team — no message table, no link-message cards
    expect(screen.queryByRole('table', { name: 'Message counters' })).not.toBeInTheDocument();
    expect(screen.queryByText('Messages to outlets')).not.toBeInTheDocument();
    expect(screen.getByTestId('attention')).not.toHaveTextContent(/link message|delivery|WhatsApp|SMS|OTP|messages? waiting/i);
    expect(screen.queryByRole('link', { name: 'See them' })).not.toBeInTheDocument();
  });

  it('"Nothing needs attention" only when every counter is zero', async () => {
    payload = dash({
      messages: { ...zero, sent: 3, untracked: 4, reportGone: 1, byChannel: { WHATSAPP: zero, SMS: zero }, link: { ...zero, sent: 3 }, other: zero, waiting: { total: 0, approval: 0, payment: 0, approvalCards: 0, unpaidCards: 0 }, otpFailed: 0 },
      notInList: { redemptions: 0, outlets: 0 },
      zones: { unzonedRedemptions: 0, unzonedCards: 0, forcedOffRatio: 0, zoneLevelLabel: 'ZNM' },
      removedHolders: { total: 0, byClub: [], rows: [] },
    });
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByText('Nothing needs attention right now.')).toBeInTheDocument();
  });

  it('a message reported NOT delivered is loud in Needs attention; the counter table has a Delivered column (§10A)', async () => {
    payload = dash({
      messages: {
        ...dash().messages!,
        failed: 3, deliveryFailed: 2, neverSent: 0, sent: 4, delivered: 7,
        byChannel: { WHATSAPP: { ...zero, failed: 1, deliveryFailed: 1, sent: 2, delivered: 5 }, SMS: { ...zero, failed: 2, deliveryFailed: 1, sent: 2, delivered: 2 } },
        link: { ...zero, failed: 2, deliveryFailed: 1 },
        other: { ...zero, failed: 1, deliveryFailed: 1 },
      },
    });
    render(page({ status: 'ready', me: meOf() }));
    const att = await screen.findByTestId('attention');
    // The link card counts LINK messages only — the same set "See them" (?delivery=problem) lists.
    expect(att).toHaveTextContent('2 link messages failed');
    expect(att).toHaveTextContent('1 link message went out but the delivery report says NOT delivered');
    // The amount / approved / credited messages are counted on their own, with their own words.
    expect(att).toHaveTextContent('1 outlet update did not reach the outlet');
    expect(att).toHaveTextContent('1 failed (1 reported NOT delivered)');
    expect(att).toHaveTextContent('The outlet’s link is not affected.');
    expect(att).not.toHaveTextContent(/MSG91/);
    const table = screen.getByRole('table', { name: 'Message counters' });
    expect(table).toHaveTextContent('Delivered');
    expect(table).toHaveTextContent('Sent — waiting for report');
    expect(table).toHaveTextContent('Sent — not tracked');
    expect(table).toHaveTextContent('No report after 24 h');
    expect(table).not.toHaveTextContent('Report expired'); // only when there is one
    const wa = screen.getByRole('row', { name: /WhatsApp/ });
    // Delivered · waiting · no report 24 h · not tracked · sending · failed · never sent
    expect(wa).toHaveTextContent(/WhatsApp\s*5\s*2\s*0\s*0\s*0\s*1\s*0/);
  });

  it('§10A: no delivery report after 24 h is loud (link card → the problem list); untracked and expired reports are split honestly', async () => {
    payload = dash({
      messages: {
        ...dash().messages!,
        ...zero,
        noReport: 2, untracked: 3, reportGone: 1, sent: 1,
        byChannel: { WHATSAPP: { ...zero, noReport: 2, untracked: 3, reportGone: 1, sent: 1 }, SMS: zero },
        link: { ...zero, noReport: 2 },
        other: zero,
      },
    });
    render(page({ status: 'ready', me: meOf() }));
    const att = await screen.findByTestId('attention');
    expect(att).toHaveTextContent('2 link messages with no delivery report after 24 h');
    expect(att).not.toHaveTextContent(/link messages? failed/);
    // plain words for HO / MIS: no vendor name in the delivery copy
    expect(att).toHaveTextContent('The messaging service accepted these, but no delivery report came back within 24 hours');
    expect(att).not.toHaveTextContent(/MSG91/);
    const links = screen.getAllByRole('link', { name: 'See them' });
    expect(links.every((l) => l.getAttribute('href') === '/scratch/transactions?delivery=problem')).toBe(true);
    const table = screen.getByRole('table', { name: 'Message counters' });
    expect(table).toHaveTextContent('Report expired');
    const wa = screen.getByRole('row', { name: /WhatsApp/ });
    // Delivered · waiting · no report 24 h · not tracked · report expired · sending · failed · never sent
    expect(wa).toHaveTextContent(/WhatsApp\s*0\s*1\s*2\s*3\s*1\s*0\s*0\s*0/);
  });

  it('phones: every card in the dashboard grids can shrink (min-w-0) so the wide messages table scrolls inside its card instead of being clipped', async () => {
    render(page({ status: 'ready', me: meOf() }));
    const grid = await screen.findByTestId('dashboard-progress-grid');
    expect(grid.children).toHaveLength(2);
    for (const card of Array.from(grid.children)) expect(card.className).toMatch(/(^|\s)min-w-0(\s|$)/);
    // the table's own wrapper is what scrolls
    const table = screen.getByRole('table', { name: 'Message counters' });
    expect(table.parentElement!.className).toMatch(/overflow-x-auto/);
    expect(grid.contains(table)).toBe(true);
    for (const tile of Array.from(screen.getByTestId('dashboard-stats-grid').children)) expect(tile.className).toMatch(/(^|\s)min-w-0(\s|$)/);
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
    // zone = the ZNM above the rep (owner 2026-12-01): labelled by name · code, never the raw id
    expect(t).toHaveTextContent('Test ZNM North · PLD-ZNM');
    expect(t).not.toHaveTextContent('su-znm-n');
    expect(t).toHaveTextContent('No zone');
    expect(t).not.toHaveTextContent('UNZONED');
    expect(screen.getByText(/count under the ZNM above them in the sales hierarchy/)).toBeInTheDocument();
    // every label is joined with a space on both sides (no "ZNMabove" run-on)
    expect(screen.getByText(/Reps with no ZNM above them, or with a broken reporting chain, count under "No zone"/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/ZNMabove|noZNM/);
    // honest column: active people, managers included (not just "sales people" / reps)
    expect(t).toHaveTextContent('Active people (incl. managers)');
    expect(screen.queryByTestId('broken-chains')).not.toBeInTheDocument();
  });

  it("Bajaj: the copy uses the tenant's name for the ZNM rung (ZH), never 'ZNM' / 'Zonal Manager'", async () => {
    payload = dash({ zones: { unzonedRedemptions: 2, unzonedCards: 3, forcedOffRatio: 0, zoneLevelLabel: 'ZH' } });
    zonesPayload = zonesOf({ zoneLevelLabel: 'ZH' });
    render(page({ status: 'ready', me: meOf() }));
    const att = await screen.findByTestId('attention');
    expect(att).toHaveTextContent('no ZH above them in the sales hierarchy');
    expect(att).toHaveTextContent('Add the missing ZH in the Employee Hierarchy');
    expect(screen.getByText(/count under the ZH above them in the sales hierarchy/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Show zones' }));
    await screen.findByRole('table', { name: 'Zones' });
    expect(document.body).not.toHaveTextContent(/ZNM above|Zonal Manager|missing ZNM/);
  });

  it('broken reporting chains are listed separately, by person, with the broken link in plain words', async () => {
    zonesPayload = zonesOf({
      brokenChains: {
        total: 2,
        truncated: false,
        items: [
          { salesUserId: 'su1', person: 'Loop P · E1', reason: 'CYCLE', detail: 'Reporting loop: Loop Q · E2 reports to Loop P · E1, who is below them' },
          { salesUserId: 'su3', person: 'Orphan · E3', reason: 'DANGLING', detail: "Orphan · E3 reports to someone who is not in this company's hierarchy" },
        ],
      },
    });
    render(page({ status: 'ready', me: meOf() }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show zones' }));
    const box = await screen.findByTestId('broken-chains');
    expect(box).toHaveTextContent('2 people have a broken reporting chain');
    expect(box).toHaveTextContent('Loop P · E1 — Reporting loop: Loop Q · E2 reports to Loop P · E1, who is below them');
    expect(box).toHaveTextContent("Orphan · E3 — Orphan · E3 reports to someone who is not in this company's hierarchy");
    expect(box).not.toHaveTextContent(/CYCLE|DANGLING/);
    expect(box).not.toHaveTextContent(/Showing the first/);
  });

  it('a long broken-chain list says it is cut short (total always shown)', async () => {
    zonesPayload = zonesOf({
      brokenChains: { total: 150, truncated: true, items: [{ salesUserId: 'su1', person: 'A · E1', reason: 'TOO_DEEP', detail: 'More than 20 levels' }] },
    });
    render(page({ status: 'ready', me: meOf() }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show zones' }));
    const box = await screen.findByTestId('broken-chains');
    expect(box).toHaveTextContent('150 people have a broken reporting chain');
    expect(box).toHaveTextContent('Showing the first 1 of 150.');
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

  describe('flagged redemptions / possible self-dealing (audit 2026-11-30 + 2026-12-04 — HO / Gifsy / MIS only)', () => {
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
      // honest heading: the total is "to check"; self-dealing is named only because a staff-phone rule matched
      expect(item).toHaveTextContent('Redemptions to check: 3');
      expect(item).toHaveTextContent(/possible self-dealing/);
      expect(item.className).toMatch(/bg-red-50/);
      expect(item).toHaveTextContent('Outlet mobile is a staff phone: 2');
      expect(item).toHaveTextContent('Rep has many not-in-list outlets: 1');
      expect(item).toHaveTextContent("Shares a UPI name with this rep's other outlets: 1");
      expect(item).not.toHaveTextContent('UPI looks like a staff phone'); // zero counts are not listed
      for (const r of RULES) expect(item).toHaveTextContent(r);
      expect(att).not.toHaveTextContent(/STAFF_MOBILE|REP_MANY_NEW_OUTLETS|REP_SHARED_UPI_NAME/);
      expect(screen.getByRole('link', { name: 'See flagged redemptions' })).toHaveAttribute('href', '/scratch/transactions?flagged=true');
    });

    it('only "many not-in-list outlets" flagged: an amber "to check" card that never says self-dealing; link still filters', async () => {
      payload = dash({ needsAttention: { selfDealing: { ...flagged, redemptions: 4, byRule: { STAFF_MOBILE: 0, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 4, REP_SHARED_UPI_NAME: 0 } } } });
      render(page({ status: 'ready', me: meOf() }));
      const item = await screen.findByTestId('attention-self-dealing');
      expect(item).toHaveTextContent('Redemptions to check: 4');
      expect(item).toHaveTextContent('Rep has many not-in-list outlets: 4');
      expect(item).toHaveTextContent('None matched a staff phone or UPI');
      expect(item).not.toHaveTextContent(/self-dealing/i);
      expect(item.className).toMatch(/bg-amber-50/);
      expect(item.className).not.toMatch(/bg-red-50/);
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
