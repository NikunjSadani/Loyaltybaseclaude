/// <reference types="vitest/globals" />
/** Phase 2 setup screens (tax, history, messages, rejected rows, templates, units of a retired gift) against a fake API. */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const nav = vi.hoisted(() => ({ params: {} as Record<string, string>, query: '', router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => nav.router, useParams: () => nav.params, useSearchParams: () => new URLSearchParams(nav.query) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
vi.mock('@/lib/auth-client', async (orig) => ({ ...(await orig<typeof import('@/lib/auth-client')>()), getStoredUser: () => ({ role: 'GIFSY_ADMIN' }) }));
vi.mock('@/app/scratch/_components/scratch-client-picker', () => ({ useUnassumedGifsy: () => 'no' }));
vi.mock('@/lib/use-unsaved-changes-guard', () => ({ useUnsavedChangesGuard: () => {} }));
const files = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock('@/lib/scratch/history', async (orig) => ({ ...(await orig<typeof import('@/lib/scratch/history')>()), downloadServerXlsx: files.download }));

import SetupLayout from '../layout';
import CampaignPage from '../[campaignId]/page';
import HistoryPage from '../[campaignId]/history/page';
import MessagesPage from '../[campaignId]/messages/page';
import TiersPage from '../[campaignId]/tiers/page';
import UploadPage from '../[campaignId]/uploads/[uploadId]/page';
import UploadsPage from '../[campaignId]/uploads/page';
import { HistoryList } from '../_components/history-list';
import type { HistoryItem, Message } from '../_lib/records-api';
import { changeText, unsentReason, valueText, whoText } from '../_lib/records-text';
import type { Campaign, Detail, Gift, Upload, UploadListItem } from '../_lib/setup-api';

const C = '/api/spin/setup/campaigns/c1';
const TAX = '/api/spin/delivery/campaigns/c1/tax';
const HISTORY = '/api/spin/history/campaigns/c1';
const MESSAGES = '/api/spin/messages/campaigns/c1';
const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const gift = (g: Partial<Gift> = {}): Gift => ({ id: 'p1', name: 'TV', description: null, imageUrl: null, valuePaise: 149_950, stock: 10, reserved: 10, lostUnits: 1, free: 0, sortOrder: 0, retiredAt: null, version: 5, ...g });
const detail = (campaign: Partial<Campaign> = {}, g: Gift = gift()): Detail => ({
  campaign: {
    id: 'c1', code: 'diwali', name: 'Diwali wheel', status: 'LIVE', state: 'LIVE', startAt: at(-2), endAt: at(5), closedAt: null, images: { logo: null, background: null }, version: 7, createdAt: at(-9),
    closeReason: null, closedForfeited: null, colours: {}, templates: {}, terms: 'T', consentText: null, tax: null, ...campaign,
  },
  totals: { outlets: 5, spinsTotal: 9, spinsUsed: 4, winners: 1, unchosenWinners: 0, claims: {} },
  tiers: [{ id: 't1', name: 'Gold', sortOrder: 0, colours: {}, version: 2, units: { stock: 10, reserved: 10, free: 0 }, caps: 8, winners: 1, unchosenWinners: 0, rules: [], prizes: [g] }],
  switchOnGaps: [],
  runFacts: { outlets: 5, spinsTotal: 9, maxWinners: 8, freeGifts: 0, unwinnable: [], chosenNotSubmitted: 0 },
  publicUrl: null,
});
const event = (h: Partial<HistoryItem> = {}): HistoryItem => ({
  id: 'h1', at: '2027-01-05T10:00:00.000Z', action: 'PRIZE_EDIT', actionText: 'Gift changed', group: 'SETUP', subject: 'TV', entryId: null, winId: null, byName: 'Ravi', byRole: 'GIFSY_ADMIN', reason: 'More came', changes: [{ field: 'Stock', before: 10, after: 1200 }], fileIds: [], ...h,
});
const message = (m: Partial<Message> = {}): Message => ({
  id: 'm1', kind: 'SENT_BACK', status: 'FAILED', tried: true, waitingFor: null, waitingReason: null, error: 'Template not approved', phoneMasked: '******0001', outletName: 'Asha Stores', entryId: 'e1', winId: 'w1', createdAt: at(-1), sentAt: null, deliveryStatus: null, sentAgain: false, canResend: true, cannotResendReason: null, ...m,
});
const page = <T,>(items: T[], total = items.length) => ({ items, total, page: 1, pageSize: 50 });
const messages = (items: Message[], total = items.length) => ({ ...page(items, total), counts: { QUEUED: 0, SENT: 4, FAILED: 1, NOT_CONFIGURED: 0, INVALID_RECIPIENT: 0 } });

type Reply = { status: number; body: unknown } | 'offline';
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const no = (status: number, error: string, details?: unknown): Reply => ({ status, body: { success: false, error, details } });
/** The page also asks how many messages of the whole campaign are waiting. */
const COUNT = 'GET waiting';
const waiting = (n: number) => ok({ ...page([]), counts: { QUEUED: n, waiting: n, notConfirmed: 0 } });

let server: Record<string, Reply | (Reply | Promise<Reply>)[]>;
let calls: { key: string; url: string; body: unknown }[];
const sent = (key: string) => calls.filter((c) => c.key === key).map((c) => c.body);
const urls = (path: string) => calls.filter((c) => c.key === `GET ${path}`).map((c) => c.url.split('?')[1]);

beforeEach(() => {
  nav.params = { campaignId: 'c1', uploadId: 'u1' };
  nav.query = '';
  nav.router.push.mockReset();
  files.download.mockReset();
  window.location.hash = '';
  calls = [];
  server = { [`GET ${C}`]: ok(detail()), [COUNT]: waiting(0) };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url === `${MESSAGES}?pageSize=1` ? 'waiting' : url.split('?')[0]}`;
    calls.push({ key, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const found = server[key];
    if (!found) throw new Error(`No answer set for ${key}`);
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

describe('tax decision', () => {
  const fill = async () => {
    const f = await form('Tax decision');
    type(f, 'What the CA answered', ' Section 194R, client pays ');
    type(f, 'Note', 'By mail');
    return f;
  };

  it('says it is missing, asks first in plain words, then records it once and shows who and when', async () => {
    let answer!: (r: Reply) => void;
    server[`POST ${TAX}`] = [new Promise<Reply>((r) => (answer = r))];
    open(CampaignPage);
    const f = await fill();
    expect(screen.getByText(/No gift of this campaign can be sent until it is/)).toBeInTheDocument();
    press(f, 'Record the decision');
    const d = await dialog();
    expect(d.getByText('Record this only after your CA has answered. Gifts can be sent once it is recorded. Nothing is posted to the TDS registers yet.')).toBeInTheDocument();
    expect(d.getByText('Section 194R, client pays')).toBeInTheDocument();
    expect(sent(`POST ${TAX}`)).toEqual([]);
    fireEvent.submit(d.getByRole('button', { name: 'Yes, record it' }).closest('form')!);
    fireEvent.submit(d.getByRole('button', { name: 'Yes, record it' }).closest('form')!);
    await act(async () => answer(ok({ version: 8, tax: { treatment: 'Section 194R, client pays', note: 'By mail', recordedAt: '2027-01-05T10:00:00.000Z', recordedByName: 'Ravi' }, warnings: [] })));
    expect(await screen.findByText(/Recorded by Ravi on 05 Jan 2027/)).toBeInTheDocument();
    expect(screen.getByText('The tax decision is recorded.')).toBeInTheDocument();
    expect(sent(`POST ${TAX}`)).toEqual([{ version: 7, treatment: 'Section 194R, client pays', note: 'By mail', confirm: true }]);
    expect(screen.getByRole('link', { name: 'See earlier answers in the history' })).toHaveAttribute('href', '/wheel/setup/c1/history?group=SETUP');
  });
  it('needs both fields, and Cancel sends nothing', async () => {
    open(CampaignPage);
    const f = await form('Tax decision');
    type(f, 'What the CA answered', 'x');
    press(f, 'Record the decision');
    expect(await f.findByText(/Type a note/)).toBeInTheDocument();
    type(f, 'Note', 'n');
    press(f, 'Record the decision');
    press(await dialog(), 'Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(`POST ${TAX}`)).toEqual([]);
    expect(f.getByLabelText('Note')).toHaveValue('n');
  });
  it.each<[string, Reply, RegExp]>([
    ['someone else saved first', no(409, 'x', { code: 'STALE' }), /Someone else saved a change first/],
    ['no answer', 'offline', /may or may not have been saved/],
    ['refused', no(422, 'Not now.', { code: 'REFUSED', reasons: ['Not now.'] }), /Not now\./],
  ])('%s: said, and what was typed stays', async (_n, reply, text) => {
    server[`POST ${TAX}`] = reply;
    open(CampaignPage);
    const f = await fill();
    press(f, 'Record the decision');
    press(await dialog(), 'Yes, record it');
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(f.getByLabelText('Note')).toHaveValue('By mail');
  });
  it('can be changed; the next save uses the new version', async () => {
    const tax = { treatment: 'Old', note: 'n', recordedAt: at(-1), recordedByName: 'Ravi' };
    server[`GET ${C}`] = ok(detail({ tax }));
    server[`POST ${TAX}`] = [ok({ version: 8, tax: { ...tax, treatment: 'New' }, warnings: [] }), ok({ version: 9, tax: { ...tax, treatment: 'Newer' }, warnings: [] })];
    open(CampaignPage);
    const f = await form('Tax decision');
    for (const words of ['New', 'Newer']) {
      type(f, 'What the CA answered', words);
      press(f, 'Change the decision');
      const d = await dialog();
      expect(d.getByText(/The change counts for gifts sent from now on/)).toBeInTheDocument();
      press(d, 'Yes, change it');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(sent(`POST ${TAX}`)).toMatchObject([{ version: 7, treatment: 'New' }, { version: 8, treatment: 'Newer' }]);
  });
});

describe('history', () => {
  it('shows what changed in plain words, with who, when and why', async () => {
    server[`GET ${HISTORY}`] = ok(page([event(), event({ id: 'h2', byName: null, byRole: null, group: 'CLAIM', reason: null, changes: [] })], 60));
    open(HistoryPage);
    const rows = within(await screen.findByRole('list', { name: 'History' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Gift changed');
    expect(rows[0]).toHaveTextContent('Ravi (Gifsy admin) · Campaign setup');
    expect(rows[0]).toHaveTextContent('Reason: More came');
    expect(rows[0]).toHaveTextContent('Stock: 10 → 1,200');
    expect(screen.getByText(/The outlet or the system · Claims/)).toBeInTheDocument();
    expect(screen.getByText(/60 entries, newest first/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(nav.router.push).toHaveBeenCalledWith('/wheel/setup/c1/history?page=2', { scroll: false });
  });
  it('the filters of the address go to the API, and a new group starts at page 1', async () => {
    nav.query = 'group=LIST&outlet=e1&page=3';
    server[`GET ${HISTORY}`] = ok(page([event()], 200));
    open(HistoryPage);
    await screen.findByRole('list', { name: 'History' });
    expect(urls(HISTORY)).toEqual(['entryId=e1&group=LIST&page=3&pageSize=50']);
    fireEvent.change(screen.getByLabelText('What was changed'), { target: { value: 'SETUP' } });
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/history?group=SETUP&outlet=e1', { scroll: false });
    fireEvent.click(screen.getByRole('button', { name: 'Show all outlets' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/history?group=LIST', { scroll: false });
  });
  it('finds an outlet by name and shows only its history', async () => {
    server[`GET ${HISTORY}`] = ok(page([]));
    server[`GET ${C}/outlets`] = ok(page([{ id: 'e9', name: 'Bina Mart', outletCode: 'B1', mobile: '9000000002' }], 25));
    open(HistoryPage);
    expect(await screen.findByText('Nothing in the history here')).toBeInTheDocument();
    type(screen as unknown as Q, /Only one outlet/, 'bina');
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(await screen.findByText(/type more to find another/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Bina Mart/ }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/history?outlet=e9', { scroll: false });
  });
  it('an error can be tried again', async () => {
    server[`GET ${HISTORY}`] = [no(500, 'x'), ok(page([event()]))];
    open(HistoryPage);
    expect(await screen.findByText(/Couldn't load the history/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Gift changed')).toBeInTheDocument();
  });
  it('works alone for one win, as on the claim page, and keeps its own page', async () => {
    server[`GET ${HISTORY}`] = ok(page([event()], 60));
    render(<HistoryList campaignId="c1" winId="w1" extra={(h) => <p>files of {h.id}</p>} />);
    expect(await screen.findByText('files of h1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(urls(HISTORY)).toEqual(['winId=w1&page=1&pageSize=50', 'winId=w1&page=2&pageSize=50']));
  });
  it('values in plain words', () => {
    expect([null, '', true, 1500, '2027-01-05T10:00:00.000Z', ['a', 2], { x: 1 }].map(valueText)).toEqual(['(empty)', '(empty)', 'Yes', '1,500', expect.stringMatching(/^05 Jan 2027, 03:30/), 'a, 2', 'x: 1']);
    expect(changeText({ field: 'Name', before: null, after: 'TV' })).toBe('Name: TV');
    expect(whoText({ byName: null, byRole: 'NEW_ROLE' })).toBe('NEW_ROLE');
  });
});

describe('messages', () => {
  const RESEND = `POST ${MESSAGES}/m1/resend`;

  it('counts, the reason of an unsent one, and no resend for an OTP', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message(), message({ id: 'm2', kind: 'OTP', status: 'SENT', error: null, canResend: false, cannotResendReason: 'An OTP is sent only when the outlet asks for one.' })]));
    open(MessagesPage);
    const list = within(await screen.findByRole('list', { name: 'Messages' }));
    expect(list.getByText('Template not approved')).toBeInTheDocument();
    expect(list.getByText(/An OTP is sent only when/)).toBeInTheDocument();
    expect(list.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Failed (1)' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/messages?status=FAILED', { scroll: false });
  });
  it('the filters of the address go to the API; an empty result can be cleared', async () => {
    nav.query = 'status=FAILED&kind=DISPATCHED';
    server[`GET ${MESSAGES}`] = ok(messages([]));
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear the filters' }));
    expect(urls(MESSAGES)).toEqual(['status=FAILED&kind=DISPATCHED&page=1&pageSize=50']);
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/messages', { scroll: false });
  });
  it('sends again after a question; the API may ask a second one; a double click sends once', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message()]));
    server[RESEND] = [no(409, 'The outlet may already have it. Send it again?', { code: 'NEEDS_CONFIRMATION', confirm: 'confirm' }), ok(message({ id: 'm3', status: 'SENT', error: null }))];
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Send again: Details sent back, Asha Stores' }));
    press(await dialog(), 'Yes, send again');
    const second = await screen.findByRole('button', { name: 'Send it anyway' });
    expect(screen.getByText('The outlet may already have it. Send it again?')).toBeInTheDocument();
    fireEvent.submit(second.closest('form')!);
    fireEvent.submit(second.closest('form')!);
    expect(await screen.findByText('"Details sent back" to Asha Stores was sent again.')).toBeInTheDocument();
    expect(sent(RESEND)).toEqual([{}, { confirm: true }]);
    await waitFor(() => expect(urls(MESSAGES)).toHaveLength(2));
  });
  it('a new message that failed too is not called sent', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message()]));
    server[RESEND] = ok(message({ id: 'm3', status: 'NOT_CONFIGURED', error: 'No template' }));
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: /^Send again/ }));
    press(await dialog(), 'Yes, send again');
    expect(await screen.findByText(/was not sent$/)).toBeInTheDocument();
    expect(screen.getByText('No template')).toBeInTheDocument();
    expect(screen.queryByText(/was sent again/)).toBeNull();
  });
  it('a refusal stays in the question; no answer closes it and says to look first', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message()]));
    server[RESEND] = [no(422, 'x', { code: 'REFUSED', reasons: ['Use the newest one.'] }), 'offline'];
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: /^Send again/ }));
    const d = await dialog();
    press(d, 'Yes, send again');
    expect(await d.findByText('Use the newest one.')).toBeInTheDocument();
    press(d, 'Yes, send again');
    expect(await screen.findByText('It may or may not have been sent again')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('sent but not delivered: its own count and filter, and not called sent', async () => {
    nav.query = 'delivery=FAILED';
    server[`GET ${MESSAGES}`] = ok({ ...messages([message({ status: 'SENT', error: null, deliveryStatus: 'FAILED' })]), counts: { SENT: 4, notDelivered: 1 } });
    open(MessagesPage);
    const chip = await screen.findByRole('button', { name: 'Sent, but not delivered (1)' });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(urls(MESSAGES)).toEqual(['delivery=FAILED&page=1&pageSize=50']);
    const list = within(screen.getByRole('list', { name: 'Messages' }));
    expect(list.getByText('Not delivered')).toBeInTheDocument();
    expect(list.queryByText('Sent')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sent (4)' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/messages?status=SENT', { scroll: false });
  });
  it('a message without an outcome: the risk is said at once, and one yes is enough', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message({ status: 'QUEUED', error: null })]));
    server[RESEND] = ok(message({ id: 'm3', status: 'QUEUED', error: null }));
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: /^Send again/ }));
    const d = await dialog();
    expect(d.getByText(/It is not known whether "Details sent back" to Asha Stores went out/)).toBeInTheDocument();
    press(d, 'Send it anyway');
    expect(await screen.findByText(/It is not known yet whether .* was sent/)).toBeInTheDocument();
    expect(sent(RESEND)).toEqual([{ confirm: true }]);
  });
  it('the list stays on screen while it is refreshed; an answered old message is no longer a warning', async () => {
    let answer!: (r: Reply) => void;
    server[`GET ${MESSAGES}`] = [ok(messages([message({ sentAgain: true, canResend: false })])), new Promise<Reply>((r) => (answer = r))];
    open(MessagesPage);
    expect(await screen.findByText('Template not approved')).not.toHaveClass('text-amber-900');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByText('Template not approved')).toBeInTheDocument();
    await act(async () => answer(ok(messages([]))));
    expect(await screen.findByText('No messages yet')).toBeInTheDocument();
  });
  it('never tried = waiting, without a warning or a refusal; cut off while sending = not confirmed', async () => {
    const idle = message({ status: 'QUEUED', tried: false, error: null, canResend: false, cannotResendReason: 'This message is still waiting and will be sent by itself.' });
    const cut = message({ id: 'm2', status: 'QUEUED', error: 'It is not known if this was sent: the server stopped while sending it.' });
    server[`GET ${MESSAGES}`] = ok({ ...messages([idle, cut]), counts: { QUEUED: 4, waiting: 3, notConfirmed: 1 } });
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: 'Waiting to be sent (3)' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/messages?status=QUEUED&tried=false', { scroll: false });
    fireEvent.click(screen.getByRole('button', { name: 'Not confirmed (1)' }));
    expect(nav.router.push).toHaveBeenLastCalledWith('/wheel/setup/c1/messages?status=QUEUED&tried=true', { scroll: false });
    const [first, second] = within(screen.getByRole('list', { name: 'Messages' })).getAllByRole('listitem');
    expect(within(first).getByText('Waiting to be sent')).toBeInTheDocument();
    expect(within(first).getByText('It goes out by itself.')).toBeInTheDocument();
    expect(first).not.toHaveTextContent(/may already have it|Cannot be sent again/);
    expect(first.innerHTML).not.toContain('amber');
    expect(within(second).getByText('Not confirmed')).toBeInTheDocument();
    expect(within(second).getByText(/the server stopped while sending it/)).toHaveClass('text-amber-900');
    expect(within(second).getByRole('button', { name: /^Send again/ })).toBeInTheDocument();
  });
  it('a message made again that is still waiting is not called sent', async () => {
    server[`GET ${MESSAGES}`] = ok(messages([message()]));
    server[RESEND] = ok(message({ id: 'm3', status: 'QUEUED', tried: false, error: null }));
    open(MessagesPage);
    fireEvent.click(await screen.findByRole('button', { name: /^Send again/ }));
    press(await dialog(), 'Yes, send again');
    expect(await screen.findByText('"Details sent back" to Asha Stores is waiting to be sent. It goes out by itself.')).toBeInTheDocument();
    expect(screen.queryByText(/was sent again/)).toBeNull();
  });
  it.each([['tried=false', 'Waiting to be sent (0)'], ['tried=true', 'Not confirmed (0)']])('the filter status=QUEUED&%s of the address is used and marked', async (tried, name) => {
    nav.query = `status=QUEUED&${tried}`;
    server[`GET ${MESSAGES}`] = ok(messages([]));
    open(MessagesPage);
    expect(await screen.findByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    expect(urls(MESSAGES)).toEqual([`status=QUEUED&${tried}&page=1&pageSize=50`]);
  });

  describe('sending the waiting ones', () => {
    const SEND = `POST ${MESSAGES}/send-waiting`;
    const did = (n: { tried?: number; sent?: number; failed?: number; waiting: number; leftReason?: string; stopped?: boolean }) => ok({ tried: (n.sent ?? 0) + (n.failed ?? 0), sent: 0, failed: 0, leftReason: null, ...n });
    const START = /^Send waiting messages now/;
    const start = async () => fireEvent.click(await screen.findByRole('button', { name: START }));
    beforeEach(() => {
      server[`GET ${MESSAGES}`] = ok(messages([message()]));
      server[COUNT] = waiting(2602);
    });

    it('nothing is sent before the press; then it goes on until none waits, one run at a time', async () => {
      let answer!: (r: Reply) => void;
      server[SEND] = [new Promise<Reply>((r) => (answer = r)), did({ sent: 2, waiting: 0 })];
      server[COUNT] = [waiting(2602), waiting(0)];
      open(MessagesPage);
      const go = await screen.findByRole('button', { name: 'Send waiting messages now (2,602)' });
      expect(sent(SEND)).toHaveLength(0);
      fireEvent.click(go);
      fireEvent.click(go);
      expect(await screen.findByText('Sending messages: 2,602 still waiting. You can leave; the rest go out later, more slowly.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: START })).toBeDisabled();
      expect(sent(SEND)).toHaveLength(1);
      await act(async () => answer(did({ sent: 2600, waiting: 2 })));
      expect(await screen.findByText('No message is waiting any more. 2,602 messages sent.')).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(2);
      expect(screen.queryByRole('button', { name: START })).toBeNull();
      await waitFor(() => expect(urls(MESSAGES).length).toBeGreaterThan(1));
    });
    it('Stop ends it after the running call', async () => {
      let answer!: (r: Reply) => void;
      server[SEND] = [new Promise<Reply>((r) => (answer = r)), did({ sent: 1, waiting: 0 })];
      server[COUNT] = [waiting(2602), waiting(2500)];
      open(MessagesPage);
      await start();
      fireEvent.click(await screen.findByRole('button', { name: 'Stop sending' }));
      expect(screen.getByText(/this can take up to a minute, and more messages go out until then/)).toBeInTheDocument();
      await act(async () => answer(did({ sent: 102, waiting: 2500 })));
      expect(await screen.findByText('Stopped. 2,500 messages still waiting.')).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(1);
      expect(await screen.findByRole('button', { name: 'Send waiting messages now (2,500)' })).toBeEnabled();
    });
    it('a call that sends nothing ends it, and the failed ones are told', async () => {
      server[SEND] = did({ tried: 60, failed: 50, waiting: 2542 });
      open(MessagesPage);
      await start();
      expect(await screen.findByText(/the last try sent nothing\. 2,542 messages still waiting\./)).toBeInTheDocument();
      expect(screen.getByText(/50 messages could NOT be sent.*For 10 messages the result is not known yet/)).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(1);
    });
    it('the last ones failed: none waits, but it is not a success', async () => {
      server[SEND] = did({ sent: 1, failed: 1, waiting: 0 });
      open(MessagesPage);
      await start();
      expect((await screen.findByText(/1 message could NOT be sent/)).closest('[role="alert"]')).not.toBeNull();
    });
    it('a failed call ends it with the reason', async () => {
      server[SEND] = [did({ sent: 5, waiting: 9 }), no(503, 'The server is busy.')];
      open(MessagesPage);
      await start();
      expect(await screen.findByText('The sending has stopped')).toBeInTheDocument();
      expect(screen.getByText(/At least 5 messages sent; the result of the last try is not known/)).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(2);
    });
    it('refused because nothing is set up: the reason and the way to the templates, one call, no promise', async () => {
      server[SEND] = no(422, 'x', { code: 'REFUSED', reasons: ['The "dispatched" template is not set in the campaign.'] });
      open(MessagesPage);
      await start();
      expect(await screen.findByText('The messages cannot be sent')).toBeInTheDocument();
      expect(screen.getByText('The "dispatched" template is not set in the campaign.')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open the message templates of this campaign' })).toHaveAttribute('href', '/wheel/setup/c1#messages');
      expect(screen.queryByText(/go out later/)).toBeNull();
      expect(sent(SEND)).toHaveLength(1);
    });
    it('no answer: the number sent is only a minimum, and what waits is counted again', async () => {
      server[SEND] = [did({ sent: 5, waiting: 9 }), 'offline'];
      server[COUNT] = [waiting(14), waiting(3)];
      open(MessagesPage);
      await start();
      expect(await screen.findByText(/At least 5 messages sent; the result of the last try is not known/)).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Send waiting messages now (3)' })).toBeEnabled();
      expect(sent(SEND)).toHaveLength(2);
    });
    it('some cannot go out: said at once, the others go on, and the end tells what was sent', async () => {
      const why = 'The "dispatched" template is not set in the campaign, so 12 waiting messages cannot be sent.';
      let answer!: (r: Reply) => void;
      server[SEND] = [did({ sent: 40, waiting: 20, leftReason: why }), new Promise<Reply>((r) => (answer = r)), no(422, 'x', { code: 'REFUSED', reasons: [why] })];
      open(MessagesPage);
      await start();
      expect(await screen.findByText(why)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Stop sending' })).toBeEnabled();
      await act(async () => answer(did({ sent: 8, waiting: 12, leftReason: why })));
      expect(await screen.findByText('The other messages cannot be sent now')).toBeInTheDocument();
      expect(screen.getByText(`48 messages sent. ${why}`)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open the message templates of this campaign' })).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(3);
    });
    it('a reason that no template can put right has no way to the templates', async () => {
      const why = 'WhatsApp is not set up on this server, so the 12 waiting messages cannot be sent.';
      server[SEND] = did({ waiting: 12, leftReason: why });
      open(MessagesPage);
      await start();
      expect(await screen.findByText(`0 messages sent. ${why}`)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Open the message templates of this campaign' })).toBeNull();
    });
    it('a call that sends nothing and gives such a reason ends it with that reason', async () => {
      server[SEND] = did({ waiting: 12, leftReason: 'No template.' });
      open(MessagesPage);
      await start();
      expect(await screen.findByText('0 messages sent. No template.')).toBeInTheDocument();
      expect(screen.queryByText(/go out later/)).toBeNull();
      expect(sent(SEND)).toHaveLength(1);
    });
    it('the provider refuses everything: it ends there with the reason, also when some were sent before', async () => {
      server[SEND] = did({ sent: 40, failed: 3, waiting: 2500, leftReason: 'Sending is paused: account blocked.', stopped: true });
      open(MessagesPage);
      await start();
      expect(await screen.findByText('The sending has stopped. 2,500 messages still waiting.')).toBeInTheDocument();
      expect(screen.getByText(/^40 messages sent.*Sending is paused: account blocked\.$/)).toBeInTheDocument();
      expect(sent(SEND)).toHaveLength(1);
    });
    it('no further call after leaving the page', async () => {
      let answer!: (r: Reply) => void;
      server[SEND] = [new Promise<Reply>((r) => (answer = r)), did({ sent: 1, waiting: 0 })];
      const { unmount } = open(MessagesPage);
      await start();
      unmount();
      await act(async () => answer(did({ sent: 5, waiting: 9 })));
      expect(sent(SEND)).toHaveLength(1);
    });
  });
  it('one that cannot go out now says why, with the way to the templates only when a template is missing', async () => {
    const held = { status: 'QUEUED' as const, tried: false, error: null, canResend: false, waitingReason: 'No template.', cannotResendReason: 'No template.' };
    server[`GET ${MESSAGES}`] = ok(messages([message({ ...held, waitingFor: 'TEMPLATE' }), message({ ...held, id: 'm2', waitingFor: 'WHATSAPP', waitingReason: 'WhatsApp is not set up.' }), message({ id: 'm3' })]));
    server[RESEND.replace('/m1/', '/m3/')] = ok(message({ ...held, id: 'm4', waitingFor: 'TEMPLATE' }));
    open(MessagesPage);
    const [first, second] = within(await screen.findByRole('list', { name: 'Messages' })).getAllByRole('listitem');
    expect(within(first).getByText('No template.')).toHaveClass('text-amber-900');
    expect(within(first).getByRole('link', { name: /message templates/ })).toHaveAttribute('href', '/wheel/setup/c1#messages');
    expect(within(second).getByText(/^WhatsApp is not set up/)).toBeInTheDocument();
    expect(within(second).queryByRole('link')).toBeNull();
    expect(first).not.toHaveTextContent(/Cannot be sent again/);
    fireEvent.click(screen.getByRole('button', { name: /^Send again/ }));
    press(await dialog(), 'Yes, send again');
    expect(await screen.findByText(/was not sent yet: it waits/)).toBeInTheDocument();
  });
  it('reasons', () => {
    expect(unsentReason(message({ status: 'SENT', error: null, deliveryStatus: 'READ' }))).toBeNull();
    expect(unsentReason(message({ status: 'SENT', error: 'It did not reach the phone: off', deliveryStatus: 'FAILED' }))).toBe('It did not reach the phone: off');
    expect(unsentReason(message({ status: 'QUEUED', tried: false, error: null }))).toBeNull();
    expect(unsentReason(message({ status: 'QUEUED', error: null }))).toMatch(/may already have it/);
    expect(unsentReason(message({ error: null }))).toBe('No reason was recorded.');
  });
});

describe('download rejected rows', () => {
  const outcomes = { NEW: 1, UPDATED: 0, UNCHANGED: 0, HELD: 0, REJECTED: 0, SKIPPED: 0 };
  const upload = (o: Partial<Upload['outcomes']>): Upload => ({
    id: 'u1', source: 'EXCEL', fileName: 'list.xlsx', status: 'CONFIRMED', spinsMode: 'ADD', rowsInFile: 3, blankRows: 0, ignoredColumns: [], outcomes: { ...outcomes, ...o }, warnings: [], sameOutletForAllCount: 0,
    canConfirm: false, spinsBefore: 1, spinsAfter: 2, highestSpins: 1, createdAt: at(0), confirmedAt: at(0),
  });
  const item = (u: Partial<UploadListItem>): UploadListItem => ({ id: 'u1', source: 'EXCEL', fileName: 'list.xlsx', status: 'CONFIRMED', rowsInFile: 3, createdCount: 1, updatedCount: 0, rejectedCount: 0, skippedCount: 0, heldCount: 0, createdAt: at(0), confirmedAt: at(0), ...u });
  const URL_ = `${C}/outlets/uploads/u1/rejected.xlsx`;

  it.each([['rejected', { REJECTED: 2 }], ['left out', { SKIPPED: 1 }]])('on an upload with %s rows; a double click downloads once', async (_n, o) => {
    server[`GET ${C}/outlets/uploads/u1`] = ok(upload(o));
    server[`GET ${C}/outlets/uploads/u1/rows`] = ok(page([]));
    let finish!: (r: unknown) => void;
    files.download.mockReturnValue(new Promise((r) => (finish = r)));
    open(UploadPage);
    const b = await screen.findByRole('button', { name: 'Download rejected rows' });
    fireEvent.click(b);
    fireEvent.click(b);
    expect(files.download.mock.calls).toEqual([[URL_, 'wheel-rejected-rows.xlsx']]);
    expect(screen.getByRole('button', { name: 'Preparing the file…' })).toBeDisabled();
    await act(async () => finish({ ok: true, filename: 'r.xlsx', bytes: 9 }));
    expect(screen.getByText(/Saved r\.xlsx/)).toBeInTheDocument();
  });
  it('not on an upload where everything was saved', async () => {
    server[`GET ${C}/outlets/uploads/u1`] = ok(upload({}));
    server[`GET ${C}/outlets/uploads/u1/rows`] = ok(page([]));
    open(UploadPage);
    await screen.findByText('No rows here');
    expect(screen.queryByRole('button', { name: /rejected rows/ })).toBeNull();
  });
  it('in the uploads list only where rows were rejected, and a failure is said', async () => {
    server[`GET ${C}/outlets/uploads`] = ok({ items: [item({ rejectedCount: 2 }), item({ id: 'u2', fileName: 'fine.xlsx' })] });
    files.download.mockResolvedValue({ ok: false, message: 'The file is gone.' });
    open(UploadsPage);
    const b = await screen.findAllByRole('button', { name: /^Download rejected rows of/ });
    expect(b).toHaveLength(1);
    fireEvent.click(b[0]);
    expect(await screen.findByText(/The file is gone\./)).toBeInTheDocument();
  });
});

describe('message templates', () => {
  it('says the values and their order, and warns without blocking when one is empty', async () => {
    server[`GET ${C}`] = ok(detail({ templates: { otp: 'o', claimSubmitted: 'c', sentBack: 's' } }));
    server[`PATCH ${C}`] = ok(detail({ version: 8, templates: { otp: 'o2', claimSubmitted: 'c', sentBack: 's', dispatched: 'd' } }));
    open(CampaignPage);
    const f = await form('Message templates');
    expect(f.getByText(/4 values.*\{\{4\}\} the reason/)).toBeInTheDocument();
    expect(f.getByText(/5 values.*\{\{4\}\} courier, \{\{5\}\} tracking number/)).toBeInTheDocument();
    expect(screen.queryByText(/Not sent yet/)).toBeNull();
    expect(screen.getByText(/Outlets get no message when their gift is sent/)).toBeInTheDocument();
    expect(screen.queryByText(/when their details are sent back/)).toBeNull();
    type(f, 'Gift sent (WhatsApp)', 'd');
    press(f, 'Save');
    await waitFor(() => expect(screen.queryByText(/Outlets get no message/)).toBeNull());
    expect(sent(`PATCH ${C}`)).toEqual([{ version: 7, templates: { dispatched: 'd' } }]);
  });
});

describe('units of a gift that is no longer offered', () => {
  it('changes the total, never below what winners took, sends nothing else, and leaves the rest closed', async () => {
    const old = gift({ retiredAt: at(-1), stock: 14 });
    server[`GET ${C}`] = ok(detail({}, old));
    server[`PATCH ${C}/prizes/p1`] = ok(detail({}, gift({ retiredAt: at(-1), stock: 11, version: 6 })));
    open(TiersPage);
    const f = await form('Change units of TV');
    expect(f.getByText(/lowest number allowed is 10:/)).toBeInTheDocument();
    expect(screen.queryByText(/Change or stop offering/)).toBeNull();
    type(f, 'Units of TV in all', '9');
    press(f, 'Change units');
    expect(await f.findByText(/whole number, 10 or more/)).toBeInTheDocument();
    type(f, 'Units of TV in all', '11');
    press(f, 'Change units');
    expect(await screen.findByText(/The units of TV are changed/)).toBeInTheDocument();
    expect(sent(`PATCH ${C}/prizes/p1`)).toEqual([{ version: 5, stock: 11 }]);
    expect(screen.getByText(/Left for sending again 1/)).toBeInTheDocument();
  });
  it('is not there for a gift that is still offered', async () => {
    open(TiersPage);
    await screen.findByRole('form', { name: 'Change TV' });
    expect(screen.queryByRole('form', { name: 'Change units of TV' })).toBeNull();
  });
});
