/// <reference types="vitest/globals" />
/**
 * /scratch/redeem (WP-W5, design §4.1–4.3, §6, §7.1): full happy path (lookup → OTP → quote → submit → per-channel
 * result), M4 registered-mobile hint, server refusals shown verbatim, changing the outlet clears the OTP (D7), the
 * honest delivery banner (never green on a failure), closed campaign / no cards, no amount anywhere.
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
const outlets = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('@/lib/scratch/redeem', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/redeem')>();
  return { ...actual, scratchRedeemApi: api };
});
vi.mock('@/lib/scratch/outlets', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/outlets')>();
  return { ...actual, scratchOutletsApi: { ...actual.scratchOutletsApi, lookup: outlets.lookup } };
});

import ScratchRedeemPage from '../page';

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
  delivery: [
    { channel: 'WHATSAPP', status: 'SENT', error: null, at: '', neverSent: false },
    { channel: 'SMS', status: 'FAILED', error: 'DLT rejected', at: '', neverSent: false },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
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
  it('happy path: lookup → OTP → quote → submit; failures named, never a green banner; no amount', async () => {
    api.redeem.mockResolvedValue({
      ok: true,
      data: {
        replayed: false,
        redemption: VIEW,
        messages: [
          { id: 'm1', kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', error: null },
          { id: 'm2', kind: 'LINK', channel: 'SMS', status: 'FAILED', error: 'DLT rejected' },
        ],
        allSent: false,
        anySent: true,
        failures: [{ channel: 'SMS', status: 'FAILED', error: 'DLT rejected' }],
      },
    });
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
    expect(await screen.findByText('Gold: 2 cards for this outlet now')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    expect(await screen.findByText(/went out on some channels only/)).toBeTruthy();
    // The success box is brought into view on a phone (it sits far above the submit button).
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    HTMLElement.prototype.scrollIntoView = origScroll;
    expect(screen.getByText('SMS: Failed — DLT rejected')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Send a new link' }).length).toBeGreaterThan(0);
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
    expect(await screen.findByText(/You hold no cards for this campaign/)).toBeTruthy();
    expect(screen.queryByLabelText(/Outlet ID/)).toBeNull();
  });

  it('my redemptions list: per-channel delivery + resend confirm', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockResolvedValue({
      ok: true,
      data: { redemption: VIEW, messages: [{ id: 'm3', kind: 'LINK_RESEND', channel: 'WHATSAPP', status: 'SENT', error: null }, { id: 'm4', kind: 'LINK_RESEND', channel: 'SMS', status: 'SENT', error: null }], allSent: true, anySent: true, failures: [] },
    });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('SMS: Failed — DLT rejected')).toBeTruthy();
    // Accepted by the provider is NOT delivered — the badge says so (§10A).
    expect(screen.getByText('WhatsApp: Sent — waiting for delivery report')).toBeTruthy();
    expect(screen.getByText(/SC-PL25-000001 · Gold · 2 cards · 9876543210 ·/)).toBeTruthy(); // full mobile (F-e)
    fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByText(/sent on every channel\. Delivery is confirmed only when the delivery report arrives/)).toBeTruthy();
    expect(api.resend).toHaveBeenCalledWith('r1');
  });

  it('my redemptions list: real delivery status — Delivered / Read / Failed with the reason (§10A)', async () => {
    api.mine.mockResolvedValue({
      ok: true,
      data: {
        items: [
          { ...VIEW, id: 'r2', ref: 'SC-PL25-000002', delivery: [{ channel: 'WHATSAPP', status: 'READ', error: null, at: '', neverSent: false }, { channel: 'SMS', status: 'DELIVERED', error: null, at: '', neverSent: false }] },
          {
            ...VIEW,
            id: 'r3',
            ref: 'SC-PL25-000003',
            delivery: [{ channel: 'WHATSAPP', status: 'FAILED', error: 'Not delivered: Number not on WhatsApp', at: '', neverSent: false, deliveryFailed: true }],
          },
        ],
        nextCursor: null,
      },
    });
    render(<ScratchRedeemPage />);
    expect(await screen.findByText('WhatsApp: Read')).toBeTruthy();
    expect(screen.getByText('SMS: Delivered')).toBeTruthy();
    expect(screen.getByText('WhatsApp: Failed — Not delivered: Number not on WhatsApp')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/WhatsApp: Sent(?! —)/);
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
      outlets.lookup.mockReturnValueOnce(slow.promise);
      render(<ScratchRedeemPage />);
      await screen.findByLabelText(/Outlet ID/);
      type(/Outlet ID/, '123456');
      fireEvent.click(await screen.findByRole('button', { name: 'Look up' }));
      type(/Outlet ID/, '999999');
      await act(async () => slow.resolve({ ok: true, data: LOOKUP }));
      expect(screen.queryByTestId('outlet-summary')).toBeNull();
      expect(screen.queryByText(/Ravi Stores/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Look up' })).toBeEnabled();
    });

    it('a quote for cases the rep has since changed is ignored', async () => {
      await throughOtp();
      const slow = deferred<unknown>();
      api.quote.mockReturnValueOnce(slow.promise);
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
      fireEvent.click(await screen.findByRole('button', { name: 'Send a new link' }));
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
      fireEvent.click(await screen.findByRole('button', { name: 'Send a new link' }));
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
    await screen.findByText('Gold: 2 cards for this outlet now');
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
  }

  it('submit refused because the OTP verification expired: step 2 resets for the SAME number, verify again, then submit', async () => {
    api.redeem.mockResolvedValueOnce({ ok: false, status: 409, message: 'The outlet mobile is not verified (or the OTP is older than 15 minutes) — verify the OTP again.' });
    await toSubmit();
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes("The outlet's OTP expired — verify the number again."))).toBe(true);
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('Your cases are kept — press "Check cards" again after verifying.'))).toBe(true);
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
    await screen.findByText('Gold: 2 cards for this outlet now');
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
      return { ok: true, data: { redemption: VIEW, messages: [], allSent: true, anySent: true, failures: [] } };
    });
    render(<ScratchRedeemPage />);
    await screen.findByText('Showing 1 redemption — there are more');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByText('Showing 1 redemption — all shown')).toBeTruthy();
    await act(async () => page2.resolve({ ok: true, data: { items: [V3], nextCursor: null } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Old Page Store/)).toBeNull();
    expect(screen.getByText('Showing 1 redemption — all shown')).toBeTruthy();
  });

  it('resend outcome names the outlet and ref it belongs to', async () => {
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW, V2], nextCursor: null } });
    api.resend.mockResolvedValue({ ok: true, data: { redemption: V2, messages: [{ id: 'm', kind: 'LINK_RESEND', channel: 'SMS', status: 'SENT', error: null }], allSent: true, anySent: true, failures: [] } });
    render(<ScratchRedeemPage />);
    const buttons = await screen.findAllByRole('button', { name: 'Send a new link' });
    fireEvent.click(buttons[1]);
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByTestId('resend-outcome')).toHaveTextContent('New link for Gupta Mart (222222, ref SC-PL25-000002)');
  });

  it('the resend dialog can be closed while sending (stalled network never traps the rep); the outcome still shows', async () => {
    const slow = deferred<unknown>();
    api.mine.mockResolvedValue({ ok: true, data: { items: [VIEW], nextCursor: null } });
    api.resend.mockReturnValue(slow.promise);
    render(<ScratchRedeemPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send a new link' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    fireEvent.click(await screen.findByRole('button', { name: /Close \(still sending — the result shows below\)/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => slow.resolve({ ok: true, data: { redemption: VIEW, messages: [], allSent: true, anySent: true, failures: [] } }));
    expect(await screen.findByTestId('resend-outcome')).toBeTruthy();
    expect(api.resend).toHaveBeenCalledTimes(1);
  });
});
