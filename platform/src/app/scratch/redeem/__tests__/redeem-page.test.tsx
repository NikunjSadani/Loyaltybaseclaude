/// <reference types="vitest/globals" />
/**
 * /scratch/redeem — the ONE-screen Redeem (owner 2026-12-09, contract "Redeem one-screen"): every box visible from the
 * start; outlet picked from a live search ("Name · ID · Beat", beat read-only) or added as new (switch ON: name + beat;
 * OFF: typed outlet ID + optional name); Send OTP is the only extra tap; NO Verify — Submit sends `otp` with the
 * redemption; cards worked out live once outlet + mobile are valid; every error next to its box (client checks +
 * server `details.field`), focus to the first, everything typed kept; double tap sends one request; tier hidden →
 * no club. Plus the unchanged parts: My redemptions (progress only, no delivery status), resend choices, tiles,
 * campaign memory.
 * Run: npx vitest run src/app/scratch/redeem/__tests__/redeem-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  campaigns: vi.fn(),
  sendOtp: vi.fn(),
  verifyOtp: vi.fn(),
  quote: vi.fn(),
  redeem: vi.fn(),
  mine: vi.fn(),
  resend: vi.fn(),
}));
const outlets = vi.hoisted(() => ({ lookup: vi.fn(), lookupById: vi.fn(), search: vi.fn() }));
vi.mock('@/lib/scratch/redeem', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/redeem')>();
  return { ...actual, scratchRedeemApi: api };
});
vi.mock('@/lib/scratch/outlets', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/outlets')>();
  return { ...actual, scratchOutletsApi: { ...actual.scratchOutletsApi, lookup: outlets.lookup, lookupById: outlets.lookupById, search: outlets.search } };
});

import ScratchRedeemPage from '../page';
import { choosePortalCampaign, ScratchMeContext } from '@/lib/scratch/me';

const CAMPAIGN = {
  id: 'c1', code: 'PL25', name: 'Pilot', startsAt: '', endsAt: '', live: true, closedReason: null, outletIdHint: '5–10 digits',
  clubs: [{ id: 'g', name: 'Gold', minCases: '10', capPerOutlet: 3, held: 5 }],
};
const MAPPED = { ...CAMPAIGN, outletMapping: true };
const LOOKUP = {
  outletCode: '123456', exists: true, inList: true, name: 'Ravi Stores', nameLocked: true, hasListMobile: true,
  listMobile: '9876543210', boundMobile: null, club: null, capPerOutlet: null, cumulativeCases: '0', cardsIssued: 0,
  format: { ok: true, reason: null, hint: null },
};
/** A search row as the one-screen contract sends it (switch OFF: no tag). */
const ROW_OFF = { id: 'o1', outletCode: '123456', name: 'Ravi Stores', beatId: 'b1', beatName: 'Andheri Mon', mapped: null, tag: null, mobileHint: null, exactNameMatch: false };
/** Switch ON row: a rep-added outlet with no ID yet, mapped to the rep. */
const ROW_ON = { id: 'o2', outletCode: null, noIdYet: true, name: 'Ravi Kirana', beatId: 'b2', beatName: 'Andheri Mon', inList: false, mapped: 'YOU', tag: 'MINE', mobileHint: null, exactNameMatch: false, cumulativeCases: '4', cardsIssued: 1 };
const VIEW = {
  id: 'r1', ref: 'SC-PL25-000001', createdAt: '', outletCode: '123456', outletName: 'Ravi Stores', inList: true, mobile: '9876543210',
  club: { id: 'g', name: 'Gold' }, cardCount: 2, casesBefore: '0', casesAfter: '25', outletProgress: 'LINK_SENT', linkIssuedAt: '', linkSendCount: 1,
  // SALES never receive delivery status (owner 2026-12-07) — the server sends null.
  delivery: null,
};
const QUOTE_OK = { ok: true, code: null, message: null, club: { id: 'g', name: 'Gold', capPerOutlet: 3 }, cardCount: 2, entitlement: 2, alreadyIssued: 0, mobileIssued: 0, limitedBy: 'BAND', casesBefore: '0', casesAfter: '25', youHold: 5 };
const REDEEMED = { ok: true, data: { replayed: false, redemption: VIEW, channels: ['WHATSAPP', 'SMS'], deliveryHidden: true } };

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/scratch/redeem'); // no `?c=` left over from a header-switch test
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
  api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CAMPAIGN] } });
  api.mine.mockResolvedValue({ ok: true, data: { items: [], nextCursor: null } });
  outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [ROW_OFF], hasMore: false } }));
  outlets.lookup.mockResolvedValue({ ok: true, data: LOOKUP });
  api.sendOtp.mockResolvedValue({ ok: true, data: { sent: true, mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 30 } });
  api.quote.mockResolvedValue({ ok: true, data: QUOTE_OK });
});

const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const outletBox = () => screen.findByRole('combobox', { name: 'Outlet' });
const searchFor = async (text: string) => {
  const box = await outletBox();
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: text } });
  return box;
};
const submitBtn = () => screen.getByRole('button', { name: /Submit and send the link/ });
/** The "add a new outlet" option, once the search for the typed text has answered (it is disabled before — M4). */
const addOption = async () => {
  await screen.findByTestId('outlet-option-new');
  await waitFor(() => expect(screen.getByTestId('outlet-option-new')).not.toHaveAttribute('aria-disabled'));
  return screen.getByTestId('outlet-option-new');
};

/** Switch OFF: search "Ravi", pick "Ravi Stores" (outlet ID 123456) — the lookup pre-fills the registered mobile. */
async function pickRavi() {
  render(<ScratchRedeemPage />);
  await searchFor('Ravi');
  fireEvent.click(await screen.findByText('Ravi Stores'));
  await screen.findByText(/Registered mobile 9876543210 — the OTP must go to that number/);
}

/** Picked outlet → Send OTP → OTP typed → cases typed → Check cards → the quote is on screen. */
async function readyToSubmit(otp = '123456') {
  await pickRavi();
  fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
  await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
  type('OTP', otp);
  type(/Cumulative cases sold/, '25');
  fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
  await screen.findByTestId('quote-cards');
}

