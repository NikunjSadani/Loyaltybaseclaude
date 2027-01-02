/// <reference types="vitest/globals" />
/** Claims and delivery screens against a fake API. Real screens, real fetch layer; navigation, sign-in and the leave-warning are mocked. */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const nav = vi.hoisted(() => ({ params: {} as Record<string, string>, query: '', router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => nav.router, useParams: () => nav.params, useSearchParams: () => new URLSearchParams(nav.query) }));
vi.mock('next/link', () => ({
  default: ({ href, children, className, 'aria-label': label, 'aria-current': current }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} className={className} aria-label={label} aria-current={current}>{children}</a>,
}));
const who = vi.hoisted(() => ({ role: 'GIFSY_ADMIN', unassumed: 'no' }));
vi.mock('@/lib/auth-client', async (orig) => ({ ...(await orig<typeof import('@/lib/auth-client')>()), getStoredUser: () => ({ role: who.role }) }));
vi.mock('@/app/scratch/_components/scratch-client-picker', () => ({ useUnassumedGifsy: () => who.unassumed }));
const guard = vi.hoisted(() => ({ dirty: false, message: '' }));
vi.mock('@/lib/use-unsaved-changes-guard', () => ({ useUnsavedChangesGuard: (d: boolean, message: string) => void Object.assign(guard, { dirty: d, message }) }));

import ClaimsLayout from '../layout';
import CampaignPickPage from '../page';
import QueuePage from '../[campaignId]/page';
import ClaimPage from '../[campaignId]/wins/[winId]/page';
import DeliveryPage from '../[campaignId]/delivery/page';
import UploadPage from '../[campaignId]/delivery/uploads/[uploadId]/page';
import { wheelNavFor } from '../../wheel-nav';
import { PORTAL_ROLES } from '@/lib/auth-client';
import { istDateKey } from '@/lib/ist-date';
import { VIEWS, type Action, type Allowed, type ClaimDetail, type ClaimRow, type DeliveryRow, type DeliveryUpload, type Dispatch, type Queue } from '../_lib/claims-api';
import { afterQuery, nextStep, queueQuery, readQueue, readSince, waitingText } from '../_lib/claims-text';
import type { Message } from '../../setup/_lib/records-api';

/* ── Fixtures ── */
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const today = istDateKey(new Date());
const SINCE = at(-5);
const row = (r: Partial<ClaimRow> = {}): ClaimRow => ({
  winId: 'w1', version: 3, entryId: 'e1', outletCode: 'OUT-1', outletName: 'Asha Stores', mobile: '9000000001', mobileProblem: null, tierName: 'Gold', zoneName: 'North', giftName: 'TV', claimStatus: 'SUBMITTED',
  fulfilmentStatus: 'NOT_SENT', claimantName: 'Asha Rao', wonAt: at(-6), submittedAt: at(-5), checkedAt: null, detailsSource: 'OUTLET', recheckNeeded: false, courier: null, trackingNumber: null, dispatchedAt: null, waitingSince: SINCE, sentBackAt: null, failedParcel: null, lastMessage: null, ...r,
});
const since = (iso = SINCE) => `&since=${encodeURIComponent(iso)}`;
const queue = (items: ClaimRow[], campaign: Partial<Queue['campaign']> = {}, counts: Partial<Queue['counts']> = {}): Queue => ({
  campaign: { id: 'c1', name: 'Diwali wheel', code: 'diwali', state: 'LIVE', endAt: at(5), closedAt: null, stopped: false, taxRecorded: true, ...campaign },
  counts: { ...(Object.fromEntries(VIEWS.map((v) => [v, 0])) as Queue['counts']), TO_CHECK: items.length, ...counts },
  items, page: 1, pageSize: 25, total: items.length,
});
const ACTIONS: Action[] = ['edit', 'check', 'sendBack', 'cancel', 'dispatch', 'resend', 'markDelivered', 'markFailed', 'markReturned', 'markLost', 'undoOutcome', 'editParcel', 'confirmUnchanged'];
const allow = (...on: Action[]) => Object.fromEntries(ACTIONS.map((a): [Action, Allowed] => [a, on.includes(a) ? { ok: true, reasons: [] } : { ok: false, reasons: [`No ${a} now.`] }])) as ClaimDetail['allowed'];
const message = (m: Partial<Message> = {}): Message => ({
  id: 'm1', kind: 'SENT_BACK', status: 'FAILED', waitingFor: null, waitingReason: null, tried: true, error: 'Template paused', phoneMasked: '******0001', outletName: 'Asha Stores', entryId: 'e1', winId: 'w1', createdAt: at(-1), sentAt: null, deliveryStatus: null, sentAgain: false, canResend: true, cannotResendReason: null, ...m,
});
const parcel = (d: Partial<Dispatch> = {}): Dispatch => ({
  id: 'd1', attemptNo: 1, giftName: 'TV', isReplacement: false, courier: 'Blue Dart', trackingNumber: 'BD1', dispatchedAt: at(-3), recipientName: 'Asha Rao', recipientMobile: '9000000001', recipientAddress: '1 Main Road', recipientCity: 'Pune', recipientState: 'MH', recipientPincode: '411001',
  outcome: null, outcomeAt: null, outcomeNote: null, failedParcel: null, ...d,
});
const claim = (c: Partial<ClaimDetail> = {}): ClaimDetail => ({
  ...row(), campaignId: 'c1', endAt: at(5), closedAt: null, panRemovedAt: null, kycPan: null, giftValuePaise: '149950', address: '1 Main Road', city: 'Pune', state: 'MH', pincode: '411001', panNumber: 'ABCDE1234F', panSource: 'OUTLET', chosenAt: at(-6), sentBackAt: null, sentBackReason: null,
  cancelledAt: null, cancelReason: null, checkedByName: null, detailsEnteredByName: null, termsAgreedAt: at(-6), termsText: 'The terms', missing: [], files: [{ fileId: 'f1', kind: 'PAN', label: 'PAN card photo', addedAt: at(-5), isImage: true }],
  allowed: allow('edit', 'check', 'sendBack', 'cancel'), dispatches: [], messages: [], ...c,
});
const checked = (c: Partial<ClaimDetail> = {}) => claim({ version: 4, claimStatus: 'CHECKED', checkedAt: at(0), checkedByName: 'Gita', allowed: allow('edit', 'cancel', 'dispatch'), ...c });
const upload = (u: Partial<DeliveryUpload> = {}, counts: Partial<DeliveryUpload['counts']> = {}): DeliveryUpload => ({
  id: 'u1', type: 'DISPATCH', fileName: 'sent.xlsx', status: 'PREVIEWED', rowsInFile: 3, blankRows: 0, ignoredColumns: [], counts: { READY: 2, NOT_FILLED: 0, REJECTED: 1, SAVED: 0, NOT_SAVED: 0, ...counts }, remaining: 2, readyWithoutMessage: 0, savedWithoutMessage: 0, readyMessagesHeld: 0, messagesHeld: 0, messagesHeldReason: null, warnings: [],
  canConfirm: true, canDiscard: true, createdAt: at(0), confirmedAt: null, rows: [], page: 1, pageSize: 50, total: 0, ...u,
});
const drow = (r: Partial<DeliveryRow> = {}): DeliveryRow => ({ rowNumber: 2, claimId: 'w1', winId: 'w1', outletName: 'Asha Stores', giftName: 'TV', status: 'READY', reasons: [], warnings: [], courier: 'DTDC', trackingNumber: 'T1', on: today, outcome: null, note: null, ...r });

/* ── Fake API ── */
type Reply = { status: number; body: unknown } | 'offline';
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const wrote = (c: ClaimDetail, ...warnings: string[]) => ok({ claim: c, warnings });
const no = (status: number, error: string, details?: unknown): Reply => ({ status, body: { success: false, error, details } });
const refused = (...reasons: string[]) => no(422, reasons.join(' '), { code: 'REFUSED', reasons });
const stale = () => no(409, 'Someone else changed this claim.', { code: 'STALE', version: 9 });
const ask = (extra: object = {}) => no(409, 'Please confirm.', { code: 'NEEDS_CONFIRMATION', confirm: 'confirm', ...extra });

