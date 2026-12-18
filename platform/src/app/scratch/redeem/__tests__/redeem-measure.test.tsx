/// <reference types="vitest/globals" />
/**
 * /scratch/redeem — the campaign's measure (owner 2026-12-17, Pladis): a VALUE_INR campaign asks for the outlet's
 * total sales value in ₹ (label, placeholder, help, "Last recorded: ₹30,000", formatted quote) and sends the typed
 * value as the rep typed it (trimmed — the server parses it), flagging what the server would refuse with the server's own
 * words; a CASES campaign (or no `measure`) looks exactly as before.
 * Run: npx vitest run src/app/scratch/redeem/__tests__/redeem-measure.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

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

const CASES_CAMPAIGN = {
  id: 'c1', code: 'PL25', name: 'Pilot', startsAt: '', endsAt: '', live: true, closedReason: null, outletIdHint: '5–10 digits',
  clubs: [{ id: 'g', name: 'Gold', minCases: '10', capPerOutlet: 3, held: 5 }],
};
const VALUE_CAMPAIGN = { ...CASES_CAMPAIGN, measure: 'VALUE_INR', clubs: [{ id: 'g', name: 'Gold', minCases: '10000', capPerOutlet: 3, held: 5 }] };
const LOOKUP = {
  outletCode: '123456', exists: true, inList: true, name: 'Ravi Stores', nameLocked: true, hasListMobile: true,
  listMobile: '9876543210', boundMobile: null, club: null, capPerOutlet: null, cumulativeCases: '30000', cardsIssued: 1,
  format: { ok: true, reason: null, hint: null },
};
const ROW_OFF = { id: 'o1', outletCode: '123456', name: 'Ravi Stores', beatId: 'b1', beatName: 'Andheri Mon', mapped: null, tag: null, mobileHint: null, exactNameMatch: false };
const QUOTE_VALUE = {
  ok: true, code: null, message: null, club: { id: 'g', name: 'Gold', capPerOutlet: 3 }, cardCount: 1, entitlement: 2,
  alreadyIssued: 1, mobileIssued: 0, limitedBy: 'BAND', casesBefore: '30000', casesAfter: '145000.5', youHold: 5,
};

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/scratch/redeem');
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
  api.mine.mockResolvedValue({ ok: true, data: { items: [], nextCursor: null } });
  outlets.search.mockImplementation(async (_c: string, q: string) => ({ ok: true, data: { q, rows: [ROW_OFF], hasMore: false } }));
  outlets.lookup.mockResolvedValue({ ok: true, data: LOOKUP });
  api.quote.mockResolvedValue({ ok: true, data: QUOTE_VALUE });
});

async function pickRavi() {
  render(<ScratchRedeemPage />);
  const box = await screen.findByRole('combobox', { name: 'Outlet' });
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: 'Ravi' } });
  fireEvent.click(await screen.findByText('Ravi Stores'));
  await screen.findByText(/Registered mobile 9876543210 — the OTP must go to that number/);
}

describe('/scratch/redeem — sales value (₹) campaign', () => {
  beforeEach(() => api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [VALUE_CAMPAIGN] } }));

  it('asks for the total sales value in ₹ (label, heading, placeholder, decimal keypad) — never "cases"', async () => {
    render(<ScratchRedeemPage />);
    const input = await screen.findByLabelText('Total sales value so far (₹)');
    expect(input).toHaveAttribute('inputmode', 'decimal');
    expect(input).toHaveAttribute('placeholder', 'e.g. 15000');
    expect(screen.getByTestId('cases-help')).not.toHaveTextContent(/Commas/i);
    expect(screen.getByText('3. Sales value')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Cumulative cases sold/)).toBeNull();
    expect(screen.getByTestId('cases-help')).toHaveTextContent("Enter this outlet's total sales value in this campaign so far, in rupees, e.g. 15000. The cards are worked out once the outlet and mobile are filled.");
    expect(screen.getByTestId('cases-help')).not.toHaveTextContent(/cases/);
  });

  it('shows the previous value as "Last recorded: ₹30,000"; a typed "₹ 1,45,000.50" is sent as typed; the quote reads in ₹', async () => {
    await pickRavi();
    expect(screen.getByText(/Last recorded: ₹30,000/)).toBeInTheDocument();
    expect(screen.getByTestId('cases-help')).toHaveTextContent(/e\.g\. 15000\. Last recorded ₹30,000, the new total must be more\. The cards/);
    fireEvent.change(screen.getByLabelText('Total sales value so far (₹)'), { target: { value: '₹ 1,45,000.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    expect(api.quote).toHaveBeenCalledWith('c1', expect.objectContaining({ cumulativeCases: '₹ 1,45,000.50' }));
    expect(screen.getByTestId('quote-detail')).toHaveTextContent('sales value ₹30,000 → ₹1,45,000.50');
  });

  it('a value not above the last recorded total is refused in ₹ words on Submit', async () => {
    await pickRavi();
    fireEvent.change(screen.getByLabelText('Total sales value so far (₹)'), { target: { value: '20,000' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit and send the link/ }));
    expect(await screen.findByText(/Must be more than ₹30,000 — the outlet's total so far\./)).toBeInTheDocument();
    expect(api.redeem).not.toHaveBeenCalled();
  });

  it('badly grouped values are flagged at once in the server\'s words — never sent', async () => {
    await pickRavi();
    const box = screen.getByLabelText('Total sales value so far (₹)');
    for (const bad of ['1500,50', '1,0000', '150 00']) {
      fireEvent.change(box, { target: { value: bad } });
      fireEvent.blur(box);
      expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent(
        'Enter the total sales value in rupees (up to 2 decimals), e.g. 15000.',
      );
      expect(screen.getByRole('button', { name: 'Check cards' })).toBeDisabled();
    }
    fireEvent.change(box, { target: { value: '123456789' } });
    fireEvent.blur(box);
    expect(await screen.findByTestId('redeem-cases-error')).toHaveTextContent(/too large/);
    expect(api.quote).not.toHaveBeenCalled();
  });

  it('"1,00,000", "100,000" and "Rs. 15000" pass; above-total is compared in paise ("1,00,000" > ₹30,000)', async () => {
    await pickRavi();
    const box = screen.getByLabelText('Total sales value so far (₹)');
    for (const good of ['100,000', 'Rs. 45000', '1,00,000']) {
      fireEvent.change(box, { target: { value: good } });
      fireEvent.blur(box);
      expect(screen.queryByTestId('redeem-cases-error')).toBeNull();
    }
    // The automatic card check runs for "1,00,000" (above ₹30,000 by paise, though "1,00,000" is not a JS number).
    await waitFor(() => expect(api.quote).toHaveBeenCalledWith('c1', expect.objectContaining({ cumulativeCases: '1,00,000' })));
    await screen.findByTestId('quote-cards');
  });

  it('a value below the total typed with grouping ("20,000" vs ₹30,000) is not auto-checked', async () => {
    await pickRavi();
    fireEvent.change(screen.getByLabelText('Total sales value so far (₹)'), { target: { value: '₹ 20,000' } });
    await new Promise((r) => setTimeout(r, 1200));
    expect(api.quote).not.toHaveBeenCalled();
  });
});

describe('/scratch/redeem — CASES campaign (no `measure`) is unchanged', () => {
  beforeEach(() => {
    api.campaigns.mockResolvedValue({ ok: true, data: { campaigns: [CASES_CAMPAIGN] } });
    outlets.lookup.mockResolvedValue({ ok: true, data: { ...LOOKUP, cumulativeCases: '12' } });
    api.quote.mockResolvedValue({ ok: true, data: { ...QUOTE_VALUE, casesBefore: '12', casesAfter: '25' } });
  });

  it('the old label, heading and "12 cases so far"; the typed value is sent trimmed; the quote reads in cases', async () => {
    await pickRavi();
    expect(screen.getByLabelText('Cumulative cases sold (this campaign)')).not.toHaveAttribute('placeholder');
    expect(screen.getByText('3. Cases sold')).toBeInTheDocument();
    expect(screen.getByText(/12 cases so far/)).toBeInTheDocument();
    expect(screen.queryByText(/Last recorded/)).toBeNull();
    expect(screen.getByTestId('cases-help')).toHaveTextContent("The outlet's total cases so far in this campaign — must be more than 12. The cards are worked out once the outlet and mobile are filled.");
    fireEvent.change(screen.getByLabelText('Cumulative cases sold (this campaign)'), { target: { value: ' 25 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check cards' }));
    await screen.findByTestId('quote-cards');
    await waitFor(() => expect(api.quote).toHaveBeenCalledWith('c1', expect.objectContaining({ cumulativeCases: '25' })));
    expect(screen.getByTestId('quote-detail')).toHaveTextContent('cases 12 → 25');
    expect(screen.queryByText(/₹/)).toBeNull();
  });
});
