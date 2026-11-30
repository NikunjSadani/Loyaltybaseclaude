/// <reference types="vitest/globals" />
/**
 * ScratchCardModal (design §7.2) — runtime walkthrough #2 F-d: once the card is revealed, the leftover coating and its
 * "Scratch here!" text must be gone completely (pixels wiped + canvas faded out and hidden by inline style), so only
 * "You won ₹X" shows. Before the reveal the coating covers the card and the amount is not in the DOM (D1′).
 * Run: npx vitest run src/components/scratch/__tests__/scratch-card-modal.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ScratchCardModal, type RevealPhase } from '../ScratchCardModal';

function fakeCtx() {
  return {
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    clearRect: vi.fn(),
    getImageData: vi.fn(),
    fillStyle: '',
    font: '',
    textAlign: 'left',
    globalCompositeOperation: 'source-over',
  };
}

let ctx: ReturnType<typeof fakeCtx>;
beforeEach(() => {
  ctx = fakeCtx();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ctx) as unknown as HTMLCanvasElement['getContext']);
});
afterEach(() => vi.restoreAllMocks());

const props = {
  gradient: { from: '#FFD54F', to: '#FF8A65' },
  payoutPromiseText: 'Paid within 7 days.',
  refCode: 'SC-PL25-000001',
  onThreshold: vi.fn(),
  onClose: vi.fn(),
};
const modal = (phase: RevealPhase) => <ScratchCardModal {...props} phase={phase} />;

describe('ScratchCardModal — coating cleared on reveal (F-d)', () => {
  it('before the reveal: the coating covers the card (with "Scratch here!") and no amount is in the DOM', () => {
    render(modal({ kind: 'scratching' }));
    const coating = screen.getByTestId('scratch-coating');
    expect(coating).toHaveAttribute('data-state', 'covered');
    expect(coating.style.opacity).toBe('1');
    expect(coating.style.visibility).toBe('visible');
    expect(ctx.fillText).toHaveBeenCalledWith('Scratch here!', expect.any(Number), expect.any(Number));
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(screen.queryByText(/You won/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/₹/);
  });

  it('on reveal: every coating pixel is wiped and the canvas is faded out + hidden — only "You won ₹X" shows', () => {
    const { rerender } = render(modal({ kind: 'scratching' }));
    rerender(modal({ kind: 'revealing' }));
    expect(ctx.clearRect).not.toHaveBeenCalled(); // still covered while the server answers
    rerender(modal({ kind: 'revealed', amountPaise: 5000 }));
    const coating = screen.getByTestId('scratch-coating') as HTMLCanvasElement;
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, coating.width, coating.height);
    expect(ctx.globalCompositeOperation).toBe('source-over');
    expect(coating).toHaveAttribute('data-state', 'cleared');
    expect(coating.style.opacity).toBe('0');
    expect(coating.style.visibility).toBe('hidden');
    expect(coating.style.pointerEvents).toBe('none');
    expect(screen.getByText('You won')).toBeTruthy();
    expect(screen.getByText('₹50')).toBeTruthy();
  });

  it('revealed in another window (raced): the coating is cleared too', () => {
    const { rerender } = render(modal({ kind: 'scratching' }));
    rerender(modal({ kind: 'raced' }));
    expect(ctx.clearRect).toHaveBeenCalled();
    expect(screen.getByTestId('scratch-coating').style.visibility).toBe('hidden');
  });
});
