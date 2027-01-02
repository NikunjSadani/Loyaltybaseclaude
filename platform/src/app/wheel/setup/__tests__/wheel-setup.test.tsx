/// <reference types="vitest/globals" />
/** Wheel setup screens against a fake API. Real screens, real fetch layer; navigation, sign-in and the leave-warning are mocked. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const nav = vi.hoisted(() => ({ params: {} as Record<string, string>, query: '', router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => nav.router, useParams: () => nav.params, useSearchParams: () => new URLSearchParams(nav.query) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const who = vi.hoisted(() => ({ role: 'GIFSY_ADMIN', unassumed: 'no' }));
vi.mock('@/lib/auth-client', async (orig) => ({ ...(await orig<typeof import('@/lib/auth-client')>()), getStoredUser: () => ({ role: who.role }) }));
vi.mock('@/app/scratch/_components/scratch-client-picker', () => ({ useUnassumedGifsy: () => who.unassumed }));
const guard = vi.hoisted(() => ({ dirty: false }));
vi.mock('@/lib/use-unsaved-changes-guard', () => ({ useUnsavedChangesGuard: (d: boolean) => void (guard.dirty = d) }));

import SetupLayout from '../layout';
import SetupListPage from '../page';
import CampaignPage from '../[campaignId]/page';
import TiersPage from '../[campaignId]/tiers/page';
import OutletsPage from '../[campaignId]/outlets/page';
import AddPage from '../[campaignId]/add/page';
import UploadsPage from '../[campaignId]/uploads/page';
import UploadPage from '../[campaignId]/uploads/[uploadId]/page';
import { wheelNavFor } from '../../wheel-nav';
import { PORTAL_ROLES } from '@/lib/auth-client';
import type { Campaign, Detail, Entry, Upload, UploadRow } from '../_lib/setup-api';

const API = '/api/spin/setup/campaigns';
const C = `${API}/c1`;
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const detail = (campaign: Partial<Campaign> = {}, rest: Partial<Detail> = {}): Detail => ({
  campaign: {
    id: 'c1', code: 'diwali', name: 'Diwali wheel', status: 'LIVE', state: 'LIVE', startAt: at(-2), endAt: at(5), closedAt: null, images: { logo: null, background: null }, version: 7, createdAt: at(-9),
    closeReason: null, closedForfeited: null, colours: { extra: '#123456' }, templates: {}, terms: 'T', consentText: null, tax: null, ...campaign,
  },
  totals: { outlets: 5000, spinsTotal: 9000, spinsUsed: 40, winners: 6, unchosenWinners: 3, claims: { WON: 3 } },
  tiers: [
    {
      id: 't1', name: 'Gold', sortOrder: 0, colours: {}, version: 2, units: { stock: 10, reserved: 4, free: 6 }, caps: 8, winners: 6, unchosenWinners: 3,
      rules: [{ id: 'r1', zoneName: 'North', winChanceBp: 1250, cap: 8, winners: 6, version: 3, outlets: 9 }],
      prizes: [{ id: 'p1', name: 'TV', description: null, imageUrl: null, valuePaise: 149_950, stock: 10, reserved: 4, lostUnits: 0, free: 6, sortOrder: 0, retiredAt: null, version: 5 }],
    },
  ],
  switchOnGaps: [],
  runFacts: { outlets: 5000, spinsTotal: 9000, maxWinners: 8, freeGifts: 6, unwinnable: [], chosenNotSubmitted: 0 },
  publicUrl: null,
  ...rest,
});
const entry = (e: Partial<Entry> = {}): Entry => ({
  id: 'e1', outletCode: 'OUT-1', name: 'Asha Stores', mobile: '9000000001', mobileProblem: null, uploadedMobile: '9000000001', linkedOutlet: null, tierId: 't1', tierName: 'Gold', zoneName: 'North', state: null, email: null,
  casesPurchased: null, spinsTotal: 5, spinsUsed: 0, winChanceBp: null, employeeCode: null, employeeName: null, employeeActive: null, win: null, staffMobileAccepted: false, version: 4, ...e,
});
const upload = (u: Partial<Upload> = {}, outcomes: Partial<Upload['outcomes']> = {}): Upload => {
  const all = { NEW: 0, UPDATED: 0, UNCHANGED: 0, HELD: 0, REJECTED: 0, SKIPPED: 0, ...outcomes };
  return {
    id: 'u1', source: 'EXCEL', fileName: 'list.xlsx', status: 'PREVIEWED', spinsMode: 'ADD', rowsInFile: Object.values(all).reduce((a, b) => a + b, 0), blankRows: 0, ignoredColumns: [], outcomes: all, warnings: [], sameOutletForAllCount: 0,
    canConfirm: all.HELD === 0 && all.NEW + all.UPDATED > 0, createdAt: at(0), confirmedAt: null, spinsBefore: 9000, spinsAfter: 9400, highestSpins: 75, ...u,
  };
};
const row = (r: Partial<UploadRow>): UploadRow => ({
  rowNumber: 2, outletCode: null, mobile: '9000000002', name: 'Bina Mart', outcome: 'NEW', reasons: [], warnings: [], notes: [], candidates: [], candidatesTotal: r.candidates?.length ?? 0, canGiveId: false, canBeDifferent: false, before: null, after: null, choice: null, ...r,
});

/* ── Fake API ── */
type Reply = { status: number; body: unknown } | 'offline';
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const no = (status: number, error: string, details?: unknown): Reply => ({ status, body: { success: false, error, details } });
const refused = (...reasons: string[]) => no(422, reasons.join(' '), { code: 'REFUSED', reasons });
const stale = () => no(409, 'Changed by someone else.', { code: 'STALE', version: 8 });
const ask = (confirm: string, extra: object) => no(409, 'Please confirm.', { code: 'NEEDS_CONFIRMATION', confirm, ...extra });

/** Replies by "METHOD path" (the query is left off unless a key with it exists); a list is used up one by one, the last one stays. */
let server: Record<string, Reply | (Reply | Promise<Reply>)[]>;
let calls: { key: string; url: string; body: Record<string, unknown> | FormData | undefined }[];
const sent = (key: string) => calls.filter((c) => c.key === key).map((c) => c.body as Record<string, unknown>);

beforeEach(() => {
  who.role = 'GIFSY_ADMIN';
  who.unassumed = 'no';
  guard.dirty = false;
  nav.params = { campaignId: 'c1', uploadId: 'u1' };
  nav.query = '';
  nav.router.push.mockReset();
  window.location.hash = '';
  calls = [];
  server = { [`GET ${C}`]: ok(detail()) };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const full = `${method} ${url}`;
    const key = full in server ? full : `${method} ${url.split('?')[0]}`;
    calls.push({ key, url, body: init?.body instanceof FormData ? init.body : init?.body ? JSON.parse(String(init.body)) : undefined });
    const found = server[key];
    if (!found) throw new Error(`No answer set for ${full}`);
    const reply = await (Array.isArray(found) ? (found.length > 1 ? found.shift()! : found[0]) : found);
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    return { ok: reply.status < 400, status: reply.status, statusText: '', headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(reply.body), json: async () => reply.body };
  });
});
afterEach(() => vi.unstubAllGlobals());

const open = (Page: React.ComponentType) => render(<SetupLayout><Page /></SetupLayout>);
const form = async (name: string) => within(await screen.findByRole('form', { name }));
type Q = ReturnType<typeof within>;
const type = (q: Q, label: string | RegExp, value: string) => fireEvent.change(q.getByLabelText(label), { target: { value } });
const press = (q: Q, name: string | RegExp) => fireEvent.click(q.getByRole('button', { name }));
const dialog = async () => within(await screen.findByRole('dialog'));

/* ── Who ── */

