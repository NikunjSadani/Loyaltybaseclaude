/// <reference types="vitest/globals" />
/**
 * Outlet page — UI/UX audit fixes: reveal timeout + Close while revealing (a late answer never drives a newer
 * dialog), no HTTP codes, honest REPLACED / CLOSED copy, a disabled UPI submit says why, stale errors clear, the
 * scratch dialog traps focus / closes on Escape / announces the result, named grid cards, readable text on any
 * gradient.
 * Run: npx vitest run src/components/scratch/__tests__/scratch-ux-audit.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { ScratchMicrosite } from '../ScratchMicrosite';
import { ScratchCardModal } from '../ScratchCardModal';
import { REVEAL_TIMEOUT_MS, TIMEOUT_MESSAGE, type PublicView } from '../scratch-public-api';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';

function view(over: Partial<PublicView> = {}): PublicView {
  return {
    state: 'OK',
    clientSlug: 'pladisindia',
    campaign: {
      name: 'Diwali Bonanza',
      productLabel: 'Pladis Biscuits',
      gradient: { from: '#F8BBD0', to: '#D1C4E9' },
      termsUrl: null,
      payoutPromiseText: null,
      live: true,
      endsAt: new Date(Date.now() + 86400000).toISOString(),
    },
    ref: 'SC-DIW-000001',
    outletCode: '123456',
    outletName: 'Sharma General Stores and Provisions, Main Bazaar Road, Near the Old Temple',
    maskedMobile: '******3210',
    club: 'Gold',
    casesBought: '14.9',
    cardCount: 2,
    gridSize: 6,
    progress: 'UPI_CAPTURED',
    upi: { present: true, maskedUpi: 'sh**@ybl', locked: true },
    revealed: [],
    totalRevealedPaise: 0,
    ...over,
  };
}

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reveal: timeout, Close while revealing, late answers', () => {
  it('a reveal that never answers ends in an error with Try again after the timeout', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_u: string, init?: RequestInit) =>
        new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))),
    );
    render(<ScratchMicrosite token={TOKEN} initial={view()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Card 1: tap to scratch' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    expect(within(dialog).getByText(/revealing your reward/i)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument(); // never trapped
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVEAL_TIMEOUT_MS + 10);
    });
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TIMEOUT_MESSAGE);
    expect(within(dialog).getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('closing while revealing: the late answer lands on the grid, not in a dialog opened since', async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = () =>
            res(
              json(200, {
                success: true,
                data: { card: { slot: 1, amountPaise: 50000 }, revealed: [{ slot: 1, amountPaise: 50000 }], cardCount: 2, done: false, totalPaise: 50000 },
              }),
            );
        }),
    );
    render(<ScratchMicrosite token={TOKEN} initial={view()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Card 3: tap to scratch' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /tap to reveal/i }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    // Opens another card before the first answer arrives.
    fireEvent.click(screen.getByRole('button', { name: 'Card 5: tap to scratch' }));
    const second = screen.getByRole('dialog');
    await act(async () => {
      release();
    });
    expect(within(second).queryByText(/₹/)).toBeNull(); // the second dialog is still covered
    expect(within(second).getByRole('button', { name: /tap to reveal/i })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Card 3: ₹500' })).toBeInTheDocument();
  });
});

describe('outlet copy', () => {
  it('an error without a server message never shows the HTTP code', async () => {
    fetchMock.mockResolvedValueOnce(json(502, null));
    render(<ScratchMicrosite token={TOKEN} initial={view()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Card 1: tap to scratch' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /tap to reveal/i }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/something went wrong/i);
    expect(alert.textContent).not.toMatch(/\d{3}/);
  });

  it('REPLACED (from a POST) shows the server message and what to do without a new message', async () => {
    fetchMock.mockResolvedValueOnce(json(410, { success: false, error: 'A newer link was sent on 30 Nov.', details: { state: 'REPLACED' } }));
    render(<ScratchMicrosite token={TOKEN} initial={view({ progress: 'LINK_SENT' })} />);
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByRole('heading', { name: /link has been replaced/i })).toBeInTheDocument();
    expect(screen.getByText('A newer link was sent on 30 Nov.')).toBeInTheDocument();
    expect(screen.getByText(/if you did not get a new message, contact your sales representative/i)).toBeInTheDocument();
  });

  it('CLOSED never implies the outlet lost what it scratched — nor promises payment before head office approves', () => {
    render(<ScratchMicrosite token={TOKEN} initial={{ state: 'CLOSED', reason: 'ENDED', message: 'This campaign has ended.' }} />);
    expect(screen.getByText('This campaign has ended.')).toBeInTheDocument();
    expect(screen.getByText('Rewards you already scratched will still be processed, and paid if the company approves them.')).toBeInTheDocument();
    expect(screen.queryByText(/will still be paid\.$/)).toBeNull(); // no unconditional payment promise (HO can reject a card)
    expect(screen.queryByText(/can no longer be claimed/i)).toBeNull();
  });

  it("the outlet's own name is shown in full (not truncated)", () => {
    render(<ScratchMicrosite token={TOKEN} initial={view({ progress: 'LINK_SENT' })} />);
    const name = screen.getByText(/Sharma General Stores/);
    expect(name.className).not.toMatch(/truncate/);
    expect(name.className).toMatch(/break-words/);
  });
});

describe('UPI step', () => {
  const opened = () => view({ progress: 'OPENED', upi: { present: false, maskedUpi: null, locked: false } });

  it('a disabled submit says why', () => {
    render(<ScratchMicrosite token={TOKEN} initial={opened()} />);
    const submit = screen.getByRole('button', { name: /continue to scratch cards/i });
    expect(submit).toBeDisabled();
    expect(screen.getByText(/tick both boxes above to continue/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /terms and conditions/i }));
    expect(screen.getByText(/reward is paid to this upi id to continue/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /reward .*will be paid to this upi id/i }));
    expect(screen.queryByText(/to continue\.$/i)).toBeNull();
    expect(submit).toBeEnabled();
  });

  it('a server refusal is cleared once the outlet edits the UPI ID', async () => {
    fetchMock.mockResolvedValueOnce(json(409, { success: false, error: 'This UPI ID is already registered to another outlet.' }));
    render(<ScratchMicrosite token={TOKEN} initial={opened()} />);
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'shop@ybl' } });
    fireEvent.change(screen.getByLabelText(/confirm upi id/i), { target: { value: 'shop@ybl' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /terms and conditions/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /reward .*will be paid to this upi id/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue to scratch cards/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/another outlet/);
    fireEvent.change(screen.getByLabelText(/^upi id$/i), { target: { value: 'shop2@ybl' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('scratch dialog accessibility', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as unknown as HTMLCanvasElement['getContext']);
  });
  afterEach(() => vi.restoreAllMocks());
  const base = { gradient: { from: '#F8BBD0', to: '#D1C4E9' }, payoutPromiseText: null, refCode: 'SC-1', onThreshold: vi.fn() };

  it('focus moves into the dialog, Tab stays inside, Escape closes', () => {
    const onClose = vi.fn();
    render(<ScratchCardModal {...base} phase={{ kind: 'scratching' }} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    const buttons = within(dialog).getAllByRole('button');
    buttons[buttons.length - 1].focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the result is in a polite live region', () => {
    render(<ScratchCardModal {...base} phase={{ kind: 'revealed', amountPaise: 5000 }} onClose={vi.fn()} />);
    const live = screen.getByTestId('scratch-result');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('You won₹50');
  });

  it('dark gradient ⇒ the title is white', () => {
    render(<ScratchCardModal {...base} gradient={{ from: '#1A237E', to: '#4A148C' }} phase={{ kind: 'scratching' }} onClose={vi.fn()} />);
    expect(screen.getByRole('heading').className).toMatch(/text-white/);
  });
});

describe('page text on the gradient', () => {
  it('a dark saved gradient gets white headings; the default gets dark ones', () => {
    const { unmount } = render(
      <ScratchMicrosite token={TOKEN} initial={view({ campaign: { ...view().campaign, gradient: { from: '#1A237E', to: '#4A148C' } } })} />,
    );
    expect(screen.getByRole('heading', { name: 'Scratch & Win!' }).className).toMatch(/text-white/);
    unmount();
    render(<ScratchMicrosite token={TOKEN} initial={view()} />);
    expect(screen.getByRole('heading', { name: 'Scratch & Win!' }).className).toMatch(/text-purple-900/);
  });

  it('grid cards are named Card 1…6 and emoji are hidden from screen readers', () => {
    render(<ScratchMicrosite token={TOKEN} initial={view()} />);
    for (let i = 1; i <= 6; i++) expect(screen.getByRole('button', { name: `Card ${i}: tap to scratch` })).toBeInTheDocument();
    expect(screen.getAllByText('👆').every((e) => e.getAttribute('aria-hidden') === 'true')).toBe(true);
  });
});