describe('/scratch/redeem — one screen', () => {
  it('every section is visible from the start: Outlet, mobile + Send OTP (disabled), OTP (disabled), cases, warning, Submit', async () => {
    render(<ScratchRedeemPage />);
    expect(await outletBox()).toBeTruthy();
    expect(screen.getByLabelText(/Outlet mobile number/)).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled();
    expect(screen.getByLabelText('OTP')).toBeDisabled();
    expect(screen.getByLabelText(/Cumulative cases sold/)).toBeEnabled();
    expect(screen.getByTestId('redeem-warning')).toHaveTextContent(/used up for good/);
    expect(submitBtn()).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Look up' })).toBeNull();
  });

  it('happy path (switch OFF, existing outlet): pick → beat read-only → Send OTP → OTP → cases → Submit sends `otp` (no verify call)', async () => {
    api.redeem.mockResolvedValue(REDEEMED);
    const scrolled = vi.fn();
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrolled;
    await pickRavi();
    expect(outlets.lookup).toHaveBeenCalledWith('c1', '123456');
    expect(screen.getByTestId('outlet-chosen-beat')).toHaveTextContent('Beat: Andheri Mon');
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('9876543210'); // pre-filled from the list
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletCode: '123456', mobile: '9876543210' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('OTP sent to 9876543210.');
    expect(screen.getByRole('button', { name: /Resend in \d+s/ })).toBeDisabled();
    type('OTP', '123456');
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByTestId('quote-cards')).toHaveTextContent('2');
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('link-sent')).toHaveTextContent('Link sent to the outlet on WhatsApp and SMS.');
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    HTMLElement.prototype.scrollIntoView = origScroll;
    const body = api.redeem.mock.calls[0][1];
    expect(body).toMatchObject({ outletCode: '123456', mobile: '9876543210', otp: '123456', cumulativeCases: '25' });
    expect(body.otpRef).toBeUndefined();
    expect(body.outletName).toBeUndefined();
    expect(body.idempotencyKey).toMatch(/.{8,}/);
    expect(api.verifyOtp).not.toHaveBeenCalled();
    expect(api.quote).toHaveBeenCalledWith('c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '25' });
    expect(document.body.textContent).not.toMatch(/₹|Failed|delivered|delivery report|waiting for/i);
    expect(screen.getByText(/Ref SC-PL25-000001 · mobile 9876543210/)).toBeTruthy(); // full mobile (F-e)
  });

  it('switch ON, existing outlet: looked up by id, beat shown read-only, every step sends outletId', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [ROW_ON], hasMore: false } }));
    outlets.lookupById.mockResolvedValue({
      ok: true,
      data: { ...LOOKUP, outletCode: '', name: 'Ravi Kirana', inList: false, hasListMobile: false, listMobile: null, boundMobile: '9876543210', cumulativeCases: '4', cardsIssued: 1, id: 'o2', noIdYet: true, beatName: 'Andheri Mon', mapping: { allowed: true, refusal: null, mappedToYou: true, mapped: true } },
    });
    render(<ScratchRedeemPage />);
    await searchFor('kira');
    const opt = await screen.findByText('Ravi Kirana');
    expect(opt.closest('[role="option"]')).toHaveTextContent('Ravi Kirana (new outlet, no ID yet) · Beat Andheri Mon');
    expect(opt.closest('[role="option"]')).toHaveTextContent('Your outlet');
    fireEvent.click(opt);
    await waitFor(() => expect(outlets.lookupById).toHaveBeenCalledWith('c1', 'o2'));
    expect(outlets.lookup).not.toHaveBeenCalled();
    expect(screen.getByTestId('outlet-chosen-beat')).toHaveTextContent('Beat: Andheri Mon');
    expect(screen.queryByLabelText(/Beat name/)).toBeNull(); // not editable for an existing outlet
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletId: 'o2', mobile: '9876543210' }));
  });

  it('switch ON, "Not in the list — add “typed”": Outlet name pre-filled, Beat name right there; OTP / quote / submit send name + beat', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    api.redeem.mockResolvedValue({ ...REDEEMED, data: { ...REDEEMED.data, redemption: { ...VIEW, outletCode: '', outletName: 'Sharma New', noIdYet: true } } });
    render(<ScratchRedeemPage />);
    await searchFor('Sharma New');
    const add = await addOption();
    expect(add).toHaveTextContent('Not in the list — add “Sharma New”');
    fireEvent.click(add);
    expect(screen.getByLabelText('Outlet name')).toHaveValue('Sharma New');
    expect(screen.getByLabelText('Beat name')).toHaveValue('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Beat name')));
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled(); // no beat yet
    type('Beat name', 'Tue Beat');
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { newOutletName: 'Sharma New', newOutletBeat: 'Tue Beat', mobile: '9876543210' }));
    expect(outlets.lookup).not.toHaveBeenCalled();
    expect(outlets.lookupById).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', '4321');
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    expect(api.quote).toHaveBeenCalledWith('c1', { newOutletName: 'Sharma New', newOutletBeat: 'Tue Beat', mobile: '9876543210', cumulativeCases: '25' });
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(api.redeem.mock.calls[0][1]).toMatchObject({ newOutletName: 'Sharma New', newOutletBeat: 'Tue Beat', mobile: '9876543210', otp: '4321', cumulativeCases: '25' });
    expect(api.redeem.mock.calls[0][1].outletCode).toBeUndefined();
    // the success box: the outlet's name, and its ID line in plain words (never "— (new, no ID yet)")
    expect(screen.getByText(/given to Sharma New/)).toBeTruthy();
    expect(screen.getByTestId('result-outlet-id')).toHaveTextContent('New outlet — ID to be added by head office');
    expect(screen.getByTestId('result-outlet-id').closest('[aria-live]')!.textContent).not.toMatch(/no ID yet\)/);
  });

  it('"Outlet name is free text" ON (owner 2026-12-16): the name box takes any symbols and up to 100 characters; OFF keeps 60', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...MAPPED, freeOutletName: true }] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    render(<ScratchRedeemPage />);
    await searchFor('Sharma (Main) #2 @Gate+1');
    fireEvent.click(await addOption());
    const name = screen.getByLabelText('Outlet name');
    expect(name).toHaveValue('Sharma (Main) #2 @Gate+1');
    expect(name).toHaveAttribute('maxLength', '200'); // room to paste; the 100-character rule is checked on the cleaned name
    type('Beat name', 'Tue Beat');
    type(/Outlet mobile number/, '9876543210');
    type('Outlet name', 'x'.repeat(101));
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled();
    type('Outlet name', `${'😀'.repeat(50)}${'y'.repeat(50)}`); // 100 characters (150 UTF-16 units)
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeEnabled();
    type('Outlet name', 'Sharma (Main) #2 @Gate+1');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { newOutletName: 'Sharma (Main) #2 @Gate+1', newOutletBeat: 'Tue Beat', mobile: '9876543210' }));
  });

  it('"Outlet name is free text" OFF (default): the name box keeps the 60-character cap', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    render(<ScratchRedeemPage />);
    await searchFor('Sharma New');
    fireEvent.click(await addOption());
    expect(screen.getByLabelText('Outlet name')).toHaveAttribute('maxLength', '60');
  });

  it('switch ON, same name + beat already in the list: the server refusal sits next to Outlet; everything typed is kept', async () => {
    const DUP = 'An outlet with this name and beat is already in the list — pick it from the search.';
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    api.redeem.mockResolvedValue({ ok: false, status: 409, message: DUP, details: { field: 'outlet' } });
    render(<ScratchRedeemPage />);
    await searchFor('Sharma');
    fireEvent.click(await addOption());
    type('Beat name', 'Tue Beat');
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', '123456');
    type(/Cumulative cases sold/, '25');
    await screen.findByTestId('quote-cards', {}, { timeout: 3000 }); // the rep has SEEN the cards (M-A)
    fireEvent.click(submitBtn());
    const err = await screen.findByTestId('outlet-error');
    expect(err).toHaveTextContent(DUP);
    expect(within(screen.getByTestId('outlet-chosen')).getByText(DUP)).toBeTruthy(); // next to Outlet
    expect(screen.queryByTestId('redeem-form-error')).toBeNull();
    // focus goes to the outlet ("Search again" — back to the search to pick it)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search again' })));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search again' }));
    expect(screen.getByLabelText('Outlet name')).toHaveValue('Sharma');
    expect(screen.getByLabelText('Beat name')).toHaveValue('Tue Beat');
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('9876543210');
    expect(screen.getByLabelText('OTP')).toHaveValue('123456');
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('25');
  });

  it('switch OFF, "Not in the list": the typed outlet ID (pre-filled) + optional name; looked up by the ID; submit sends outletCode + outletName', async () => {
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, outletCode: '55555', exists: false, inList: false, name: null, nameLocked: false, hasListMobile: false, listMobile: null } });
    api.redeem.mockResolvedValue(REDEEMED);
    render(<ScratchRedeemPage />);
    await searchFor('55555');
    fireEvent.click(await addOption());
    expect(screen.getByLabelText('Outlet ID')).toHaveValue('55555');
    expect(screen.getByText('Format: 5–10 digits')).toBeTruthy();
    expect(screen.getByLabelText('Outlet ID')).toHaveAttribute('placeholder', '5–10 digits');
    expect(screen.queryByLabelText('Beat name')).toBeNull(); // no beat when the switch is off
    await waitFor(() => expect(outlets.lookup).toHaveBeenCalledWith('c1', '55555'), { timeout: 3000 });
    expect(await screen.findByTestId('outlet-summary')).toHaveTextContent(/New outlet — it will be added as “not in list”/);
    type('Outlet name (optional)', 'Gupta Mart');
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletCode: '55555', mobile: '9876543210' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', '123456');
    type(/Cumulative cases sold/, '25');
    await screen.findByTestId('quote-cards', {}, { timeout: 3000 }); // the rep has SEEN the cards (M-A)
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(api.redeem.mock.calls[0][1]).toMatchObject({ outletCode: '55555', outletName: 'Gupta Mart', otp: '123456' });
  });

  it('switch OFF, typed outlet ID failing the format: grey hint while typing, red next to the ID on Submit', async () => {
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, exists: false, inList: false, name: null, nameLocked: false, hasListMobile: false, listMobile: null, format: { ok: false, reason: 'Outlet IDs are 5–10 digits.', hint: null } } });
    render(<ScratchRedeemPage />);
    await searchFor('12');
    fireEvent.click(await addOption());
    expect(await screen.findByTestId('lookup-format-hint', {}, { timeout: 3000 })).toHaveTextContent('Outlet IDs are 5–10 digits.');
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-outlet-error')).toHaveTextContent('Outlet IDs are 5–10 digits.');
    expect(document.activeElement).toBe(screen.getByLabelText('Outlet ID'));
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('Submit on an empty form: every problem next to its box, focus on the outlet, nothing sent', async () => {
    render(<ScratchRedeemPage />);
    await outletBox();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('outlet-error')).toHaveTextContent(/Pick the outlet from the list/);
    expect(screen.getByTestId('redeem-mobile-error')).toHaveTextContent("Enter the outlet's mobile number.");
    expect(screen.getByTestId('redeem-otp-error')).toHaveTextContent('Press Send OTP, then enter the OTP the outlet got.');
    expect(screen.getByTestId('redeem-cases-error')).toHaveTextContent('Enter the cumulative cases sold so far.');
    const box = screen.getByRole('combobox', { name: 'Outlet' });
    expect(document.activeElement).toBe(box);
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box.getAttribute('aria-describedby')).toContain(screen.getByTestId('outlet-error').id); // linked
    const mobile = screen.getByLabelText(/Outlet mobile number/);
    expect(mobile).toHaveAttribute('aria-describedby', 'redeem-mobile-error');
    expect(mobile).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('OTP').getAttribute('aria-describedby')).toContain('redeem-otp-error');
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('Submit with the outlet + mobile but no OTP sent: focus goes to Send OTP', async () => {
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-otp-error')).toHaveTextContent('Press Send OTP');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Send OTP' }));
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('wrong OTP: the server refusal lands next to the OTP (details.field), focus there, every box keeps what was typed', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 422, message: 'The OTP is wrong — 2 tries left.', details: { field: 'otp' } });
    await readyToSubmit('111111');
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-otp-error')).toHaveTextContent('The OTP is wrong — 2 tries left.');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('OTP')));
    expect(screen.getByLabelText('OTP')).toHaveValue('111111');
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('9876543210');
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('25');
    expect(screen.getByTestId('outlet-chosen')).toHaveTextContent('Ravi Stores');
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('2'); // the card check stays
    // fix the OTP and submit again — a definite refusal gave nothing, so this is a new request (new key)
    api.redeem.mockResolvedValueOnce(REDEEMED);
    type('OTP', '123456');
    expect(screen.queryByTestId('redeem-otp-error')).toBeNull();
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(api.redeem.mock.calls[1][1].otp).toBe('123456');
    expect(api.redeem.mock.calls[1][1].idempotencyKey).not.toBe(api.redeem.mock.calls[0][1].idempotencyKey);
  });

  it('an older server without details.field: a used / expired OTP refusal still lands next to the OTP', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 409, message: 'This OTP was already used for a redemption — verify the outlet mobile again.' });
    await readyToSubmit();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-otp-error')).toHaveTextContent('already used for a redemption');
  });

  it('a refusal about no single box (details.field null / campaign) is shown above Submit', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 409, message: 'This campaign has ended.', details: { field: 'campaign' } });
    await readyToSubmit();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-form-error')).toHaveTextContent('This campaign has ended.');
  });

  it('a network failure keeps the idempotency key: pressing Submit again can only replay the same redemption', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, message: "Couldn't reach the server. Check your connection and try again." });
    await readyToSubmit();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-form-error')).toHaveTextContent("Couldn't reach the server");
    api.redeem.mockResolvedValueOnce(REDEEMED);
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(api.redeem.mock.calls[1][1].idempotencyKey).toBe(api.redeem.mock.calls[0][1].idempotencyKey);
  });

  it('double tap on Submit sends ONE request; the button is busy meanwhile', async () => {
    const slow = deferred<unknown>();
    api.redeem.mockReturnValue(slow.promise);
    await readyToSubmit();
    const btn = submitBtn();
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByRole('button', { name: /Sending…/ })).toBeDisabled());
    expect(api.redeem).toHaveBeenCalledTimes(1);
    await act(async () => slow.resolve(REDEEMED));
    expect(await screen.findByTestId('link-sent')).toBeTruthy();
    expect(api.redeem).toHaveBeenCalledTimes(1);
  });

  it('cards are worked out by themselves once outlet + mobile are valid — no OTP needed', async () => {
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(await screen.findByTestId('quote-cards')).toHaveTextContent('2');
    expect(api.sendOtp).not.toHaveBeenCalled();
  });

  it('the card check waits until the cases are above the outlet\'s known total', async () => {
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, cumulativeCases: '100' } });
    await pickRavi();
    expect(screen.getByTestId('cases-help')).toHaveTextContent('must be more than 100');
    type(/Cumulative cases sold/, '12');
    await act(async () => { await new Promise((res) => setTimeout(res, 1300)); });
    expect(api.quote).not.toHaveBeenCalled();
    type(/Cumulative cases sold/, '125');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
  });

  it('a quote refusal sits next to the cases and blocks Submit (client side)', async () => {
    api.quote.mockResolvedValue({ ok: true, data: { ok: false, code: 'OUTLET_CAP_REACHED', message: 'This outlet already has 3 Gold cards — the most allowed (3).', club: null } });
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', '123456');
    type(/Cumulative cases sold/, '40');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent('the most allowed (3)');
    fireEvent.click(submitBtn());
    expect(document.activeElement).toBe(screen.getByLabelText(/Cumulative cases sold/));
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('HTTP 429 on Check cards → plain words next to the cases', async () => {
    api.quote.mockResolvedValue({ ok: false, status: 429, message: 'Too Many Requests' });
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent('Too many checks — wait a minute, then press Check cards.');
  });

  it('a send-OTP refusal is shown verbatim next to the mobile; the OTP box stays disabled', async () => {
    const MSG = 'This mobile number belongs to a staff member of this brand, so cards cannot be redeemed to it. Use the outlet owner’s own mobile number.';
    api.sendOtp.mockResolvedValue({ ok: false, status: 422, message: MSG, details: { field: 'mobile' } });
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    expect(await screen.findByTestId('redeem-mobile-error')).toHaveTextContent(MSG);
    expect(screen.getByLabelText('OTP')).toBeDisabled();
  });

  // "One redemption per outlet per campaign" (owner 2026-12-15): the server refuses with a field error on `outlet`.
  it('one redemption per outlet: the send-OTP / card-check refusal sits next to Outlet (wrapping, never cut off); nothing else is blamed', async () => {
    const ONCE = 'This outlet has already been given cards in this campaign — one redemption per outlet.';
    api.sendOtp.mockResolvedValue({ ok: false, status: 409, message: ONCE, details: { field: 'outlet' } });
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    const err = await screen.findByTestId('outlet-error');
    expect(err).toHaveTextContent(ONCE);
    expect(within(screen.getByTestId('outlet-chosen')).getByText(ONCE)).toBeTruthy(); // next to Outlet
    expect(err.className).not.toMatch(/truncate|whitespace-nowrap|line-clamp|overflow-hidden/); // wraps at 360px
    expect(screen.queryByTestId('redeem-mobile-error')).toBeNull();
    expect(screen.queryByTestId('redeem-form-error')).toBeNull();
    expect(screen.getByLabelText('OTP')).toBeDisabled();
  });

  it('one redemption per outlet: a card-check (quote) refusal on outlet is shown next to Outlet, not under the cases', async () => {
    const ONCE = 'This outlet has already been given cards in this campaign — one redemption per outlet.';
    api.quote.mockResolvedValue({ ok: false, status: 409, message: ONCE, details: { field: 'outlet' } });
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', '123456');
    type(/Cumulative cases sold/, '30');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(await screen.findByTestId('outlet-error')).toHaveTextContent(ONCE);
    expect(screen.queryByTestId('redeem-cases-error')).toBeNull();
    expect(screen.queryByTestId('quote-cards')).toBeNull();
  });

  it('test server: the server message in amber (no SMS sent, use the test OTP) instead of "OTP sent to"', async () => {
    api.sendOtp.mockResolvedValue({
      ok: true,
      data: { sent: false, testMode: true, message: 'Test server: no SMS was sent. Enter the fixed test OTP.', mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 30 },
    });
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    const note = await screen.findByTestId('otp-test-mode');
    expect(note).toHaveTextContent('Test server: no SMS was sent. Enter the fixed test OTP.');
    expect(note).toHaveTextContent('No SMS went to 9876543210');
    expect(note.className).toMatch(/amber/);
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Test OTP for 9876543210.');
  });

  it('changing the mobile after Send OTP clears the OTP (it was for the old number) and the card check', async () => {
    await readyToSubmit();
    type(/Outlet mobile number/, '9000000001');
    expect(screen.getByLabelText('OTP')).toBeDisabled();
    expect(screen.getByLabelText('OTP')).toHaveValue('');
    expect(screen.queryByTestId('quote-cards')).toBeNull();
  });

  it('picking ANOTHER outlet clears the OTP, cases and mobile (S2: outlet A\'s cases never go to outlet B)', async () => {
    outlets.search.mockImplementation(async (_c: string, q: string) => ({
      ok: true,
      data: { q, rows: [ROW_OFF, { ...ROW_OFF, id: 'o9', outletCode: '999999', name: 'Gupta Mart' }], hasMore: false },
    }));
    await readyToSubmit();
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    // m8: "Change outlet" alone keeps everything — only a DIFFERENT pick clears
    expect(screen.getByLabelText('OTP')).toHaveValue('123456');
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('25');
    fireEvent.click(await screen.findByText('Gupta Mart'));
    expect(screen.getByLabelText('OTP')).toBeDisabled();
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('');
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('');
  });

  it('a quote answer for cases the rep has since changed is ignored', async () => {
    const slow = deferred<unknown>();
    api.quote.mockReturnValueOnce(slow.promise).mockReturnValue(new Promise(() => {}));
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    type(/Cumulative cases sold/, '30');
    await act(async () => slow.resolve({ ok: true, data: QUOTE_OK }));
    expect(screen.queryByTestId('quote-cards')).toBeNull();
  });

  it('switch ON: an outlet the rep may not redeem shows the plain refusal next to Outlet; Send OTP stays off', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [{ ...ROW_ON, outletCode: '123456', noIdYet: false }], hasMore: false } }));
    outlets.lookupById.mockResolvedValue({
      ok: true,
      data: { mapping: { allowed: false, refusal: 'This outlet is mapped to another ISR — only they or their managers can give it cards.', mappedToYou: false, mapped: true } },
    });
    render(<ScratchRedeemPage />);
    await searchFor('Ravi');
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    expect(await screen.findByTestId('outlet-error')).toHaveTextContent('mapped to another ISR');
    type(/Outlet mobile number/, '9876543210');
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled();
  });

  it('closed campaign: reason shown, no form', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, live: false, closedReason: 'This campaign has ended.' }] } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText(/This campaign has ended. You can't redeem cards in it./)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Outlet' })).toBeNull();
  });

  it('no cards held: told to ask the manager (amber, not an alert), no form', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [{ ...CAMPAIGN.clubs[0], held: 0 }] }] } });
    render(<ScratchRedeemPage />);
    const box = await screen.findByTestId('no-cards');
    expect(box).toHaveTextContent('No cards in hand for this campaign. Ask your manager to allocate cards before redeeming.');
    expect(box).toHaveAttribute('role', 'status');
    expect(box.className).toMatch(/amber/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Outlet' })).toBeNull();
  });

  it('campaign load failure is loud with Retry', async () => {
    api.campaigns.mockResolvedValue({ ok: false, message: 'Scratch cards are not switched on for this brand.' });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('Scratch cards are not switched on for this brand.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('a failed background refresh of the cards in hand shows a small amber "Couldn\'t refresh" with Retry', async () => {
    api.redeem.mockResolvedValue(REDEEMED);
    await readyToSubmit();
    api.campaigns.mockResolvedValueOnce({ ok: false, status: 502, message: 'Bad Gateway' });
    fireEvent.click(submitBtn());
    const note = await screen.findByTestId('held-refresh-failed');
    expect(note).toHaveTextContent("Couldn't refresh your cards (Bad Gateway).");
    expect(note.className).toMatch(/amber/);
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('held-refresh-failed')).toBeNull());
  });
});

