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
const guard = vi.hoisted(() => ({ dirty: false }));
vi.mock('@/lib/use-unsaved-changes-guard', () => ({ useUnsavedChangesGuard: (d: boolean) => void (guard.dirty = d) }));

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
import { nextClaim, queueQuery, readQueue } from '../_lib/claims-text';
import type { Message } from '../../setup/_lib/records-api';

/* ── Fixtures ── */
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const today = istDateKey(new Date());
const row = (r: Partial<ClaimRow> = {}): ClaimRow => ({
  winId: 'w1', version: 3, entryId: 'e1', outletCode: 'OUT-1', outletName: 'Asha Stores', mobile: '9000000001', mobileProblem: null, tierName: 'Gold', zoneName: 'North', giftName: 'TV', claimStatus: 'SUBMITTED',
  fulfilmentStatus: 'NOT_SENT', claimantName: 'Asha Rao', wonAt: at(-6), submittedAt: at(-5), checkedAt: null, detailsSource: 'OUTLET', recheckNeeded: false, courier: null, trackingNumber: null, dispatchedAt: null, lastMessage: null, ...r,
});
const queue = (items: ClaimRow[], campaign: Partial<Queue['campaign']> = {}, counts: Partial<Queue['counts']> = {}): Queue => ({
  campaign: { id: 'c1', name: 'Diwali wheel', code: 'diwali', state: 'LIVE', endAt: at(5), closedAt: null, stopped: false, taxRecorded: true, ...campaign },
  counts: { ...(Object.fromEntries(VIEWS.map((v) => [v, 0])) as Queue['counts']), TO_CHECK: items.length, ...counts },
  items, page: 1, pageSize: 25, total: items.length,
});
const ACTIONS: Action[] = ['edit', 'check', 'sendBack', 'cancel', 'dispatch', 'resend', 'markDelivered', 'markFailed', 'markReturned', 'markLost', 'undoOutcome', 'editParcel'];
const allow = (...on: Action[]) => Object.fromEntries(ACTIONS.map((a): [Action, Allowed] => [a, on.includes(a) ? { ok: true, reasons: [] } : { ok: false, reasons: [`No ${a} now.`] }])) as ClaimDetail['allowed'];
const message = (m: Partial<Message> = {}): Message => ({
  id: 'm1', kind: 'SENT_BACK', status: 'FAILED', error: 'Template paused', phoneMasked: '******0001', outletName: 'Asha Stores', entryId: 'e1', winId: 'w1', createdAt: at(-1), sentAt: null, deliveryStatus: null, sentAgain: false, canResend: true, cannotResendReason: null, ...m,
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
  id: 'u1', type: 'DISPATCH', fileName: 'sent.xlsx', status: 'PREVIEWED', rowsInFile: 3, blankRows: 0, ignoredColumns: [], counts: { READY: 2, NOT_FILLED: 0, REJECTED: 1, SAVED: 0, NOT_SAVED: 0, ...counts }, remaining: 2, savedWithoutMessage: 0, warnings: [],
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
const W = `${Q}/w1`;
const D = '/api/spin/delivery/campaigns/c1';
const U = `${D}/uploads/u1`;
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
    [`GET ${W}`]: ok(claim()),
    [`POST ${W}/file-link`]: ok({ url: '/api/spin/claims/file?token=t', expiresAt: at(0) }),
    'GET /api/spin/claims/file': ok(null),
    'GET /api/spin/history/campaigns/c1': ok({ items: [], page: 1, pageSize: 50, total: 0 }),
    'GET /api/spin/results/campaigns/c1/summary': no(500, 'x'),
    [`GET ${D}/uploads`]: ok({ items: [] }),
    [`GET ${U}`]: ok(upload()),
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`;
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
    server[`GET ${Q}`] = ok(queue([row({ lastMessage: { kind: 'CLAIM_SUBMITTED', status: 'FAILED' } }), row({ winId: 'w2', outletName: 'Bina Mart', recheckNeeded: true })], {}, { TO_SEND: 7 }));
    open(QueuePage);
    expect(await screen.findByRole('link', { name: /To send \(7\)/ })).toHaveAttribute('href', '/wheel/claims/c1?view=TO_SEND&q=asha');
    expect(screen.getByRole('link', { name: 'Asha Stores' })).toHaveAttribute('href', '/wheel/claims/c1/wins/w1?view=TO_CHECK&q=asha');
    expect(screen.getByText('Check the details')).toBeInTheDocument();
    expect(screen.getByText(/Check again: the details changed/)).toBeInTheDocument();
    expect(screen.getByText(/^Message/)).toBeInTheDocument();
    expect(calls.find((c) => c.key === `GET ${Q}`)!.url).toBe(`${Q}?view=TO_CHECK&q=asha&pageSize=25`);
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
  it('the next claim: the ones after it first, then new ones, then passed over ones', () => {
    const r = (id: string) => row({ winId: id });
    expect(nextClaim('b', ['a', 'b', 'c'], [r('a'), r('c')])?.winId).toBe('c');
    expect(nextClaim('c', ['a', 'b', 'c'], [r('a'), r('n')])?.winId).toBe('n');
    expect(nextClaim('c', ['a', 'c'], [r('a')])?.winId).toBe('a');
    expect(nextClaim('c', ['c'], [r('c')])).toBeNull();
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
    server[`GET ${Q}`] = [ok(queue([row(), row({ winId: 'w2', outletName: 'Bina Mart' })])), ok(queue([row({ winId: 'w2', outletName: 'Bina Mart' })]))];
    open(ClaimPage);
    const b = await button('Details are correct');
    fireEvent.click(b);
    fireEvent.click(b);
    const done = within(await screen.findByTestId('claim-done'));
    expect(done.getByText('The details are marked as checked.')).toBeInTheDocument();
    expect(done.getByText('Look at the address.')).toBeInTheDocument();
    expect(await done.findByRole('link', { name: /Next claim: Bina Mart/ })).toHaveAttribute('href', '/wheel/claims/c1/wins/w2?view=TO_CHECK');
    expect(sent(`POST ${W}/check`)).toEqual([{ version: 3 }]);
    await waitFor(() => expect(screen.getByTestId('claim-done')).toHaveFocus());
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

describe('the PAN approved in Loyaltybase', () => {
  it('is copied instead of a typed number or photo', async () => {
    server[`GET ${W}`] = ok(claim({ kycPan: { available: true } }));
    server[`PATCH ${W}`] = wrote(claim({ version: 4, panSource: 'KYC' }));
    open(ClaimPage);
    await press('Edit the details');
    const f = await form('Edit the details');
    type(f, 'PAN number', 'PQRST6789K');
    fireEvent.change(f.getByLabelText('New PAN card photo'), { target: { files: [new File(['a'], 'pan.jpg', { type: 'image/jpeg' })] } });
    fireEvent.click(f.getByRole('checkbox', { name: 'Use the PAN already approved in Loyaltybase' }));
    expect(f.getByText(/never changes the outlet's KYC record/)).toBeInTheDocument();
    expect(f.getByLabelText('PAN number')).toBeDisabled();
    expect(f.getByLabelText('PAN number')).toHaveValue('ABCDE1234F');
    expect(f.getByLabelText('New PAN card photo')).toBeDisabled();
    type(f, /Reason for the change/, 'Photo unclear');
    submit(f, 'Save the details');
    expect(await screen.findByText('The details are saved.')).toBeInTheDocument();
    expect(Object.fromEntries((sent(`PATCH ${W}`)[0] as unknown as FormData).entries())).toEqual({ version: '3', reason: 'Photo unclear', useKycPan: 'true' });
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
  it('the claim says that nothing can be sent without the tax decision', async () => {
    server[`GET ${Q}`] = ok(queue([row()], { taxRecorded: false }));
    server[`GET ${W}`] = ok(checked({ allowed: allow('edit') }));
    open(ClaimPage);
    expect(await screen.findByText('No gift of this campaign can be sent yet.')).toBeInTheDocument();
    expect(await button('Record that the gift was sent')).toBeDisabled();
  });
  it('a failed delivery needs a note and a date that is not before the sending', async () => {
    server[`GET ${W}`] = ok(checked({ fulfilmentStatus: 'DISPATCHED', dispatches: [parcel()], allowed: allow('markDelivered', 'markFailed') }));
    server[`POST ${D}/wins/w1/outcome`] = wrote(checked({ fulfilmentStatus: 'FAILED', dispatches: [parcel({ outcome: 'FAILED', outcomeAt: at(0) })], allowed: allow('markReturned', 'markLost', 'undoOutcome') }));
    open(ClaimPage);
    await press('Record the delivery result');
    const f = await form('Record the delivery result');
    fireEvent.click(f.getByLabelText('The delivery failed'));
    type(f, 'On which day?', istDateKey(new Date(Date.now() - 9 * DAY)));
    submit(f, 'Save the result');
    expect(f.getByText('Say why the delivery failed.')).toBeInTheDocument();
    expect(f.getByText(/cannot be before the day it was sent/)).toBeInTheDocument();
    type(f, 'On which day?', today);
    type(f, 'Why did it fail?', 'Shop closed');
    fireEvent.change(f.getByLabelText('Proof (optional)'), { target: { files: [new File(['a'], 'a.pdf', { type: 'application/pdf' })] } });
    submit(f, 'Save the result');
    expect(await screen.findByText('The delivery is recorded as failed.')).toBeInTheDocument();
    const body = sent(`POST ${D}/wins/w1/outcome`)[0] as unknown as FormData;
    expect([body.get('outcome'), body.get('outcomeOn'), body.get('note'), body.getAll('proof').length]).toEqual(['FAILED', today, 'Shop closed', 1]);
    expect(await button('Parcel came back or is lost')).toBeEnabled();
    expect(await button('Undo the delivery result')).toBeEnabled();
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
  it('leaving the page stops the saving after the running call', async () => {
    let answer!: (r: Reply) => void;
    server[`POST ${U}/confirm`] = [new Promise<Reply>((r) => (answer = r)), ok(upload())];
    const { unmount } = open(UploadPage);
    await press('Save 2 rows');
    expect(guard.dirty).toBe(true);
    unmount();
    await act(async () => answer(ok(upload({ status: 'SAVING', remaining: 1 }))));
    expect(sent(`POST ${U}/confirm`)).toHaveLength(1);
  });
});
