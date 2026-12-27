/// <reference types="vitest/globals" />
/**
 * /scratch/home — the tile Home (owner 2026-12-07): one tile per screen the user has (role gate + /scratch/me nav),
 * most-used first (a rep's Redeem is first and the big one), badges only from existing APIs (cards you hold from /me,
 * awaiting approval, links not scratched, ready to pay), honest loading / failure (no made-up 0; tiles still work),
 * the header line (campaign + who you are) and the campaign picker.
 * Run: npx vitest run src/app/scratch/home/__tests__/home-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const userRef: { current: { role?: string; name?: string } | null } = { current: { role: 'CLIENT_ADMIN', name: 'Meera HO' } };
vi.mock('@/lib/auth-client', () => ({ getStoredUser: () => userRef.current, logout: vi.fn() }));

import Page from '../page';
import { choosePortalCampaign, ScratchMeContext, type ScratchMe, type ScratchMeState, type ScratchNavKey } from '@/lib/scratch/me';

const ALL: Record<ScratchNavKey, boolean> = { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: true, approvals: true, cardHistory: true };
const c1 = {
  id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null,
  clubs: [{ id: 'g', name: 'Gold', sortOrder: 1 }, { id: 's', name: 'Silver', sortOrder: 2 }],
};
const c2 = { ...c1, id: 'camp2', name: 'Holi', code: 'HOL', liveState: 'ENDED' as const, live: false, closedReason: 'Ended' };
const meOf = (over: Partial<ScratchMe> = {}): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [c1],
  nav: { ...ALL, redeem: false, setup: false },
  ...over,
});
const rep = (over: Partial<ScratchMe> = {}): ScratchMe =>
  meOf({
    role: 'SALES_ISR', kind: 'SALES', seesAmounts: false, canExport: false,
    sales: { salesUserId: 'su1', name: 'Ravi Kumar', employeeCode: 'E1', levelCode: 'ISR', levelName: 'Sales rep', hasTeam: true, teamSize: 3 },
    campaigns: [{ ...c1, clubs: [{ id: 'g', name: 'Gold', sortOrder: 1, held: 5 }, { id: 's', name: 'Silver', sortOrder: 2, held: 7 }] }],
    nav: { ...ALL, setup: false },
    ...over,
  });

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
type Reply = ReturnType<typeof json> | 'pending';
const replies: { approvals: Reply; unclaimed: Reply; payments: Reply } = { approvals: 'pending', unclaimed: 'pending', payments: 'pending' };
let fetchMock: ReturnType<typeof vi.fn>;
const answer = (r: Reply) => (r === 'pending' ? new Promise(() => {}) : Promise.resolve(r));

const page = (state: ScratchMeState) => (
  <ScratchMeContext.Provider value={{ ...state, retry: vi.fn() }}>
    <Page />
  </ScratchMeContext.Provider>
);
const tileLabels = async () => {
  const list = await screen.findByRole('list', { name: 'Your screens' });
  return within(list).getAllByRole('link').map((a) => a.getAttribute('href'));
};

beforeEach(() => {
  window.history.replaceState(null, '', '/scratch/home'); // no `?c=` left over from a header-switch test
  userRef.current = { role: 'CLIENT_ADMIN', name: 'Meera HO' };
  replies.approvals = json({ campaign: c1, summary: { pending: { cards: 14, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, rejected: { cards: 0, amountPaise: 0 }, pendingNotInList: 0 }, total: 14, items: [], nextCursor: null });
  replies.unclaimed = json({ campaign: c1, scope: 'all', seesAmounts: true, canExport: true, readOnly: false, total: 1234, items: [], nextCursor: null });
  replies.payments = json({ campaign: c1, totals: { eligible: { cards: 8, amountPaise: 0 } } });
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn((url: string) => {
    if (url.includes('/approvals')) return answer(replies.approvals);
    if (url.includes('/unclaimed')) return answer(replies.unclaimed);
    if (url.endsWith('/payouts')) return answer(replies.payments);
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/home', () => {
  it('sales rep: Redeem is first and the big tile; no Approvals / Payments / Setup; "My summary"; cards-held badge from /me', async () => {
    userRef.current = { role: 'SALES_ISR', name: 'Ravi Kumar' };
    render(page({ status: 'ready', me: rep() }));
    expect(await tileLabels()).toEqual([
      '/scratch/redeem', '/scratch/allocate', '/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports',
    ]);
    const redeem = screen.getByTestId('tile-redeem');
    expect(redeem.parentElement!.className).toContain('sm:col-span-2');
    expect(redeem).toHaveTextContent('Give scratch cards to an outlet');
    expect(await screen.findByTestId('badge-redeem')).toHaveTextContent('12 cards in hand');
    expect(screen.getByTestId('tile-dashboard')).toHaveTextContent('My summary');
    expect(screen.queryByTestId('tile-approvals')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tile-payments')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tile-setup')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Home/ })).not.toBeInTheDocument(); // no tile for Home itself
    // the unclaimed count for a rep uses the page's default team scope
    expect(await screen.findByTestId('badge-unclaimed')).toHaveTextContent('1,234 not scratched yet');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/api\/scratch\/campaigns\/camp1\/unclaimed\?scope=team/));
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/approvals'));
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/payouts'));
    expect(screen.getByTestId('home-who')).toHaveTextContent('Diwali · Ravi Kumar · Sales rep');
  });

  it('tier hidden (owner 2026-12-07): no clubs from /me — the badge uses the combined cards-in-hand total, no club name', async () => {
    userRef.current = { role: 'SALES_ISR', name: 'Ravi Kumar' };
    render(page({ status: 'ready', me: rep({ tierHidden: true, campaigns: [{ ...c1, clubs: [], cardsInHand: 9 }] }) }));
    expect(await screen.findByTestId('badge-redeem')).toHaveTextContent('9 cards in hand');
    expect(document.body.textContent).not.toMatch(/Gold|Silver/);
  });

  it('client also has the wheel: one more tile, last, linking to /wheel; every other tile unchanged', async () => {
    const { WheelTileContext } = await import('@/lib/wheel-landing');
    userRef.current = { role: 'SALES_ISR', name: 'Ravi Kumar' };
    render(<WheelTileContext.Provider value={true}>{page({ status: 'ready', me: rep() })}</WheelTileContext.Provider>);
    expect(await tileLabels()).toEqual([
      '/scratch/redeem', '/scratch/allocate', '/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports', '/wheel',
    ]);
    expect(screen.getByTestId('tile-wheel')).toHaveTextContent('Spin the Wheel');
  });

  it('a tile is never shown when /me denies the screen (rep with nobody below: no Allocate; no Excel rung: no Reports)', async () => {
    userRef.current = { role: 'SALES_ISR' };
    render(page({ status: 'ready', me: rep({ nav: { ...ALL, setup: false, allocate: false, reports: false } }) }));
    expect(await tileLabels()).toEqual(['/scratch/redeem', '/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed']);
  });

  it('HO: Approvals first with the awaiting-approval badge; Unclaimed badge; header shows campaign + who', async () => {
    render(page({ status: 'ready', me: meOf() }));
    expect(await tileLabels()).toEqual([
      '/scratch/approvals', '/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/allocate', '/scratch/reports',
      '/scratch/card-history',
      // owner 2026-12-07: Approvers (which MIS users may approve), the client admin's Outlet list + the shared Employee Hierarchy page
      '/scratch/approvers', '/scratch/outlets', '/admin/hierarchy?from=scratch',
      // owner 2026-12-09: Login history — HO + Gifsy only
      '/scratch/login-history',
      // 2026-12-08: the shared Downloads page (bulk-allocation / payment results) — HO + Gifsy only
      '/admin/downloads?from=scratch',
    ]);
    expect(screen.getByTestId('tile-approvers')).toHaveTextContent('Choose which MIS users may approve scratch cards.');
    expect(screen.getByTestId('tile-outlets')).toHaveTextContent('Outlet list');
    expect(screen.getByTestId('tile-hierarchy')).toHaveTextContent('Employee hierarchy');
    expect(screen.getByTestId('tile-hierarchy')).toHaveAttribute('href', '/admin/hierarchy?from=scratch');
    expect(screen.getByTestId('tile-downloads')).toHaveTextContent('Downloads');
    expect(screen.getByTestId('tile-downloads')).toHaveAttribute('href', '/admin/downloads?from=scratch');
    expect(screen.getByTestId('tile-login-history')).toHaveTextContent('Login history');
    expect(screen.getByTestId('tile-login-history')).toHaveTextContent('Who signed in when, and how many days each person used the app.');
    expect(await screen.findByTestId('badge-approvals')).toHaveTextContent('14 cards to approve');
    expect(await screen.findByTestId('badge-unclaimed')).toHaveTextContent('1,234 not scratched yet');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/approvals\?status=PENDING/));
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/unclaimed\?scope=all/));
    expect(screen.getByTestId('tile-dashboard')).toHaveTextContent('Summary');
    expect(screen.queryByTestId('tile-redeem')).not.toBeInTheDocument();
    expect(screen.queryByTestId('badge-redeem')).not.toBeInTheDocument();
    expect(screen.getByTestId('home-who')).toHaveTextContent('Diwali · Meera HO · Head office');
    // the first tile is big only for a rep's Redeem
    expect(screen.getByTestId('tile-approvals').parentElement!.className).not.toContain('sm:col-span-2');
  });

  it('Gifsy: Summary, Transactions, Approvals, Payments, Setup, Unclaimed …; ready-to-pay badge', async () => {
    userRef.current = { role: 'GIFSY_ADMIN', name: 'Ops' };
    render(page({ status: 'ready', me: meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY', nav: { ...ALL, redeem: false } }) }));
    expect(await tileLabels()).toEqual([
      '/scratch/dashboard', '/scratch/transactions', '/scratch/approvals', '/scratch/payments', '/scratch/setup', '/scratch/unclaimed',
      '/scratch/allocate', '/scratch/reports', '/scratch/card-history', '/scratch/approvers', '/admin/hierarchy?from=scratch', '/scratch/login-history', '/admin/downloads?from=scratch',
    ]);
    expect(screen.queryByTestId('tile-outlets')).not.toBeInTheDocument(); // Gifsy has Setup → Outlets
    expect(await screen.findByTestId('badge-payments')).toHaveTextContent('8 ready to pay');
  });

  it('MIS (view only): Summary, Transactions, Unclaimed, Reports — no action-only tiles; unclaimed copy has no "send"', async () => {
    userRef.current = { role: 'MIS_USER', name: 'Mo' };
    render(page({ status: 'ready', me: meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, nav: { ...ALL, approvals: false } }) }));
    expect(await tileLabels()).toEqual(['/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports', '/scratch/card-history']);
    expect(screen.getByTestId('tile-unclaimed')).not.toHaveTextContent(/send/i);
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/approvals'));
    expect(screen.getByTestId('home-who')).toHaveTextContent('Mo · MIS (view only)');
  });

  it('MIS allowed to approve (owner 2026-12-07): Approvals tile first with the "N cards to approve" badge; still no action tiles', async () => {
    userRef.current = { role: 'MIS_USER', name: 'Mo' };
    render(page({ status: 'ready', me: meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, nav: ALL }) }));
    expect(await tileLabels()).toEqual([
      '/scratch/approvals', '/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports', '/scratch/card-history',
    ]);
    expect(await screen.findByTestId('badge-approvals')).toHaveTextContent('14 cards to approve');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/approvals\?status=PENDING/));
    expect(screen.queryByTestId('tile-approvers')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tile-login-history')).not.toBeInTheDocument(); // owner 2026-12-09: HO + Gifsy only
    expect(screen.queryByTestId('tile-downloads')).not.toBeInTheDocument(); // MIS cannot open /admin/downloads on a scratch-only tenant
    expect(screen.queryByTestId('tile-payments')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tile-allocate')).not.toBeInTheDocument();
    expect(screen.getByTestId('home-who')).toHaveTextContent('Mo · MIS (view + approvals)');
  });

  it('badges still loading show nothing (no 0); tiles work', async () => {
    replies.approvals = 'pending';
    replies.unclaimed = 'pending';
    render(page({ status: 'ready', me: meOf() }));
    expect(await tileLabels()).toHaveLength(12); // HO: 6 + Card history + Approvers + Outlet list + Employee hierarchy + Login history + Downloads
    expect(screen.queryByTestId('badge-approvals')).not.toBeInTheDocument();
    expect(screen.queryByTestId('badge-unclaimed')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home-badges-failed')).not.toBeInTheDocument();
  });

  it('a failed badge shows nothing (never a made-up 0) + a loud "couldn\'t load" line with Retry; the other badge and the tiles still work', async () => {
    replies.approvals = json('Bad Gateway', false, 502);
    render(page({ status: 'ready', me: meOf() }));
    const alert = await screen.findByTestId('home-badges-failed');
    expect(alert).toHaveTextContent("Couldn't load the counts for Approvals (Bad Gateway)"); // the real reason, e.g. a revoked approve right
    expect(alert).toHaveTextContent('The tiles still work');
    expect(screen.queryByTestId('badge-approvals')).not.toBeInTheDocument();
    expect(screen.getByTestId('tile-approvals')).toHaveAttribute('href', '/scratch/approvals');
    expect(await screen.findByTestId('badge-unclaimed')).toHaveTextContent('1,234');
    // Retry recovers
    replies.approvals = json({ campaign: c1, summary: { pending: { cards: 3, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, rejected: { cards: 0, amountPaise: 0 }, pendingNotInList: 0 }, total: 3, items: [], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('badge-approvals')).toHaveTextContent('3 cards to approve');
    expect(screen.queryByTestId('home-badges-failed')).not.toBeInTheDocument();
  });

  it('a reply without the approvals summary is a failure, not 0; a zero count shows no badge', async () => {
    replies.approvals = json({ campaign: c1, summary: null, total: 0, items: [], nextCursor: null });
    replies.unclaimed = json({ campaign: c1, scope: 'all', seesAmounts: true, canExport: true, readOnly: false, total: 0, items: [], nextCursor: null });
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('home-badges-failed')).toHaveTextContent('Approvals');
    expect(screen.getByTestId('home-badges-failed')).not.toHaveTextContent('Unclaimed');
    expect(screen.queryByTestId('badge-unclaimed')).not.toBeInTheDocument();
  });

  it('/me loading → loading state; /me failed → the role tiles from the stored role (no badges needing a campaign)', async () => {
    const { unmount } = render(page({ status: 'loading' }));
    expect(screen.getByRole('status')).toHaveTextContent('Loading your scratch cards…');
    unmount();
    userRef.current = { role: 'MIS_USER', name: 'Mo' };
    render(page({ status: 'error', message: 'Bad Gateway' }));
    expect(await tileLabels()).toEqual(['/scratch/dashboard', '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports', '/scratch/card-history']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no campaign yet: the tiles still show (Gifsy can reach Setup); header says so; no counts asked for', async () => {
    userRef.current = { role: 'GIFSY_ADMIN', name: 'Ops' };
    render(page({ status: 'ready', me: meOf({ role: 'GIFSY_ADMIN', kind: 'GIFSY', campaigns: [], nav: { ...ALL, redeem: false } }) }));
    expect(await tileLabels()).toContain('/scratch/setup');
    expect(screen.getByTestId('home-who')).toHaveTextContent('No campaign yet · Ops · Gifsy admin');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('campaign: Home follows the header choice (no picker of its own); a switch reloads the counts and is remembered', async () => {
    render(page({ status: 'ready', me: meOf({ campaigns: [c1, c2] }) }));
    await screen.findByTestId('badge-approvals');
    expect(screen.queryByRole('combobox', { name: 'Campaign' })).toBeNull();
    act(() => choosePortalCampaign('camp2')); // what the header switch does
    expect(await screen.findByText(/Holi \(Ended\)/, { selector: '[data-testid="home-who"]' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/campaigns/camp2/approvals'));
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('camp2');
  });

  it('S3: Home re-reads /scratch/me when it opens (cards in hand never stale after a redeem / allocate)', async () => {
    const refresh = vi.fn(async () => {});
    userRef.current = { role: 'SALES_ISR', name: 'Ravi Kumar' };
    render(
      <ScratchMeContext.Provider value={{ status: 'ready', me: rep(), retry: () => {}, refresh }}>
        <Page />
      </ScratchMeContext.Provider>,
    );
    await screen.findByTestId('badge-redeem');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('UI/UX: count badges are amber (work waiting, not an error); Retry is a 44 px target', async () => {
    replies.approvals = json('Bad Gateway', false, 502);
    render(page({ status: 'ready', me: meOf() }));
    const badge = await screen.findByTestId('badge-unclaimed');
    expect(badge.className).toMatch(/amber/);
    expect(badge.className).not.toMatch(/red/);
    expect(screen.getByRole('button', { name: 'Retry' }).className.split(/\s+/)).toContain('min-h-11');
  });

  it('every tile is a single keyboard-focusable link of at least 44 px', async () => {
    userRef.current = { role: 'SALES_ISR' };
    render(page({ status: 'ready', me: rep() }));
    const list = await screen.findByRole('list', { name: 'Your screens' });
    for (const li of within(list).getAllByRole('listitem')) {
      const links = within(li).getAllByRole('link');
      expect(links).toHaveLength(1);
      expect(links[0].className).toContain('focus-visible:ring-2');
      expect(links[0].querySelector('.min-h-\\[44px\\]')).not.toBeNull();
    }
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin ───────────────────────────────────────────────────────────────
describe('/scratch/home — the zonal admin (ZTMSE)', () => {
  const zonal = (set: boolean): ScratchMe =>
    rep({
      role: 'ZONAL_ADMIN',
      canExport: true,
      sales: {
        salesUserId: 't1', name: 'Tara', employeeCode: 'T1', levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: set, teamSize: set ? 3 : 0,
        zonal: set
          ? { znmId: 'z1', zoneStatus: 'OK', label: 'ZTMSE', znm: { id: 'z1', name: 'Zeb', employeeCode: 'Z9', removed: false } }
          : { znmId: null, zoneStatus: 'NO_ZONE', label: 'ZTMSE', znm: null },
      },
      nav: { ...ALL, redeem: false, approvals: false, setup: false, cardHistory: set },
    });
  it('zone line + own stock; no Redeem tile; Allocate first', async () => {
    userRef.current = { role: 'ZONAL_ADMIN', name: 'Tara' };
    render(page({ status: 'ready', me: zonal(true) }));
    expect(await screen.findByTestId('home-zone')).toHaveTextContent('Your zone: Zeb (Z9) · 12 cards in your stock');
    const hrefs = await tileLabels();
    expect(hrefs[0]).toBe('/scratch/allocate');
    expect(hrefs).not.toContain('/scratch/redeem');
    expect(hrefs).not.toContain('/scratch/approvals');
  });
  it('Unclaimed tile is view-only wording for a zonal admin (never "send a new one")', async () => {
    userRef.current = { role: 'ZONAL_ADMIN', name: 'Tara' };
    render(page({ status: 'ready', me: zonal(true) }));
    await screen.findByTestId('home-zone');
    expect(screen.queryByText(/send a new one/)).toBeNull();
    expect(screen.getByText('Links the outlet has not scratched yet.')).toBeInTheDocument();
  });
  it('zone not set: a loud alert to ask head office', async () => {
    userRef.current = { role: 'ZONAL_ADMIN', name: 'Tara' };
    render(page({ status: 'ready', me: zonal(false) }));
    const z = await screen.findByTestId('home-zone');
    expect(z).toHaveAttribute('role', 'alert');
    expect(z).toHaveTextContent(/^Zone not set — ask head office to pick your ZNM on the Employee hierarchy page\./);
  });
});
