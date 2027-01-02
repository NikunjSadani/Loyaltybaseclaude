/// <reference types="vitest/globals" />
/**
 * Wheel results screens. Only the network, the router and the Gifsy "client chosen?" check are replaced; the replies have
 * exactly the keys the API spec pins per role (api/src/spin/results/spin-results.pglite.spec.ts, "fields per role").
 * Run: npx vitest run src/app/wheel --maxWorkers=2
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react';

const nav = vi.hoisted(() => ({ query: '', params: {} as Record<string, string>, router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  useParams: () => nav.params,
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const who = vi.hoisted(() => ({ role: 'CLIENT_ADMIN', unassumed: 'no' }));
vi.mock('@/lib/auth-client', () => ({ getStoredUser: () => ({ role: who.role }) }));
vi.mock('@/app/scratch/_components/scratch-client-picker', () => ({ useUnassumedGifsy: () => who.unassumed }));
const saveFile = vi.hoisted(() => vi.fn());
vi.mock('@/lib/download', () => ({ downloadBlob: saveFile }));

import WheelHomePage from '../../home/page';
import WheelResultsPage from '../page';
import WheelSummaryPage from '../[campaignId]/page';
import WheelOutletsPage from '../[campaignId]/outlets/page';
import WheelWinnersPage from '../[campaignId]/winners/page';
import WheelOutletPage from '../[campaignId]/outlets/[entryId]/page';
import { campaignDates, claimText, deliveryText } from '../_lib/results-text';

type Kind = 'GIFSY' | 'CLIENT' | 'SALES' | 'ZONAL';
const KINDS: Kind[] = ['GIFSY', 'CLIENT', 'SALES', 'ZONAL'];
const head = (k: Kind) => k === 'GIFSY' || k === 'CLIENT';
const NOTICE = 'Your zone is not set, so there are no outlets to show. Ask head office to set it.';

const campaign = { id: 'c1', code: 'diwali', name: 'Diwali Dhamaka', startAt: '2026-10-01T04:30:00Z', endAt: '2026-10-02T12:30:00Z', closedAt: null, state: 'LIVE' };
const scopeOf = (k: Kind, notice: string | null = null) => ({
  covers: head(k) ? 'CLIENT' : k === 'ZONAL' ? 'ZONE' : 'TEAM',
  zone: k === 'ZONAL' ? { label: 'ZTMSE', status: notice ? 'NO_ZONE' : 'OK' } : null,
  notice,
});
const identity = {
  entryId: 'e1', outletCode: 'E1', name: 'Asha Stores', mobile: '9876500001', mobileProblem: null as string | null, linked: true, tier: { id: 't1', name: 'Gold' }, zoneName: 'North', state: 'MH',
  salesPerson: { id: 'X1', name: 'Ravi', employeeCode: 'E-X1', mappedBy: 'OUTLET' },
};
const clientExtra = { email: 'asha@example.com', casesPurchased: 12.5 };
const outletOf = (k: Kind) => ({
  ...identity, spinsTotal: 5, spinsUsed: 3, spinsUnused: 2, won: true, claimStatus: 'SUBMITTED', prizeName: 'Mixer', fulfilmentStatus: 'DISPATCHED',
  ...(head(k) ? { ...clientExtra, employeeCode: 'UP-9' } : {}),
  ...(k === 'GIFSY' ? { ownWinChanceBp: 750, forcedLosses: 2 } : {}),
});
const claimOf = (k: Kind) => ({
  winId: 'w1', claimStatus: 'SUBMITTED', fulfilmentStatus: 'DISPATCHED', prizeName: 'Mixer', wonAt: '2026-10-01T05:00:00Z', chosenAt: '2026-10-01T06:00:00Z',
  submittedAt: '2026-10-01T07:00:00Z', checkedAt: null, sentBackAt: null, sentBackReason: null, cancelledAt: null, cancelReason: null,
  ...(head(k) ? { prizeValuePaise: '250000', claimantName: 'Asha Rao', address: '1 Main Rd', city: 'Pune', addressState: 'MH', pincode: '411001' } : {}),
  ...(k === 'GIFSY' ? { panNumber: 'ABCDE1234F', hasPanPhoto: true, panSource: 'OUTLET', detailsSource: 'OUTLET', panRemovedAt: null, recheckNeeded: true } : {}),
});
const detailOf = (k: Kind) => ({
  campaign, scope: scopeOf(k), outlet: outletOf(k),
  plays: [
    { spinNo: 1, result: 'WIN', playedAt: '2026-10-01T05:00:00Z', ...(k === 'GIFSY' ? { forcedLoss: false, lossReason: null, winChanceBp: 750, door: 'LINK' } : {}) },
    { spinNo: 2, result: 'LOSE', playedAt: '2026-10-01T05:01:00Z', ...(k === 'GIFSY' ? { forcedLoss: true, lossReason: 'ALREADY_WON', winChanceBp: 0, door: 'PORTAL' } : {}) },
  ],
  claim: {
    ...claimOf(k),
    deliveries: [{ attemptNo: 1, courier: 'BlueDart', trackingNumber: 'T1', dispatchedAt: '2026-10-01T09:00:00Z', outcome: 'FAILED', outcomeAt: '2026-10-02T09:00:00Z', ...(head(k) ? { outcomeNote: 'Shop shut', failedParcel: null } : {}) }],
  },
});
const counts = { outletsListed: 1234, outletsSpun: 800, spinsTotal: 3000, spinsUsed: 1700, spinsUnused: 1300, wins: 40, notChosen: 3, chosen: 0, submitted: 30, checked: 0, sentBack: 0, forfeited: 7, cancelled: 0 };
const summaryOf = (k: Kind, totals: object = {}) => ({
  campaign, scope: scopeOf(k), totals: { ...counts, ...(head(k) ? { notMappedToAnyone: 12 } : {}), ...totals },
  byTier: [{ tierId: 't1', tierName: 'Gold', ...counts }], byZone: [{ zoneKey: 'NORTH', zoneName: 'North', ...counts }],
  byTierAndZone: [{ tierId: 't1', tierName: 'Gold', zoneKey: 'NORTH', zoneName: 'North', ...counts }],
});
const listOf = (k: Kind, items: object[], more: object = {}) => ({ campaign, scope: scopeOf(k), total: items.length, page: 1, limit: 25, items, ...more });

const API = '/api/spin/results/campaigns';
const NOT_SPUN_URL = `${API}/c1/outlets?spins=NOT_STARTED&limit=1`;
type Answer = { status?: number; body?: unknown; blob?: Blob; headers?: Record<string, string> } | 'offline';
let answers: Record<string, Answer | Promise<Answer>>;
const calls: { method: string; url: string }[] = [];
const data = (d: unknown): Answer => ({ body: { success: true, data: d } });
const refusal = (status: number, error: string): Answer => ({ status, body: { success: false, error } });
const callsTo = (part: string) => calls.filter((c) => c.url.includes(part));

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  answers = { [NOT_SPUN_URL]: data(listOf('CLIENT', [outletOf('CLIENT')], { total: 1430, limit: 1 })) };
  Object.assign(nav, { query: '', params: { campaignId: 'c1', entryId: 'e1' } });
  Object.assign(who, { role: 'CLIENT_ADMIN', unassumed: 'no' });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url });
    const a = await answers[url];
    if (a === undefined) throw new Error(`No answer set for ${url}`);
    if (a === 'offline') throw new TypeError('Failed to fetch');
    const status = a.status ?? 200;
    return {
      ok: status < 400, status, statusText: '', headers: new Headers(a.headers), text: async () => JSON.stringify(a.body), json: async () => a.body, blob: async () => a.blob,
    };
  });
});
afterEach(() => vi.unstubAllGlobals());

const text = () => document.body.textContent ?? '';
/** What must never be drawn for people who are not sent it, not even as a label. */
const GIFSY_ONLY = /PAN|chance|already won|re-?check|why it lost|opened from|who gave/i;
const HEAD_ONLY = /asha@example|email|cases|employee code|₹|gift value|winner's name|asha rao|main rd|address|not mapped to anyone|shop shut/i;

