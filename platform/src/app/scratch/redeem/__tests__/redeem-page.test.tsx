/// <reference types="vitest/globals" />
/**
 * /scratch/redeem (WP-W5, design §4.1–4.3, §6, §7.1): full happy path (lookup → OTP → quote → submit → per-channel
 * result), M4 registered-mobile hint, server refusals shown verbatim, changing the outlet clears the OTP (D7), the
 * honest delivery banner (never green on a failure), closed campaign / no cards, no amount anywhere.
 * Run: npx vitest run src/app/scratch/redeem/__tests__/redeem-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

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
    await throughOtp();
    expect(api.sendOtp).toHaveBeenCalledWith('c1', { outletCode: '123456', mobile: '9876543210' });
    type(/Cumulative cases sold/, '25');
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    expect(await screen.findByText('Gold: 2 card(s) for this outlet now')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    expect(await screen.findByText(/reached the outlet on some channels only/)).toBeTruthy();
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
    expect(await screen.findByText('SMS: Failed')).toBeTruthy();
    expect(screen.getByText('WhatsApp: Sent')).toBeTruthy();
    expect(screen.getByText(/SC-PL25-000001 · Gold · 2 card\(s\) · 9876543210 ·/)).toBeTruthy(); // full mobile (F-e)
    fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send new link' }));
    expect(await screen.findByText(/sent to the outlet on every channel/)).toBeTruthy();
    expect(api.resend).toHaveBeenCalledWith('r1');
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
});