// ── "Hide the tier from reps and outlets" (owner 2026-12-07): the rep sees ONE cards-in-hand total, never a club ──
describe('/scratch/redeem — tier hidden (SALES_ISR + switch ON)', () => {
  it('one "Cards in hand" tile, no per-club tiles; the quote shows "Cards now" only — no Club figure, no club name anywhere', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [], cardsInHand: 5, tierHidden: true }] } });
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, club: null, capPerOutlet: null } });
    api.quote.mockResolvedValue({
      ok: true,
      // tier hidden (audit 2026-12-08): nothing per club — only the cards now + the TOTAL in hand
      data: { ok: true, code: null, message: null, club: null, cardCount: 2, limitedBy: 'OUTLET_CAP', casesBefore: '0', casesAfter: '25', cardsInHand: 5 },
    });
    await readyToSubmit();
    const tile = screen.getByTestId('held-total-tile');
    expect(tile).toHaveTextContent('Cards in hand');
    expect(tile).toHaveTextContent('5');
    expect(screen.queryAllByTestId('held-tile')).toHaveLength(0);
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('2');
    expect(screen.queryByTestId('quote-club')).toBeNull();
    expect(screen.getByTestId('quote')).toHaveTextContent('Limited by the most cards allowed per outlet.');
    expect(screen.getByTestId('quote-detail')).toHaveTextContent('2 cards for this outlet now · you have 5 cards in hand');
    expect(screen.getByTestId('quote-detail')).not.toHaveTextContent(/earns|already given|undefined/);
    expect(document.body.textContent).not.toMatch(/Gold|Club/);
  });

  it('a redemption with no club (tier hidden) reads without one in My redemptions', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [], cardsInHand: 5, tierHidden: true }] } });
    api.mine.mockResolvedValue({ ok: true, data: { items: [{ ...VIEW, club: null }], nextCursor: null } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('SC-PL25-000001 · 2 cards · 9876543210')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Gold/);
  });
});

