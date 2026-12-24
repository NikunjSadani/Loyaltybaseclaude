/// <reference types="vitest/globals" />
/**
 * WP-W6 — outlet microsite /sc/[token] (design §7.2). Every state renders a distinct, honest screen; the first render
 * performs NO write (M6 — "Continue" calls /opened); no amount is in the DOM before the reveal response (D1′).
 * Run: npx vitest run src/components/scratch
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ScratchMicrosite } from '../ScratchMicrosite';
import type { PublicView, MicrositeInitial } from '../scratch-public-api';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';

function view(over: Partial<PublicView> = {}): PublicView {
  return {
    state: 'OK',
    clientSlug: 'pladisindia',
    campaign: {
      name: 'Diwali Bonanza',
      productLabel: 'Pladis Biscuits',
      gradient: { from: '#F8BBD0', to: '#D1C4E9' },
      termsUrl: 'https://example.com/terms',
      payoutPromiseText: 'Paid to your UPI within 15 days of approval.',
      live: true,
      endsAt: new Date(Date.now() + 86400000).toISOString(),
    },
    ref: 'SC-DIW-000001',
    outletCode: '123456',
    outletName: 'Sharma Stores',
    maskedMobile: '******3210',
    club: 'Gold',
    casesBought: '14.9',
    cardCount: 2,
    gridSize: 6,
    progress: 'LINK_SENT',
    upi: { present: false, maskedUpi: null, locked: false },
    revealed: [],
    totalRevealedPaise: 0,
    ...over,
  };
}

type Reply = { status: number; body: unknown } | Error;
let replies: Reply[] = [];
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
  const r = replies.shift();
  if (!r) throw new Error('unexpected fetch');
  if (r instanceof Error) throw r;
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as Response;
});
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const fail = (status: number, error: string, state?: string): Reply => ({
  status,
  body: state ? { success: false, error, details: { state } } : { success: false, error },
});

beforeEach(() => {
  replies = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSite(initial: MicrositeInitial) {
  return render(<ScratchMicrosite token={TOKEN} initial={initial} />);
}

const calls = () => fetchMock.mock.calls.map((c) => [c[0], (c[1] as RequestInit | undefined)?.method ?? 'GET']);

const termsBox = () => screen.getByRole('checkbox', { name: /i agree to the terms and conditions/i });
const consentBox = () => screen.getByRole('checkbox', { name: /reward .*will be paid to this upi id/i });
function tickBoth() {
  fireEvent.click(termsBox());
  fireEvent.click(consentBox());
}

describe('ScratchMicrosite — link states (each distinct and honest)', () => {
  it('INVALID', () => {
    renderSite({ state: 'INVALID' });
    expect(screen.getByRole('heading', { name: /this link is not valid/i })).toBeInTheDocument();
    expect(screen.queryByText(/received/i)).toBeNull();
  });

  it('REPLACED tells the outlet to use the latest message', () => {
    renderSite({ state: 'REPLACED', message: 'This link has been replaced by a newer one.' });
    expect(screen.getByRole('heading', { name: /link has been replaced/i })).toBeInTheDocument();
    expect(screen.getByText(/latest message/i)).toBeInTheDocument();
  });

  it('CLOSED shows the server reason (module off / switched off / ended)', () => {
    renderSite({
      state: 'CLOSED',
      reason: 'ENDED',
      message: 'This campaign has ended.',
      campaignName: 'Diwali Bonanza',
      gradient: { from: '#F8BBD0', to: '#D1C4E9' },
    });
    expect(screen.getByRole('heading', { name: /campaign is closed/i })).toBeInTheDocument();
    expect(screen.getByText('This campaign has ended.')).toBeInTheDocument();
  });

  it('NETWORK error offers Retry, which re-reads the link (GET only)', async () => {
    renderSite({ state: 'NETWORK' });
    expect(screen.getByRole('heading', { name: /couldn.t load/i })).toBeInTheDocument();
    replies.push(ok(view()));
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('123456')).toBeInTheDocument();
    expect(calls()).toEqual([[`/api/public/scratch/${TOKEN}`, 'GET']]);
  });
});

describe('ScratchMicrosite — details → opened → UPI', () => {
  it('renders transaction details WITHOUT any request; Continue calls POST /opened', async () => {
    renderSite(view());
    expect(screen.getByText('123456')).toBeInTheDocument();
    expect(screen.getByText('******3210')).toBeInTheDocument();
    expect(screen.getByText('Gold')).toBeInTheDocument();
    expect(screen.getByText('14.9')).toBeInTheDocument();
    expect(screen.getByText('Pladis Biscuits')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled(); // M6
    replies.push(ok({ progress: 'OPENED' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByLabelText(/^upi id$/i)).toBeInTheDocument();
    expect(calls()).toEqual([[`/api/public/scratch/${TOKEN}/opened`, 'POST']]);
  });

  it('applies the campaign gradient', () => {
    const { container } = renderSite(view({ campaign: { ...view().campaign, gradient: { from: '#112233', to: '#445566' } } }));
    expect((container.firstChild as HTMLElement).style.background).toMatch(/linear-gradient/);
  });

  it('manual UPI: invalid / mismatched confirm are refused locally; both checkboxes gate submit', async () => {
    renderSite(view({ progress: 'OPENED' }));
    const submit = screen.getByRole('button', { name: /continue to scratch cards/i });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'not a upi' } });
    fireEvent.change(screen.getByLabelText(/confirm upi id/i), { target: { value: 'not a upi' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    tickBoth();
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent(/valid upi id/i);
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'shop@ybl' } });
    fireEvent.change(screen.getByLabelText(/confirm upi id/i), { target: { value: 'shop@okicici' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T&C and UPI-consent are two separate checkboxes with their own ids; BOTH are required', () => {
    renderSite(view({ progress: 'OPENED' }));
    const submit = screen.getByRole('button', { name: /continue to scratch cards/i });
    const terms = termsBox();
    const consent = consentBox();
    expect(terms).not.toBe(consent);
    expect(terms.id).toBeTruthy();
    expect(consent.id).toBeTruthy();
    expect(terms.id).not.toBe(consent.id);
    // the T&C link still points at the campaign's terms URL
    expect(screen.getByRole('link', { name: /terms and conditions/i })).toHaveAttribute('href', 'https://example.com/terms');
    // F-f: the exact accessible name (never "I agree to the ." without the link text)
    expect(screen.getByRole('checkbox', { name: 'I agree to the Terms and Conditions' })).toBe(terms);
    expect(terms).toHaveAccessibleName('I agree to the Terms and Conditions');

    // only T&C ticked → disabled
    fireEvent.click(terms);
    expect(terms).toBeChecked();
    expect(consent).not.toBeChecked();
    expect(submit).toBeDisabled();
    // both ticked → enabled
    fireEvent.click(consent);
    expect(consent).toBeChecked();
    expect(submit).toBeEnabled();
    // untick T&C only → disabled again; consent stays ticked
    fireEvent.click(terms);
    expect(terms).not.toBeChecked();
    expect(consent).toBeChecked();
    expect(submit).toBeDisabled();
    // only consent ticked → still disabled
    fireEvent.click(consent);
    fireEvent.click(consent);
    expect(submit).toBeDisabled();
  });

  it('clicking each label toggles only its own checkbox', () => {
    renderSite(view({ progress: 'OPENED' }));
    const terms = termsBox();
    const consent = consentBox();
    const termsLabel = document.querySelector(`label[for="${terms.id}"]`) as HTMLLabelElement;
    const consentLabel = document.querySelector(`label[for="${consent.id}"]`) as HTMLLabelElement;
    expect(termsLabel).not.toBeNull();
    expect(consentLabel).not.toBeNull();
    expect(document.querySelectorAll(`#${terms.id}`)).toHaveLength(1);
    expect(document.querySelectorAll(`#${consent.id}`)).toHaveLength(1);
    fireEvent.click(consentLabel);
    expect(consent).toBeChecked();
    expect(terms).not.toBeChecked();
    fireEvent.click(termsLabel);
    expect(terms).toBeChecked();
    expect(consent).toBeChecked();
    fireEvent.click(consentLabel);
    expect(consent).not.toBeChecked();
    expect(terms).toBeChecked();
  });

  it('valid UPI posts {upiId, MANUAL, acceptTerms, acceptConsent} and moves to the grid', async () => {
    renderSite(view({ progress: 'OPENED' }));
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'shop@ybl' } });
    fireEvent.change(screen.getByLabelText(/confirm upi id/i), { target: { value: 'shop@ybl' } });
    tickBoth();
    replies.push(ok({ upi: { present: true, maskedUpi: 'sh**@ybl', locked: true }, progress: 'UPI_CAPTURED' }));
    fireEvent.click(screen.getByRole('button', { name: /continue to scratch cards/i }));
    expect(await screen.findAllByRole('button', { name: /tap to scratch/i })).toHaveLength(6);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ upiId: 'shop@ybl', method: 'MANUAL', acceptTerms: true, acceptConsent: true });
  });

  it('a server refusal (UPI owned by another outlet) is shown loudly and the outlet stays on the form', async () => {
    renderSite(view({ progress: 'OPENED' }));
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'shop@ybl' } });
    fireEvent.change(screen.getByLabelText(/confirm upi id/i), { target: { value: 'shop@ybl' } });
    tickBoth();
    replies.push(fail(409, 'This UPI ID is already registered to another outlet in this campaign.'));
    fireEvent.click(screen.getByRole('button', { name: /continue to scratch cards/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/another outlet/);
    expect(screen.getByLabelText(/^upi id$/i)).toBeInTheDocument();
  });

  it('an outlet UPI saved earlier is shown masked and confirmed without retyping', async () => {
    renderSite(view({ progress: 'OPENED', upi: { present: false, maskedUpi: 'sh**@ybl', locked: true } }));
    expect(screen.getByText('sh**@ybl')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^upi id$/i)).toBeNull();
    tickBoth();
    replies.push(ok({ upi: { present: true, maskedUpi: 'sh**@ybl', locked: true }, progress: 'UPI_CAPTURED' }));
    fireEvent.click(screen.getByRole('button', { name: /continue to scratch cards/i }));
    await screen.findAllByRole('button', { name: /tap to scratch/i });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      method: 'MANUAL',
      acceptTerms: true,
      acceptConsent: true,
    });
  });

  it('a POST answered CLOSED switches to the closed screen', async () => {
    renderSite(view());
    replies.push(fail(403, 'This campaign is switched off.', 'CLOSED'));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByRole('heading', { name: /campaign is closed/i })).toBeInTheDocument();
    expect(screen.getByText('This campaign is switched off.')).toBeInTheDocument();
  });

  it('NO_LONGER_VALID (redemption deleted by Gifsy) shows the plain "no longer valid" page, no cards, no retry', () => {
    renderSite({ state: 'NO_LONGER_VALID', message: 'This link is no longer valid.' });
    expect(screen.getByRole('heading', { name: 'This link is no longer valid.' })).toBeInTheDocument();
    // the server message equals the title — shown once, not twice
    expect(screen.getAllByText('This link is no longer valid.')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /continue|retry/i })).toBeNull();
    expect(screen.queryByText(/₹/)).toBeNull();
  });

  it('a POST answered 410 NO_LONGER_VALID switches to the "no longer valid" page', async () => {
    renderSite(view());
    replies.push(fail(410, 'This link is no longer valid.', 'NO_LONGER_VALID'));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByRole('heading', { name: 'This link is no longer valid.' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull();
  });
});

describe('ScratchMicrosite — grid, scratch, reveal, congratulations', () => {
  const scratching = () => view({ progress: 'UPI_CAPTURED', upi: { present: true, maskedUpi: 'sh**@ybl', locked: true } });

  it('6 cards, N scratchable; the amount is NOT in the DOM before the reveal response', async () => {
    renderSite(scratching());
    const cards = screen.getAllByRole('button', { name: /tap to scratch/i });
    expect(cards).toHaveLength(6);
    expect(screen.getByText(/scratch 2 of 6 cards/i)).toBeInTheDocument();
    fireEvent.click(cards[4]);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/₹/)).toBeNull();
    let release!: () => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = () =>
            res({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: { card: { slot: 1, amountPaise: 50000 }, revealed: [{ slot: 1, amountPaise: 50000 }], cardCount: 2, done: false, totalPaise: 50000 },
              }),
            } as Response);
        }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(within(dialog).queryByText(/₹/)).toBeNull(); // in flight — still hidden
    release();
    expect(await within(dialog).findByText('₹500')).toBeInTheDocument();
    expect(calls()).toEqual([[`/api/public/scratch/${TOKEN}/reveal`, 'POST']]);
    fireEvent.click(within(dialog).getByRole('button', { name: /done/i }));
    expect(screen.getAllByRole('button', { name: /tap to scratch/i })).toHaveLength(5);
    expect(screen.getByText('₹500')).toBeInTheDocument();
  });

  it('after the last reveal: remaining cards lock and the congratulations screen shows the total', async () => {
    renderSite({ ...scratching(), revealed: [{ slot: 1, amountPaise: 50000 }], totalRevealedPaise: 50000, progress: 'SCRATCHING' });
    expect(screen.getAllByRole('button', { name: /tap to scratch/i })).toHaveLength(5);
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[0]);
    replies.push(
      ok({
        card: { slot: 2, amountPaise: 2000000 },
        revealed: [
          { slot: 1, amountPaise: 50000 },
          { slot: 2, amountPaise: 2000000 },
        ],
        cardCount: 2,
        done: true,
        totalPaise: 2050000,
      }),
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(await within(dialog).findByText('₹20,000')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /done/i }));
    expect(await screen.findByRole('heading', { name: /congratulations/i })).toBeInTheDocument();
    expect(screen.getByText('₹20,500')).toBeInTheDocument();
    expect(screen.getByText(/paid to your upi within 15 days/i)).toBeInTheDocument();
  });

  it('a concurrent reveal (card null) refreshes from the server list, honestly', async () => {
    renderSite(scratching());
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[0]);
    replies.push(ok({ card: null, revealed: [{ slot: 1, amountPaise: 50000 }], cardCount: 2, done: false, totalPaise: 50000 }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(await within(dialog).findByText(/another window/i)).toBeInTheDocument();
  });

  it('reveal refused CLOSED ⇒ closed screen; no amount shown', async () => {
    renderSite(scratching());
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[0]);
    replies.push(fail(403, 'This campaign has ended.', 'CLOSED'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(await screen.findByRole('heading', { name: /campaign is closed/i })).toBeInTheDocument();
    expect(screen.queryByText(/₹/)).toBeNull();
  });

  it('a reveal network error is shown in the dialog with a retry — not swallowed', async () => {
    renderSite(scratching());
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[0]);
    replies.push(new Error('offline'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/couldn.t reach/i);
    expect(within(dialog).getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  const bodyOf = (i: number) => JSON.parse((fetchMock.mock.calls[i][1] as RequestInit).body as string);

  it('lost reply: "Try again" re-sends the SAME reveal key; a newly opened dialog gets a NEW key', async () => {
    renderSite(scratching());
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[3]);
    const dialog = await screen.findByRole('dialog');
    replies.push(new Error('timeout')); // the server revealed slot 1, but the reply never arrived
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    await within(dialog).findByRole('alert');
    replies.push(ok({ card: { slot: 1, amountPaise: 50000 }, revealed: [{ slot: 1, amountPaise: 50000 }], cardCount: 2, done: false, totalPaise: 50000 }));
    fireEvent.click(within(dialog).getByRole('button', { name: /try again/i }));
    expect(await within(dialog).findByText('₹500')).toBeInTheDocument();
    const k1 = bodyOf(0).revealKey;
    expect(k1).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect(bodyOf(1).revealKey).toBe(k1);
    fireEvent.click(within(dialog).getByRole('button', { name: /done/i }));
    // the card landed where the outlet tapped (position 4), and only once
    expect(screen.getByRole('group', { name: 'Card 4: ₹500' })).toBeInTheDocument();
    expect(screen.getAllByText('₹500')).toHaveLength(1);

    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[0]);
    const d2 = await screen.findByRole('dialog');
    replies.push(ok({ card: { slot: 2, amountPaise: 10000 }, revealed: [{ slot: 1, amountPaise: 50000 }, { slot: 2, amountPaise: 10000 }], cardCount: 2, done: true, totalPaise: 60000 }));
    fireEvent.click(within(d2).getByRole('button', { name: /tap to reveal/i }));
    expect(await within(d2).findByText('₹100')).toBeInTheDocument();
    expect(bodyOf(2).revealKey).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect(bodyOf(2).revealKey).not.toBe(k1);
  });

  it('the grid shows EVERY card in the server list — a revealed card missing from the grid is never under-shown', async () => {
    renderSite({ ...scratching(), cardCount: 3 });
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[4]);
    const dialog = await screen.findByRole('dialog');
    replies.push(new Error('timeout'));
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    await within(dialog).findByRole('alert');
    // e.g. an earlier dialog's reveal whose reply was lost: the server list has slot 1 too, the answer card is slot 2
    replies.push(
      ok({
        card: { slot: 2, amountPaise: 10000 },
        revealed: [
          { slot: 1, amountPaise: 50000 },
          { slot: 2, amountPaise: 10000 },
        ],
        cardCount: 3,
        done: false,
        totalPaise: 60000,
      }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: /try again/i }));
    expect(await within(dialog).findByText('₹100')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /done/i }));
    expect(screen.getByRole('group', { name: 'Card 5: ₹100' })).toBeInTheDocument(); // the tapped position
    expect(screen.getByRole('group', { name: 'Card 1: ₹500' })).toBeInTheDocument(); // the missing one, first free
    expect(screen.getAllByRole('button', { name: /tap to scratch/i })).toHaveLength(4);
    expect(screen.getByText(/scratched: 2 \/ 3/i)).toBeInTheDocument();
  });

  it('a nothing-left answer (card null) shows every revealed card without moving the ones already shown', async () => {
    renderSite({ ...scratching(), revealed: [{ slot: 1, amountPaise: 50000 }], totalRevealedPaise: 50000, progress: 'SCRATCHING', cardCount: 3 });
    fireEvent.click(screen.getAllByRole('button', { name: /tap to scratch/i })[2]);
    const dialog = await screen.findByRole('dialog');
    replies.push(
      ok({
        card: null,
        revealed: [
          { slot: 1, amountPaise: 50000 },
          { slot: 2, amountPaise: 10000 },
          { slot: 3, amountPaise: 20000 },
        ],
        cardCount: 3,
        done: true,
        totalPaise: 80000,
      }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(await within(dialog).findByText(/no new card was revealed here/i)).toBeInTheDocument();
    expect(within(dialog).queryByText(/₹/)).toBeNull();
  });

  it('opening a link whose cards are all scratched shows an "already scratched" summary, not a fake success', () => {
    renderSite({
      ...scratching(),
      progress: 'SCRATCHED',
      revealed: [
        { slot: 1, amountPaise: 50000 },
        { slot: 2, amountPaise: 10000 },
      ],
      totalRevealedPaise: 60000,
    });
    expect(screen.getByRole('heading', { name: /already scratched/i })).toBeInTheDocument();
    expect(screen.getByText('₹600')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tap to scratch/i })).toBeNull();
  });
});

describe('done screen after payment (owner 2026-12-04)', () => {
  const doneView = (payout?: PublicView['payout']) =>
    view({
      cardCount: 2,
      progress: 'SCRATCHED',
      upi: { present: true, maskedUpi: 'sh****as@upi', locked: true },
      revealed: [{ slot: 1, amountPaise: 5000 }, { slot: 2, amountPaise: 10000 }],
      totalRevealedPaise: 15000,
      ...(payout ? { payout } : {}),
    });

  it('nothing paid yet ⇒ the campaign promise (no "paid" claim)', () => {
    renderSite(doneView({ paidCards: 0, paidPaise: 0, lastPaidOn: null }));
    expect(screen.getByText('Paid to your UPI within 15 days of approval.')).toBeInTheDocument();
    expect(screen.queryByTestId('payout-paid')).toBeNull();
  });

  it('everything paid ⇒ "₹150 paid to your UPI ID on 3 Dec 2026", the promise is gone', () => {
    renderSite(doneView({ paidCards: 2, paidPaise: 15000, lastPaidOn: '2026-12-03' }));
    expect(screen.getByTestId('payout-paid')).toHaveTextContent(/₹150.*paid to your UPI ID on 3 Dec 2026\./);
    expect(screen.queryByText(/within 15 days/)).toBeNull();
  });

  it('part paid ⇒ what was paid + the promise for the rest', () => {
    renderSite(doneView({ paidCards: 1, paidPaise: 5000, lastPaidOn: '2026-12-03' }));
    expect(screen.getByTestId('payout-paid')).toHaveTextContent(/₹50.*paid to your UPI ID on 3 Dec 2026\./);
    expect(screen.getByText(/The rest: Paid to your UPI within 15 days of approval\./)).toBeInTheDocument();
  });

  it('an older API without `payout` ⇒ the promise, unchanged', () => {
    renderSite(doneView());
    expect(screen.getByText('Paid to your UPI within 15 days of approval.')).toBeInTheDocument();
  });
});

describe('ScratchMicrosite — "Hide the tier from reps and outlets" (owner 2026-12-07)', () => {
  it('club null ⇒ no Club row and no tier name anywhere on the page', () => {
    const { container } = renderSite(view({ club: null }));
    expect(screen.getByText('123456')).toBeInTheDocument();
    expect(screen.queryByText('Club')).toBeNull();
    expect(container.textContent).not.toMatch(/Gold|Club/);
  });
});

describe('ScratchMicrosite — the campaign measure (owner 2026-12-17, Pladis)', () => {
  it('VALUE_INR ⇒ "Purchase value added" in ₹ (this redemption\'s increase); no "Cases bought"', () => {
    renderSite(view({ measure: 'VALUE_INR', casesBought: '115000.5' } as Partial<PublicView>));
    expect(screen.getByText('Purchase value added')).toBeInTheDocument();
    expect(screen.getByText('₹1,15,000.50')).toBeInTheDocument();
    expect(screen.queryByText('Cases bought')).toBeNull();
  });
  it('no measure (CASES) ⇒ "Cases bought" exactly as before', () => {
    renderSite(view());
    expect(screen.getByText('Cases bought')).toBeInTheDocument();
    expect(screen.getByText('14.9')).toBeInTheDocument();
    expect(screen.queryByText(/Purchase value/)).toBeNull();
  });
});

describe('client logo (Brand Assets → Wordmark (colour))', () => {
  const logo = { src: '/api/public/branding-assets?key=x.png', alt: 'Pladis India' };

  it('shows on the page and on a problem screen; no logo uploaded → none', () => {
    const { unmount } = render(<ScratchMicrosite token={TOKEN} initial={view()} logo={logo} />);
    expect(screen.getByRole('img', { name: 'Pladis India' })).toHaveAttribute('src', logo.src);
    unmount();
    const second = render(<ScratchMicrosite token={TOKEN} initial={{ state: 'INVALID' }} logo={logo} />);
    expect(screen.getByRole('img', { name: 'Pladis India' })).toBeInTheDocument();
    second.unmount();
    renderSite(view());
    expect(screen.queryByRole('img', { name: 'Pladis India' })).toBeNull();
  });

  it('a logo that fails to load disappears together with its white plate', () => {
    render(<ScratchMicrosite token={TOKEN} initial={view()} logo={logo} />);
    const img = screen.getByRole('img', { name: 'Pladis India' });
    const plate = img.parentElement!;
    fireEvent.error(img);
    expect(img).not.toBeInTheDocument();
    expect(plate).not.toBeInTheDocument();
  });
});
