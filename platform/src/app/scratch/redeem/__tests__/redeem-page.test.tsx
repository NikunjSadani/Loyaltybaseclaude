/// <reference types="vitest/globals" />
/**
 * /scratch/redeem (WP-W5, design §4.1–4.3, §6, §7.1): full happy path (lookup → OTP → quote → submit → per-channel
 * result), M4 registered-mobile hint, server refusals shown verbatim, changing the outlet clears the OTP (D7), the
 * honest delivery banner (never green on a failure), closed campaign / no cards, no amount anywhere.
 * Run: npx vitest run src/app/scratch/redeem/__tests__/redeem-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
const LOOKUP = {
  outletCode: '123456', exists: true, inList: true, name: 'Ravi Stores', nameLocked: true, hasListMobile: true,
  listMobile: '9876543210', boundMobile: null, club: null, capPerOutlet: null, cumulativeCases: '0', cardsIssued: 0,
  format: { ok: true, reason: null, hint: null },
};
const VIEW = {
  id: 'r1', ref: 'SC-PL25-000001', createdAt: '', outletCode: '123456', outletName: 'Ravi Stores', inList: true, mobile: '9876543210',
  club: { id: 'g', name: 'Gold' }, cardCount: 2, casesBefore: '0', casesAfter: '25', outletProgress: 'LINK_SENT', linkIssuedAt: '', linkSendCount: 1,
  // SALES never receive delivery status (owner 2026-12-07) — the server sends null.
  delivery: null,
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
  outlets.lookup.mockResolvedValue({ ok: true, data: LOOKUP });
  api.sendOtp.mockResolvedValue({ ok: true, data: { sent: true, mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 30 } });
  api.verifyOtp.mockResolvedValue({ ok: true, data: { verified: true, otpRef: 'otp1', mobile: '9876543210', validForSeconds: 900 } });
  api.quote.mockResolvedValue({
    ok: true,
    data: { ok: true, code: null, message: null, club: { id: 'g', name: 'Gold', capPerOutlet: 3 }, cardCount: 2, entitlement: 2, alreadyIssued: 0, mobileIssued: 0, limitedBy: 'BAND', casesBefore: '0', casesAfter: '25', youHold: 5 },
  });
});

const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

async function throughOtp() {
  render(<ScratchRedeemPage />);
  await screen.findByLabelText(/Outlet ID/);
  type(/Outlet ID/, '123456');
  fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
  await screen.findByText(/Registered mobile 9876543210 — the OTP must go to that number/);
  type(/Outlet mobile number/, '9876543210');
  fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
  await screen.findByLabelText(/OTP sent to 9876543210/);
  type(/OTP sent to/, '123456');
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText(/Mobile verified/);
}

describe('/scratch/redeem', () => {
  it('happy path: lookup → OTP → quote → submit; "link sent" on which channels — no delivery status (owner 2026-12-07); no amount', async () => {
    api.redeem.mockResolvedValue({ ok: true, data: { replayed: false, redemption: VIEW, channels: ['WHATSAPP', 'SMS'], deliveryHidden: true } });
    const scrolled = vi.fn();
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrolled;
    await throughOtp();
    expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletCode: '123456', mobile: '9876543210' });
    // Once verified the OTP button no longer counts down a pointless resend (screen pass 2026-12-04).
    expect(screen.getByRole('button', { name: 'Verified' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Resend in/ })).toBeNull();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByTestId('quote-cards')).toHaveTextContent('2');
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    expect(await screen.findByTestId('link-sent')).toHaveTextContent('Link sent to the outlet on WhatsApp and SMS.');
    // The success box is brought into view on a phone (it sits far above the submit button).
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    HTMLElement.prototype.scrollIntoView = origScroll;
    expect(document.body.textContent).not.toMatch(/Failed|delivered|delivery report|waiting for/i);
    const body = api.redeem.mock.calls[0][1];
    expect(body).toMatchObject({ outletCode: '123456', mobile: '9876543210', otpRef: 'otp1', cumulativeCases: '25' });
    expect(body.outletName).toBeUndefined(); // name locked from the list
    expect(body.idempotencyKey).toMatch(/.{8,}/);
    expect(document.body.textContent).not.toMatch(/₹/);
    // F-e (owner 2026-11-30): staff see the outlet mobile in FULL — on the confirmation ref line too, never masked.
    expect(screen.getByText(/Ref SC-PL25-000001 · mobile 9876543210/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/••••/);
  });

  it('F-c: the outlet-ID hint is the human description from the server, never a regex', async () => {
    render(<ScratchRedeemPage />);
    const input = await screen.findByLabelText(/Outlet ID/);
    expect(screen.getByText('Format: 5–10 digits')).toBeTruthy();
    expect(input).toHaveAttribute('placeholder', '5–10 digits');
    expect(document.body.textContent).not.toMatch(/matching|\\d/);
  });

  it('shows the server refusal verbatim (M4 mismatch) and sends nothing further', async () => {
    api.sendOtp.mockResolvedValue({ ok: false, status: 409, message: "This outlet's registered mobile is 9876543210 — the OTP must go to that number." });
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
    await screen.findByLabelText(/Outlet mobile number/);
    type(/Outlet mobile number/, '9000000001');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('the OTP must go to that number'))).toBe(true);
    expect(screen.queryByLabelText(/OTP sent to/)).toBeNull();
  });

  it('changing the outlet clears the verified OTP (D7)', async () => {
    await throughOtp();
    type(/Outlet ID/, '999999');
    expect(screen.queryByText(/Mobile verified/)).toBeNull();
    expect(screen.queryByLabelText(/Outlet mobile number/)).toBeNull();
  });

  it('quote refusal is shown and no submit button appears', async () => {
    api.quote.mockResolvedValue({ ok: true, data: { ok: false, code: 'OUTLET_CAP_REACHED', message: 'This outlet already has 3 Gold cards — the most allowed (3).', club: null } });
    await throughOtp();
    type(/Cumulative cases sold/, '40');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByText(/the most allowed \(3\)/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Submit and send the link/ })).toBeNull();
  });

  it('closed campaign: reason shown, no form', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, live: false, closedReason: 'This campaign has ended.' }] } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText(/This campaign has ended. You can't redeem cards in it./)).toBeTruthy();
    expect(screen.queryByLabelText(/Outlet ID/)).toBeNull();
  });

  it('no cards held: told to ask the manager, no form', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [{ ...CAMPAIGN.clubs[0], held: 0 }] }] } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText(/No cards in hand for this campaign/)).toBeTruthy();
    expect(screen.queryByLabelText(/Outlet ID/)).toBeNull();
  });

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

  it('campaign load failure is loud with Retry', async () => {
    api.campaigns.mockResolvedValue({ ok: false, message: 'Scratch cards are not switched on for this brand.' });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('Scratch cards are not switched on for this brand.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  describe('late answers are dropped (UI/UX audit)', () => {
    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    };

    it('a lookup answer for an outlet ID the rep has since changed is ignored', async () => {
      const slow = deferred<unknown>();
      // the automatic lookup for the NEW ID never answers here, so only the stale reply could fill the summary
      outlets.lookup.mockReturnValueOnce(slow.promise).mockReturnValue(new Promise(() => {}));
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      type(/Outlet ID/, '999999');
      expect(screen.getByRole('button', { name: 'Look up' })).toBeEnabled(); // the reset cancelled the old spinner
      await act(async () => slow.resolve({ ok: true, data: LOOKUP }));
      expect(screen.queryByTestId('outlet-summary')).toBeNull();
      expect(screen.queryByText(/Ravi Stores/)).toBeNull();
      await waitFor(() => expect(outlets.lookup).toHaveBeenLastCalledWith('c1', '999999'), { timeout: 5000 });
      expect(screen.queryByText(/Ravi Stores/)).toBeNull();
    });

    it('a quote for cases the rep has since changed is ignored', async () => {
      await throughOtp();
      const slow = deferred<unknown>();
      // the automatic check for the NEW cases never answers here, so only the stale reply could fill the quote
      api.quote.mockReturnValueOnce(slow.promise).mockReturnValue(new Promise(() => {}));
      type(/Cumulative cases sold/, '25');
      fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
      type(/Cumulative cases sold/, '30');
      await act(async () =>
        slow.resolve({
          ok: true,
          data: { ok: true, code: null, message: null, club: { id: 'g', name: 'Gold', capPerOutlet: 3 }, cardCount: 2, entitlement: 2, alreadyIssued: 0, mobileIssued: 0, limitedBy: 'BAND', casesBefore: '0', casesAfter: '25', youHold: 5 },
        }),
      );
      expect(screen.queryByTestId('quote')).toBeNull();
      expect(screen.queryByRole('button', { name: /Submit and send the link/ })).toBeNull();
    });

    it('a send-OTP answer for a number the rep has since changed is ignored', async () => {
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      await screen.findByLabelText(/Outlet mobile number/);
      const slow = deferred<unknown>();
      api.sendOtp.mockReturnValueOnce(slow.promise);
      type(/Outlet mobile number/, '9876543210');
      fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
      type(/Outlet mobile number/, '9000000001');
      await act(async () => slow.resolve({ ok: true, data: { sent: true, mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 30 } }));
      expect(screen.queryByLabelText(/OTP sent to/)).toBeNull();
    });

    it('the resend dialog names the outlet and the ref', async () => {
      api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
      render(<ScratchRedeemPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Resend on both' }));
      expect(await screen.findByRole('dialog')).toHaveTextContent('Ravi Stores (123456, ref SC-PL25-000001)');
    });
  });

  describe('test server + caps (audit 2026-11-30)', () => {
    it('test server: the server message in amber (no SMS sent, use the test OTP) instead of "OTP sent to"; verify still works', async () => {
      api.sendOtp.mockResolvedValue({
        ok: true,
        data: { sent: false, testMode: true, message: 'Test server: no SMS was sent. Enter the fixed test OTP.', mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 30 },
      });
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      await screen.findByLabelText(/Outlet mobile number/);
      type(/Outlet mobile number/, '9876543210');
      fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
      const note = await screen.findByTestId('otp-test-mode');
      expect(note).toHaveTextContent('Test server: no SMS was sent. Enter the fixed test OTP.');
      expect(note).toHaveTextContent('No SMS went to 9876543210');
      expect(note.className).toMatch(/amber/);
      expect(screen.queryByText(/OTP sent to/)).toBeNull();
      type(/Test OTP for 9876543210/, '123456');
      fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
      expect(await screen.findByText(/Mobile verified/)).toBeTruthy();
      expect(screen.queryByTestId('otp-test-mode')).toBeNull();
    });

    it('a real send is unchanged: "OTP sent to …", no test-server note', async () => {
      await throughOtp();
      expect(screen.queryByTestId('otp-test-mode')).toBeNull();
    });

    const sendOtpRefusal = async (status: number, message: string) => {
      api.sendOtp.mockResolvedValue({ ok: false, status, message });
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      await screen.findByLabelText(/Outlet mobile number/);
      type(/Outlet mobile number/, '9876543210');
      fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
      expect((await screen.findAllByRole('alert')).some((a) => a.textContent === message)).toBe(true);
      expect(screen.queryByLabelText(/OTP sent to/)).toBeNull();
    };

    it('OTP-per-rep daily cap (429) is shown verbatim', () =>
      sendOtpRefusal(429, 'You have sent 60 outlet OTPs today — the most allowed per day. Try again tomorrow; if you need more, tell your manager or Gifsy.'));

    it('staff-phone refusal (422) is shown verbatim', () =>
      sendOtpRefusal(422, 'This mobile number belongs to a staff member of this brand, so cards cannot be redeemed to it. Use the outlet owner’s own mobile number.'));

    it('outlet-name rule (422) on submit is shown verbatim, with the typed name sent', async () => {
      const MSG = 'The outlet name cannot contain a link or web address — type only the shop’s name.';
      outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, inList: false, name: null, nameLocked: false, hasListMobile: false, listMobile: null } });
      api.redeem.mockResolvedValue({ ok: false, status: 422, message: MSG });
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      await screen.findByLabelText(/Outlet name/);
      type(/Outlet name/, 'Ravi www.win.in');
      type(/Outlet mobile number/, '9876543210');
      fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
      await screen.findByLabelText(/OTP sent to/);
      type(/OTP sent to/, '123456');
      fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
      await screen.findByText(/Mobile verified/);
      type(/Cumulative cases sold/, '25');
      fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
      fireEvent.click(await screen.findByRole('button', { name: /Submit and send the link/ }));
      expect((await screen.findAllByRole('alert')).some((a) => a.textContent === MSG)).toBe(true);
      expect(api.redeem.mock.calls[0][1].outletName).toBe('Ravi www.win.in');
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
  });
});

// ── UI defects (2026-12-04) ──
describe('/scratch/redeem — UI defect fixes', () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };
  const formOf = (el: HTMLElement) => el.closest('form') as HTMLFormElement;
  const MOBILE = /Outlet mobile number/;

  it('lookup pre-fills the registered list mobile (still editable)', async () => {
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
    const field = (await screen.findByLabelText(MOBILE)) as HTMLInputElement;
    expect(field.value).toBe('9876543210');
    expect(field).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeEnabled();
    type(MOBILE, '9000000001');
    expect((screen.getByLabelText(MOBILE) as HTMLInputElement).value).toBe('9000000001');
  });

  it('no list mobile: the field stays empty', async () => {
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, hasListMobile: false, listMobile: null } });
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
    expect(((await screen.findByLabelText(MOBILE)) as HTMLInputElement).value).toBe('');
  });

  it('Outlet ID: the keyboard Go/Enter (form submit) looks up; a second Enter while busy sends nothing', async () => {
    const slow = deferred<unknown>();
    outlets.lookup.mockReturnValue(slow.promise);
    render(<ScratchRedeemPage />);
    const input = await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    expect(screen.getByRole('button', { name: 'Look up' })).toHaveAttribute('type', 'submit');
    fireEvent.submit(formOf(input));
    fireEvent.submit(formOf(input));
    await waitFor(() => expect(outlets.lookup).toHaveBeenCalledTimes(1));
    expect(outlets.lookup).toHaveBeenCalledWith('c1', '123456');
    await act(async () => slow.resolve({ ok: true, data: LOOKUP }));
    expect(await screen.findByLabelText(MOBILE)).toBeTruthy();
  });

  it('OTP entry: Go/Enter (form submit) verifies once; Send OTP is not a submit button', async () => {
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
    await screen.findByLabelText(MOBILE);
    expect(screen.getByRole('button', { name: 'Send OTP' })).toHaveAttribute('type', 'button');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    const otp = await screen.findByLabelText(/OTP sent to 9876543210/);
    fireEvent.submit(formOf(otp)); // empty OTP: nothing sent
    expect(api.verifyOtp).not.toHaveBeenCalled();
    type(/OTP sent to/, '123456');
    fireEvent.submit(formOf(otp));
    fireEvent.submit(formOf(otp));
    expect(await screen.findByText(/Mobile verified/)).toBeTruthy();
    expect(api.verifyOtp).toHaveBeenCalledTimes(1);
  });

  async function toSubmit() {
    await throughOtp();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
  }

  it('submit refused because the OTP verification expired: step 2 resets for the SAME number, verify again, then submit', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 409, message: 'The outlet mobile is not verified (or the OTP is older than 15 minutes) — verify the OTP again.' });
    await toSubmit();
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes("The outlet's OTP expired — verify the number again."))).toBe(true);
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('Your cases are kept — the cards are checked again once you verify.'))).toBe(true);
    expect(screen.queryByText(/Mobile verified/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit and send the link/ })).toBeNull();
    const field = screen.getByLabelText(MOBILE) as HTMLInputElement;
    expect(field.value).toBe('9876543210');
    expect(field).toBeEnabled();
    const send = screen.getByRole('button', { name: 'Send OTP' });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await screen.findByLabelText(/OTP sent to 9876543210/);
    expect(api.sendOtp).toHaveBeenLastCalledWith('c1', { outletCode: '123456', mobile: '9876543210' });
    api.verifyOtp.mockResolvedValueOnce({ ok: true, data: { verified: true, otpRef: 'otp2', mobile: '9876543210', validForSeconds: 900 } });
    type(/OTP sent to/, '654321');
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await screen.findByText(/Mobile verified/);
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    api.redeem.mockResolvedValueOnce({ ok: false, status: 422, message: 'stop here' });
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    await waitFor(() => expect(api.redeem).toHaveBeenCalledTimes(2));
    expect(api.redeem.mock.calls[1][1].otpRef).toBe('otp2');
  });

  it('submit refused because the OTP was already used: same reset, the server reason is shown', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 409, message: 'This OTP was already used for a redemption — verify the outlet mobile again.' });
    await toSubmit();
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('already used for a redemption'))).toBe(true);
    expect(screen.queryByText(/Mobile verified/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeEnabled();
  });

  it('any other submit refusal keeps the verification (shown in step 4)', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 422, message: 'Outlet name not allowed.' });
    await toSubmit();
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('Outlet name not allowed.'))).toBe(true);
    expect(screen.getByText(/Mobile verified/)).toBeTruthy();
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
});

// ── "Best of both worlds" pass (owner 2026-12-07, old-vs-new §3 R1–R9) ──
describe('/scratch/redeem — automatic look-up and card check (fake timers)', () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };
  /** Advance the fake clock and let every resolved promise + re-render land (deterministic — no polling). */
  const flush = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const QUOTE = { ok: true, code: null, message: null, club: { id: 'g', name: 'Gold', capPerOutlet: 3 }, cardCount: 2, entitlement: 2, alreadyIssued: 0, mobileIssued: 0, limitedBy: 'BAND', casesBefore: '0', casesAfter: '25', youHold: 5 };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function start() {
    render(<ScratchRedeemPage />);
    await flush();
    await flush();
    expect(screen.getByLabelText(/Outlet ID/)).toBeTruthy();
  }

  /** Outlet found automatically → OTP → verified, all on the fake clock. */
  async function verifiedOnFakeClock() {
    await start();
    type(/Outlet ID/, '123456');
    await flush(500);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await flush();
    type(/OTP sent to/, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await flush();
    expect(screen.getByText(/Mobile verified/)).toBeTruthy();
  }

  it('R1: the outlet is looked up by itself 500 ms after typing stops — once for a burst of typing, not before', async () => {
    await start();
    type(/Outlet ID/, '12');
    await flush(300);
    type(/Outlet ID/, '1234');
    await flush(300);
    type(/Outlet ID/, '123456');
    await flush(499);
    expect(outlets.lookup).not.toHaveBeenCalled();
    await flush(1);
    expect(outlets.lookup).toHaveBeenCalledTimes(1);
    expect(outlets.lookup).toHaveBeenCalledWith('c1', '123456');
    await flush();
    expect(screen.getByTestId('outlet-summary')).toHaveTextContent('Ravi Stores');
    expect((screen.getByLabelText(/Outlet mobile number/) as HTMLInputElement).value).toBe('9876543210');
    await flush(3000);
    expect(outlets.lookup).toHaveBeenCalledTimes(1); // not again once answered
    expect(screen.getByRole('button', { name: 'Look up' })).toBeTruthy(); // still there as a retry
  });

  it('R1: an empty ID is never looked up', async () => {
    await start();
    type(/Outlet ID/, '   ');
    await flush(2000);
    expect(outlets.lookup).not.toHaveBeenCalled();
  });

  it('R1: an ID that fails the campaign format shows the format message (no outlet summary, no next step, no repeat)', async () => {
    const reason = 'Outlet ID "12" is shorter than the campaign format (at least 5 characters)';
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, outletCode: '12', exists: false, inList: false, name: null, nameLocked: false, hasListMobile: false, listMobile: null, format: { ok: false, reason, hint: '5–10 digits' } } });
    await start();
    type(/Outlet ID/, '12');
    await flush(500);
    await flush();
    // An AUTOMATIC look-up of a half-typed ID is a grey hint, not a red alert (UI/UX audit 2026-12-07).
    expect(screen.getByTestId('lookup-format-hint')).toHaveTextContent(reason);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('outlet-summary')).toBeNull();
    expect(screen.queryByLabelText(/Outlet mobile number/)).toBeNull();
    await flush(3000);
    expect(outlets.lookup).toHaveBeenCalledTimes(1);
  });

  it('R1: an older automatic reply never overwrites a newer one (latest request wins)', async () => {
    const slow = deferred<unknown>();
    outlets.lookup.mockImplementation((_c: string, code: string) =>
      code === '123456' ? slow.promise : Promise.resolve({ ok: true, data: { ...LOOKUP, outletCode: '222222', name: 'Gupta Mart' } }),
    );
    await start();
    type(/Outlet ID/, '123456');
    await flush(500); // first lookup in flight
    expect(outlets.lookup).toHaveBeenCalledTimes(1);
    type(/Outlet ID/, '222222');
    await flush(500);
    await flush();
    expect(outlets.lookup).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('outlet-summary')).toHaveTextContent('Gupta Mart');
    slow.resolve({ ok: true, data: LOOKUP });
    await flush();
    expect(screen.getByTestId('outlet-summary')).toHaveTextContent('Gupta Mart');
    expect(screen.queryByText(/Ravi Stores/)).toBeNull();
  });

  it('R1: after a failed automatic lookup it does not retry by itself — "Look up" retries', async () => {
    outlets.lookup.mockResolvedValueOnce({ ok: false, status: 503, message: 'Network trouble — try again.' });
    await start();
    type(/Outlet ID/, '123456');
    await flush(500);
    await flush();
    expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes('Network trouble — try again.'))).toBe(true);
    await flush(3000);
    expect(outlets.lookup).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await flush();
    expect(outlets.lookup).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('outlet-summary')).toHaveTextContent('Ravi Stores');
  });

  it('R2 + R3: club and cards are checked by themselves after a pause, shown as two big figures with every fact underneath', async () => {
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, cumulativeCases: '12.5', cardsIssued: 1 } });
    api.quote.mockResolvedValue({ ok: true, data: { ...QUOTE, casesBefore: '12.5', casesAfter: '25', entitlement: 3, alreadyIssued: 1, limitedBy: 'OUTLET_CAP' } });
    await verifiedOnFakeClock();
    // R8: the help text names the outlet's last recorded total
    expect(screen.getByTestId('cases-help')).toHaveTextContent("The outlet's total cases so far in this campaign — must be more than 12.5.");
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveAttribute('aria-describedby', 'redeem-cases-help');
    type(/Cumulative cases sold/, '2');
    await flush(300);
    type(/Cumulative cases sold/, '25');
    await flush(999);
    expect(api.quote).not.toHaveBeenCalled();
    await flush(1);
    expect(api.quote).toHaveBeenCalledTimes(1);
    expect(api.quote).toHaveBeenCalledWith('c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '25' });
    await flush();
    expect(screen.getByText('Club')).toBeTruthy();
    expect(screen.getByText('Cards now')).toBeTruthy();
    expect(screen.getByTestId('quote-club')).toHaveTextContent('Gold');
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('2');
    expect(screen.getByTestId('quote-cards').className).toMatch(/text-2xl/);
    const detail = screen.getByTestId('quote-detail');
    expect(detail).toHaveTextContent('2 cards for this outlet now');
    expect(detail).toHaveTextContent('cases 12.5 → 25');
    expect(detail).toHaveTextContent('earns 3 in total, 1 already given');
    expect(detail).toHaveTextContent('you have 5 in hand');
    expect(screen.getByTestId('quote')).toHaveTextContent('Limited by the club cap of 3 cards per outlet.');
    expect(screen.getByRole('button', { name: /Submit and send the link/ })).toBeTruthy();
    await flush(3000);
    expect(api.quote).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toMatch(/₹/);
  });

  it('R2: a bad cases number is never checked', async () => {
    await verifiedOnFakeClock();
    type(/Cumulative cases sold/, '1.234');
    await flush(3000);
    expect(api.quote).not.toHaveBeenCalled();
    expect(screen.getByText(/up to 2 decimals/)).toBeTruthy();
  });

  it('R2: an older automatic check never overwrites a newer one', async () => {
    const slow = deferred<unknown>();
    api.quote.mockImplementation((_c: string, b: { cumulativeCases: string }) =>
      b.cumulativeCases === '25' ? slow.promise : Promise.resolve({ ok: true, data: { ...QUOTE, cardCount: 3, casesAfter: '30' } }),
    );
    await verifiedOnFakeClock();
    type(/Cumulative cases sold/, '25');
    await flush(1000);
    expect(api.quote).toHaveBeenCalledTimes(1);
    type(/Cumulative cases sold/, '30');
    await flush(1000);
    await flush();
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('3');
    slow.resolve({ ok: true, data: QUOTE });
    await flush();
    expect(screen.getByTestId('quote-cards')).toHaveTextContent('3');
    expect(screen.getByTestId('quote-detail')).toHaveTextContent('→ 30');
  });

  it('R3: "No cards can be given for these cases." when the server refuses without its own words; no submit', async () => {
    api.quote.mockResolvedValue({ ok: true, data: { ok: false, code: 'NOTHING_NEW', message: null, club: null } });
    await verifiedOnFakeClock();
    type(/Cumulative cases sold/, '25');
    await flush(1000);
    await flush();
    expect(screen.getAllByRole('alert').some((a) => a.textContent === 'No cards can be given for these cases.')).toBe(true);
    expect(screen.queryByTestId('quote')).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit and send the link/ })).toBeNull();
  });

  it('R5: the "used for good" warning is shown in amber next to Submit', async () => {
    api.quote.mockResolvedValue({ ok: true, data: QUOTE });
    await verifiedOnFakeClock();
    type(/Cumulative cases sold/, '25');
    await flush(1000);
    await flush();
    const warn = screen.getByTestId('redeem-warning');
    expect(warn).toHaveTextContent('Cards you give are used up for good — even if the company later rejects this redemption, they do not come back to you.');
    expect(warn).toHaveAttribute('role', 'status');
    expect(warn.className).toMatch(/amber/);
    const step4 = screen.getByRole('region', { name: '4. Give the cards' });
    expect(within(step4).getByTestId('redeem-warning')).toBeTruthy();
    expect(within(step4).getByRole('button', { name: /Submit and send the link/ })).toBeTruthy();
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

  it('R7 + R8: plain words — no "server" sentence; "no cards" is an amber notice, not a red error', async () => {
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('Fill the steps in order. Nothing is given until you press Submit.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/checked again on the server/);
  });

  it('R8: no cards in hand → amber status (not an alert)', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [{ ...CAMPAIGN, clubs: [{ ...CAMPAIGN.clubs[0], held: 0 }] }] } });
    render(<ScratchRedeemPage />);
    const box = await screen.findByTestId('no-cards');
    expect(box).toHaveTextContent('No cards in hand for this campaign. Ask your manager to allocate cards before redeeming.');
    expect(box).toHaveAttribute('role', 'status');
    expect(box.className).toMatch(/amber/);
    expect(screen.queryByRole('alert')).toBeNull();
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
    expect(screen.queryByRole('combobox')).toBeNull();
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

describe('/scratch/redeem — audit fixes (2026-12-07)', () => {
  it('S2: another outlet ID clears the cases typed for the previous outlet', async () => {
    api.sendOtp.mockResolvedValue({ ok: true, data: { sent: true, mobile: '9876543210', expiresInSeconds: 600, resendAfterSeconds: 0 } });
    await throughOtp();
    type(/Cumulative cases sold/, '25');
    type(/Outlet ID/, '654321');
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await screen.findByText(/Registered mobile 9876543210/);
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await screen.findByLabelText(/OTP sent to/);
    type(/OTP sent to/, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await screen.findByText(/Mobile verified/);
    expect(screen.getByLabelText(/Cumulative cases sold/)).toHaveValue('');
    expect(api.quote).not.toHaveBeenCalled();
  });

  it('N3: HTTP 429 on the look-up / card check → plain words', async () => {
    outlets.lookup.mockResolvedValueOnce({ ok: false, status: 429, message: 'Too Many Requests' });
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(await screen.findByText('Too many checks — wait a minute, then press Look up.')).toBeTruthy();
  });

  it('N3: HTTP 429 on Check cards → plain words', async () => {
    api.quote.mockResolvedValueOnce({ ok: false, status: 429, message: 'Too Many Requests' });
    await throughOtp();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByText('Too many checks — wait a minute, then press Check cards.')).toBeTruthy();
  });

  it('auto look-up of a half-typed ID: a format miss is a grey hint (red only after Look up); a "new outlet" waits for Look up', async () => {
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, exists: false, inList: false, hasListMobile: false, listMobile: null, nameLocked: false, name: null, format: { ok: false, reason: 'Outlet IDs are 5–10 digits.', hint: null } } });
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    type(/Outlet ID/, '12');
    expect(await screen.findByTestId('lookup-format-hint', {}, { timeout: 3000 })).toHaveTextContent('Outlet IDs are 5–10 digits.');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Outlet IDs are 5–10 digits.');

    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, exists: false, inList: false, hasListMobile: false, listMobile: null, nameLocked: false, name: null } });
    type(/Outlet ID/, '12345');
    expect(await screen.findByTestId('lookup-new-confirm', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByLabelText(/Outlet mobile number/)).toBeNull(); // step 2 not opened by the auto look-up
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(await screen.findByLabelText(/Outlet mobile number/)).toBeTruthy();
  });

  it('auto card check only once the cases are above the outlet\'s known total', async () => {
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, cumulativeCases: '100' } });
    await throughOtp();
    type(/Cumulative cases sold/, '12');
    await act(async () => { await new Promise((res) => setTimeout(res, 1300)); });
    expect(api.quote).not.toHaveBeenCalled();
    type(/Cumulative cases sold/, '125');
    await waitFor(() => expect(api.quote).toHaveBeenCalledTimes(1), { timeout: 3000 });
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

  it('a failed background refresh of the cards in hand shows a small amber "Couldn\'t refresh" with Retry', async () => {
    api.redeem.mockResolvedValue({ ok: true, data: { replayed: false, redemption: VIEW, channels: ['WHATSAPP', 'SMS'], deliveryHidden: true } });
    await throughOtp();
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    api.campaigns.mockResolvedValueOnce({ ok: false, status: 502, message: 'Bad Gateway' });
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    const note = await screen.findByTestId('held-refresh-failed');
    expect(note).toHaveTextContent("Couldn't refresh your cards (Bad Gateway).");
    expect(note.className).toMatch(/amber/);
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('held-refresh-failed')).toBeNull());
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
    await throughOtp();
    const tile = screen.getByTestId('held-total-tile');
    expect(tile).toHaveTextContent('Cards in hand');
    expect(tile).toHaveTextContent('5');
    expect(screen.queryAllByTestId('held-tile')).toHaveLength(0);
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByTestId('quote-cards')).toHaveTextContent('2');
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