describe('/scratch/redeem — My redemptions + resend', () => {
  it('my redemptions list: the outlet progress only + resend confirm (no delivery status — owner 2026-12-07)', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockResolvedValue({ ok: true, data: { redemption: VIEW, channels: ['WHATSAPP', 'SMS'], deliveryHidden: true } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText(/SC-PL25-000001 · Gold · 2 cards · 9876543210$/)).toBeTruthy(); // full mobile (F-e)
    expect(screen.getByTestId('row-status')).toHaveTextContent(/^Link sent$/);
    expect(screen.queryByTestId('delivery-details')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resend on both' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByText('New link sent on WhatsApp and SMS. The old link no longer works.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/delivered|delivery report|Failed —/i);
    expect(api.resend).toHaveBeenCalledWith('r1', ['WHATSAPP', 'SMS']);
  });

  it('my redemptions list: never a WhatsApp / SMS delivery word — even if a row carried delivery (owner 2026-12-07)', async () => {
    api.mine.mockResolvedValue({
      ok: true,
      data: {
        items: [
          { ...VIEW, id: 'r2', ref: 'SC-PL25-000002', delivery: [{ channel: 'WHATSAPP', status: 'READ', error: null, at: '', neverSent: false }] },
          { ...VIEW, id: 'r3', ref: 'SC-PL25-000003', delivery: [{ channel: 'WHATSAPP', status: 'FAILED', error: 'Not delivered: x', at: '', neverSent: false, deliveryFailed: true }] },
        ],
        nextCursor: null,
      },
    });
    render(<ScratchRedeemPage />);
    const list = await screen.findByRole('list', { name: 'My redemptions' });
    expect(within(list).getAllByTestId('row-status').map((e) => e.textContent)).toEqual(['Link sent', 'Link sent']);
    // (the resend buttons name channels; nothing else may)
    const text = (list.textContent ?? '').replace(/Send a new link:|Resend on WhatsApp|Resend by SMS|Resend on both/g, '');
    expect(text).not.toMatch(/WhatsApp|SMS|Read|Failed|delivered|Reached/i);
  });
    it('the resend dialog names the outlet and the ref', async () => {
      api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
      render(<ScratchRedeemPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Resend on both' }));
      expect(await screen.findByRole('dialog')).toHaveTextContent('Ravi Stores (123456, ref SC-PL25-000001)');
    });
    it('resend cap (429) in My redemptions is shown verbatim', async () => {
      const CAP = 'A new link was already sent 5 times today for SC-PL25-000001 — the most allowed per day is 5. Try again tomorrow, or ask Gifsy to issue a link by hand.';
      api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
      api.resend.mockResolvedValue({ ok: false, status: 429, message: CAP });
      render(<ScratchRedeemPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Resend on both' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
      // verbatim, and it names the outlet + ref it belongs to
      expect((await screen.findAllByRole('alert')).some((a) => !!a.textContent?.includes(CAP) && a.textContent.includes('Ravi Stores (123456, ref SC-PL25-000001)'))).toBe(true);
    });
  const V2 = { ...VIEW, id: 'r2', ref: 'SC-PL25-000002', outletCode: '222222', outletName: 'Gupta Mart' };
  const V3 = { ...VIEW, id: 'r3', ref: 'SC-PL25-000003', outletCode: '333333', outletName: 'Old Page Store' };

  it('My redemptions: "Show more" loads the next page (no duplicates) and the count line updates', async () => {
    api.mine.mockImplementation(async (_c: string, cursor?: string | null) =>
      cursor === 'n2' ? { ok: true, data: { items: [VIEW, V2], nextCursor: null } } : { ok: true, data: { items: [VIEW], nextCursor: 'n2' } },
    );
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('Showing 1 redemption — there are more')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Showing 2 redemptions — all shown')).toBeTruthy();
    expect(api.mine).toHaveBeenLastCalledWith('c1', 'n2');
    const list = screen.getByRole('list', { name: 'My redemptions' });
    expect(within(list).getAllByText(/Ravi Stores/)).toHaveLength(1);
    expect(within(list).getByText(/Gupta Mart/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('My redemptions: a slow "Show more" reply landing after a reload is dropped (latest request wins)', async () => {
    const page2 = deferred<unknown>();
    let reloaded = false;
    api.mine.mockImplementation(async (_c: string, cursor?: string | null) => {
      if (cursor === 'n2') return page2.promise;
      return reloaded ? { ok: true, data: { items: [V2], nextCursor: null } } : { ok: true, data: { items: [VIEW], nextCursor: 'n2' } };
    });
    api.resend.mockImplementation(async () => {
      reloaded = true;
      return { ok: true, data: { redemption: VIEW, channels: ['SMS'], deliveryHidden: true } };
    });
    render(<ScratchRedeemPage />);
    await screen.findByText('Showing 1 redemption — there are more');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resend on both' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByText('Showing 1 redemption — all shown')).toBeTruthy();
    await act(async () => page2.resolve({ ok: true, data: { items: [V3], nextCursor: null } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Old Page Store/)).toBeNull();
    expect(screen.getByText('Showing 1 redemption — all shown')).toBeTruthy();
  });

  it('resend outcome names the outlet and ref it belongs to', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW, V2], nextCursor: null } });
    api.resend.mockResolvedValue({ ok: true, data: { redemption: V2, channels: ['SMS'], deliveryHidden: true } });
    render(<ScratchRedeemPage />);
    const buttons = await screen.findAllByRole('button', { name: 'Resend on both' });
    fireEvent.click(buttons[1]);
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByTestId('resend-outcome')).toHaveTextContent('New link for Gupta Mart (222222, ref SC-PL25-000002)');
  });

  it('the resend dialog can be closed while sending (stalled network never traps the rep); the outcome still shows', async () => {
    const slow = deferred<unknown>();
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockReturnValue(slow.promise);
    render(<ScratchRedeemPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resend on both' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    fireEvent.click(await screen.findByRole('button', { name: /Close \(still sending — the result shows below\)/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => slow.resolve({ ok: true, data: { redemption: VIEW, channels: ['SMS'], deliveryHidden: true } }));
    expect(await screen.findByTestId('resend-outcome')).toBeTruthy();
    expect(api.resend).toHaveBeenCalledTimes(1);
  });
  it('My redemptions: no "Delivery details"; closed campaign → no "send a new link"', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [{ ...VIEW, id: 'ok', ref: 'SC-OK' }, { ...VIEW, id: 'bad', ref: 'SC-BAD' }], nextCursor: null } });
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, live: false, closedReason: 'This campaign has ended.' }] } });
    render(<ScratchRedeemPage />);
    await screen.findAllByTestId('row-status');
    expect(screen.queryAllByTestId('delivery-details')).toHaveLength(0);
    expect(screen.getAllByTestId('row-status').map((e) => e.textContent)).toEqual(['Link sent', 'Link sent']);
    expect(document.body.textContent).not.toMatch(/send a new link/);
    expect(screen.queryByRole('group', { name: 'Send a new link' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Resend/ })).toBeNull();
  });
  it('My redemptions: a no-ID outlet reads "Name (new outlet, no ID yet)"; a coded one "Name (ID)"', async () => {
    api.mine.mockResolvedValue({
      ok: true,
      data: {
        items: [
          { ...VIEW, id: 'n', ref: 'SC-N', outletCode: '', outletName: 'Ravi Kirana', noIdYet: true },
          { ...VIEW, id: 'c', ref: 'SC-C', outletCode: 'A77', outletName: 'Sharma Stores' },
        ],
        nextCursor: null,
      },
    });
    render(<ScratchRedeemPage />);
    const list = await screen.findByRole('list', { name: 'My redemptions' });
    await waitFor(() => expect(list).toHaveTextContent('Ravi Kirana (new outlet, no ID yet)'));
    expect(list).toHaveTextContent('Sharma Stores (A77)');
    expect(list.textContent).not.toMatch(/— \(new, no ID yet\)/);
  });
});