describe('only a Gifsy admin inside a client', () => {
  it('the menu entry', () => {
    expect(wheelNavFor('GIFSY_ADMIN').map((n) => n.label)).toContain('Setup');
    for (const r of PORTAL_ROLES.wheel.filter((x) => x !== 'GIFSY_ADMIN')) expect(wheelNavFor(r).map((n) => n.label)).not.toContain('Setup');
  });
  it.each(['CLIENT_ADMIN', 'MIS_USER', 'SALES_SO', 'ZONAL_ADMIN', 'GIFSY_STAFF'])('%s sees no setup page and nothing is requested', async (role) => {
    who.role = role;
    open(CampaignPage);
    expect(await screen.findByText('Only a Gifsy admin can set up Spin the Wheel')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
  it('a Gifsy admin who has not entered a client is told so', async () => {
    who.unassumed = 'yes';
    open(SetupListPage);
    expect(await screen.findByText('Choose a client first')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
});

/* ── List and create ── */

describe('campaign list and create', () => {
  beforeEach(() => {
    const { campaign, totals } = detail();
    server[`GET ${API}`] = ok({ items: [{ ...campaign, ...totals }] });
  });
  it('lists campaigns, checks a new one, sends India time and opens it once', async () => {
    server[`POST ${API}`] = ok(detail({ id: 'c2' }));
    open(SetupListPage);
    expect(await screen.findByRole('link', { name: 'Diwali wheel' })).toHaveAttribute('href', '/wheel/setup/c1');
    press(within(document.body), 'New campaign');
    const f = await form('New campaign');
    press(f, 'Create the draft');
    expect(f.getByText('Type a name.')).toBeInTheDocument();
    expect(sent(`POST ${API}`)).toEqual([]);
    type(f, 'Campaign name', 'Holi');
    type(f, 'Campaign code', 'Holi-27');
    type(f, 'Start (India time)', '2027-03-01T00:00');
    type(f, 'End (India time)', '2027-03-01T00:00');
    press(f, 'Create the draft');
    expect(f.getByText('The end must be after the start.')).toBeInTheDocument();
    type(f, 'End (India time)', '2027-03-02T00:00');
    expect(guard.dirty).toBe(true);
    const button = f.getByRole('button', { name: 'Create the draft' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/wheel/setup/c2'));
    fireEvent.submit(button.closest('form')!);
    expect(sent(`POST ${API}`)).toEqual([{ name: 'Holi', code: 'holi-27', startAt: '2027-02-28T18:30:00.000Z', endAt: '2027-03-01T18:30:00.000Z' }]);
  });
  it('a taken code is refused in the API’s words and keeps what was typed', async () => {
    server[`POST ${API}`] = no(409, 'Another campaign already uses this code.');
    open(SetupListPage);
    fireEvent.click(await screen.findByRole('button', { name: 'New campaign' }));
    const f = await form('New campaign');
    type(f, 'Campaign name', 'Holi');
    type(f, 'Campaign code', 'diwali');
    press(f, 'Create the draft');
    expect(await f.findByText('Another campaign already uses this code.')).toBeInTheDocument();
    expect(f.getByLabelText('Campaign name')).toHaveValue('Holi');
    type(f, 'Campaign name', '');
    press(f, 'Create the draft');
    expect(f.getByText('Type a name.')).toBeInTheDocument();
    expect(f.queryByText('Another campaign already uses this code.')).not.toBeInTheDocument();
  });
});

/* ── Running it ── */

describe('switching on, pausing, closing', () => {
  it('every gap is listed with its link, and switching on waits for them', async () => {
    const gaps = ['Add the terms and conditions.', 'Set a win chance and winner limit for tier "Gold", zone "West".', 'The outlet list is empty.', 'A rule nobody knows.'];
    server[`GET ${C}`] = ok(detail({ status: 'DRAFT', state: 'DRAFT' }, { switchOnGaps: gaps }));
    open(CampaignPage);
    const box = within(await screen.findByTestId('readiness'));
    expect(box.getByText('Not ready to switch on: 4 to fix')).toBeInTheDocument();
    for (const g of gaps) expect(box.getByText(g)).toBeInTheDocument();
    expect(box.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['#terms', '/wheel/setup/c1/tiers?tier=t1&zone=West#add-zone-t1', '/wheel/setup/c1/add', '/wheel/setup/c1']);
    expect(screen.getByRole('button', { name: 'Switch on' })).toBeDisabled();
  });
  it('switches on after a question; new gaps found by the API are all shown', async () => {
    server[`GET ${C}`] = ok(detail({ status: 'DRAFT', state: 'DRAFT' }));
    server[`POST ${C}/switch-on`] = [refused('Gap one.', 'Gap two.'), ok(detail())];
    open(CampaignPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on' }));
    const d = await dialog();
    press(d, 'Yes, switch on');
    expect(await d.findByText('Gap one.')).toBeInTheDocument();
    expect(d.getByText('Gap two.')).toBeInTheDocument();
    press(d, 'Yes, switch on');
    expect(await screen.findByText('The campaign is switched on.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled();
  });
  it('close: shows how many lose their gift, needs a tick and a reason, then shows the real number', async () => {
    server[`POST ${C}/close`] = [ask('confirm', { unchosenWinners: 3 }), ok({ ...detail({ status: 'CLOSED', state: 'STOPPED', closedAt: at(0), closedForfeited: 2 }, { switchOnGaps: null }), forfeited: 2 })];
    open(CampaignPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Close for good' }));
    const d = await dialog();
    expect(await d.findByText(/3 winners have not chosen a gift yet and will lose it/)).toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Close for good' })).toBeDisabled();
    fireEvent.click(d.getByRole('checkbox'));
    press(d, 'Close for good');
    expect(await d.findByText('Give a reason for closing the campaign.')).toBeInTheDocument();
    type(d, /Reason/, 'Event over');
    press(d, 'Close for good');
    expect(await screen.findByText('The campaign is closed. Just before, 3 winners had not chosen a gift; that number changed in the meantime.')).toBeInTheDocument();
    expect(screen.getAllByText(/lost it|lost a gift/)).toHaveLength(1);
    expect(screen.getByText(/2 winners had not chosen a gift and lost it/)).toBeInTheDocument();
    expect(sent(`POST ${C}/close`)).toEqual([{ version: 7 }, { version: 7, confirm: true, reason: 'Event over' }]);
    expect(screen.queryByRole('button', { name: 'Close for good' })).not.toBeInTheDocument();
  });
  it('close: when someone else changed the campaign, it reloads and counts again', async () => {
    server[`POST ${C}/close`] = [ask('confirm', { unchosenWinners: 0 }), stale(), ask('confirm', { unchosenWinners: 1 })];
    open(CampaignPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Close for good' }));
    const d = await dialog();
    expect(await d.findByText('No winner is waiting to choose a gift.')).toBeInTheDocument();
    type(d, /Reason/, 'Over');
    press(d, 'Close for good');
    server[`GET ${C}`] = ok(detail({ version: 9 }));
    fireEvent.click(await d.findByRole('button', { name: 'Load the latest version' }));
    expect(await d.findByText(/1 winner has not chosen a gift yet/)).toBeInTheDocument();
    expect(sent(`POST ${C}/close`).at(-1)).toEqual({ version: 9 });
    expect(d.getByLabelText(/Reason/)).toHaveValue('Over');
  });
});

describe('what the person must know before and after', () => {
  const facts = detail().runFacts;
  const group = { tierName: 'Gold', zoneName: 'West', outlets: 12 };
  const unwinnable = [{ ...group, why: 'CHANCE_ZERO' as const }, { ...group, zoneName: 'East', outlets: 1, why: 'CAP_ZERO' as const }, { ...group, tierName: 'Silver', why: 'NO_GIFT' as const }];
  it('switching on: the figures, who can never win, that a passed start means now, and what is fixed afterwards', async () => {
    server[`GET ${C}`] = ok(detail({ status: 'DRAFT', state: 'DRAFT' }, { runFacts: { ...facts, unwinnable } }));
    open(CampaignPage);
    const ready = (await screen.findByText('Everything needed is in place.')).closest('section, [role="region"]') as HTMLElement;
    expect(within(ready).getAllByRole('listitem').map((x) => x.textContent)).toEqual([
      'Gold, West: 12 outlets, because the win chance is 0%.',
      'Gold, East: 1 outlet, because the winner limit is 0.',
      'Silver, West: 12 outlets, because the tier has no gift left for a new winner.',
    ]);
    expect(within(ready).getByText('First tiers and zones, then gifts, then outlets.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close for good' })).not.toBeInTheDocument();
    press(within(ready), 'Switch on');
    const d = await dialog();
    expect(d.getAllByRole('definition').slice(0, 4).map((x) => x.textContent)).toEqual(['5,000', '9,000', '8', '6']);
    expect(d.getByText('Outlets can spin as soon as you press this.')).toBeInTheDocument();
    expect(d.getByText('The start date, from now on.')).toBeInTheDocument();
    expect(d.getByText(/tier and zone, after its first spin/)).toBeInTheDocument();
    expect(d.getByTestId('cannot-win')).toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Yes, switch on' })).toBeEnabled();
  });
  it.each([
    ['Ended', null],
    ['Closed', at(-1)],
  ])('a stopped campaign is "%s" in the list and on its own screen', async (badge, closedAt) => {
    const { campaign, totals, ...rest } = detail({ status: closedAt ? 'CLOSED' : 'LIVE', state: 'STOPPED', endAt: at(-1), closedAt }, { switchOnGaps: null });
    const other = badge === 'Ended' ? 'Closed' : 'Ended';
    server[`GET ${API}`] = ok({ items: [{ ...campaign, ...totals }] });
    server[`GET ${C}`] = ok({ campaign, totals, ...rest });
    const { unmount } = open(SetupListPage);
    expect(await screen.findByText(badge)).toBeInTheDocument();
    expect(screen.queryByText(other)).not.toBeInTheDocument();
    unmount();
    open(CampaignPage);
    expect(await screen.findByText(badge)).toBeInTheDocument();
    expect(screen.queryByText(other)).not.toBeInTheDocument();
    expect(screen.queryAllByText(/^Closed on/)).toHaveLength(closedAt ? 1 : 0);
    expect(screen.queryAllByText(/stopped at its end date/)).toHaveLength(closedAt ? 0 : 1);
  });
  it('switching on before the start does not say "now"', async () => {
    server[`GET ${C}`] = ok(detail({ status: 'DRAFT', state: 'DRAFT', startAt: at(2) }));
    open(CampaignPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on' }));
    const d = await dialog();
    expect(d.queryByText(/as soon as you press/)).not.toBeInTheDocument();
    expect(d.getByText('The start date, once the campaign has started.')).toBeInTheDocument();
    expect(screen.queryByTestId('cannot-win')).not.toBeInTheDocument();
  });
  it('closing: winners who sent no details are counted in the question and on the closed screen', async () => {
    server[`POST ${C}/close`] = [
      ask('confirm', { unchosenWinners: 0, chosenNotSubmitted: 2 }),
      ok({ ...detail({ status: 'CLOSED', state: 'STOPPED', closedAt: at(0), closedForfeited: 0 }, { switchOnGaps: null, runFacts: { ...facts, chosenNotSubmitted: 1 } }), forfeited: 0 }),
    ];
    open(CampaignPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Close for good' }));
    const d = await dialog();
    expect(await d.findByText(/2 winners have chosen a gift but still have to send or correct their details\. They cannot do that after closing\. Gifsy must then enter/)).toBeInTheDocument();
    expect(d.queryByText(/Please confirm/)).not.toBeInTheDocument();
    type(d, /Reason/, 'Over');
    press(d, 'Close for good');
    expect(await screen.findByText(/1 winner has chosen a gift but still has to send or correct the details\. They can no longer do that/)).toBeInTheDocument();
  });
  it('an earlier end says it too', async () => {
    server[`PATCH ${C}`] = ask('confirmShorten', { unchosenWinners: 0, chosenNotSubmitted: 4 });
    open(CampaignPage);
    const f = await form('Name, code and dates');
    type(f, 'End (India time)', new Date(Date.now() + DAY + 330 * 60_000).toISOString().slice(0, 16));
    press(f, 'Save');
    const d = await dialog();
    expect(d.getByText(/4 winners have chosen a gift but still have to send or correct their details\. Whoever has not done so by the new end/)).toBeInTheDocument();
    expect(d.queryByText(/Please confirm/)).not.toBeInTheDocument();
  });
  it('the full link can be copied, a failed copy is said, and without a link today’s text stays', async () => {
    const publicUrl = 'https://client.example.test/spin/diwali';
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('no'));
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
    server[`GET ${C}`] = ok(detail({}, { publicUrl }));
    const { unmount } = open(CampaignPage);
    expect(await screen.findByText(publicUrl)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText('Link copied.')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(publicUrl);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/could not be copied/)).toBeInTheDocument();
    unmount();
    server[`GET ${C}`] = ok(detail());
    open(CampaignPage);
    expect(await screen.findByText(/^Outlets open \/spin\/diwali\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument();
  });
  it('tiers: how the chance and the limit work, help on a saved zone, and the units lost when a gift is retired', async () => {
    open(TiersPage);
    expect(await screen.findByText(/more spins mean more winners.*even at 100%/)).toBeInTheDocument();
    expect((await form('Gold, zone North')).getByLabelText('Winner limit')).toHaveAccessibleDescription('No more outlets than this can win. 6 winners so far, 9 outlets listed.');
    fireEvent.click(screen.getByRole('button', { name: 'Stop offering this gift', hidden: true }));
    expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(/6 free units go with it/);
  });
});

describe('campaign details', () => {
  const dates = 'Name, code and dates';
  it('an earlier end asks with the number at risk and only then saves', async () => {
    server[`PATCH ${C}`] = [ask('confirmShorten', { unchosenWinners: 3 }), ok(detail({ version: 8, endAt: at(1) }))];
    open(CampaignPage);
    const f = await form(dates);
    const soon = new Date(Date.now() + DAY + 330 * 60_000).toISOString().slice(0, 16);
    type(f, 'End (India time)', soon);
    press(f, 'Save');
    const d = await dialog();
    expect(d.getByText('3 winners have not chosen a gift yet.')).toBeInTheDocument();
    press(d, 'Yes, end it earlier');
    await waitFor(() => expect(sent(`PATCH ${C}`)).toHaveLength(2));
    const [first, second] = sent(`PATCH ${C}`);
    expect(first).toEqual({ version: 7, endAt: new Date(`${soon}:00+05:30`).toISOString() });
    expect(second).toEqual({ ...first, confirmShorten: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
  it('someone else saved first: typed text stays, the rest refreshes, both values are shown, and the next save uses the new version', async () => {
    server[`PATCH ${C}`] = [stale(), ok(detail({ version: 10, name: 'Mine' }))];
    open(CampaignPage);
    const f = await form(dates);
    type(f, 'Campaign name', 'Mine');
    expect(guard.dirty).toBe(true);
    press(f, 'Save');
    server[`GET ${C}`] = ok(detail({ version: 9, name: 'Theirs' }));
    fireEvent.click(await f.findByRole('button', { name: 'Load the latest version' }));
    expect(await f.findByText(/saved now "Theirs"/)).toBeInTheDocument();
    expect(f.getByLabelText('Campaign name')).toHaveValue('Mine');
    press(f, 'Save');
    expect(await f.findByText('Saved.')).toBeInTheDocument();
    expect(sent(`PATCH ${C}`)[1]).toEqual({ version: 9, name: 'Mine' });
    await waitFor(() => expect(guard.dirty).toBe(false));
  });
  it('no connection: says it cannot tell, keeps the text, and never sends twice', async () => {
    let answer!: (r: Reply) => void;
    server[`PATCH ${C}`] = [new Promise<Reply>((r) => (answer = r)), 'offline'];
    open(CampaignPage);
    const f = await form('Terms and PAN wording');
    type(f, 'Terms and conditions', 'New terms');
    const el = f.getByLabelText('Terms and conditions').closest('form')!;
    fireEvent.submit(el);
    fireEvent.submit(el);
    await act(async () => answer('offline'));
    expect(await f.findByText('It may or may not have been saved')).toBeInTheDocument();
    expect(sent(`PATCH ${C}`)).toHaveLength(1);
    expect(f.getByLabelText('Terms and conditions')).toHaveValue('New terms');
  });
  it('the PAN wording: optional, part of the terms, its standard text, and that a change is ticked again', async () => {
    const source = readFileSync(resolve(__dirname, '../../../../../../api/src/spin/play/play-rules.ts'), 'utf8');
    const standard = /DEFAULT_CONSENT_TEXT =\s*(['"])(.+?)\1;/.exec(source)![2];
    open(CampaignPage);
    const f = await form('Terms and PAN wording');
    const field = f.getByLabelText('PAN wording (optional)');
    expect(field).toHaveAccessibleDescription(expect.stringContaining(`“${standard}”`));
    expect(field).toHaveAccessibleDescription(/last paragraph of the terms/);
    expect(screen.getByText(/tick the terms again before their next spin or before sending details/)).toBeInTheDocument();
    expect(screen.queryByText(/consent|claim form/i)).not.toBeInTheDocument();
  });
  it('colours are sent as a whole set, keeping the ones this screen does not know; stored wheel words are not shown or sent', async () => {
    const stored = { labels: { prize: 'WIN' } } as Partial<Campaign>;
    server[`GET ${C}`] = ok(detail(stored));
    server[`PATCH ${C}`] = ok(detail(stored));
    open(CampaignPage);
    const f = await form('Colours');
    expect(screen.queryByDisplayValue('WIN')).not.toBeInTheDocument();
    type(f, 'Main colour', 'red');
    press(f, 'Save');
    expect(f.getByText(/Use a colour like/)).toBeInTheDocument();
    type(f, 'Main colour', '#AA0000');
    press(f, 'Save');
    await waitFor(() => expect(sent(`PATCH ${C}`)).toEqual([{ version: 7, colours: { extra: '#123456', primary: '#AA0000' } }]));
  });
});

/* ── Tiers ── */

describe('tiers, zones and gifts', () => {
  it('shows stock, reserved, free, winners and winners who have not chosen', async () => {
    open(TiersPage);
    const figures = within(await screen.findByLabelText('Figures of tier Gold'));
    expect(figures.getAllByRole('definition').map((d) => d.textContent)).toEqual(['10', '4', '6', '6 of at most 8', '3']);
  });
  it('a chance is sent in exact units; 100% needs a yes', async () => {
    server[`PATCH ${C}/rules/r1`] = [ok(detail()), ask('acceptFullChance', {}), ok(detail())];
    open(TiersPage);
    const f = await form('Gold, zone North');
    expect(f.getByLabelText('Win chance (%)')).toHaveValue('12.5');
    type(f, 'Win chance (%)', '0.29');
    press(f, 'Save');
    await f.findByText('North is saved.');
    type(f, 'Win chance (%)', '100');
    press(f, 'Save');
    press(await dialog(), 'Yes, use 100%');
    await waitFor(() => expect(sent(`PATCH ${C}/rules/r1`)).toEqual([{ version: 3, winChanceBp: 29 }, { version: 3, winChanceBp: 10_000 }, { version: 3, winChanceBp: 10_000, acceptFullChance: true }]));
  });
  it('an unused tier can be removed while the campaign runs; one with gifts, outlets or winners cannot, nor any after the stop', async () => {
    const gold = detail().tiers[0];
    const free = { ...gold, id: 't2', name: 'Spare', version: 6, winners: 0, prizes: [], rules: [{ ...gold.rules[0], id: 'r2', outlets: 0, winners: 0 }] };
    const oldGift = { ...free, id: 't3', name: 'Old gift', prizes: [{ ...gold.prizes[0], id: 'p3', retiredAt: at(-1) }] };
    const listed = { ...free, id: 't4', name: 'Listed', rules: [{ ...gold.rules[0], id: 'r4' }] };
    server[`GET ${C}`] = ok(detail({}, { tiers: [gold, free, oldGift, listed] }));
    server[`DELETE ${C}/tiers/t2`] = ok(detail());
    const { unmount } = open(TiersPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove this tier', hidden: true }));
    const box = await screen.findByRole('dialog');
    expect(box).toHaveAccessibleDescription(/cannot be undone/);
    press(within(box), 'Yes, remove it');
    await waitFor(() => expect(calls.at(-1)!.url).toBe(`${C}/tiers/t2?version=6`));
    unmount();
    server[`GET ${C}`] = ok(detail({ state: 'STOPPED' }, { tiers: [free] }));
    open(TiersPage);
    await screen.findByLabelText('Figures of tier Spare');
    expect(screen.queryByRole('button', { name: 'Remove this tier', hidden: true })).not.toBeInTheDocument();
  });
  it('adds a gift in paise; the zone from a "fix this" link is filled in', async () => {
    nav.query = 'tier=t1&zone=West';
    server[`POST ${C}/tiers/t1/prizes`] = ok(detail());
    server[`POST ${C}/tiers/t1/rules`] = ok(detail());
    open(TiersPage);
    const g = await form('Add a gift to Gold');
    type(g, 'Gift name', 'Fridge');
    type(g, 'Value (₹)', '19,999.90');
    type(g, 'Stock', '2');
    press(g, 'Add gift');
    await waitFor(() => expect(sent(`POST ${C}/tiers/t1/prizes`)).toEqual([{ name: 'Fridge', description: null, valuePaise: 1_999_990, stock: 2, sortOrder: 1 }]));
  });
  it('a zone from a "fix this" link can be added without touching its name', async () => {
    nav.query = 'tier=t1&zone=West';
    server[`POST ${C}/tiers/t1/rules`] = ok(detail());
    open(TiersPage);
    const z = await form('Add a zone to Gold');
    expect(z.getByLabelText('Zone')).toHaveValue('West');
    type(z, 'Win chance (%)', '0');
    type(z, 'Winner limit', '3');
    press(z, 'Add zone');
    await waitFor(() => expect(sent(`POST ${C}/tiers/t1/rules`)).toEqual([{ zoneName: 'West', winChanceBp: 0, cap: 3 }]));
  });
  it('a new action clears the old message: in the same form, in another form and for a picture', async () => {
    server[`POST ${C}/tiers/t1/rules`] = ok(detail());
    server[`POST ${C}/tiers`] = refused('This campaign already has a tier with this name.');
    open(TiersPage);
    const z = await form('Add a zone to Gold');
    const add = async () => {
      type(z, 'Zone', 'West');
      type(z, 'Win chance (%)', '5');
      type(z, 'Winner limit', '3');
      press(z, 'Add zone');
      await z.findByText('The zone is added.');
    };
    await add();
    type(z, 'Zone', 'East');
    press(z, 'Add zone');
    expect(z.getByLabelText('Winner limit')).toBeInvalid();
    expect(screen.queryByText('The zone is added.')).not.toBeInTheDocument();
    await add();
    const t = await form('Add a tier');
    type(t, 'Tier name', 'Gold');
    press(t, 'Add tier');
    expect(await t.findByText('This campaign already has a tier with this name.')).toBeInTheDocument();
    expect(screen.queryByText('The zone is added.')).not.toBeInTheDocument();
    await add();
    expect(screen.queryByText('This campaign already has a tier with this name.')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Choose: Picture of TV/), { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
    expect(await screen.findByText(/Choose a PNG, JPG, WEBP or GIF picture/)).toBeInTheDocument();
    expect(screen.queryByText('The zone is added.')).not.toBeInTheDocument();
  });
});

/* ── Outlets ── */

describe('outlets', () => {
  const LIST = `GET ${C}/outlets`;
  beforeEach(() => {
    server[LIST] = ok({ items: [entry(), entry({ id: 'e2', name: 'Zero Shop', winChanceBp: 0 })], total: 5000, page: 2, pageSize: 50 });
  });
  it('asks for one page of 50 with the filters in the address, and tells 0% from "tier chance"', async () => {
    nav.query = 'q=shop&won=false&page=2';
    open(OutletsPage);
    expect(await screen.findByText('Showing 51 to 52 of 5,000 outlets')).toBeInTheDocument();
    expect(calls.find((c) => c.key === LIST)!.url).toBe(`${C}/outlets?q=shop&won=false&page=2&pageSize=50`);
    expect(screen.getByText('Tier and zone: 12.5%')).toBeInTheDocument();
    expect(screen.getByText('Own: 0% (never wins)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/outlets?q=shop&won=false&page=3', { scroll: false });
    type(within(screen.getByRole('search')), 'Zone', 'North');
    press(within(screen.getByRole('search')), 'Apply');
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/outlets?q=shop&zone=North&won=false', { scroll: false });
  });

  it('an outlet nobody can sign in for shows why, in the list and on its own', async () => {
    const problem = "The partner's login for this outlet is switched off.";
    server[LIST] = ok({ items: [entry({ mobile: '', mobileProblem: problem })], total: 1, page: 1, pageSize: 50 });
    const { unmount } = open(OutletsPage);
    expect(await screen.findByText(`Cannot sign in: ${problem}`)).toBeInTheDocument();
    expect(screen.getByText(/No usable mobile/)).toBeInTheDocument();
    unmount();
    nav.query = 'outlet=e1';
    open(OutletsPage);
    expect(await screen.findByText(problem)).toBeInTheDocument();
    expect(screen.getByText('None usable')).toBeInTheDocument();
    expect(screen.getByText('No usable mobile now.')).toBeInTheDocument();
  });

  describe('one outlet', () => {
    beforeEach(() => void (nav.query = 'outlet=e1'));
    const E = `${C}/outlets/e1`;
    it('own win chance: blank is an error, 0 is sent as 0, and back to the tier sends null', async () => {
      server[`PATCH ${E}`] = [ok(entry({ winChanceBp: 0, version: 5 })), ok(entry({ version: 6 }))];
      open(OutletsPage);
      const f = await form('Details and win chance');
      fireEvent.click(f.getByLabelText('Use a chance only for this outlet'));
      press(f, 'Save');
      expect(f.getByText('Type a win chance. Type 0 for "never wins".')).toBeInTheDocument();
      expect(sent(`PATCH ${E}`)).toEqual([]);
      type(f, 'Own win chance (%)', '0');
      press(f, 'Save');
      expect(await screen.findByText('Own: 0% (never wins)')).toBeInTheDocument();
      expect(f.getByLabelText('Own win chance (%)')).toHaveValue('0');
      fireEvent.click(f.getByLabelText(/Use the chance of its tier and zone/));
      press(f, 'Save');
      expect(await screen.findByText('Tier and zone: 12.5%')).toBeInTheDocument();
      expect(sent(`PATCH ${E}`)).toEqual([{ version: 4, winChanceBp: 0 }, { version: 5, winChanceBp: null }]);
    });
    it('what the API notes about a saved change is shown, not only "saved"', async () => {
      const note = 'Tier "Gold" has no gift in stock, so this outlet cannot win yet.';
      server[`PATCH ${E}`] = [ok({ ...entry({ version: 5 }), notes: [note] }), ok({ ...entry({ version: 6 }), notes: [] })];
      open(OutletsPage);
      const f = await form('Details and win chance');
      type(f, 'State', 'Goa');
      press(f, 'Save');
      expect(await f.findByRole('alert')).toHaveTextContent(note);
      expect(f.getByText('The outlet is saved.')).toBeInTheDocument();
      type(f, 'State', 'Kerala');
      press(f, 'Save');
      await waitFor(() => expect(sent(`PATCH ${E}`)).toHaveLength(2));
      await f.findByText('The outlet is saved.');
      expect(f.queryByRole('alert')).not.toBeInTheDocument();
    });
    it('adding spins after a lost reply: the reload warns that the total has already moved', async () => {
      server[`POST ${E}/spins`] = 'offline';
      open(OutletsPage);
      const f = await form('Spins');
      type(f, 'Spins to add', '5');
      expect(f.getByText('The total will be 10.')).toBeInTheDocument();
      press(f, 'Save spins');
      await f.findByText('It may or may not have been saved');
      expect(f.getByRole('button', { name: 'Save spins' })).toBeDisabled();
      fireEvent.submit(f.getByLabelText('Spins to add').closest('form')!);
      server[LIST] = ok({ items: [entry({ spinsTotal: 10, version: 5 })], total: 1, page: 1, pageSize: 100 });
      fireEvent.click(await f.findByRole('button', { name: 'Load the latest version' }));
      expect(await f.findByText(/The total was 5 when you opened this, and is now 10/)).toBeInTheDocument();
      expect(sent(`POST ${E}/spins`)).toEqual([{ version: 4, mode: 'ADD', n: 5 }]);
    });
    it('a mobile needs a reason; a staff mobile needs a yes', async () => {
      server[`POST ${E}/mobile`] = [ask('accept', { warnings: ['This mobile belongs to a staff member.'] }), ok(entry({ mobile: '9111111111', version: 5 }))];
      open(OutletsPage);
      const f = await form('Change mobile');
      type(f, 'New mobile', '9111111111');
      press(f, 'Change mobile');
      expect(f.getByText('Give a reason. It is kept in the history.')).toBeInTheDocument();
      type(f, 'Reason for the new mobile', 'Lost phone');
      press(f, 'Change mobile');
      const d = await dialog();
      expect(d.getByText('This mobile belongs to a staff member.')).toBeInTheDocument();
      press(d, 'Yes, use it');
      expect(await f.findByText('The mobile is changed.')).toBeInTheDocument();
      await waitFor(() => expect(document.activeElement).toHaveTextContent(/^The mobile is changed\.$/));
      expect(sent(`POST ${E}/mobile`)[1]).toEqual({ version: 4, mobile: '9111111111', reason: 'Lost phone', accept: true });
    });
    it('linking always asks first: which outlet, then every other warning, and only a yes links', async () => {
      const first = '"Asha Stores" will be linked to registered outlet "Asha" (ID OUT-9), whose current mobile in Loyaltybase is 9222222222. A link cannot be removed.';
      const more = ['The registered mobile 9222222222 will be used instead of 9000000001.', 'The outlet ID changes from OUT-1 to OUT-9.'];
      const linkedOutlet = { id: 'o9', outletCode: 'OUT-9', name: 'Asha', isActive: true };
      server[`POST ${E}/link`] = [ask('accept', { warnings: [first, ...more] }), ok(entry({ outletCode: 'OUT-9', mobile: '9222222222', linkedOutlet, version: 5 }))];
      open(OutletsPage);
      const f = await form('Link to a registered outlet');
      type(f, 'Outlet ID in Loyaltybase', 'OUT-9');
      type(f, 'Reason for the link', 'Now registered');
      press(f, 'Link outlet');
      const box = await screen.findByRole('dialog', { name: 'Link to this registered outlet?' });
      const lines = within(box).getAllByRole('term').map((t) => `${t.textContent}: ${t.nextElementSibling!.textContent}`);
      expect(lines).toEqual(['Outlet in this list: Asha Stores', 'Its mobile now: 9000000001', 'Registered outlet ID: OUT-9']);
      expect(within(box).getByText(first)).toHaveClass('text-gray-900');
      expect(within(box).getAllByRole('listitem').map((x) => x.textContent)).toEqual(more);
      expect(sent(`POST ${E}/link`)).toHaveLength(1);
      press(within(box), 'Yes, link them for good');
      expect(await screen.findByText('The outlet is linked.')).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: 'Link to a registered outlet' })).not.toBeInTheDocument();
      await waitFor(() => expect(document.body).not.toHaveFocus());
      expect(document.activeElement).toHaveTextContent(/^The outlet is linked\.$/);
      expect(within(screen.getByLabelText('This outlet')).getByText('9222222222')).toBeInTheDocument();
      expect(sent(`POST ${E}/link`)[1]).toEqual({ version: 4, outletCode: 'OUT-9', reason: 'Now registered', accept: true });
    });
    it('a lost reply to a link: reloading says that it is linked', async () => {
      server[`POST ${E}/link`] = 'offline';
      open(OutletsPage);
      const f = await form('Link to a registered outlet');
      type(f, 'Outlet ID in Loyaltybase', 'OUT-9');
      type(f, 'Reason for the link', 'Now registered');
      press(f, 'Link outlet');
      const again = await f.findByRole('button', { name: 'Load the latest version' });
      server[LIST] = ok({ items: [entry({ outletCode: 'OUT-9', linkedOutlet: { id: 'o9', outletCode: 'OUT-9', name: 'Asha', isActive: true }, version: 5 })], total: 1, page: 1, pageSize: 50 });
      fireEvent.click(again);
      expect(await screen.findByText('The outlet is linked.')).toBeInTheDocument();
      await waitFor(() => expect(document.activeElement).toHaveTextContent(/^The outlet is linked\.$/));
    });
    it('links an outlet, and shows why the API refused', async () => {
      server[`POST ${E}/link`] = refused('This outlet is already linked to another entry.');
      open(OutletsPage);
      const f = await form('Link to a registered outlet');
      type(f, 'Outlet ID in Loyaltybase', 'OUT-9');
      type(f, 'Reason for the link', 'Now registered');
      press(f, 'Link outlet');
      expect(await f.findByText('This outlet is already linked to another entry.')).toBeInTheDocument();
      expect(sent(`POST ${E}/link`)).toEqual([{ version: 4, outletCode: 'OUT-9', reason: 'Now registered' }]);
    });
    it('after a spin the tier and zone are fixed; after a win spins cannot be added', async () => {
      server[LIST] = ok({ items: [entry({ spinsUsed: 1, win: { id: 'w', claimStatus: 'WON', prizeName: null } })], total: 1, page: 1, pageSize: 50 });
      open(OutletsPage);
      const f = await form('Details and win chance');
      expect(f.getByLabelText('Tier')).toBeDisabled();
      expect(f.getByLabelText('Zone')).toBeDisabled();
      const s = await form('Spins');
      type(s, 'New total', '9');
      press(s, 'Save spins');
      expect(s.getByText('This outlet has already won, so spins cannot be added.')).toBeInTheDocument();
      expect(calls.filter((c) => c.key.startsWith('POST'))).toEqual([]);
    });
  });
});

/* ── Adding ── */

describe('adding outlets', () => {
  beforeEach(() => {
    server[`GET ${C}/outlets/picker-options`] = ok({ outletTypes: [{ id: 'ot1', name: 'Retail', outlets: 40 }], zones: [{ name: 'N', outlets: 9 }], states: [] });
  });
  it('Excel: the add-or-replace choice has no default', async () => {
    server[`POST ${C}/outlets/uploads/excel`] = ok(upload());
    open(AddPage);
    const f = await form('Upload an Excel file');
    const file = new File(['x'], 'list.xlsx');
    fireEvent.change(f.getByLabelText('Excel file'), { target: { files: [file] } });
    press(f, 'Preview the file');
    expect(f.getByText(/Choose one. It decides/)).toBeInTheDocument();
    fireEvent.click(f.getByLabelText('Replace the outlet’s total with these spins'));
    press(f, 'Preview the file');
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/wheel/setup/c1/uploads/u1'));
    const body = calls.find((c) => c.key.endsWith('/excel'))!.body as FormData;
    expect(body.get('spinsMode')).toBe('SET');
    expect((body.get('file') as File).name).toBe('list.xlsx');
  });
  it('picking needs a filter, and own chance 0 is sent as 0', async () => {
    server[`POST ${C}/outlets/uploads/pick`] = ok(upload({ source: 'PICKER' }));
    open(AddPage);
    const f = await form('Pick from Loyaltybase');
    type(f, 'Tier', 't1');
    type(f, 'Zone in this campaign', 'North');
    type(f, 'Spins for each outlet', '3');
    fireEvent.click(f.getByLabelText('Add these spins to what the outlet has now'));
    fireEvent.click(f.getByLabelText('Give every picked outlet this chance of its own'));
    press(f, 'Preview the outlets');
    expect(f.getByText(/Choose at least one outlet type/)).toBeInTheDocument();
    expect(f.getByText(/Type a win chance/)).toBeInTheDocument();
    fireEvent.click(f.getByLabelText(/Retail/));
    type(f, 'Outlet IDs', 'A1, A2\nA1\n');
    type(f, 'Own win chance (%)', '0');
    press(f, 'Preview the outlets');
    await waitFor(() => expect(sent(`POST ${C}/outlets/uploads/pick`)).toEqual([{ spinsMode: 'ADD', filter: { outletTypeIds: ['ot1'], outletCodes: ['A1', 'A2'] }, tierId: 't1', zoneName: 'North', spins: 3, winChanceBp: 0 }]));
  });
  it('previous uploads: the 100 limit is said', async () => {
    const item = { source: 'EXCEL', fileName: 'a.xlsx', status: 'DISCARDED', rowsInFile: 1, createdCount: 1, updatedCount: 0, rejectedCount: 0, skippedCount: 0, heldCount: 0, createdAt: at(0), confirmedAt: null };
    server[`GET ${C}/outlets/uploads`] = ok({ items: Array.from({ length: 100 }, (_, i) => ({ ...item, id: `u${i}` })) });
    open(UploadsPage);
    expect(await screen.findByText('Only the latest 100 uploads are shown.')).toBeInTheDocument();
    expect(screen.getAllByText('Discarded: nothing saved')).toHaveLength(100);
    expect(screen.queryByText(/left out by choice/)).not.toBeInTheDocument();
  });
  it('previous uploads: rows left out by choice are said and can be downloaded, also when none was rejected', async () => {
    server[`GET ${C}/outlets/uploads`] = ok({ items: [{ id: 'u1', source: 'EXCEL', fileName: 'a.xlsx', status: 'CONFIRMED', rowsInFile: 3, createdCount: 1, updatedCount: 0, rejectedCount: 0, skippedCount: 2, heldCount: 0, createdAt: at(0), confirmedAt: at(0) }] });
    open(UploadsPage);
    expect(await screen.findByText('2 left out by choice')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Download rejected rows of a.xlsx/ })).toBeInTheDocument();
  });
});

/* ── One upload ── */

describe('an upload', () => {
  const U = `${C}/outlets/uploads/u1`;
  const ROWS = `GET ${U}/rows`;
  const rows = (...items: UploadRow[]) => ok({ items, total: items.length, page: 1, pageSize: 50 });
  const asha = { type: 'OUTLET' as const, id: 'o1', outletCode: 'OUT-1', name: 'Asha', mobile: '9', usedEarlier: false, blocked: null, cannotSave: null };

  it('shows every outcome with its count, reasons, warnings, notes and changes', async () => {
    nav.query = 'show=ALL';
    server[`GET ${U}`] = ok(upload({ blankRows: 1, rowsInFile: 7, ignoredColumns: ['Remark'], warnings: [{ code: 'STAFF_MOBILE', message: 'Staff mobile.', count: 1 }] }, { NEW: 1, UPDATED: 1, UNCHANGED: 1, HELD: 1, REJECTED: 1, SKIPPED: 1 }));
    server[ROWS] = rows(
      row({ rowNumber: 2, outcome: 'NEW', warnings: [{ code: 'STAFF_MOBILE', message: 'Staff mobile.' }], notes: ['A note.'], after: { mobile: '9000000009', spinsTotal: 4, winChanceBp: 0, tierId: 't1' } }),
      row({ rowNumber: 3, outcome: 'UPDATED', before: { spinsTotal: 4 }, after: { spinsTotal: 9 } }),
      row({ rowNumber: 4, outcome: 'UNCHANGED' }),
      row({ rowNumber: 5, outcome: 'HELD', reasons: ['Same outlet?'], candidates: [{ type: 'ENTRY', id: 'e1', outletCode: null, name: 'Asha', mobile: '9', usedEarlier: false, blocked: null, cannotSave: null }], canGiveId: true }),
      row({ rowNumber: 6, outcome: 'REJECTED', reasons: ['Zone is required.'] }),
      row({ rowNumber: 7, outcome: 'SKIPPED', choice: { action: 'SKIP' } }),
    );
    open(UploadPage);
    for (const name of ['All (6)', 'New (1)', 'Will be updated (1)', 'No change (1)', 'Needs your choice (1)', 'Rejected (1)', 'Left out (1)', 'With a warning']) expect(await screen.findByRole('button', { name })).toBeInTheDocument();
    for (const text of ['Zone is required.', 'Warning: Staff mobile.', 'A note.', 'Spins in all: 4 → 9', 'Win chance: 0% (never wins)', 'Tier: Gold', 'Remark']) expect(await screen.findByText(text)).toBeInTheDocument();
    // The saved number is said once: by the API's note when there is one.
    expect(screen.queryByText(/Mobile that will be used/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo the choice for row 7' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save to the outlet list' })).toBeDisabled();
    expect(screen.queryByText(/accounted for/)).not.toBeInTheDocument();
  });

  it('a row that is not accounted for blocks saving, loudly', async () => {
    server[`GET ${U}`] = ok(upload({ rowsInFile: 9 }, { NEW: 1 }));
    server[ROWS] = rows(row({}));
    open(UploadPage);
    expect(await screen.findByRole('alert')).toHaveTextContent('only 1 are accounted for');
    expect(screen.queryByRole('button', { name: 'Save to the outlet list' })).not.toBeInTheDocument();
  });

  it('choices: same outlet, own ID, leave out, undo, and same for all', async () => {
    const held = (n: number) => row({ rowNumber: n, outcome: 'HELD', canGiveId: true, candidates: [{ type: 'OUTLET', id: 'o1', outletCode: 'OUT-1', name: 'Asha', mobile: '9', usedEarlier: false, blocked: null, cannotSave: null }] });
    server[`GET ${U}`] = ok(upload({}, { HELD: 3 }));
    server[ROWS] = [rows(held(2), held(3), held(4)), rows(row({ rowNumber: 2, outcome: 'UPDATED', choice: { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' } }))];
    server[`POST ${U}/choices`] = [ok(upload({}, { UPDATED: 1, NEW: 1, SKIPPED: 1 })), ok(upload({ sameOutletForAllCount: 1 }, { HELD: 1, NEW: 1, SKIPPED: 1 })), ok(upload({}, { UPDATED: 1, NEW: 1, SKIPPED: 1 }))];
    open(UploadPage);
    fireEvent.click(within(await screen.findByRole('group', { name: 'Your choice for row 2' })).getByLabelText(/Same outlet as Asha \(ID OUT-1/));
    const third = within(screen.getByRole('group', { name: 'Your choice for row 3' }));
    fireEvent.click(third.getByLabelText('A different outlet, with its own ID'));
    fireEvent.click(within(screen.getByRole('group', { name: 'Your choice for row 4' })).getByLabelText('Leave this row out'));
    expect(screen.getByText(/still need to type an outlet ID/)).toBeInTheDocument();
    expect(guard.dirty).toBe(true);
    type(third, 'Outlet ID for row 3', ' NEW-3 ');
    fireEvent.click(screen.getByRole('button', { name: 'Keep my choices' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo the choice for row 2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Same outlet for all' }));
    press(await dialog(), 'Yes, same outlet for all');
    await waitFor(() =>
      expect(sent(`POST ${U}/choices`)).toEqual([
        { choices: [{ rowNumber: 2, action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' }, { rowNumber: 3, action: 'NEW_ID', outletCode: 'NEW-3' }, { rowNumber: 4, action: 'SKIP' }] },
        { choices: [{ rowNumber: 2, action: 'UNDO' }] },
        { sameOutletForAll: true },
      ]),
    );
    await waitFor(() => expect(guard.dirty).toBe(false));
  });

  it('"same outlet for all": the API’s count, only once picks are kept or cleared, and rejected rows are never a plain success', async () => {
    server[`GET ${U}`] = ok(upload({ sameOutletForAllCount: 2 }, { HELD: 102 }));
    server[ROWS] = rows(row({ rowNumber: 2, outcome: 'HELD', candidates: [asha], candidatesTotal: 1 }));
    server[`POST ${U}/choices`] = ok(upload({}, { HELD: 100, REJECTED: 2 }));
    open(UploadPage);
    fireEvent.click(within(await screen.findByRole('group', { name: 'Your choice for row 2' })).getByLabelText('Leave this row out'));
    const all = screen.getByRole('button', { name: 'Same outlet for all' });
    expect(all).toBeDisabled();
    expect(all).toHaveAccessibleDescription(/first keep or clear the choices you have picked/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear them' }));
    fireEvent.click(all);
    const box = await screen.findByRole('dialog');
    expect(box).toHaveAccessibleDescription(/2 rows have exactly one possible outlet/);
    press(within(box), 'Yes, same outlet for all');
    const said = await screen.findByText(/2 more rows would now be REJECTED/);
    expect(said.closest('[role="alert"]')).toHaveTextContent('2 rows decided. 100 rows still need your choice.');
    expect(screen.queryByText(/not changed yet\.$/, { selector: '[role="status"] span' })).not.toBeInTheDocument();
    expect(sent(`POST ${U}/choices`)).toEqual([{ sameOutletForAll: true }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Same outlet for all' })).not.toBeInTheDocument());
  });

  it('an outlet that cannot be saved is no choice, hidden outlets are said, and leaving out stands out when nothing else is left', async () => {
    const won = { ...asha, id: 'o2', cannotSave: 'It has already won.' };
    server[`GET ${U}`] = ok(upload({}, { HELD: 2 }));
    server[ROWS] = rows(
      row({ rowNumber: 2, outcome: 'HELD', candidates: [won], candidatesTotal: 1 }),
      row({ rowNumber: 3, outcome: 'HELD', canBeDifferent: true, candidates: [asha, won], candidatesTotal: 14, reasons: ['Is it the same?', '12 more known outlets match and are not shown.'] }),
    );
    open(UploadPage);
    const second = within(await screen.findByRole('group', { name: 'Your choice for row 2' }));
    expect(second.getByText('It cannot be chosen: It has already won.')).toBeInTheDocument();
    expect(second.getAllByRole('radio')).toEqual([second.getByLabelText('Leave this row out (the only answer possible)')]);
    const third = within(screen.getByRole('group', { name: 'Your choice for row 3' }));
    expect(third.getAllByRole('radio')).toHaveLength(3);
    expect(third.getByLabelText('Leave this row out')).toBeInTheDocument();
    expect(third.getByText('Only 2 of 14 possible outlets are shown here.')).toBeInTheDocument();
    expect(screen.getByText('12 more known outlets match and are not shown.')).toHaveClass('font-semibold');
    expect(screen.queryByRole('button', { name: 'Same outlet for all' })).not.toBeInTheDocument();
  });

  it('rows that are only like each other: no "same outlet for all", two choices that work, and no success when nothing was decided', async () => {
    const reason = 'No registered or listed outlet has the ID "0055", but row 3 (55) of this file has the same mobile.';
    const alike = row({ rowNumber: 2, outletCode: '0055', outcome: 'HELD', canBeDifferent: true, reasons: [reason] });
    server[`GET ${U}`] = ok(upload({}, { HELD: 2 }));
    server[ROWS] = rows(alike);
    server[`POST ${U}/choices`] = ok(upload({}, { HELD: 2 }));
    open(UploadPage);
    const q = within(await screen.findByRole('group', { name: 'Your choice for row 2' }));
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(q.getAllByRole('radio').map((r) => r.closest('label')!.textContent)).toEqual(['Really a different outlet', 'Leave this row out']);
    expect(screen.queryByRole('button', { name: 'Same outlet for all' })).not.toBeInTheDocument();
    fireEvent.click(q.getByLabelText('Really a different outlet'));
    fireEvent.click(screen.getByRole('button', { name: 'Keep my choices' }));
    expect(await screen.findByText(/No row was decided. The reason is in each row. 2 rows still need your choice/)).toBeInTheDocument();
    expect(screen.queryByText(/rows? decided\./)).not.toBeInTheDocument();
  });

  it('warnings must be accepted, also one that appears only when saving; then what was really saved is shown', async () => {
    const staff = { code: 'STAFF_MOBILE', message: 'Staff mobile.', count: 2 };
    const repeat = { code: 'REPEAT_FILE', message: 'Saved before.', count: 1 };
    server[`GET ${U}`] = ok(upload({ warnings: [staff] }, { NEW: 5, UPDATED: 5 }));
    server[ROWS] = [rows(row({})), rows(row({ outcome: 'REJECTED', reasons: ['Not saved: something about this outlet changed after the preview. Upload it again.'] }))];
    server[`POST ${U}/confirm`] = [ask('acceptWarnings', { warnings: [repeat] }), ok(upload({ status: 'CONFIRMED', confirmedAt: at(0), warnings: [staff, repeat] }, { NEW: 5, UPDATED: 3, REJECTED: 2 }))];
    open(UploadPage);
    const save = await screen.findByRole('button', { name: 'Save to the outlet list' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Staff mobile/));
    fireEvent.click(save);
    fireEvent.click(await screen.findByLabelText(/Saved before/));
    fireEvent.click(screen.getByRole('button', { name: 'Save to the outlet list' }));
    const summary = within(await screen.findByTestId('saved-summary'));
    expect(summary.getByText(/5 new outlets and 3 updated outlets/)).toBeInTheDocument();
    expect(summary.getByRole('alert')).toHaveTextContent('2 outlets shown in the preview were NOT saved');
    expect(await screen.findByText(/Not saved: something about this outlet changed/)).toBeInTheDocument();
    expect(calls.filter((c) => c.key === ROWS).at(-1)!.url).toContain('outcome=REJECTED');
    expect(sent(`POST ${U}/confirm`)).toEqual([{ acceptWarnings: ['STAFF_MOBILE'] }, { acceptWarnings: ['REPEAT_FILE', 'STAFF_MOBILE'] }]);
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });

  it('a lost reply to the save: reloading tells whether, and how much, was saved', async () => {
    server[`GET ${U}`] = ok(upload({}, { NEW: 4 }));
    server[ROWS] = rows(row({}));
    server[`POST ${U}/confirm`] = 'offline';
    open(UploadPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Save to the outlet list' }));
    const again = await screen.findByRole('button', { name: 'Load the latest version' });
    server[`GET ${U}`] = ok(upload({ status: 'CONFIRMED', confirmedAt: at(0) }, { NEW: 3, REJECTED: 1 }));
    fireEvent.click(again);
    expect(within(await screen.findByTestId('saved-summary')).getByRole('alert')).toHaveTextContent('1 outlet shown in the preview was NOT saved');
  });

  it('"really a different outlet": offered only when allowed, warns of two sets of spins, stays visible and can be undone', async () => {
    const old = { type: 'ENTRY' as const, id: 'e1', outletCode: 'OUT-1', name: 'Asha', mobile: '9', usedEarlier: true, blocked: 'The login is switched off.', cannotSave: 'The login is switched off.' };
    server[`GET ${U}`] = ok(upload({}, { HELD: 2 }));
    server[ROWS] = [
      rows(row({ rowNumber: 2, outcome: 'HELD', canBeDifferent: true, candidates: [old] }), row({ rowNumber: 3, outcome: 'HELD', candidates: [old] })),
      rows(row({ rowNumber: 2, candidates: [old], choice: { action: 'DIFFERENT_OUTLET' } })),
    ];
    server[`POST ${U}/choices`] = ok(upload({}, { NEW: 1, HELD: 1 }));
    open(UploadPage);
    const second = within(await screen.findByRole('group', { name: 'Your choice for row 2' }));
    const third = within(screen.getByRole('group', { name: 'Your choice for row 3' }));
    expect(third.queryByLabelText('Really a different outlet')).not.toBeInTheDocument();
    for (const q of [second, third]) expect(q.queryByLabelText('A different outlet, with its own ID')).not.toBeInTheDocument();
    expect(second.getByText(/had this mobile only earlier/)).toHaveTextContent('It cannot be chosen: The login is switched off.');
    expect(third.getAllByRole('radio')).toHaveLength(1);
    expect(second.getByRole('status')).toBeEmptyDOMElement();
    fireEvent.click(second.getByLabelText('Really a different outlet'));
    expect(second.getByRole('status')).toHaveTextContent('it would get two sets of spins');
    fireEvent.click(screen.getByRole('button', { name: 'Keep my choices' }));
    expect(await screen.findByText(/Decided: not the same outlet as Asha \(ID OUT-1, 9\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo the choice for row 2' }));
    await waitFor(() => expect(sent(`POST ${U}/choices`)).toEqual([{ choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }] }, { choices: [{ rowNumber: 2, action: 'UNDO' }] }]));
  });

  it('a save that may have worked cannot be repeated until reloaded, even when the reload fails; "busy" can', async () => {
    server[`GET ${U}`] = ok(upload({}, { NEW: 4 }));
    server[ROWS] = rows(row({}));
    server[`POST ${U}/confirm`] = [no(409, 'Busy, nothing was saved.', { code: 'BUSY' }), no(409, 'Busy.', { code: 'MAYBE_SAVED' })];
    open(UploadPage);
    expect(await screen.findByText(/spinning may pause for a few seconds/)).toBeInTheDocument();
    const save = () => screen.getByRole('button', { name: 'Save to the outlet list' });
    fireEvent.click(save());
    expect(await screen.findByText('Busy, nothing was saved.')).toBeInTheDocument();
    fireEvent.click(save());
    server[`GET ${U}`] = [no(404, 'Not found.'), ok(upload({}, { NEW: 4 }))];
    fireEvent.click(await screen.findByRole('button', { name: 'Load the latest version' }));
    expect(await screen.findByText(/Not found\./)).toBeInTheDocument();
    expect(save()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Load the latest version' }));
    await waitFor(() => expect(save()).toBeEnabled());
  });

  const focused = (text: RegExp) => waitFor(() => {
    expect(document.body).not.toHaveFocus();
    expect(document.activeElement).toHaveTextContent(text);
  });
  it('saving: the spins before and after are shown, and the keyboard goes to a failure, to late warnings, then to the result', async () => {
    server[`GET ${U}`] = ok(upload({}, { NEW: 4 }));
    server[ROWS] = rows(row({}));
    server[`POST ${U}/confirm`] = [
      no(409, 'Busy, nothing was saved.', { code: 'BUSY' }),
      ask('acceptWarnings', { warnings: [{ code: 'REPEAT_FILE', message: 'Saved before.', count: 1 }] }),
      ok(upload({ status: 'CONFIRMED', confirmedAt: at(0) }, { NEW: 4 })),
    ];
    open(UploadPage);
    expect(await screen.findByText('Spins in the list go from 9,000 to 9,400. Highest for one outlet in this upload: 75.')).toBeInTheDocument();
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save to the outlet list' }));
    save();
    await focused(/^Not savedBusy, nothing was saved\.$/);
    save();
    await focused(/^Nothing was saved yet/);
    fireEvent.click(screen.getByLabelText(/Saved before/));
    save();
    await focused(/^Saved on .*4 new outlets/);
    expect(screen.getByText('This upload took the spins in the list from 9,000 to 9,400.')).toBeInTheDocument();
    expect(screen.queryByTestId('spins-change')).not.toBeInTheDocument();
  });
  it('choices: the result, good or bad, is in the bar and has the keyboard, also after a question', async () => {
    server[`GET ${U}`] = ok(upload({ sameOutletForAllCount: 1 }, { HELD: 2 }));
    server[ROWS] = rows(row({ rowNumber: 2, outcome: 'HELD', candidates: [asha], candidatesTotal: 1 }));
    server[`POST ${U}/choices`] = [refused('Row 2 changed.'), ok(upload({ sameOutletForAllCount: 1 }, { HELD: 1, SKIPPED: 1 })), ok(upload({}, { UPDATED: 1, SKIPPED: 1 }))];
    open(UploadPage);
    fireEvent.click(within(await screen.findByRole('group', { name: 'Your choice for row 2' })).getByLabelText('Leave this row out'));
    const bar = () => screen.getByRole('group', { name: 'Your choices' });
    press(within(bar()), 'Keep my choices');
    await focused(/Row 2 changed\./);
    expect(bar()).toContainElement(document.activeElement as HTMLElement);
    press(within(bar()), 'Keep my choices');
    await focused(/1 row decided/);
    expect(bar()).toContainElement(document.activeElement as HTMLElement);
    expect(within(bar()).queryByRole('button', { name: 'Keep my choices' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Same outlet for all' }));
    press(await dialog(), 'Yes, same outlet for all');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(bar()).toContainElement(document.activeElement as HTMLElement));
  });

  it('the highest total is left out when no row would be saved', async () => {
    server[`GET ${U}`] = ok(upload({ spinsAfter: 9000, highestSpins: 0 }, { HELD: 1 }));
    server[ROWS] = rows(row({ outcome: 'HELD' }));
    open(UploadPage);
    expect((await screen.findByTestId('spins-change')).textContent).toBe('Spins in the list go from 9,000 to 9,000. Rows still waiting for your choice are not counted yet.');
    expect(screen.getByText(/The spins in this file are added to what each outlet already has\./)).toBeInTheDocument();
  });
  it('replacing spins is said the right way round, and unknown totals are left out', async () => {
    server[`GET ${U}`] = ok(upload({ spinsMode: 'SET', spinsBefore: null, spinsAfter: null }, { NEW: 1 }));
    server[ROWS] = rows(row({}));
    open(UploadPage);
    expect(await screen.findByText(/The spins in this file replace the total each outlet has now\./)).toBeInTheDocument();
    expect(screen.queryByTestId('spins-change')).not.toBeInTheDocument();
  });

  it('no pause notice when nobody can spin', async () => {
    server[`GET ${C}`] = ok(detail({ status: 'PAUSED', state: 'PAUSED' }));
    server[`GET ${U}`] = ok(upload({}, { NEW: 1 }));
    server[ROWS] = rows(row({}));
    open(UploadPage);
    await screen.findByRole('button', { name: 'Save to the outlet list' });
    expect(screen.queryByText(/spinning may pause/)).not.toBeInTheDocument();
  });

  it('discard asks first and saves nothing', async () => {
    server[`GET ${U}`] = ok(upload({}, { NEW: 1 }));
    server[ROWS] = rows(row({}));
    server[`POST ${U}/discard`] = ok(upload({ status: 'DISCARDED', canConfirm: false }, { NEW: 1 }));
    open(UploadPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    press(await dialog(), 'Yes, discard it');
    expect(await screen.findByText(/This upload was discarded/)).toBeInTheDocument();
    expect(sent(`POST ${U}/confirm`)).toEqual([]);
  });
});