describe('/scratch/redeem — "Outlet beats + ISR mapping" switch (owner 2026-12-07 / 12-08)', () => {
  const MAPPED = { ...CAMPAIGN, outletMapping: true };
  const ROW = { id: 'o2', outletCode: null, noIdYet: true, name: 'Ravi Kirana', beatId: null, beatName: 'Andheri Mon', inList: false, mapped: 'YOU', cumulativeCases: '4', cardsIssued: 1 };
  beforeEach(() => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [MAPPED] } });
    outlets.search.mockResolvedValue({ ok: true, data: { q: '', rows: [ROW], hasMore: false } });
    outlets.lookupById.mockResolvedValue({
      ok: true,
      data: { ...LOOKUP, outletCode: '', name: 'Ravi Kirana', inList: false, hasListMobile: false, listMobile: null, boundMobile: '9876543210', cumulativeCases: '4', cardsIssued: 1, id: 'o2', noIdYet: true, beatName: 'Andheri Mon', mapping: { allowed: true, refusal: null, mappedToYou: true, mapped: true } },
    });
  });

  it('switch ON: no typed Outlet ID box — the search list; a pick is looked up by id and every step sends outletId', async () => {
    render(<ScratchRedeemPage />);
    const box = await screen.findByRole('combobox', { name: 'Outlet' });
    expect(screen.queryByLabelText(/Outlet ID/)).toBeNull();
    fireEvent.focus(box);
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    await waitFor(() => expect(outlets.lookupById).toHaveBeenCalledWith('c1', 'o2'));
    expect(outlets.lookup).not.toHaveBeenCalled();
    expect(await screen.findByTestId('outlet-chosen')).toHaveTextContent('— (new, no ID yet)');
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletId: 'o2', mobile: '9876543210' }));
  });

  it('switch ON: "Not in the list" → name + beat only; OTP sent for the NEW outlet (no ID)', async () => {
    outlets.search.mockResolvedValue({ ok: true, data: { q: '', rows: [], hasMore: false } });
    render(<ScratchRedeemPage />);
    fireEvent.focus(await screen.findByRole('combobox', { name: 'Outlet' }));
    fireEvent.click(await screen.findByTestId('outlet-option-new'));
    type(/^Outlet name$/, 'Sharma New');
    type(/^Beat name$/, 'Tue Beat');
    fireEvent.click(screen.getByRole('button', { name: 'Use this new outlet' }));
    expect(await screen.findByTestId('outlet-summary')).toHaveTextContent(/New outlet/);
    expect(outlets.lookup).not.toHaveBeenCalled();
    expect(outlets.lookupById).not.toHaveBeenCalled();
    type(/Outlet mobile number/, '9876543210');
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(api.sendOtp).toHaveBeenCalledWith('c1', { newOutletName: 'Sharma New', newOutletBeat: 'Tue Beat', mobile: '9876543210' }));
  });

  it('switch ON: an outlet the rep may not redeem shows the plain refusal and no further step', async () => {
    outlets.lookupById.mockResolvedValue({
      ok: true,
      // The server sends ONLY the refusal (audit 2026-12-08) — nothing about the outlet.
      data: { mapping: { allowed: false, refusal: 'This outlet is mapped to another ISR — only they or their managers can give it cards.', mappedToYou: false, mapped: true } },
    });
    outlets.search.mockResolvedValue({ ok: true, data: { q: '', rows: [{ ...ROW, outletCode: '123456', noIdYet: false }], hasMore: false } });
    render(<ScratchRedeemPage />);
    fireEvent.focus(await screen.findByRole('combobox', { name: 'Outlet' }));
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('mapped to another ISR'))).toBe(true);
    expect(screen.queryByLabelText(/Outlet mobile number/)).toBeNull();
  });

  it('switch OFF: the typed Outlet ID box as today, no search list', async () => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CAMPAIGN] } });
    render(<ScratchRedeemPage />);
    await screen.findByLabelText(/Outlet ID/);
    expect(screen.queryByRole('combobox', { name: 'Outlet' })).toBeNull();
    expect(outlets.search).not.toHaveBeenCalled();
  });

  it('My redemptions: a no-ID outlet reads "— (new, no ID yet)"', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [{ ...VIEW, outletCode: '', outletName: 'Ravi Kirana', noIdYet: true }], nextCursor: null } });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText(/\(— \(new, no ID yet\)\)/)).toBeTruthy();
  });
});