describe('/scratch/redeem — tiles, plain words, row status, campaign memory', () => {
  it('R4: one big "in hand" tile per club at the top', async () => {
    api.campaigns.mockResolvedValue({
      ok: true,
      data: { campaigns: [{ ...CAMPAIGN, clubs: [CAMPAIGN.clubs[0], { id: 's', name: 'Silver', minCases: '5', capPerOutlet: 2, held: 0 }] }] },
    });
    render(<ScratchRedeemPage />);
    const tiles = await screen.findAllByTestId('held-tile');
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toHaveTextContent('Gold');
    expect(tiles[0]).toHaveTextContent('5');
    expect(tiles[0]).toHaveTextContent('in hand');
    expect(tiles[1]).toHaveTextContent('Silver');
    expect(tiles[1]).toHaveTextContent('0');
    expect(screen.getByRole('heading', { name: 'Cards in hand' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/you hold \d|Held/);
  });

  it('R9 (owner 2026-12-07): ONE plain status per row = the outlet progress — Link sent / Opened / UPI given / Scratched', async () => {
    api.mine.mockResolvedValue({
      ok: true,
      data: {
        items: [
          { ...VIEW, id: 'a', ref: 'SC-A', outletProgress: 'LINK_SENT' },
          { ...VIEW, id: 'b', ref: 'SC-B', outletProgress: 'OPENED' },
          { ...VIEW, id: 'c', ref: 'SC-C', outletProgress: 'UPI_CAPTURED' },
          { ...VIEW, id: 'd', ref: 'SC-D', outletProgress: 'SCRATCHED' },
        ],
        nextCursor: null,
      },
    });
    render(<ScratchRedeemPage />);
    const list = await screen.findByRole('list', { name: 'My redemptions' });
    expect(within(list).getAllByTestId('row-status').map((e) => e.textContent)).toEqual(['Link sent', 'Opened', 'UPI given', 'Scratched']);
    expect(within(list).getAllByTestId('row-status')[3].className).toMatch(/green/);
  });

  it('campaign: Redeem follows the ONE portal choice (header) — no picker of its own; a header switch reloads it', async () => {
    const C2 = { ...CAMPAIGN, id: 'c2', code: 'PL26', name: 'Second' };
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CAMPAIGN, C2] } });
    localStorage.setItem('scratch.portal.campaign', 'c2');
    render(<ScratchRedeemPage />);
    expect(await screen.findByTestId('redeem-campaign')).toHaveTextContent('Campaign: Second (PL26)');
    expect(screen.queryByRole('combobox', { name: /campaign/i })).toBeNull();
    act(() => choosePortalCampaign('c1')); // what the header switch does
    expect(await screen.findByTestId('redeem-campaign')).toHaveTextContent('Campaign: Pilot (PL25)');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('c1');
    expect(localStorage.getItem('scratch.redeem.campaign')).toBeNull();
    await waitFor(() => expect(api.mine).toHaveBeenLastCalledWith('c1'));
    expect(await screen.findByText('No redemptions yet.')).toBeTruthy(); // let the list reload settle
  });

  it('campaign: a header choice not in Redeem’s list falls back to the first live one and SAYS so', async () => {
    localStorage.setItem('scratch.portal.campaign', 'elsewhere');
    const meCamp = (id: string, name: string) => ({ id, name, code: id, startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [] });
    const handle = {
      status: 'ready' as const, retry: () => {},
      me: { role: 'SALES_SO', kind: 'SALES' as const, readOnly: false, seesAmounts: false, canExport: false, sales: null,
        nav: { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: false, approvals: false, cardHistory: true },
        campaigns: [meCamp('elsewhere', 'Monsoon'), meCamp('c1', 'Pilot')] },
    };
    render(<ScratchMeContext.Provider value={handle}><ScratchRedeemPage /></ScratchMeContext.Provider>);
    expect(await screen.findByTestId('redeem-campaign')).toHaveTextContent('Campaign: Pilot');
    expect(screen.getByTestId('campaign-fallback')).toHaveTextContent("“Monsoon” isn't available on this screen — showing “Pilot” instead.");
  });

  it('campaign memory: a choice saved under the old Redeem key is used once and moved to the portal key', async () => {
    const C2 = { ...CAMPAIGN, id: 'c2', code: 'PL26', name: 'Second' };
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CAMPAIGN, C2] } });
    localStorage.setItem('scratch.redeem.campaign', 'c2');
    render(<ScratchRedeemPage />);
    expect(await screen.findByTestId('redeem-campaign')).toHaveTextContent('Campaign: Second');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('c2');
    expect(localStorage.getItem('scratch.redeem.campaign')).toBeNull();
  });
});

