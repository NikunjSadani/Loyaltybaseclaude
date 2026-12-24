/// <reference types="vitest/globals" />
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BrandWordmark } from '../BrandWordmark';

afterEach(() => vi.restoreAllMocks());

describe('BrandWordmark', () => {
  it('an image that had already failed before React attached (no error event) → the fallback', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(0);
    Object.defineProperty(HTMLImageElement.prototype, 'currentSrc', { configurable: true, get: () => 'http://x/w.png' });
    try {
      render(<BrandWordmark src="/w.png" alt="Pladis" fallback={<p>Name</p>} />);
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.getByText('Name')).toBeInTheDocument();
    } finally {
      delete (HTMLImageElement.prototype as { currentSrc?: string }).currentSrc;
    }
  });
  it('blank url → the fallback', () => {
    render(<BrandWordmark src="  " alt="Pladis" fallback={<p>Name</p>} />);
    expect(screen.getByText('Name')).toBeInTheDocument();
  });
});