describe('home', () => {
  it('lists campaigns with state and India-time dates, and links to the results', async () => {
    answers[API] = data({ scope: scopeOf('SALES'), campaigns: [campaign, { ...campaign, id: 'c2', name: 'Old one', state: 'STOPPED', closedAt: '2026-10-01T12:30:00Z' }, { ...campaign, id: 'c3', name: 'Ran out', state: 'STOPPED' }] });
    render(<WheelHomePage />);
    const [live, old, ranOut] = await screen.findAllByRole('listitem');
    expect(within(ranOut).getByText('Ended')).toBeInTheDocument();
    expect(ranOut).not.toHaveTextContent('Closed');
    expect(live).toHaveTextContent(/Diwali Dhamaka.*Live.*01 Oct 2026, 10:00 am to 02 Oct 2026, 06:00 pm/);
    expect(within(live).getByRole('link')).toHaveAttribute('href', '/wheel/results/c1');
    expect(old).toHaveTextContent(/Closed.*Closed early on 01 Oct 2026, 06:00 pm/);
  });

  it.each([['GIFSY_ADMIN', /This client has no Spin the Wheel campaign yet/], ['SALES_SO', /once Gifsy has switched them on/]])('%s with no campaigns', async (role, words) => {
    who.role = role;
    answers[API] = data({ scope: scopeOf('CLIENT'), campaigns: [] });
    render(<WheelHomePage />);
    expect(await screen.findByTestId('empty')).toHaveTextContent(words);
  });

  it('a Gifsy admin without a client is told how to choose one, not shown an error', async () => {
    Object.assign(who, { role: 'GIFSY_ADMIN', unassumed: 'yes' });
    answers[API] = refusal(400, 'Unknown client: gifsy');
    render(<WheelHomePage />);
    expect(await screen.findByRole('link', { name: 'Go to clients' })).toHaveAttribute('href', '/gifsy/clients');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows loading, then the error with a retry that works', async () => {
    answers[API] = 'offline';
    render(<WheelHomePage />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading campaigns');
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/);
    answers[API] = data({ scope: scopeOf('ZONAL', NOTICE), campaigns: [campaign] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Diwali Dhamaka')).toBeInTheDocument();
    expect(screen.getByTestId('scope-notice')).toHaveTextContent(NOTICE);
  });
});

describe('menu entry "Results"', () => {
  it('opens the live campaign, else the latest closed one', async () => {
    answers[API] = data({ scope: scopeOf('SALES'), campaigns: [{ ...campaign, id: 'next', state: 'NOT_STARTED' }, { ...campaign, id: 'old', state: 'STOPPED' }, campaign] });
    const first = render(<WheelResultsPage />);
    await waitFor(() => expect(nav.router.replace.mock.calls).toEqual([['/wheel/results/c1']]));
    first.unmount();
    nav.router.replace.mockClear();
    answers[API] = data({ scope: scopeOf('SALES'), campaigns: [{ ...campaign, id: 'next', state: 'NOT_STARTED' }, { ...campaign, id: 'old', state: 'STOPPED' }] });
    render(<WheelResultsPage />);
    await waitFor(() => expect(nav.router.replace.mock.calls).toEqual([['/wheel/results/old']]));
  });
  it('says so when there is none', async () => {
    answers[API] = data({ scope: scopeOf('SALES'), campaigns: [] });
    render(<WheelResultsPage />);
    expect(await screen.findByTestId('empty')).toHaveTextContent('No campaigns yet');
    expect(nav.router.replace).not.toHaveBeenCalled();
  });
});

describe('summary', () => {
  it.each(KINDS)('%s: counts, claim progress and splits; "not mapped" and Excel only for the whole client', async (k) => {
    answers[`${API}/c1/summary`] = data(summaryOf(k));
    render(<WheelSummaryPage />);
    expect(await screen.findByRole('list', { name: 'Totals' })).toHaveTextContent('1,234');
    expect(screen.getByRole('link', { name: /Won, gift not chosen yet/ })).toHaveAttribute('href', '/wheel/results/c1/winners?claimStatus=WON');
    expect(screen.getByRole('link', { name: /Lost the gift: not chosen before the campaign closed/ })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Results by tier' })).toHaveTextContent('Gold');
    fireEvent.click(screen.getByRole('button', { name: 'Tier and zone' }));
    expect(within(screen.getByRole('table', { name: 'Results by tier and zone' })).getAllByRole('rowheader').map((h) => h.textContent)).toEqual(['Gold', 'North']);
    expect(screen.getByRole('link', { name: 'Summary' })).toHaveAttribute('aria-current', 'page');

    const notMapped = screen.queryByRole('link', { name: /not mapped to anyone/ });
    expect(notMapped?.getAttribute('href') ?? null).toBe(head(k) ? '/wheel/results/c1/outlets?mapping=none' : null);
    expect(screen.queryAllByRole('button', { name: /Excel/ })).toHaveLength(head(k) ? 1 : 0);
    if (!head(k)) expect(text()).not.toMatch(/excel|download|not mapped/i);
  });

  it.each([[null, 'Ended'], ['2026-10-01T12:30:00Z', 'Closed']])('stopped with closedAt %s: the badge says %s', async (closedAt, badge) => {
    answers[`${API}/c1/summary`] = data({ ...summaryOf('SALES'), campaign: { ...campaign, state: 'STOPPED', closedAt } });
    render(<WheelSummaryPage />);
    expect(await screen.findByText(badge)).toBeInTheDocument();
    expect(screen.queryByText(badge === 'Ended' ? 'Closed' : 'Ended')).not.toBeInTheDocument();
  });

  it.each(KINDS)('%s: "Not spun yet" shows the total of the filtered list itself and opens that list', async (k) => {
    answers[`${API}/c1/summary`] = data(summaryOf(k)); // 1,234 listed - 800 spun would be 434: must not be used
    render(<WheelSummaryPage />);
    const box = await screen.findByRole('link', { name: /Not spun yet: 1,430 outlets/ });
    expect(box).toHaveAttribute('href', '/wheel/results/c1/outlets?spins=NOT_STARTED');
    expect(text()).not.toContain('434');
  });

  it('"Not spun yet": nothing to open at zero; a failed count says so, keeps the link and can be retried', async () => {
    answers[`${API}/c1/summary`] = data(summaryOf('SALES'));
    answers[NOT_SPUN_URL] = refusal(500, 'Something broke');
    render(<WheelSummaryPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Something broke');
    expect(screen.getByRole('link', { name: /^Not spun yet/ })).toHaveAttribute('href', '/wheel/results/c1/outlets?spins=NOT_STARTED');
    expect(text()).not.toMatch(/Not spun yet: \d/);
    answers[NOT_SPUN_URL] = data(listOf('SALES', [], { limit: 1 }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Not spun yet: 0 outlets')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Not spun yet/ })).not.toBeInTheDocument();
  });

  it('an unusable zone: the reason from the server, and no made-up table of zeros', async () => {
    answers[`${API}/c1/summary`] = data({ ...summaryOf('ZONAL', { outletsListed: 0 }), scope: scopeOf('ZONAL', NOTICE) });
    render(<WheelSummaryPage />);
    expect(await screen.findByTestId('scope-notice')).toHaveTextContent(NOTICE);
    expect(screen.getByTestId('empty')).toHaveTextContent('No outlets to show');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the server message and retries', async () => {
    answers[`${API}/c1/summary`] = refusal(404, 'Campaign not found.');
    render(<WheelSummaryPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Campaign not found.');
    answers[`${API}/c1/summary`] = data(summaryOf('SALES'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Diwali Dhamaka' })).toBeInTheDocument();
  });
});

describe('lists', () => {
  const openList = async (k: Kind, list: 'outlets' | 'winners', query = '', reply: Answer | Promise<Answer> = data(listOf(k, [list === 'outlets' ? outletOf(k) : { ...identity, ...claimOf(k), ...(head(k) ? clientExtra : {}) }]))) => {
    nav.query = query;
    answers[`${API}/c1/summary`] = data(summaryOf(k));
    answers[`${API}/c1/${list}${query ? `?${query}` : ''}`] = reply;
    const Page = list === 'outlets' ? WheelOutletsPage : WheelWinnersPage;
    const view = render(<Page />);
    await screen.findByRole('option', { name: 'Gold' });
    return { ...view, Page };
  };
  const applied = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    return nav.router.push.mock.calls.at(-1)?.[0];
  };

  it.each(KINDS)('%s: only Gifsy gets the link from a winner to its claim', async (k) => {
    await openList(k, 'winners');
    await screen.findByRole('table', { name: 'Winners' });
    expect(screen.queryAllByRole('link', { name: 'Open the claim of Asha Stores' }).map((l) => l.getAttribute('href'))).toEqual(k === 'GIFSY' ? [`/wheel/claims/c1/wins/${claimOf(k).winId}?view=ALL`] : []);
  });

  it.each(KINDS)('%s: outlets list', async (k) => {
    await openList(k, 'outlets');
    const table = await screen.findByRole('table', { name: 'Outlets' });
    expect(within(table).getByRole('link', { name: 'Asha Stores' })).toHaveAttribute('href', '/wheel/results/c1/outlets/e1');
    expect(within(table).getByRole('link', { name: 'Call Asha Stores on 9876500001' })).toHaveAttribute('href', 'tel:9876500001');
    expect(table).toHaveTextContent('Details submitted, waiting for Gifsy to check');
    expect(table).toHaveTextContent('3 of 5 (2 left)');
    expect(screen.queryAllByRole('button', { name: /Excel/ })).toHaveLength(head(k) ? 1 : 0);
    expect(screen.queryAllByLabelText('Sales person')).toHaveLength(head(k) ? 1 : 0);
    if (k !== 'GIFSY') expect(text()).not.toMatch(GIFSY_ONLY);
    if (!head(k)) expect(text()).not.toMatch(HEAD_ONLY);
  });

  it.each(KINDS)('%s: winners list', async (k) => {
    await openList(k, 'winners');
    const table = await screen.findByRole('table', { name: 'Winners' });
    expect(table).toHaveTextContent('01 Oct 2026, 10:30 am');
    expect(table).toHaveTextContent('Sent, on its way');
    expect(/₹2,500/.test(table.textContent ?? '')).toBe(head(k));
    expect(/Re-check needed/.test(text())).toBe(k === 'GIFSY');
    expect(text()).not.toContain('ABCDE1234F');
    if (k !== 'GIFSY') expect(text()).not.toMatch(GIFSY_ONLY);
    if (!head(k)) expect(text()).not.toMatch(HEAD_ONLY);
  });

  it('reads search, filters and page from the address, and writes them back to page 1', async () => {
    await openList('CLIENT', 'outlets', 'q=asha&tierId=t1&spins=UNUSED&page=2', data(listOf('CLIENT', [outletOf('CLIENT')], { total: 60, page: 2 })));
    expect(await screen.findByText('Showing 26 to 26 of 60 outlets')).toBeInTheDocument();
    expect(screen.getByLabelText('Tier')).toHaveValue('t1');
    expect(screen.getByLabelText('Spins')).toHaveValue('UNUSED');
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Previous' })).toHaveAttribute('href', '/wheel/results/c1/outlets?q=asha&tierId=t1&spins=UNUSED');
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute('href', '/wheel/results/c1/outlets?q=asha&tierId=t1&spins=UNUSED&page=3');

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '  ravi & co ' } });
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Zone'), { target: { value: 'NORTH' } });
    expect(applied()).toBe('/wheel/results/c1/outlets?q=ravi+%26+co&spins=UNUSED&zone=NORTH');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(nav.router.push.mock.calls.at(-1)?.[0]).toBe('/wheel/results/c1/outlets');
  });

  it('Back changes the list and the filter boxes; a slow earlier reply is never shown', async () => {
    let answerSlow!: (a: Answer) => void;
    const { rerender, Page } = await openList('CLIENT', 'outlets', 'q=slow', new Promise<Answer>((resolve) => { answerSlow = resolve; }));
    nav.query = 'q=fast';
    answers[`${API}/c1/outlets?q=fast`] = data(listOf('CLIENT', [{ ...outletOf('CLIENT'), name: 'Fast Shop' }]));
    rerender(<Page />);
    expect(await screen.findByRole('link', { name: 'Fast Shop' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('fast');
    await act(async () => {
      answerSlow(data(listOf('CLIENT', [{ ...outletOf('CLIENT'), name: 'Slow Shop' }])));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole('link', { name: 'Fast Shop' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Slow Shop' })).not.toBeInTheDocument();
  });

  it.each([
    ['outlets', 'q=ravi+%26+co&zone=NORTH&spins=NOT_STARTED&page=2', 'Outlets'],
    ['winners', 'q=ravi+%26+co&claimStatus=WON&page=3', 'Winners'],
    ['outlets', '', 'Outlets'],
    ['winners', '', 'Winners'],
  ] as const)('%s "%s": an outlet opened from the list leads back to the same search, filters and page', async (list, query, tab) => {
    const { unmount } = await openList('SALES', list, query, data(listOf('SALES', [list === 'outlets' ? outletOf('SALES') : { ...identity, ...claimOf('SALES') }], { total: 90 })));
    const href = (await screen.findByRole('link', { name: 'Asha Stores' })).getAttribute('href')!;
    unmount();
    const opened = new URL(href, 'http://x');
    expect(opened.pathname).toBe('/wheel/results/c1/outlets/e1');
    nav.query = opened.search.slice(1);
    answers[`${API}/c1/outlets/e1`] = data(detailOf('SALES'));
    render(<WheelOutletPage />);
    expect(screen.getByRole('link', { name: `← Back to ${list}` })).toHaveAttribute('href', `/wheel/results/c1/${list}${query ? `?${query}` : ''}`);
    expect(screen.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page');
    await screen.findByRole('heading', { name: 'Asha Stores' });
  });

  it('a made-up list or parameter in the address never reaches the back link', async () => {
    nav.query = 'from=//evil.example&next=x&page=-4&q=asha';
    answers[`${API}/c1/outlets/e1`] = data(detailOf('SALES'));
    render(<WheelOutletPage />);
    expect(await screen.findByRole('link', { name: '← Back to outlets' })).toHaveAttribute('href', '/wheel/results/c1/outlets?q=asha');
    await screen.findByRole('heading', { name: 'Asha Stores' });
  });

  it('winners take only the filters their API accepts', async () => {
    nav.query = 'spins=UNUSED&mapping=none&won=no&claimStatus=WON';
    answers[`${API}/c1/summary`] = data(summaryOf('CLIENT'));
    answers[`${API}/c1/winners?claimStatus=WON`] = data(listOf('CLIENT', []));
    render(<WheelWinnersPage />);
    expect(await screen.findByTestId('empty')).toHaveTextContent('No winners match your search and filters');
    expect(screen.queryByLabelText('Spins')).not.toBeInTheDocument();
  });

  it('empty states: nothing listed, unusable zone, past the last page', async () => {
    const a = await openList('SALES', 'outlets', '', data(listOf('SALES', [])));
    expect(await screen.findByTestId('empty')).toHaveTextContent('No outlets of your team are in this campaign');
    a.unmount();
    const b = await openList('ZONAL', 'outlets', '', data({ ...listOf('ZONAL', []), scope: scopeOf('ZONAL', NOTICE) }));
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    b.unmount();
    const c = await openList('SALES', 'winners', '', data(listOf('SALES', [])));
    expect(await screen.findByTestId('empty')).toHaveTextContent('No winners yet');
    c.unmount();
    await openList('CLIENT', 'outlets', 'page=9', data(listOf('CLIENT', [], { total: 30, page: 9 })));
    expect(await screen.findByRole('link', { name: 'Go to the first page' })).toHaveAttribute('href', '/wheel/results/c1/outlets');
  });

  it('a refused filter shows the server reason and can be cleared', async () => {
    await openList('SALES', 'outlets', 'mapping=none', refusal(400, 'Outlets not mapped to anyone are shown to head office and Gifsy only.'));
    expect(await screen.findByRole('alert')).toHaveTextContent('head office and Gifsy only');
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
  });

  it('the list still works when the tier and zone choices fail, and says so', async () => {
    answers[`${API}/c1/summary`] = refusal(500, 'Something broke');
    answers[`${API}/c1/outlets`] = data(listOf('CLIENT', [outletOf('CLIENT')]));
    render(<WheelOutletsPage />);
    expect(await screen.findByRole('link', { name: 'Asha Stores' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Something broke');
    answers[`${API}/c1/summary`] = data(summaryOf('CLIENT'));
    fireEvent.click(screen.getByRole('button', { name: 'Load choices again' }));
    expect(await screen.findByRole('option', { name: 'Gold' })).toBeInTheDocument();
  });

  it('Excel follows the screen: same filters, winners only from the winners list; a refusal is shown', async () => {
    await openList('CLIENT', 'winners', 'tierId=t1');
    const url = `${API}/c1/export.xlsx?tierId=t1&won=yes`;
    answers[url] = { ...(refusal(422, '30,000 outlets match. Nothing was downloaded.') as object), headers: { 'content-type': 'application/json' } };
    fireEvent.click(screen.getByRole('button', { name: 'Download Excel (these filters)' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was downloaded');
    expect(saveFile).not.toHaveBeenCalled();
    answers[url] = { blob: new Blob(['x']), headers: { 'content-type': 'application/vnd.ms-excel', 'content-disposition': 'attachment; filename="wheel.xlsx"' } };
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    expect(await screen.findByText('Saved wheel.xlsx.')).toBeInTheDocument();
    expect(saveFile).toHaveBeenCalledTimes(1);
  });
});

describe('the winners for the CA', () => {
  const NAME = 'Download winners for the CA';
  it.each([...KINDS.map((k) => [k] as const)])('%s: the button is there for Gifsy only', async (k) => {
    who.role = k === 'GIFSY' ? 'GIFSY_ADMIN' : 'CLIENT_ADMIN';
    answers[`${API}/c1/summary`] = data(summaryOf(k));
    render(<WheelSummaryPage />);
    await screen.findByRole('list', { name: 'Totals' });
    if (k === 'GIFSY') expect(await screen.findByRole('button', { name: NAME })).toBeInTheDocument();
    else expect(screen.queryByRole('button', { name: NAME })).not.toBeInTheDocument();
    if (k !== 'GIFSY') expect(text()).not.toMatch(/PAN/);
  });

  it('saves the file; a refusal is shown', async () => {
    who.role = 'GIFSY_ADMIN';
    answers[`${API}/c1/summary`] = data(summaryOf('GIFSY'));
    const url = `${API}/c1/ca-winners.xlsx`;
    answers[url] = { ...(refusal(500, 'Something broke') as object), headers: { 'content-type': 'application/json' } };
    render(<WheelSummaryPage />);
    fireEvent.click(await screen.findByRole('button', { name: NAME }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Download of the winners for the CA failed: Something broke');
    answers[url] = { blob: new Blob(['x']), headers: { 'content-type': 'application/vnd.ms-excel', 'content-disposition': 'attachment; filename="ca.xlsx"' } };
    fireEvent.click(screen.getByRole('button', { name: NAME }));
    expect(await screen.findByText('Saved ca.xlsx.')).toBeInTheDocument();
  });
});

describe('outlet detail', () => {
  const openDetail = async (k: Kind, change: (d: ReturnType<typeof detailOf>) => object = (d) => d) => {
    answers[`${API}/c1/outlets/e1`] = data(change(detailOf(k)));
    const view = render(<WheelOutletPage />);
    await screen.findByRole('heading', { name: 'Asha Stores' });
    return view;
  };
  const labels = () => screen.getAllByRole('term').map((t) => t.textContent);

  it.each(KINDS)('%s: sees exactly the fields sent', async (k) => {
    await openDetail(k);
    const FIELD = ['Outlet ID', 'Mobile', 'Tier', 'Zone', 'State', 'Linked to a registered outlet', 'Sales person', 'Spins used'];
    const CLIENT = ['Email', 'Cases purchased', 'Employee code in the uploaded list'];
    const parcel = ['Parcel', 'Status', 'Sent on', 'Courier', 'Tracking number'];
    expect(labels()).toEqual([
      ...FIELD,
      ...(head(k) ? CLIENT : []),
      ...(k === 'GIFSY' ? ['Own win chance', 'Spins lost because the outlet had already won'] : []),
      'Gift', ...(head(k) ? ['Gift value'] : []), 'Delivery', ...(head(k) ? ["Winner's name", 'Address'] : []),
      ...(k === 'GIFSY' ? ['Who gave the details', 'PAN number', 'Where the PAN came from'] : []),
      ...parcel,
      ...(head(k) ? ['What happened to the parcel', 'Why it failed'] : []),
    ]);
    // Parcel dates are days: no time beside them.
    for (const day of ['01 Oct 2026', '02 Oct 2026']) expect(screen.getByText(day)).toBeInTheDocument();
    const spins = screen.getByRole('table', { name: 'Spin history' });
    expect(within(spins).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Spin', 'Result', 'Time', ...(k === 'GIFSY' ? ['Why it lost', 'Win chance used', 'Opened from'] : [])]);
    expect(within(screen.getByRole('list', { name: 'What has happened so far' })).getAllByRole('listitem').map((l) => l.textContent)).toEqual([
      'Won 01 Oct 2026, 10:30 am', 'Gift chosen 01 Oct 2026, 11:30 am', 'Details submitted 01 Oct 2026, 12:30 pm',
    ]);
    expect(screen.queryAllByRole('button', { name: 'Show PAN photo' })).toHaveLength(k === 'GIFSY' ? 1 : 0);
    if (k === 'GIFSY') for (const shown of ['ABCDE1234F', '7.5%', 'Re-check needed', 'The outlet had already won, so this spin could not win']) expect(text()).toContain(shown);
    else expect(text()).not.toMatch(GIFSY_ONLY);
    if (!head(k)) expect(text()).not.toMatch(HEAD_ONLY);
    expect(text()).not.toMatch(/hidden|not allowed|undefined|null/i);
  });

  it.each(KINDS)('%s: only Gifsy gets the link to the claim', async (k) => {
    await openDetail(k);
    expect(screen.queryAllByRole('link', { name: 'Open the claim' }).map((l) => l.getAttribute('href'))).toEqual(k === 'GIFSY' ? [`/wheel/claims/c1/wins/${claimOf(k).winId}?view=ALL`] : []);
  });

  it('an outlet that never spun or won', async () => {
    await openDetail('SALES', (d) => ({ ...d, plays: [], claim: null }));
    expect(text()).toContain('This outlet has not won a gift.');
    expect(text()).toContain('This outlet has not spun yet.');
  });

  it('deleted PAN details are called deleted, not "not given", and offer no photo', async () => {
    await openDetail('GIFSY', (d) => ({ ...d, claim: { ...d.claim, panNumber: null, hasPanPhoto: false, panRemovedAt: '2027-10-01T00:00:00Z' } }));
    expect(screen.getByRole('region', { name: 'PAN details' })).toHaveTextContent(/PAN numberDeleted.*PAN card photoDeleted/);
    expect(screen.queryByRole('button', { name: /PAN photo/ })).not.toBeInTheDocument();
  });

  it('not found', async () => {
    answers[`${API}/c1/outlets/e1`] = refusal(404, 'Outlet not found.');
    render(<WheelOutletPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Outlet not found.');
  });

  describe('PAN photo', () => {
    const LINK_URL = `${API}/c1/winners/w1/pan-photo-link`;
    const PHOTO = '/api/spin/results/pan-photo?token=abc';
    const revoke = vi.fn();
    beforeEach(() => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
      answers[LINK_URL] = data({ url: PHOTO, expiresAt: '2000-01-01T00:00:00Z' }); // a wrong device clock must not matter
      answers[PHOTO] = { blob: new Blob(['x'], { type: 'image/jpeg' }) };
    });
    afterEach(() => vi.restoreAllMocks());
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

    it('asks for nothing until pressed, then records one view, closes after two minutes and can be opened again', async () => {
      await openDetail('GIFSY');
      expect(callsTo('pan-photo')).toEqual([]);
      vi.useFakeTimers();
      press('Show PAN photo');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole('img', { name: 'PAN card photo of Asha Rao' })).toHaveAttribute('src', 'blob:photo');
      expect(callsTo('pan-photo')).toEqual([{ method: 'POST', url: LINK_URL }, { method: 'GET', url: PHOTO }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(119_000); });
      expect(screen.getByRole('img')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(screen.queryByRole('img')).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledWith('blob:photo');
      expect(text()).toContain('The two minutes are over');
      press('Show PAN photo again');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole('img')).toBeInTheDocument();
      expect(callsTo('pan-photo-link')).toHaveLength(2);
    });

    it('an expired link shows the server message and a way to ask again', async () => {
      answers[PHOTO] = refusal(404, 'This link has expired. Open the PAN photo again from the winner.');
      await openDetail('GIFSY');
      press('Show PAN photo');
      expect(await screen.findByRole('alert')).toHaveTextContent('This link has expired');
      expect(screen.getByRole('button', { name: 'Show PAN photo again' })).toBeEnabled();
    });

    it('a refused link shows the reason and fetches no photo; Hide and leaving the page drop the photo', async () => {
      answers[LINK_URL] = refusal(403, 'Only a Gifsy admin can open PAN photos.');
      const { unmount } = await openDetail('GIFSY');
      press('Show PAN photo');
      expect(await screen.findByRole('alert')).toHaveTextContent('Only a Gifsy admin');
      expect(callsTo('token=')).toEqual([]);
      answers[LINK_URL] = data({ url: PHOTO });
      press('Show PAN photo again');
      await screen.findByRole('img');
      press('Hide PAN photo');
      expect(screen.queryByRole('img')).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledTimes(1);
      press('Show PAN photo');
      await screen.findByRole('img');
      unmount();
      expect(revoke).toHaveBeenCalledTimes(2);
    });

    it('a PDF opens in a new tab instead of a broken picture', async () => {
      answers[PHOTO] = { blob: new Blob(['x'], { type: 'application/pdf' }) };
      await openDetail('GIFSY');
      press('Show PAN photo');
      expect(await screen.findByRole('link', { name: 'Open the PAN card PDF in a new tab' })).toHaveAttribute('href', 'blob:photo');
    });
  });
});

describe('an outlet that cannot sign in', () => {
  const PROBLEM = 'This outlet is switched off in Loyaltybase.';
  const blocked = { mobile: '', mobileProblem: PROBLEM };

  it.each(KINDS.flatMap((k) => [[k, 'outlets'], [k, 'winners']] as [Kind, 'outlets' | 'winners'][]))('%s, %s list: the reason in plain view at every size, no number and no call link', async (k, list) => {
    answers[`${API}/c1/summary`] = data(summaryOf(k));
    answers[`${API}/c1/${list}`] = data(listOf(k, [list === 'outlets' ? { ...outletOf(k), ...blocked } : { ...identity, ...claimOf(k), ...blocked }]));
    render(list === 'outlets' ? <WheelOutletsPage /> : <WheelWinnersPage />);
    const row = (await screen.findByRole('link', { name: 'Asha Stores' })).closest('tr')!;
    const reason = within(row).getByText(PROBLEM);
    // On a phone only the name cell and the status cell are drawn: the reason is in the name cell and nothing around it is
    // limited to one screen size.
    expect(reason.closest('th')).toBe(within(row).getByRole('rowheader'));
    for (let el: HTMLElement | null = reason; el && el !== row; el = el.parentElement) expect(el.className).not.toMatch(/hidden|sr-only|truncate/);
    expect(row.querySelector('[href^="tel:"]')).toBeNull();
    expect(row).not.toHaveTextContent('·');
  });

  it.each(KINDS)('%s, detail: the reason in place of the number', async (k) => {
    const d = detailOf(k);
    answers[`${API}/c1/outlets/e1`] = data({ ...d, outlet: { ...d.outlet, ...blocked } });
    render(<WheelOutletPage />);
    expect((await screen.findByText('Mobile')).nextElementSibling).toHaveTextContent(PROBLEM);
    expect(document.querySelector('[href^="tel:"]')).toBeNull();
  });
});

describe('409 answers', () => {
  it.each([
    ['BUSY', 'This is busy right now and nothing was saved. Please try again.'],
    ['MAYBE_SAVED', 'This is busy right now and took too long to finish. Reload and check whether it was saved before you try again.'],
  ])('%s: the server message is shown on the page, the Excel download and the PAN photo, and can be tried again', async (code, error) => {
    const busy: Answer = { status: 409, body: { success: false, error, details: { code } }, headers: { 'content-type': 'application/json' } };
    const url = `${API}/c1/summary`;
    answers[url] = busy;
    const summary = render(<WheelSummaryPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(error);
    answers[url] = data(summaryOf('GIFSY'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    answers[`${API}/c1/export.xlsx`] = busy;
    fireEvent.click(await screen.findByRole('button', { name: 'Download Excel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(error);
    expect(screen.getByRole('button', { name: 'Download Excel' })).toBeEnabled();
    expect(saveFile).not.toHaveBeenCalled();
    summary.unmount();

    answers[`${API}/c1/outlets/e1`] = data(detailOf('GIFSY'));
    answers[`${API}/c1/winners/w1/pan-photo-link`] = busy;
    render(<WheelOutletPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show PAN photo' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(error);
    expect(screen.getByRole('button', { name: 'Show PAN photo again' })).toBeEnabled();
  });
});

describe('wording', () => {
  it('a lost gift is never "not sent yet"; an unknown status is shown as it came; missing dates are said to be missing', () => {
    expect(deliveryText({ claimStatus: 'FORFEITED', fulfilmentStatus: 'NOT_SENT' })).toBe('No gift will be sent');
    expect(deliveryText({ claimStatus: 'CHECKED', fulfilmentStatus: 'NOT_SENT' })).toBe('Not sent yet');
    expect(claimText('NEW_ONE' as never)).toBe('NEW_ONE');
    expect(campaignDates({ startAt: null, endAt: null, closedAt: null })).toBe('Dates not set yet');
  });
});