// ── Resend channel choice (owner 2026-12-07: "the options should be there to resend whatsapp or text if it is not scratched") ──
describe('/scratch/redeem — resend on WhatsApp / SMS / both', () => {
  it('My redemptions row: three choices; "Resend by SMS" confirms channel, mobile and that the WhatsApp link stops; sends [SMS]', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockResolvedValue({ ok: true, data: { redemption: VIEW, channels: ['SMS'], deliveryHidden: true } });
    render(<ScratchRedeemPage />);
    const group = await screen.findByTestId('resend-SC-PL25-000001');
    expect(group).toHaveAttribute('role', 'group');
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Resend on WhatsApp', 'Resend by SMS', 'Resend on both']);
    fireEvent.click(within(group).getByRole('button', { name: 'Resend by SMS' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Send a new link by SMS?');
    expect(dialog).toHaveTextContent('To Ravi Stores (123456, ref SC-PL25-000001) on 9876543210. A new link goes by SMS.');
    expect(dialog).toHaveTextContent('including the one they got by WhatsApp; no new WhatsApp message is sent.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(api.resend).toHaveBeenCalledWith('r1', ['SMS']));
    expect(await screen.findByTestId('resend-outcome')).toHaveTextContent('New link for Ravi Stores (123456, ref SC-PL25-000001)');
  });

  it('"Resend on WhatsApp" sends [WHATSAPP]; the confirm says the SMS link stops too', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockResolvedValue({ ok: true, data: { redemption: VIEW, channels: ['SMS'], deliveryHidden: true } });
    render(<ScratchRedeemPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resend on WhatsApp' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Send a new link on WhatsApp?');
    expect(dialog).toHaveTextContent('including the one they got by SMS; no new SMS message is sent.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(api.resend).toHaveBeenCalledWith('r1', ['WHATSAPP']));
  });

  it('a fully scratched redemption offers no resend', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [{ ...VIEW, outletProgress: 'SCRATCHED' }], nextCursor: null } });
    render(<ScratchRedeemPage />);
    await screen.findByRole('list', { name: 'My redemptions' });
    expect(screen.queryByRole('group', { name: 'Send a new link' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Resend/ })).toBeNull();
  });

  it('no delivery-based emphasis: the three choices look the same for the rep (no delivery status — owner 2026-12-07)', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    render(<ScratchRedeemPage />);
    const both = await screen.findByRole('button', { name: 'Resend on both' });
    expect(both.className).toBe(screen.getByRole('button', { name: 'Resend by SMS' }).className);
  });
});