const Q = '/api/spin/claims/campaigns/c1/wins';
/** The same address, asked for the one claim after this one. */
const NEXT = `GET ${Q} after`;
const W = `${Q}/w1`;
const D = '/api/spin/delivery/campaigns/c1';
const U = `${D}/uploads/u1`;
const M = '/api/spin/messages/campaigns/c1';
const waiting = (n: number) => ok({ items: [], page: 1, pageSize: 1, total: 0, counts: { QUEUED: n, waiting: n, notConfirmed: 0 } });
let server: Record<string, Reply | (Reply | Promise<Reply>)[]>;
let calls: { key: string; url: string; body: Record<string, unknown> | FormData | undefined }[];
const sent = (key: string) => calls.filter((c) => c.key === key).map((c) => c.body as Record<string, unknown>);

beforeEach(() => {
  who.role = 'GIFSY_ADMIN';
  who.unassumed = 'no';
  guard.dirty = false;
  nav.params = { campaignId: 'c1', winId: 'w1', uploadId: 'u1' };
  nav.query = '';
  nav.router.push.mockReset();
  calls = [];
  URL.createObjectURL = vi.fn(() => 'blob:file');
  URL.revokeObjectURL = vi.fn();
  server = {
    [`GET ${Q}`]: ok(queue([row(), row({ winId: 'w2', outletName: 'Bina Mart' })])),
    [NEXT]: ok(queue([row({ winId: 'w2', outletName: 'Bina Mart' })])),
    [`GET ${W}`]: ok(claim()),
    [`POST ${W}/file-link`]: ok({ url: '/api/spin/claims/file?token=t', expiresAt: at(0) }),
    'GET /api/spin/claims/file': ok(null),
    'GET /api/spin/history/campaigns/c1': ok({ items: [], page: 1, pageSize: 50, total: 0 }),
    'GET /api/spin/results/campaigns/c1/summary': no(500, 'x'),
    [`GET ${D}/uploads`]: ok({ items: [] }),
    [`GET ${U}`]: ok(upload()),
    [`GET ${M}`]: waiting(0),
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}${url.includes('after=') ? ' after' : ''}`;
    calls.push({ key, url, body: init?.body instanceof FormData ? init.body : init?.body ? JSON.parse(String(init.body)) : undefined });
    const found = server[key] ?? no(404, `No answer set for ${key}`);
    const reply = await (Array.isArray(found) ? (found.length > 1 ? found.shift()! : found[0]) : found);
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    const text = JSON.stringify(reply.body);
    return { ok: reply.status < 400, status: reply.status, statusText: '', headers: new Headers({ 'content-type': 'application/json' }), text: async () => text, json: async () => reply.body, blob: async () => new Blob(['x'], { type: 'image/jpeg' }) };
  });
});
afterEach(() => vi.unstubAllGlobals());

const open = (Page: React.ComponentType) => render(<ClaimsLayout><Page /></ClaimsLayout>);
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const press = async (name: string | RegExp) => fireEvent.click(await button(name));
const form = async (name: string) => within(await screen.findByRole('form', { name }));
type F = ReturnType<typeof within>;
const type = (f: F, label: string | RegExp, value: string) => fireEvent.change(f.getByLabelText(label), { target: { value } });
const submit = (f: F, name: string) => fireEvent.click(f.getByRole('button', { name }));
const dialog = async () => within(await screen.findByRole('dialog'));
const ready = () => screen.findByRole('heading', { level: 1, name: 'Asha Stores' });
/** jsdom loads no pictures, so the test says when it is on screen. */
const seePhoto = async () => fireEvent.load(await screen.findByRole('img', { name: 'PAN card photo' }));

/* ── Who ── */

describe('only a Gifsy admin inside a client', () => {
  it('the menu entry', () => {
    expect(wheelNavFor('GIFSY_ADMIN').map((n) => n.label)).toContain('Claims');
    for (const r of PORTAL_ROLES.wheel.filter((x) => x !== 'GIFSY_ADMIN')) expect(wheelNavFor(r).map((n) => n.label)).not.toContain('Claims');
  });
  it.each(['CLIENT_ADMIN', 'MIS_USER', 'SALES_SO', 'ZONAL_ADMIN', 'GIFSY_STAFF'])('%s sees nothing and nothing is requested', async (role) => {
    who.role = role;
    open(ClaimPage);
    expect(await screen.findByText('Only a Gifsy admin can work on claims')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
  it('without a client nothing is requested', async () => {
    who.unassumed = 'yes';
    open(QueuePage);
    expect(await screen.findByText('Choose a client first')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
});

/* ── Queue ── */

describe('queue', () => {
  it('starts with choosing the campaign', async () => {
    const campaign = { id: 'c1', code: 'diwali', name: 'Diwali wheel', status: 'LIVE', state: 'LIVE', startAt: at(-2), endAt: at(5), closedAt: null, images: { logo: null, background: null }, version: 1, createdAt: at(-9), outlets: 5, spinsTotal: 9, spinsUsed: 4, winners: 2 };
    server['GET /api/spin/setup/campaigns'] = ok({ items: [campaign] });
    open(CampaignPickPage);
    expect((await screen.findByRole('link', { name: /Diwali wheel/ })).getAttribute('href')).toMatch(/^\/wheel\/claims\/c1/);
  });
  it('shows every view with its count, the next step, and carries the list into the claim', async () => {
    nav.query = 'view=TO_CHECK&q=asha';
    server[`GET ${Q}`] = ok(queue([row({ lastMessage: { kind: 'CLAIM_SUBMITTED', status: 'SENT', waitingFor: null, waitingReason: null, tried: true, deliveryStatus: 'FAILED' } }), row({ winId: 'w2', outletName: 'Bina Mart', recheckNeeded: true, lastMessage: { kind: 'DISPATCHED', status: 'SENT', waitingFor: null, waitingReason: null, tried: true, deliveryStatus: 'READ' } })], {}, { TO_SEND: 7 }));
    open(QueuePage);
    expect(await screen.findByRole('link', { name: /To send \(7\)/ })).toHaveAttribute('href', '/wheel/claims/c1?view=TO_SEND&q=asha');
    expect(screen.getByRole('link', { name: 'Asha Stores' })).toHaveAttribute('href', `/wheel/claims/c1/wins/w1?view=TO_CHECK&q=asha${since()}`);
    expect(screen.getByText('Check the details')).toBeInTheDocument();
    expect(screen.getByText(/Check again: the details changed/)).toBeInTheDocument();
    // Only the one that did not arrive.
    expect(screen.getByText(/^Message/)).toHaveTextContent('Message "Claim submitted": Not delivered');
    expect(calls.find((c) => c.key === `GET ${Q}`)!.url).toBe(`${Q}?view=TO_CHECK&q=asha&pageSize=25`);
  });
  it('a message that was never tried is waiting, not a warning; one cut off while sending is', async () => {
    const queued = { kind: 'DISPATCHED', status: 'QUEUED', waitingFor: null, waitingReason: null, deliveryStatus: null };
    // The last one: an API that does not say it. Then it must not promise anything.
    const old = { ...queued, kind: 'SENT_BACK' } as unknown as ClaimRow['lastMessage'];
    server[`GET ${Q}`] = ok(queue([row({ lastMessage: { ...queued, tried: false } }), row({ winId: 'w2', lastMessage: { ...queued, kind: 'CLAIM_SUBMITTED', tried: true } }), row({ winId: 'w3', lastMessage: old }), row({ winId: 'w4', lastMessage: { ...queued, kind: 'TEST', tried: false, waitingFor: 'TEMPLATE', waitingReason: 'No template.' } })]));
    open(QueuePage);
    expect(await screen.findByText('Message "Gift sent": Waiting to be sent. It goes out by itself.')).not.toHaveClass('text-amber-800');
    expect(screen.getByText(/Waiting to be sent\. No template\./)).toHaveClass('text-amber-800');
    expect(screen.getByText('Message "Claim submitted": Not confirmed')).toHaveClass('text-amber-800');
    expect(screen.getByText('Message "Details sent back": Not confirmed')).toHaveClass('text-amber-800');
  });
  it('says that nothing can be sent while the tax decision is missing', async () => {
    server[`GET ${Q}`] = ok(queue([row()], { taxRecorded: false }));
    open(QueuePage);
    expect(await screen.findByText('No gift of this campaign can be sent yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Record it in the campaign/ })).toHaveAttribute('href', '/wheel/setup/c1#tax');
  });
  it.each([['Ended', null], ['Closed', at(-1)]])('a stopped campaign is called %s', async (word, closedAt) => {
    server[`GET ${Q}`] = ok(queue([row()], { state: 'STOPPED', stopped: true, closedAt }));
    open(QueuePage);
    expect(await screen.findByText(word)).toBeInTheDocument();
  });
  it('searches from page 1, and tells when the filters could not be loaded', async () => {
    nav.query = 'view=ALL&page=3';
    open(QueuePage);
    expect(await screen.findByText(/Couldn't load the tier and zone choices/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Outlet name/), { target: { value: ' bina ' } });
    await press('Search');
    expect(nav.router.push).toHaveBeenCalledWith('/wheel/claims/c1?view=ALL&q=bina', { scroll: false });
  });
  it('empty and error', async () => {
    server[`GET ${Q}`] = [no(500, 'x'), ok(queue([]))];
    open(QueuePage);
    const error = await screen.findByText(/Couldn't load the claims/);
    fireEvent.click(within(error.closest('[role="alert"]') as HTMLElement ?? error.parentElement!).getByRole('button'));
    expect(await screen.findByText('Nothing to check')).toBeInTheDocument();
  });
  it('an address made by hand falls back to safe values', () => {
    expect(queueQuery(readQueue(new URLSearchParams('view=NOPE&page=-4')))).toBe('view=TO_CHECK');
  });
  it('asks for the claim after this one with the same filters, never with a page', () => {
    const f = readQueue(new URLSearchParams('view=TO_SEND&q=asha&page=3'));
    expect(afterQuery(f, 'w1', '2027-01-05T10:00:00.000Z')).toBe('view=TO_SEND&q=asha&after=w1&afterSince=2027-01-05T10%3A00%3A00.000Z&pageSize=1');
    expect(afterQuery(f, 'w1')).not.toContain('afterSince');
    expect(readSince(new URLSearchParams('since=nonsense'))).toBeUndefined();
  });
  it('after the stop only Gifsy can enter the details, and the screen says so', async () => {
    nav.query = 'view=WAITING_OUTLET';
    server[`GET ${Q}`] = ok(queue([row({ claimStatus: 'SENT_BACK', sentBackAt: SINCE })], { state: 'STOPPED', stopped: true }, { WAITING_OUTLET: 1 }));
    open(QueuePage);
    expect(await screen.findByText(/Only Gifsy can enter them now/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Gifsy must enter details \(1\)/ })).toBeInTheDocument();
    expect(screen.getByText('Correct the details here: only Gifsy can after the stop')).toBeInTheDocument();
    expect(screen.getByText(/^Sent back on/)).toBeInTheDocument();
    expect(screen.queryByText('Waiting for outlet')).toBeNull();
  });
  it('the next step tells a parcel to look for from a gift to send again', () => {
    const step = (r: Partial<ClaimRow>) => nextStep(row({ claimStatus: 'CHECKED', fulfilmentStatus: 'FAILED', ...r }), false);
    expect(step({})).toBe('Find out where the failed parcel is');
    expect(step({ failedParcel: 'RETURNED' })).toBe('Send the gift again: the parcel came back');
    expect(step({ failedParcel: 'LOST' })).toBe('Send another unit: the parcel is lost');
    expect(step({ claimStatus: 'CHOSEN', mobileProblem: 'Switched off.' })).toBe('Enter the details here: the outlet cannot sign in');
  });
  it('shows the date the list is sorted by', () => {
    const r = row({ waitingSince: '2027-01-05T10:00:00.000Z' });
    expect((['TO_CHECK', 'WAITING_OUTLET', 'TO_SEND', 'ON_THE_WAY', 'FAILED', 'DELIVERED', 'ALL'] as const).map((v) => waitingText(r, v))).toEqual(
      ['Submitted', 'Gift chosen', 'Checked', 'Sent', 'Failed', 'Won', 'Won'].map((w) => `${w} on 05 Jan 2027`),
    );
    expect(waitingText({ ...r, claimStatus: 'SENT_BACK', sentBackAt: '2027-01-09T10:00:00.000Z' }, 'ALL')).toBe('Won on 05 Jan 2027, sent back on 09 Jan 2027');
  });
});

/* ── Checking ── */

describe('checking', () => {
  it('name, PAN number and photo are there without a click, and the photo is asked for once', async () => {
    render(<React.StrictMode><ClaimsLayout><ClaimPage /></ClaimsLayout></React.StrictMode>);
    expect(await screen.findByRole('img', { name: 'PAN card photo' })).toHaveAttribute('src', 'blob:file');
    expect(screen.getByText('Asha Rao')).toBeInTheDocument();
    expect(screen.getByText('ABCDE1234F')).toBeInTheDocument();
    expect(sent(`POST ${W}/file-link`)).toEqual([{ fileId: 'f1' }]);
  });
  it('a checked claim opens no photo by itself', async () => {
    server[`GET ${W}`] = ok(checked());
    open(ClaimPage);
    await ready();
    expect(await button('Show: PAN card photo')).toBeEnabled();
    expect(sent(`POST ${W}/file-link`)).toEqual([]);
  });
  it('deleted PAN details are called deleted, not "not given"', async () => {
    server[`GET ${W}`] = ok(checked({ panNumber: null, files: [], panRemovedAt: '2027-10-01T06:00:00Z', allowed: allow() }));
    open(ClaimPage);
    await ready();
    expect(screen.getAllByText('PAN details were deleted on 01 Oct 2027')).toHaveLength(2);
    expect(screen.queryByText('Not given')).not.toBeInTheDocument();
  });
  it.each([
    ['closed', { closedAt: at(-1), endAt: at(3) }, /^Campaign closed on/],
    ['ended', { closedAt: null, endAt: at(-1) }, /^Campaign ended on/],
  ])('says that the campaign %s', async (_, times, text) => {
    server[`GET ${W}`] = ok(claim(times));
    open(ClaimPage);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
  it('a refused photo says why and can be tried again', async () => {
    server[`POST ${W}/file-link`] = [no(404, 'This file is no longer on the claim. Reload the page.'), ok({ url: '/api/spin/claims/file?token=t', expiresAt: at(0) })];
    open(ClaimPage);
    expect(await screen.findByText(/no longer on the claim/)).toBeInTheDocument();
    await press('Show: PAN card photo');
    expect(await screen.findByRole('img', { name: 'PAN card photo' })).toBeInTheDocument();
  });
  it('check: a double click sends once, shows warnings and offers the next claim', async () => {
    server[`POST ${W}/check`] = wrote(checked(), 'Look at the address.');
    open(ClaimPage);
    await seePhoto();
    const b = await button('Details are correct');
    fireEvent.click(b);
    fireEvent.click(b);
    const done = within(await screen.findByTestId('claim-done'));
    expect(done.getByText('The details are marked as checked.')).toBeInTheDocument();
    expect(done.getByText('Look at the address.')).toBeInTheDocument();
    expect(await done.findByRole('link', { name: /Next claim: Bina Mart/ })).toHaveAttribute('href', `/wheel/claims/c1/wins/w2?view=TO_CHECK${since()}`);
    expect(sent(`POST ${W}/check`)).toEqual([{ version: 3 }]);
    await waitFor(() => expect(screen.getByTestId('claim-done')).toHaveFocus());
  });
  it('a photo that was not seen is asked about; nothing is sent before the yes', async () => {
    server[`POST ${W}/check`] = wrote(checked());
    open(ClaimPage);
    await press('Details are correct');
    let d = await dialog();
    expect(d.getByText('You have not seen the PAN photo')).toBeInTheDocument();
    submit(d, 'Cancel');
    expect(sent(`POST ${W}/check`)).toEqual([]);
    await press('Details are correct');
    d = await dialog();
    submit(d, 'Yes, they are correct');
    expect(await screen.findByText('The details are marked as checked.')).toBeInTheDocument();
  });
  it('unsaved typing blocks the check with a reason, and is never dropped without asking', async () => {
    open(ClaimPage);
    await seePhoto();
    await press('Edit the details');
    const f = await form('Edit the details');
    type(f, 'Name', 'Asha R');
    expect(await button('Details are correct')).toBeDisabled();
    expect(screen.getByText(/Save or discard what you typed in "Edit the details" first/)).toBeInTheDocument();
    for (const other of ['Send back to the outlet', 'Edit the details', 'Close: Edit the details']) {
      await press(other);
      submit(await dialog(), 'Cancel');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(f.getByLabelText('Name')).toHaveValue('Asha R');
    }
    await press('Send back to the outlet');
    submit(await dialog(), 'Yes, discard it');
    expect(await form('Send back to the outlet')).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Edit the details' })).toBeNull();
    expect(await button('Details are correct')).toBeEnabled();
    // Nothing typed: closing asks nothing.
    await press('Close: Send back to the outlet');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send back to the outlet' })).toHaveFocus());
  });
  it('while it saves there is no next claim and leaving asks; a failure is said here', async () => {
    let answer!: (r: Reply) => void;
    server[`POST ${W}/check`] = [new Promise<Reply>((r) => (answer = r))];
    open(ClaimPage);
    await seePhoto();
    expect(await screen.findByRole('link', { name: /Next claim/ })).toBeInTheDocument();
    await press('Details are correct');
    expect(await screen.findByText(/The next claim is offered when this is finished/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Next claim/ })).toBeNull();
    expect(guard.dirty).toBe(true);
    expect(guard.message).toMatch(/still being saved.*the saving goes on/);
    expect(guard.message).not.toMatch(/lose/);
    await act(async () => answer(refused('The PAN photo is missing.')));
    expect(await screen.findByText('The PAN photo is missing.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Next claim/ })).toBeInTheDocument();
    expect(guard.dirty).toBe(false);
  });
  it('keeps the place of the claim, says when the list ends, and starts at the heading', async () => {
    const kept = '2027-01-05T10:00:00.000Z';
    nav.query = `view=TO_CHECK&page=2${since(kept)}`;
    server[NEXT] = ok({ ...queue([]), total: 3 });
    open(ClaimPage);
    const heading = await ready();
    await waitFor(() => expect(heading).toHaveFocus());
    expect(await screen.findByText(/^End of the list: no claim comes after this one in "To check"\. It has 3 claims now/)).toBeInTheDocument();
    expect(calls.find((c) => c.key === NEXT)!.url).toBe(`${Q}?view=TO_CHECK&after=w1&afterSince=${encodeURIComponent(kept)}&pageSize=1`);
  });
  it('without a kept place, the date from before the step is sent after it', async () => {
    server[`POST ${W}/check`] = wrote(checked({ waitingSince: at(0) }));
    open(ClaimPage);
    await seePhoto();
    await press('Details are correct');
    await screen.findByTestId('claim-done');
    await waitFor(() => expect(calls.filter((c) => c.key === NEXT)).toHaveLength(2));
    const [a, b] = calls.filter((c) => c.key === NEXT).map((c) => new URL(c.url, 'http://x').searchParams.get('afterSince'));
    expect([a, b]).toEqual([null, SINCE]);
  });
  it('an outlet that cannot sign in: sending back says that Gifsy must enter the details', async () => {
    server[`GET ${W}`] = ok(claim({ mobile: '', mobileProblem: 'This mobile was removed.' }));
    open(ClaimPage);
    await press('Send back to the outlet');
    expect(await screen.findByText(/The outlet cannot sign in, so it cannot correct anything and gets no message/)).toBeInTheDocument();
    expect(screen.queryByText(/It gets a message with your reason/)).toBeNull();
  });
  it('a claim that was sent back can be confirmed as it is', async () => {
    server[`GET ${W}`] = ok(claim({ claimStatus: 'SENT_BACK', sentBackAt: at(-1), sentBackReason: 'Photo unclear', allowed: allow('edit', 'confirmUnchanged') }));
    server[`PATCH ${W}`] = wrote(claim({ version: 4 }));
    open(ClaimPage);
    expect(await screen.findByText(/^Sent back on .* Reason: Photo unclear/)).toBeInTheDocument();
    await press('Details are right as they are');
    const f = await form('Details are right as they are');
    type(f, /Why is nothing to be corrected/, 'Photo is fine');
    submit(f, 'Confirm the details');
    expect(await screen.findByText(/The claim can be checked now/)).toBeInTheDocument();
    expect(Object.fromEntries((sent(`PATCH ${W}`)[0] as unknown as FormData).entries())).toEqual({ version: '3', reason: 'Photo is fine', confirmUnchanged: 'true' });
  });
  it('lines about opened files are folded away in the history', async () => {
    const line = (id: string, action: string, actionText: string) => ({ id, at: at(-1), action, actionText, group: 'CLAIM', subject: null, entryId: null, winId: 'w1', byName: 'Gita', byRole: null, reason: null, changes: [], fileIds: [] });
    server['GET /api/spin/history/campaigns/c1'] = ok({ items: [line('h1', 'PAN_PHOTO_VIEW', 'PAN card photo opened'), line('h2', 'CLAIM_EDIT', 'Claim details changed')], page: 1, pageSize: 50, total: 2 });
    open(ClaimPage);
    expect(await screen.findByText('Claim details changed')).toBeInTheDocument();
    expect(screen.queryByText('PAN card photo opened')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show file views (1)' }));
    expect(screen.getByText('PAN card photo opened')).toBeInTheDocument();
  });
  it('a button that is off gives its reason', async () => {
    server[`GET ${W}`] = ok(claim({ allowed: allow('edit') }));
    open(ClaimPage);
    expect(await button('Details are correct')).toBeDisabled();
    expect(screen.getByText('No check now.')).toBeInTheDocument();
  });
  it('send back: STALE keeps the typed text; after a reload it is saved with the new version', async () => {
    server[`POST ${W}/send-back`] = [stale(), wrote(claim({ version: 10, claimStatus: 'SENT_BACK', sentBackReason: 'Photo unclear', messages: [message({ status: 'NOT_CONFIGURED', error: null })], allowed: allow('edit') }))];
    server[`GET ${W}`] = [ok(claim()), ok(claim({ version: 9 }))];
    open(ClaimPage);
    await press('Send back to the outlet');
    const f = await form('Send back to the outlet');
    type(f, /What must the outlet correct/, 'Photo unclear');
    expect(guard.dirty).toBe(true);
    submit(f, 'Send back');
    fireEvent.click(await f.findByRole('button', { name: 'Load the latest version' }));
    await waitFor(() => expect(f.getByRole('button', { name: 'Send back' })).toBeEnabled());
    expect(f.getByLabelText(/What must the outlet correct/)).toHaveValue('Photo unclear');
    submit(f, 'Send back');
    const done = within(await screen.findByTestId('claim-done'));
    expect(done.getByText(/is not known to have reached the outlet/)).toBeInTheDocument();
    expect(sent(`POST ${W}/send-back`).map((b) => b.version)).toEqual([3, 9]);
    await waitFor(() => expect(guard.dirty).toBe(false));
  });
  it('cancel asks first, then sends the yes', async () => {
    server[`POST ${W}/cancel`] = [ask(), wrote(claim({ claimStatus: 'CANCELLED', cancelledAt: at(0), cancelReason: 'Fake outlet', allowed: allow() }))];
    open(ClaimPage);
    await press('Cancel this claim');
    const f = await form('Cancel this claim');
    type(f, /Why is it cancelled/, 'Fake outlet');
    submit(f, 'Cancel this claim');
    submit(await dialog(), 'Yes, cancel the claim');
    expect(await screen.findByText('The claim is cancelled. Its gift is free again.')).toBeInTheDocument();
    expect(sent(`POST ${W}/cancel`)).toEqual([{ version: 3, reason: 'Fake outlet' }, { version: 3, reason: 'Fake outlet', confirm: true }]);
  });
});

/* ── Editing ── */

describe('editing', () => {
  it('needs a reason, checks the PAN, and sends only what changed', async () => {
    server[`GET ${W}`] = ok(checked());
    server[`PATCH ${W}`] = wrote(claim({ version: 5, panNumber: 'PQRST6789K' }), 'The details must be checked again.');
    open(ClaimPage);
    await press('Edit the details');
    const f = await form('Edit the details');
    type(f, 'PAN number', 'nonsense');
    submit(f, 'Save the details');
    expect(f.getByText('The PAN number must look like ABCDE1234F.')).toBeInTheDocument();
    expect(f.getByText(/Give a reason/)).toBeInTheDocument();
    type(f, 'PAN number', 'pqrst 6789k');
    type(f, /Reason for the change/, 'Typing mistake');
    submit(f, 'Save the details');
    const done = within(await screen.findByTestId('claim-done'));
    expect(done.getByText('The details must be checked again.')).toBeInTheDocument();
    expect(await done.findByRole('link', { name: /Next claim/ })).toBeInTheDocument();
    const body = sent(`PATCH ${W}`)[0] as unknown as FormData;
    expect(Object.fromEntries(body.entries())).toEqual({ version: '4', panNumber: 'PQRST6789K', reason: 'Typing mistake' });
  });
  it('a new photo and a labelled image are sent as files; a refusal keeps them', async () => {
    server[`PATCH ${W}`] = refused('The photo could not be read.');
    open(ClaimPage);
    await press('Edit the details');
    const f = await form('Edit the details');
    const photo = new File(['a'], 'pan.jpg', { type: 'image/jpeg' });
    fireEvent.change(f.getByLabelText('New PAN card photo'), { target: { files: [photo] } });
    fireEvent.change(f.getByLabelText('Add another image'), { target: { files: [new File(['b'], 'proof.png', { type: 'image/png' })] } });
    type(f, /Reason for the change/, 'Clearer photo');
    submit(f, 'Save the details');
    expect(f.getByText('Say what the image shows.')).toBeInTheDocument();
    type(f, 'What it shows', 'Address proof');
    submit(f, 'Save the details');
    expect(await f.findByText('The photo could not be read.')).toBeInTheDocument();
    const body = sent(`PATCH ${W}`)[0] as unknown as FormData;
    expect((body.get('panPhoto') as File).name).toBe('pan.jpg');
    expect(body.get('otherImageLabel')).toBe('Address proof');
    expect(guard.dirty).toBe(true);
  });
});

it('two images with the same label are told apart by their date', async () => {
  const image = (fileId: string, addedAt: string) => ({ fileId, kind: 'OTHER' as const, label: 'Address proof', addedAt, isImage: true });
  server[`GET ${W}`] = ok(claim({ files: [image('o1', '2027-01-05T10:00:00.000Z'), image('o2', '2027-01-09T10:00:00.000Z')] }));
  open(ClaimPage);
  await press('Edit the details');
  const f = await form('Edit the details');
  expect(f.getByRole('option', { name: /^Address proof, added 05 Jan 2027/ })).toHaveValue('o1');
  expect(f.getByRole('option', { name: /^Address proof, added 09 Jan 2027/ })).toHaveValue('o2');
});

it('a proof shows the day of the outcome, without a time', async () => {
  server[`GET ${W}`] = ok(claim({ files: [{ fileId: 'p1', kind: 'PROOF' as const, label: 'Proof for parcel 1', addedAt: '2026-12-31T18:30:00.000Z', isImage: true }] }));
  open(ClaimPage);
  expect(await screen.findByText('Proof of the outcome, 01 Jan 2027')).toBeInTheDocument();
});

describe('the PAN approved in Loyaltybase', () => {
  it('is copied instead of a typed number or photo', async () => {
    server[`GET ${W}`] = ok(claim({ kycPan: { available: true } }));
    server[`PATCH ${W}`] = wrote(claim({ version: 4, panSource: 'KYC' }));
    open(ClaimPage);
    await press('Edit the details');
    const f = await form('Edit the details');
    type(f, 'PAN number', 'PQRST6789K');
    fireEvent.change(f.getByLabelText('New PAN card photo'), { target: { files: [new File(['a'], 'pan.jpg', { type: 'image/jpeg' })] } });
    fireEvent.click(f.getByRole('checkbox', { name: 'Replace the PAN number and photo of this claim with the PAN approved in Loyaltybase' }));
    expect(f.getByText(/take the place of the present ones/)).toBeInTheDocument();
    expect(f.getByText(/never changes the outlet's KYC record/)).toBeInTheDocument();
    expect(f.getByLabelText('PAN number')).toBeDisabled();
    expect(f.getByLabelText('PAN number')).toHaveValue('ABCDE1234F');
    expect(f.getByLabelText('New PAN card photo')).toBeDisabled();
    type(f, /Reason for the change/, 'Photo unclear');
    submit(f, 'Save the details');
    expect(await screen.findByText('The details are saved.')).toBeInTheDocument();
    expect(Object.fromEntries((sent(`PATCH ${W}`)[0] as unknown as FormData).entries())).toEqual({ version: '3', reason: 'Photo unclear', useKycPan: 'true' });
  });
  it('without details: nothing is said to be replaced, and "who gave the details" is not left blank', async () => {
    server[`GET ${W}`] = ok(claim({ claimStatus: 'CHOSEN', submittedAt: null, detailsSource: null, panNumber: null, panSource: null, files: [], kycPan: { available: true } }));
    open(ClaimPage);
    expect((await screen.findByText('Who gave the details')).nextElementSibling).toHaveTextContent('Not given');
    await press('Edit the details');
    expect((await form('Edit the details')).getByRole('checkbox', { name: 'Use the PAN already approved in Loyaltybase' })).toBeInTheDocument();
    expect(screen.queryByText(/take the place/)).toBeNull();
  });
  it('is not offered when there is none', async () => {
    open(ClaimPage);
    await press('Edit the details');
    expect((await form('Edit the details')).queryByRole('checkbox')).not.toBeInTheDocument();
  });
});

/* ── Delivery ── */

describe('delivery', () => {
  it('a lost answer, a reload and a second try use the same request key', async () => {
    server[`GET ${W}`] = ok(checked());
    server[`POST ${D}/wins/w1/dispatch`] = ['offline', wrote(checked({ version: 5, fulfilmentStatus: 'DISPATCHED', dispatches: [parcel()], allowed: allow('markDelivered', 'markFailed') }), 'Saved, but the outlet gets no message. No mobile.')];
    open(ClaimPage);
    await press('Record that the gift was sent');
    const f = await form('Record that the gift was sent');
    type(f, 'Courier', 'Blue Dart');
    submit(f, 'Save as sent');
    expect(await f.findByText('It may or may not have been saved')).toBeInTheDocument();
    expect(f.getByRole('button', { name: 'Save as sent' })).toBeDisabled();
    submit(f, 'Load the latest version');
    await waitFor(() => expect(f.getByRole('button', { name: 'Save as sent' })).toBeEnabled());
    submit(f, 'Save as sent');
    expect(await screen.findByText(/the outlet gets no message/)).toBeInTheDocument();
    const [a, b] = sent(`POST ${D}/wins/w1/dispatch`);
    expect(a).toEqual({ version: 4, requestKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,64}$/), courier: 'Blue Dart', dispatchedOn: today });
    expect(b.requestKey).toBe(a.requestKey);
  });
  it.each([
    ['', 'Switched off.', /The outlet gets NO message: Switched off\./],
    ['9000000001', null, /told at once.*if that message is set up/],
  ])('before a parcel is saved: it cannot be removed, and what the outlet is told (%s)', async (mobile, mobileProblem, text) => {
    server[`GET ${W}`] = ok(checked({ mobile, mobileProblem }));
    open(ClaimPage);
    await press('Record that the gift was sent');
    expect(await screen.findByText(/A parcel cannot be removed after you save it/)).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
  });
  it('the claim says that nothing can be sent without the tax decision', async () => {
    server[NEXT] = ok(queue([row()], { taxRecorded: false }));
    server[`GET ${W}`] = ok(checked({ allowed: allow('edit') }));
    open(ClaimPage);
    expect(await screen.findByText('No gift of this campaign can be sent yet.')).toBeInTheDocument();
    expect(await button('Record that the gift was sent')).toBeDisabled();
  });
  it('a failed delivery needs a note and a date that is not before the sending', async () => {
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'DISPATCHED', dispatches: [parcel()], allowed: allow('markDelivered', 'markFailed') }));
    server[`POST ${D}/wins/w1/outcome`] = wrote(checked({ fulfilmentStatus: 'FAILED', dispatches: [parcel({ outcome: 'FAILED', outcomeAt: at(0) })], allowed: allow('markReturned', 'markLost', 'undoOutcome') }));
    open(ClaimPage);
    await press('Record the outcome');
    const f = await form('Record the outcome');
    fireEvent.click(f.getByLabelText('The delivery failed'));
    type(f, 'Outcome date', istDateKey(new Date(Date.now() - 9 * DAY)));
    submit(f, 'Save the outcome');
    expect(f.getByText('Say why the delivery failed.')).toBeInTheDocument();
    expect(f.getByText(/cannot be before the day it was sent/)).toBeInTheDocument();
    type(f, 'Outcome date', today);
    type(f, 'Why did it fail?', 'Shop closed');
    fireEvent.change(f.getByLabelText('Proof (optional)'), { target: { files: [new File(['a'], 'a.pdf', { type: 'application/pdf' })] } });
    submit(f, 'Save the outcome');
    expect(await screen.findByText('The delivery is recorded as failed.')).toBeInTheDocument();
    const body = sent(`POST ${D}/wins/w1/outcome`)[0] as unknown as FormData;
    expect([body.get('outcome'), body.get('outcomeOn'), body.get('note'), body.getAll('proof').length]).toEqual(['FAILED', today, 'Shop closed', 1]);
    expect(await button('Parcel came back or is lost')).toBeEnabled();
    expect(await button('Undo the outcome')).toBeEnabled();
  });
  it('corrects only the tracking number of the latest parcel', async () => {
    const dispatches = [parcel({ outcome: 'FAILED', outcomeAt: at(-2), failedParcel: 'RETURNED' }), parcel({ id: 'd2', attemptNo: 2, trackingNumber: 'BD2' })];
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'DISPATCHED', dispatches, allowed: allow('editParcel') }));
    server[`PATCH ${D}/wins/w1/dispatches/d2`] = wrote(checked({ version: 5, fulfilmentStatus: 'DISPATCHED', dispatches }));
    open(ClaimPage);
    await press('Correct the courier or tracking number');
    const f = await form('Correct the courier or tracking number');
    type(f, 'Tracking number', 'BD22');
    type(f, 'Reason for the correction', 'Wrong digit');
    submit(f, 'Save the correction');
    expect(await screen.findByText('The parcel is corrected.')).toBeInTheDocument();
    expect(sent(`PATCH ${D}/wins/w1/dispatches/d2`)).toEqual([{ version: 4, reason: 'Wrong digit', trackingNumber: 'BD22' }]);
  });
  it('"Correct tracking" follows the server', async () => {
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'DELIVERED', dispatches: [parcel({ outcome: 'DELIVERED', outcomeAt: at(-1) })], allowed: allow('undoOutcome') }));
    open(ClaimPage);
    expect(await button('Correct the courier or tracking number')).toBeDisabled();
    expect(screen.getByText('No editParcel now.')).toBeInTheDocument();
  });
  it.each([['It is lost.', 'Yes, it is lost', 'LOST'], ['It came back', 'Yes, it came back', 'RETURNED']])('"%s" is asked twice: nothing is sent before the yes', async (choice, yes, failedParcel) => {
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'FAILED', dispatches: [parcel({ outcome: 'FAILED', outcomeAt: at(-1) })], allowed: allow('markReturned', 'markLost', 'undoOutcome') }));
    server[`POST ${D}/wins/w1/parcel`] = wrote(checked({ version: 5, fulfilmentStatus: 'FAILED', dispatches: [parcel({ outcome: 'FAILED', outcomeAt: at(-1), failedParcel: failedParcel as 'LOST' })], allowed: allow('resend') }));
    open(ClaimPage);
    await press('Parcel came back or is lost');
    const f = await form('Parcel came back or is lost');
    fireEvent.click(f.getByLabelText(new RegExp(choice)));
    submit(f, 'Save');
    submit(await dialog(), 'Cancel');
    expect(sent(`POST ${D}/wins/w1/parcel`)).toEqual([]);
    submit(f, 'Save');
    const d = await dialog();
    expect(d.getByText(/This cannot be undone/)).toBeInTheDocument();
    submit(d, yes);
    expect(await screen.findByText('It is recorded where the parcel is.')).toBeInTheDocument();
    expect(sent(`POST ${D}/wins/w1/parcel`)).toEqual([{ version: 4, failedParcel }]);
  });
  it('sending again cannot be dated before the last parcel failed', async () => {
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'FAILED', dispatches: [parcel({ outcome: 'FAILED', outcomeAt: at(-1), failedParcel: 'LOST' })], allowed: allow('resend') }));
    open(ClaimPage);
    await press('Record that the gift was sent again');
    const f = await form('Record that the gift was sent again');
    expect(screen.getByText(/uses another unit of the gift/)).toBeInTheDocument();
    type(f, 'Courier', 'DTDC');
    type(f, 'Sent on', istDateKey(new Date(Date.now() - 3 * DAY)));
    submit(f, 'Save as sent');
    expect(f.getByText(/before the day the last parcel failed/)).toBeInTheDocument();
  });
});

/* ── Messages ── */

describe('messages', () => {
  it('an unsent message shows why and can be sent again; the claim is read again', async () => {
    server[`GET ${W}`] = [ok(claim({ messages: [message()] })), ok(claim({ messages: [message({ sentAgain: true, canResend: false }), message({ id: 'm2', status: 'SENT', error: null, canResend: false })] }))];
    server['POST /api/spin/messages/campaigns/c1/m1/resend'] = [ask(), ok(message({ id: 'm2', status: 'SENT', error: null }))];
    open(ClaimPage);
    expect(await screen.findByText(/Template paused/)).toBeInTheDocument();
    await press(/^Send again/);
    submit(await dialog(), 'Yes, send again');
    fireEvent.click(await (await dialog()).findByRole('button', { name: 'Send it anyway' }));
    expect(await screen.findByText(/was sent again\./)).toBeInTheDocument();
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Messages' })).getAllByRole('listitem')).toHaveLength(2));
  });
  it('a message that waits is told once after a step, also when the API warns about it too', async () => {
    const m = message({ id: 'm9', status: 'QUEUED', tried: false, error: null, waitingFor: 'TEMPLATE', waitingReason: 'The template is missing.' });
    server[`POST ${W}/check`] = wrote(claim({ version: 4, claimStatus: 'CHECKED', messages: [m], warnings: ['Saved, but the message to the outlet waits. The template is missing, so 1 waiting message cannot be sent.'] }));
    open(ClaimPage);
    await seePhoto();
    await press('Details are correct');
    const done = within(await screen.findByTestId('claim-done'));
    expect(done.getAllByText(/The template is missing/)).toHaveLength(1);
  });
  it('is told once also when the send-back answer words its warning differently', async () => {
    const why = 'WhatsApp is not set up on this server. It is kept for 3 days.';
    const m = message({ id: 'm9', status: 'QUEUED', tried: false, error: null, waitingFor: 'TEMPLATE', waitingReason: why });
    server[`POST ${W}/check`] = wrote(claim({ version: 4, claimStatus: 'CHECKED', messages: [m], warnings: [`The outlet has not got the message yet. ${why}`] }));
    open(ClaimPage);
    await seePhoto();
    await press('Details are correct');
    expect(within(await screen.findByTestId('claim-done')).getAllByText(/WhatsApp is not set up/)).toHaveLength(1);
  });
  it('the warning about an unsent message goes once that message is sent again', async () => {
    const back = claim({ version: 4, claimStatus: 'SENT_BACK', messages: [message()], allowed: allow('edit') });
    server[`POST ${W}/send-back`] = wrote(back);
    server['POST /api/spin/messages/campaigns/c1/m1/resend'] = ok(message({ id: 'm2', status: 'SENT', error: null }));
    open(ClaimPage);
    await press('Send back to the outlet');
    const f = await form('Send back to the outlet');
    type(f, /What must the outlet correct/, 'Photo unclear');
    submit(f, 'Send back');
    expect(await screen.findByText(/is not known to have reached the outlet/)).toBeInTheDocument();
    await press(/^Send again/);
    submit(await dialog(), 'Yes, send again');
    expect(await screen.findByText(/was sent again\./)).toBeInTheDocument();
    expect(screen.queryByText(/is not known to have reached the outlet/)).toBeNull();
    expect(screen.getByText('The details are sent back to the outlet.')).toBeInTheDocument();
  });
  it('says when the list could not be read again', async () => {
    server[`GET ${W}`] = [ok(claim({ messages: [message()] })), no(500, 'x')];
    server['POST /api/spin/messages/campaigns/c1/m1/resend'] = ok(message({ id: 'm2', status: 'SENT', error: null }));
    open(ClaimPage);
    await press(/^Send again/);
    submit(await dialog(), 'Yes, send again');
    expect(await screen.findByText(/does not show the newest message/)).toBeInTheDocument();
  });
});

/* ── Many at once ── */

describe('many at once', () => {
  it('with nothing to send it says so instead of saving an empty file, and explains the other count', async () => {
    server[`GET ${D}/to-send.xlsx`] = refused('No gift is waiting to be sent, so there is no file.');
    open(DeliveryPage);
    await press('Download the gifts to send');
    expect(await screen.findByText('No gift is waiting to be sent, so there is no file.')).toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByText(/The file can hold more: it also has parcels whose details must be checked again/)).toBeInTheDocument();
  });
  it('the chosen rows stay on screen and stay chosen while the upload is read again', async () => {
    const rows = [drow({ status: 'REJECTED', reasons: ['Wrong outlet.'], outletName: 'Bina Mart' })];
    let answer!: (r: Reply) => void;
    server[`GET ${U}`] = [ok(upload()), ok(upload({ rows, total: 1 })), new Promise<Reply>((r) => (answer = r))];
    server[`POST ${U}/confirm`] = ok(upload({ status: 'CONFIRMED', remaining: 0, canConfirm: false, canDiscard: false }, { READY: 0, SAVED: 1, NOT_SAVED: 1 }));
    open(UploadPage);
    await screen.findByText('Wrong outlet.');
    expect(screen.getByText(/It cannot be removed afterwards\. 2 outlets will get a message/)).toBeInTheDocument();
    expect(screen.queryByText(/will get NO message/)).toBeNull();
    await press('Save 2 rows');
    expect(await screen.findByText('1 row could NOT be saved.')).toBeInTheDocument();
    expect(screen.getByText('Wrong outlet.')).toBeInTheDocument();
    expect(await button('Rejected (1)')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('link', { name: 'Show only these rows' })).toHaveAttribute('href', '/wheel/claims/c1/delivery/uploads/u1?show=NOT_SAVED');
    await act(async () => answer(ok(upload({ rows, total: 1 }))));
    expect(calls.filter((c) => c.url.includes('status=')).every((c) => c.url.includes('status=REJECTED'))).toBe(true);
  });
  it('before saving it says how many outlets get no message, and that does not stop the saving', async () => {
    server[`GET ${U}`] = ok(upload({ readyWithoutMessage: 1 }));
    open(UploadPage);
    expect(await screen.findByText('1 outlet will get NO message.')).toBeInTheDocument();
    expect(screen.getByText(/1 outlet will get a message with the courier/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show the rows to save' })).toHaveAttribute('href', '/wheel/claims/c1/delivery/uploads/u1?show=READY');
    expect(await button('Save 2 rows')).toBeEnabled();
  });
  it('promises no message when nobody gets one, or for outcomes', async () => {
    server[`GET ${U}`] = ok(upload({ readyWithoutMessage: 2 }));
    const { unmount } = open(UploadPage);
    expect(await screen.findByText('2 outlets will get NO message.')).toBeInTheDocument();
    expect(screen.queryByText(/will get a message/)).toBeNull();
    unmount();
    server[`GET ${U}`] = ok(upload({ type: 'OUTCOME' }));
    open(UploadPage);
    await button('Save 2 rows');
    expect(screen.queryByText(/will get/)).toBeNull();
  });
  it('an on-the-way file with nothing in it is a plain message; a real failure can be tried again', async () => {
    server[`GET ${D}/on-the-way.xlsx`] = [refused('No parcel is on its way, so there is no file.'), no(500, 'Broken.')];
    open(DeliveryPage);
    await press('Download the parcels on the way');
    expect(await screen.findByText('No parcel is on its way, so there is no file.')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't download/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await press('Download the parcels on the way');
    expect(await screen.findByText("Couldn't download the file: Broken.")).toBeInTheDocument();
    expect(screen.queryByText(/No parcel is on its way/)).toBeNull();
    expect(await button('Retry')).toBeInTheDocument();
  });
  it.each(['ADDRESS_NOT_COMPARED', 'A_CODE_OF_TOMORROW'])('a warning this screen does not know (%s) is shown and accepted', async (code) => {
    server[`GET ${U}`] = ok(upload({ warnings: [{ code, message: 'Look at this first.', count: 2 }] as DeliveryUpload['warnings'] }));
    server[`POST ${U}/confirm`] = ok(upload({ status: 'CONFIRMED', confirmedAt: at(0), remaining: 0, canConfirm: false, canDiscard: false }, { READY: 0, SAVED: 2 }));
    open(UploadPage);
    const save = await button('Save 2 rows');
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Look at this first. (2 rows)' }));
    fireEvent.click(save);
    expect(await screen.findByText(/^Saved on .*2 gifts as sent/)).toBeInTheDocument();
    expect(sent(`POST ${U}/confirm`)).toEqual([{ acceptWarnings: [code] }]);
  });
  it('uploads the file with its type and opens the preview', async () => {
    server[`POST ${D}/uploads`] = [refused('The file has no "Courier" column.'), ok(upload())];
    open(DeliveryPage);
    const f = await form('Upload: Gifts sent');
    submit(f, 'Check the file');
    expect(f.getByText('Choose the Excel file.')).toBeInTheDocument();
    fireEvent.change(f.getByLabelText('The filled Excel file'), { target: { files: [new File(['x'], 'sent.xlsx')] } });
    submit(f, 'Check the file');
    expect(await f.findByText('The file has no "Courier" column.')).toBeInTheDocument();
    submit(f, 'Check the file');
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/wheel/claims/c1/delivery/uploads/u1'));
    expect((sent(`POST ${D}/uploads`)[1] as unknown as FormData).get('type')).toBe('DISPATCH');
  });
  it('shows rejected rows first with their reasons, and saves only after the warnings are accepted', async () => {
    const warnings = [{ code: 'ADDRESS_CHANGED', message: 'The address changed.', count: 1 }];
    server[`GET ${U}`] = ok(upload({ warnings, rows: [drow({ status: 'REJECTED', reasons: ['No claim has this Claim ID.'], winId: null, outletName: null, claimId: 'zz' })], total: 1 }));
    server[`POST ${U}/confirm`] = ok(upload({ status: 'CONFIRMED', confirmedAt: at(0), remaining: 0, savedWithoutMessage: 1, canConfirm: false, canDiscard: false }, { READY: 0, SAVED: 1, NOT_SAVED: 1 }));
    open(UploadPage);
    expect(await screen.findByText('No claim has this Claim ID.')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('status=REJECTED'))).toBe(true);
    const save = await button('Save 2 rows');
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(save);
    expect(await screen.findByText(/1 row could NOT be saved/)).toBeInTheDocument();
    expect(screen.getByText('1 gift saved, but the outlet gets NO message.')).toBeInTheDocument();
    expect(sent(`POST ${U}/confirm`)).toEqual([{ acceptWarnings: ['ADDRESS_CHANGED'] }]);
    expect(await button('Download rejected rows')).toBeInTheDocument();
  });
  it('goes on by itself while the server says SAVING, and stops when a call saves nothing', async () => {
    const saving = (remaining: number) => ok(upload({ status: 'SAVING', remaining, canDiscard: false }, { READY: remaining, SAVED: 9 - remaining }));
    server[`POST ${U}/confirm`] = [saving(6), saving(3), saving(3)];
    open(UploadPage);
    await press('Save 2 rows');
    expect(await button('Continue saving')).toBeEnabled();
    expect(sent(`POST ${U}/confirm`)).toHaveLength(3);
    expect(screen.getByText('Not finished: 3 rows still to save.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
  });
  describe('while a call saves', () => {
    const PREVIEW = /No claim has changed yet/;
    const at_ = (left: number) => ok(upload({ status: 'SAVING', remaining: left, canDiscard: false }, { READY: left, SAVED: 4000 - left }));
    const reads = () => calls.filter((c) => c.key === `GET ${U}` && c.url.endsWith('?pageSize=1')).length;
    const tick = (ms = 3000) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    let answer!: (r: Reply) => void;
    const begin = async () => {
      server[`GET ${U}`] = ok(upload({ remaining: 4000 }, { READY: 4000 }));
      server[`POST ${U}/confirm`] = [new Promise<Reply>((r) => (answer = r)), at_(1)];
      const page = open(UploadPage);
      const save = await button('Save 4,000 rows');
      await screen.findByText('No rows here');
      expect(screen.getByText(PREVIEW)).toBeInTheDocument();
      vi.useFakeTimers();
      fireEvent.click(save);
      return page;
    };
    afterEach(() => void vi.useRealTimers());

    it('never says that nothing changed; the number moves, never back, one read at a time', async () => {
      await begin();
      expect(screen.queryByText(PREVIEW)).toBeNull();
      expect(screen.getByText(/being saved now/)).toBeInTheDocument();
      expect(screen.getByText(/^At most 4,000 rows left/)).toBeInTheDocument();
      const before = reads();
      let slow!: (r: Reply) => void;
      server[`GET ${U}`] = [at_(3500), new Promise<Reply>((r) => (slow = r)), 'offline', at_(3000)];
      await tick();
      expect(screen.getByText(/^At most 3,500 rows left/)).toBeInTheDocument();
      expect(screen.getByText(/^Saved so far, at least: 500 gifts/)).toBeInTheDocument();
      await tick(9000);
      expect(reads()).toBe(before + 2);
      await act(async () => slow(at_(3900)));
      expect(screen.getByText(/^At most 3,500 rows left/)).toBeInTheDocument();
      await tick();
      await tick();
      expect(screen.getByText(/^At most 3,000 rows left/)).toBeInTheDocument();
      expect(screen.queryByText(PREVIEW)).toBeNull();
    });
    it('a read that answers after the call changes nothing, and the reading stops', async () => {
      await begin();
      let slow!: (r: Reply) => void;
      server[`GET ${U}`] = [new Promise<Reply>((r) => (slow = r)), at_(9)];
      await tick();
      await act(async () => answer(ok(upload({ status: 'CONFIRMED', confirmedAt: at(0), remaining: 0, canConfirm: false, canDiscard: false }, { READY: 0, REJECTED: 0, SAVED: 4000 }))));
      expect(screen.getByText(/^Saved on .*4,000 gifts/)).toBeInTheDocument();
      await act(async () => slow(at_(3900)));
      const before = reads();
      await tick(9000);
      expect(reads()).toBe(before);
      expect(screen.getByText(/^Saved on .*4,000 gifts/)).toBeInTheDocument();
      expect(screen.queryByText(/being saved now|rows left/)).toBeNull();
    });
    it('leaving the page stops the reading', async () => {
      const { unmount } = await begin();
      unmount();
      const before = reads();
      await tick(9000);
      expect(reads()).toBe(before);
    });
    it('without an answer it does not go back to "nothing has changed"; a refusal does', async () => {
      await begin();
      await act(async () => answer('offline'));
      expect(screen.getByText('It is not known yet how much of this file was saved.')).toBeInTheDocument();
      expect(screen.queryByText(PREVIEW)).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load the latest version' })));
      server[`POST ${U}/confirm`] = refused('No row of this upload can be saved.');
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save 4,000 rows' })));
      expect(screen.getByText('No row of this upload can be saved.')).toBeInTheDocument();
      expect(screen.getByText(PREVIEW)).toBeInTheDocument();
    });
  });
  it('an interrupted save is not called failed or saved, and can be continued after a reload', async () => {
    server[`POST ${U}/confirm`] = 'offline';
    server[`GET ${U}`] = [ok(upload()), ok(upload())];
    open(UploadPage);
    await press('Save 2 rows');
    expect(await screen.findByText('It may or may not have been saved')).toBeInTheDocument();
    server[`GET ${U}`] = ok(upload({ status: 'SAVING', remaining: 1, canDiscard: false }, { READY: 1, SAVED: 1 }));
    await press('Load the latest version');
    expect(await button('Continue saving')).toBeEnabled();
  });
  const saved = (u: Partial<DeliveryUpload> = {}) => ok(upload({ status: 'CONFIRMED', confirmedAt: at(0), remaining: 0, canConfirm: false, canDiscard: false, ...u }, { READY: 0, REJECTED: 0, SAVED: 2 }));
  it('once the file is saved, the waiting messages are sent by themselves until none waits', async () => {
    server[`POST ${U}/confirm`] = saved();
    server[`GET ${M}`] = waiting(2602);
    let answer!: (r: Reply) => void;
    server[`POST ${M}/send-waiting`] = [new Promise<Reply>((r) => (answer = r)), ok({ tried: 2, sent: 2, failed: 0, waiting: 0 })];
    open(UploadPage);
    const save = await button('Save 2 rows');
    expect(calls.some((c) => c.url.startsWith(M))).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText(/^Sending messages: 2,602 still waiting\. You can leave/)).toBeInTheDocument();
    expect(await button('Stop sending')).toBeInTheDocument();
    await act(async () => answer(ok({ tried: 2600, sent: 2600, failed: 0, waiting: 2 })));
    expect(await screen.findByText('No message is waiting any more. 2,602 messages sent.')).toBeInTheDocument();
    expect(sent(`POST ${M}/send-waiting`)).toHaveLength(2);
  });
  it.each([
    ['outcomes', saved({ type: 'OUTCOME' })],
    ['a saving that is not finished', ok(upload({ status: 'SAVING', remaining: 1 }, { SAVED: 1 }))],
    ['a file whose outlets all get no message', saved({ savedWithoutMessage: 2 })],
  ])('no messages are sent for %s', async (_what, answer) => {
    server[`GET ${M}`] = waiting(9);
    server[`GET ${U}`] = answer;
    open(UploadPage);
    expect(await screen.findByRole('heading', { level: 1, name: 'sent.xlsx' })).toBeInTheDocument();
    await screen.findByText('No rows here');
    expect(calls.some((c) => c.url.startsWith(M))).toBe(false);
  });
  it.each([
    ['none can go: the sending does not start', 2, 0],
    ['one can go: it starts', 1, 1],
  ])('messages that wait for their template are told before and after saving; %s', async (_what, held, times) => {
    const why = 'The dispatched template is not set in the campaign.';
    server[`GET ${U}`] = ok(upload({ readyMessagesHeld: held, messagesHeldReason: why }));
    server[`POST ${U}/confirm`] = saved({ messagesHeld: held, messagesHeldReason: why });
    server[`GET ${M}`] = waiting(2);
    server[`POST ${M}/send-waiting`] = refused(why);
    open(UploadPage);
    expect(await screen.findByText(/cannot go out now: it will wait/)).toBeInTheDocument();
    expect(screen.getByText(why)).toBeInTheDocument();
    expect(screen.queryAllByText(/will get a message/)).toHaveLength(times);
    await press('Save 2 rows');
    expect(await screen.findByText(/saved, but the message to the outlet has NOT gone out/)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open the message templates of this campaign' })[0]).toHaveAttribute('href', '/wheel/setup/c1#messages');
    expect(await screen.findByRole('button', { name: /^Send waiting messages now/ })).toBeInTheDocument();
    await waitFor(() => expect(sent(`POST ${M}/send-waiting`)).toHaveLength(times));
    expect(screen.queryAllByText(/go out after saving/)).toHaveLength(times);
  });
  it('an upload that was saved before only offers the button, with the number that waits', async () => {
    server[`GET ${U}`] = saved();
    server[`GET ${M}`] = waiting(2602);
    server[`POST ${M}/send-waiting`] = ok({ tried: 2602, sent: 2602, failed: 0, waiting: 0 });
    open(UploadPage);
    expect(await screen.findByText(/^2,602 messages waiting to be sent\. This sends every waiting message of the campaign/)).toBeInTheDocument();
    await screen.findByText('No rows here');
    expect(sent(`POST ${M}/send-waiting`)).toHaveLength(0);
    await press(/^Send waiting messages now/);
    expect(await screen.findByText(/No message is waiting any more/)).toBeInTheDocument();
  });
  it('no message waits: nothing is sent; if that cannot be seen, it says so', async () => {
    server[`GET ${U}`] = saved();
    const { unmount } = open(UploadPage);
    await waitFor(() => expect(calls.some((c) => c.key === `GET ${M}`)).toBe(true));
    await screen.findByText('No rows here');
    unmount();
    server[`GET ${M}`] = no(500, 'Broken.');
    open(UploadPage);
    expect(await screen.findByText(/Couldn't see if messages are still waiting/)).toBeInTheDocument();
    expect(sent(`POST ${M}/send-waiting`)).toHaveLength(0);
  });
  it('a discarded upload offers no file of its rejected rows, and says why', async () => {
    server[`GET ${U}`] = ok(upload({ status: 'DISCARDED', canConfirm: false, canDiscard: false }));
    open(UploadPage);
    expect(await screen.findByText('This upload was discarded, so its rows can no longer be downloaded.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download rejected rows' })).toBeNull();
  });
  it('leaving the page stops the saving after the running call', async () => {
    let answer!: (r: Reply) => void;
    server[`POST ${U}/confirm`] = [new Promise<Reply>((r) => (answer = r)), ok(upload())];
    const { unmount } = open(UploadPage);
    await press('Save 2 rows');
    // Nothing would be lost, so no "changes will be lost" question.
    expect(await screen.findByText(/Nothing is lost: open this upload again to continue/)).toBeInTheDocument();
    expect(guard.dirty).toBe(false);
    unmount();
    await act(async () => answer(ok(upload({ status: 'SAVING', remaining: 1 }))));
    expect(sent(`POST ${U}/confirm`)).toHaveLength(1);
  });
});