// ── Independent UI/UX audit of the one screen (2026-12-09) ──
describe('/scratch/redeem — UI/UX audit fixes (2026-12-09)', () => {
  const sendAndType = async (otp = '123456') => {
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(screen.getByLabelText('OTP')).toBeEnabled());
    type('OTP', otp);
  };

  it('M1: a card-check refusal about another box (mobile) is not repeated by itself — no loop into 429; a change re-checks', async () => {
    api.quote.mockResolvedValue({ ok: false, status: 422, message: 'This mobile is linked to another outlet in this campaign.', details: { field: 'mobile' } });
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(await screen.findByTestId('redeem-mobile-error')).toHaveTextContent('linked to another outlet');
    await act(async () => { await new Promise((r) => setTimeout(r, 2500)); });
    expect(api.quote).toHaveBeenCalledTimes(1);
    type(/Cumulative cases sold/, '26');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(2), { timeout: 3000 });
  });

  it('M1: a plain quote refusal (not ok) is not re-checked by itself either', async () => {
    api.quote.mockResolvedValue({ ok: true, data: { ok: false, code: 'NOTHING_NEW', message: 'No new cards for these cases.', club: null } });
    await pickRavi();
    type(/Cumulative cases sold/, '25');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 2500)); });
    expect(api.quote).toHaveBeenCalledTimes(1);
  });

  it('M2 + m6: the resend gap belongs to the outlet + number — another number can be sent at once; a running gap always reads "Resend in Ns"', async () => {
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    expect(await screen.findByRole('button', { name: /Resend in \d+s/ })).toBeDisabled();
    type(/Outlet mobile number/, '9000000001');
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeEnabled();
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('The OTP was for the previous details — send it again.');
    type(/Outlet mobile number/, '9876543210'); // back to the number still in its gap
    expect(screen.getByRole('button', { name: /Resend in \d+s/ })).toBeDisabled();
  });

  it('M3: switch OFF, a typed shop NAME goes in Outlet name and focus moves to Outlet ID', async () => {
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    render(<ScratchRedeemPage />);
    await searchFor('Gupta General');
    const add = await addOption();
    expect(add).toHaveTextContent(/^Not in the list — add a new outlet$/);
    fireEvent.click(add);
    expect(screen.getByLabelText('Outlet name (optional)')).toHaveValue('Gupta General');
    expect(screen.getByLabelText('Outlet ID')).toHaveValue('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Outlet ID')));
    expect(outlets.lookup).not.toHaveBeenCalled();
  });

  it('m14: switch ON, an ID-looking text not in the rep\'s list → "ID added later" wording; the Outlet name starts EMPTY', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    render(<ScratchRedeemPage />);
    await searchFor('123456');
    const add = await addOption();
    expect(add).toHaveTextContent('Not in your list — add a new outlet (ID added later by head office)');
    fireEvent.click(add);
    expect(screen.getByLabelText('Outlet name')).toHaveValue('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Outlet name')));
  });

  it('M-A: Submit before the cards were on screen only works them out — shows them + "check, then Submit again"; nothing given in that tap', async () => {
    api.redeem.mockResolvedValue(REDEEMED);
    await pickRavi();
    await sendAndType();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(submitBtn()); // well before the 1 s automatic check
    expect(await screen.findByTestId('check-cards-first')).toHaveTextContent('Check the cards, then press Submit again.');
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('2');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('quote')));
    expect(api.quote).toHaveBeenCalledTimes(1);
    expect(api.redeem).not.toHaveBeenCalled();
    await act(async () => { await new Promise((r) => setTimeout(r, 1500)); });
    expect(api.quote).toHaveBeenCalledTimes(1); // the timer never fired during / after Submit
    fireEvent.click(submitBtn()); // the cards are on screen now — one tap gives them
    await screen.findByTestId('link-sent');
    expect(api.redeem).toHaveBeenCalledTimes(1);
    expect(api.quote).toHaveBeenCalledTimes(1);
  });

  it('M-A: Submit while a card check is in flight does not post /redeem in that tap', async () => {
    const slow = deferred<unknown>();
    api.quote.mockReturnValueOnce(slow.promise).mockResolvedValue({ ok: true, data: QUOTE_OK });
    await pickRavi();
    await sendAndType();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('check-cards-first')).toBeTruthy();
    expect(api.redeem).not.toHaveBeenCalled();
    await act(async () => slow.resolve({ ok: true, data: QUOTE_OK })); // the superseded check lands late — ignored
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('M-A: with the cards already on screen, ONE tap submits', async () => {
    api.redeem.mockResolvedValue(REDEEMED);
    await readyToSubmit();
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(api.redeem).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('check-cards-first')).toBeNull();
  });

  it('m-1: a server refusal about the cases clears the cards, so the next Submit works them out again first', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 422, message: 'Cases cannot go down — the outlet already has 30.', details: { field: 'cases' } });
    await readyToSubmit();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent('Cases cannot go down');
    expect(screen.queryByTestId('quote-cards')).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)); });
    expect(api.quote).toHaveBeenCalledTimes(1); // no automatic re-check for the same inputs
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('check-cards-first')).toBeTruthy();
    expect(api.quote).toHaveBeenCalledTimes(2);
    expect(api.redeem).toHaveBeenCalledTimes(1);
  });

  it('m-2: Submit while "Change outlet" is open does nothing but ask to pick or keep', async () => {
    await readyToSubmit();
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    await outletBox();
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('outlet-error')).toHaveTextContent('Pick an outlet, or press Keep Ravi Stores.');
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Outlet' }));
    expect(api.redeem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep Ravi Stores' }));
    await screen.findByTestId('outlet-chosen');
  });

  it('m-3: the Send OTP hint names what is missing', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    render(<ScratchRedeemPage />);
    await outletBox();
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Pick the outlet first.');
    await searchFor('Sharma');
    fireEvent.click(await addOption());
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Enter the beat name for the new outlet first.');
    type('Outlet name', '');
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Enter the outlet name for the new outlet first.');
    type('Outlet name', 'Sharma');
    type('Beat name', 'Tue');
    expect(screen.getByTestId('otp-hint')).toHaveTextContent("Enter the outlet's mobile number first.");
    type(/Outlet mobile number/, '12345');
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Enter a valid 10-digit mobile number first.');
    type(/Outlet mobile number/, '9876543210');
    expect(screen.getByTestId('otp-hint')).toHaveTextContent('Press Send OTP — the outlet gets the OTP by SMS.');
  });

  it('m-4: OTP missing while the resend gap runs → focus lands on the countdown line (Send OTP is disabled)', async () => {
    await pickRavi();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await screen.findByRole('button', { name: /Resend in \d+s/ });
    type(/Outlet mobile number/, '9000000001');
    type(/Outlet mobile number/, '9876543210'); // the OTP was wiped; this number is still in its gap
    type(/Cumulative cases sold/, '25');
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-otp-error')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('otp-hint'));
    expect(screen.getByTestId('otp-hint')).toHaveAttribute('tabindex', '-1');
  });

  it('M-B: typing fast then Enter never picks a row from the previous text', async () => {
    let releaseNew!: (v: unknown) => void;
    outlets.search.mockImplementation((_c: string, q: string) =>
      q === 'Ra'
        ? Promise.resolve({ ok: true, data: { q, rows: [ROW_OFF], hasMore: false } })
        : new Promise((r) => (releaseNew = r)),
    );
    render(<ScratchRedeemPage />);
    await searchFor('Ra');
    await screen.findByText('Ravi Stores');
    fireEvent.change(screen.getByRole('combobox', { name: 'Outlet' }), { target: { value: 'Raj' } });
    expect(screen.queryByText('Ravi Stores')).toBeNull(); // the old rows are gone at once
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Outlet' }), { key: 'Enter' });
    expect(screen.queryByTestId('outlet-chosen')).toBeNull();
    expect(outlets.lookup).not.toHaveBeenCalled();
    await waitFor(() => expect(outlets.search).toHaveBeenCalledWith('c1', 'Raj', expect.anything()));
    await act(async () => releaseNew({ ok: true, data: { q: 'Raj', rows: [], hasMore: false } }));
  });

  it('m-5: a campaign switch clears the typed search text', async () => {
    const C2 = { ...CAMPAIGN, id: 'c2', code: 'PL26', name: 'Second' };
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CAMPAIGN, C2] } });
    render(<ScratchRedeemPage />);
    await searchFor('Ravi');
    await screen.findByText('Ravi Stores');
    act(() => choosePortalCampaign('c2'));
    expect(await screen.findByTestId('redeem-campaign')).toHaveTextContent('Second');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Outlet' })).toHaveValue(''));
  });

  it('m3: a card check run by Submit that refuses → nothing is redeemed; the refusal sits next to the cases', async () => {
    api.quote.mockResolvedValue({ ok: true, data: { ok: false, code: 'OUTLET_CAP_REACHED', message: 'This outlet already has 3 Gold cards — the most allowed (3).', club: null } });
    await pickRavi();
    await sendAndType();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent('the most allowed (3)');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/Cumulative cases sold/)));
    expect(api.redeem).not.toHaveBeenCalled();
    expect(submitBtn()).toBeEnabled();
  });

  it('m3: Submit is blocked while the card check shows an error (429) — press Check cards first', async () => {
    api.quote.mockResolvedValue({ ok: false, status: 429, message: 'Too Many Requests' });
    await pickRavi();
    await sendAndType();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByText('Too many checks — wait a minute, then press Check cards.');
    fireEvent.click(submitBtn());
    expect(document.activeElement).toBe(screen.getByLabelText(/Cumulative cases sold/));
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('m5: mobile / cases are a grey hint while typing, red only after leaving the box', async () => {
    render(<ScratchRedeemPage />);
    await outletBox();
    type(/Outlet mobile number/, '98765');
    expect(screen.getByTestId('redeem-mobile-hint')).toHaveTextContent('Enter a 10-digit mobile number.');
    expect(screen.queryByTestId('redeem-mobile-error')).toBeNull();
    fireEvent.blur(screen.getByLabelText(/Outlet mobile number/));
    expect(screen.getByTestId('redeem-mobile-error')).toHaveTextContent('Enter a 10-digit mobile number.');
    type(/Outlet mobile number/, '987654'); // typing again → back to grey
    expect(screen.queryByTestId('redeem-mobile-error')).toBeNull();
    type(/Cumulative cases sold/, '1.234');
    expect(screen.getByTestId('redeem-cases-hint')).toHaveTextContent('up to 2 decimals');
    expect(screen.queryByTestId('redeem-cases-error')).toBeNull();
    fireEvent.blur(screen.getByLabelText(/Cumulative cases sold/));
    expect(screen.getByTestId('redeem-cases-error')).toHaveTextContent('up to 2 decimals');
  });

  it('m7: a look-up 429 says "Try again" — matching its button, which looks up again', async () => {
    outlets.lookup.mockResolvedValueOnce({ ok: false, status: 429, message: 'Too Many Requests' });
    render(<ScratchRedeemPage />);
    await searchFor('Ravi');
    fireEvent.click(await screen.findByText('Ravi Stores'));
    const note = await screen.findByTestId('lookup-failed');
    expect(note).toHaveTextContent('Too many checks — wait a minute, then press Try again.');
    fireEvent.click(within(note).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Registered mobile 9876543210/)).toBeTruthy();
    expect(outlets.lookup).toHaveBeenCalledTimes(2);
  });

  it('m4: the registered mobile is shown once — in full, in the look-up summary', async () => {
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [{ ...ROW_OFF, mobileHint: '••••3210' }], hasMore: false } }));
    await pickRavi();
    expect(screen.getAllByText(/3210/).filter((e) => e.tagName !== 'INPUT')).toHaveLength(1);
    expect(screen.queryByText(/••••3210/)).toBeNull();
  });

  it('m9: new outlet → "Search again" → picking it from the list keeps the mobile and cases typed so far', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: q.includes('Kir') ? [ROW_ON] : [], hasMore: false } }));
    outlets.lookupById.mockResolvedValue({ ok: true, data: { ...LOOKUP, hasListMobile: false, listMobile: null, cumulativeCases: '4', mapping: { allowed: true, refusal: null, mappedToYou: true, mapped: true } } });
    render(<ScratchRedeemPage />);
    await searchFor('Ravi K');
    fireEvent.click(await addOption());
    type('Beat name', 'Mon');
    type(/Outlet mobile number/, '9876543210');
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Search again' }));
    const box = await outletBox();
    fireEvent.change(box, { target: { value: 'Kir' } });
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    await waitFor(() => expect(outlets.lookupById).toHaveBeenCalledWith('c1', 'o2'));
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('9876543210');
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('25');
  });

  it('duplicate refused with details.field newOutletName → shown under Outlet name, focus there', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [], hasMore: false } }));
    api.redeem.mockResolvedValue({ ok: false, status: 409, message: 'An outlet with this name and beat is already in the list — pick it from the search.', details: { field: 'newOutletName' } });
    render(<ScratchRedeemPage />);
    await searchFor('Sharma');
    fireEvent.click(await addOption());
    type('Beat name', 'Tue');
    type(/Outlet mobile number/, '9876543210');
    await sendAndType();
    type(/Cumulative cases sold/, '25');
    await screen.findByTestId('quote-cards', {}, { timeout: 3000 }); // the rep has SEEN the cards (M-A)
    fireEvent.click(submitBtn());
    expect(await screen.findByTestId('redeem-newOutletName-error')).toHaveTextContent('pick it from the search');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Outlet name')));
    expect(screen.getByLabelText('Outlet name')).toHaveAttribute('aria-describedby', 'redeem-newOutletName-error');
  });

  it('"Redeem another outlet": a full reset — focus in the Outlet box, no cooldown left, a NEW idempotency key', async () => {
    api.redeem.mockResolvedValue(REDEEMED);
    await readyToSubmit();
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    fireEvent.click(screen.getByRole('button', { name: 'Redeem another outlet' }));
    const box = await outletBox();
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(screen.getByLabelText(/Outlet mobile number/)).toHaveValue('');
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('');
    fireEvent.change(box, { target: { value: 'Ravi' } });
    fireEvent.click(await screen.findByText('Ravi Stores'));
    await screen.findByText(/Registered mobile 9876543210/);
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeEnabled(); // same number, but the gap was reset
    await sendAndType();
    type(/Cumulative cases sold/, '30');
    await screen.findByTestId('quote-cards', {}, { timeout: 3000 }); // the rep has SEEN the cards (M-A)
    fireEvent.click(submitBtn());
    await waitFor(() => expect(api.redeem).toHaveBeenCalledTimes(2));
    expect(api.redeem.mock.calls[1][1].idempotencyKey).not.toBe(api.redeem.mock.calls[0][1].idempotencyKey);
  });

  it('m12: tier hidden — no club in the success title, the cap wording, or My redemptions, even if the server sent one', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [], cardsInHand: 5, tierHidden: true }] } });
    api.quote.mockResolvedValue({ ok: true, data: { ...QUOTE_OK, limitedBy: 'OUTLET_CAP', cardsInHand: 5 } });
    api.redeem.mockResolvedValue(REDEEMED);
    await readyToSubmit();
    expect(screen.getByTestId('quote')).toHaveTextContent('Limited by the most cards allowed per outlet.');
    fireEvent.click(submitBtn());
    await screen.findByTestId('link-sent');
    expect(document.body.textContent).not.toMatch(/Gold|club cap/);
  });

  it('m12: tier hidden — a My redemptions row never names the club, even if the server sent one', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [], cardsInHand: 5, tierHidden: true }] } });
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('SC-PL25-000001 · 2 cards · 9876543210')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Gold/);
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin never redeems ────────────────────────────────────────────────
describe('Redeem — the zonal admin (ZTMSE)', () => {
  it('lands on a plain refusal and never calls the redeem APIs', () => {
    vi.clearAllMocks();
    const me = {
      role: 'ZONAL_ADMIN', kind: 'SALES' as const, readOnly: false, seesAmounts: false, canExport: true, campaigns: [],
      nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: false, cardHistory: true },
      sales: {
        salesUserId: 't1', name: 'Tara', employeeCode: 'T1', levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: true, teamSize: 3,
        zonal: { znmId: 'z1', zoneStatus: 'OK' as const, label: 'ZTMSE', znm: { id: 'z1', name: 'Zeb', employeeCode: 'Z9', removed: false } },
      },
    };
    render(
      <ScratchMeContext.Provider value={{ status: 'ready', me, retry: vi.fn() }}>
        <ScratchRedeemPage />
      </ScratchMeContext.Provider>,
    );
    expect(screen.getByTestId('redeem-zonal-refusal')).toHaveTextContent(
      'A ZTMSE gives and takes back cards in their zone but cannot redeem — give the cards to a rep.',
    );
    expect(api.campaigns).not.toHaveBeenCalled();
    expect(api.sendOtp).not.toHaveBeenCalled();
    expect(api.quote).not.toHaveBeenCalled();
    expect(api.redeem).not.toHaveBeenCalled();
  });
});
