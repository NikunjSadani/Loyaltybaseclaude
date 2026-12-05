/// <reference types="vitest/globals" />
/**
 * Gifsy Settings → New-outlet cut-off card (Same-store growth split). Round-trip through the REAL gifsy-settings client
 * (only the HTTP layer is mocked): loads the server value, saves { key: 'newOutletCutoffDate', value }, clears to '',
 * shows the server's refusal, and is read-only for a non-Gifsy admin. Dates are fixed past values (no future dates).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

let serverCutoff: string | null = null;
const getMock = vi.fn(async () => ({ success: true, data: { newOutletCutoffDate: serverCutoff } }));
const putMock = vi.fn(async (_url: string, _body: unknown) => ({ success: true, data: {} }) as { success: boolean; data?: unknown; error?: string });
vi.mock('@/lib/api-client', () => ({
  api: {
    get: (...a: unknown[]) => getMock(...(a as [])),
    put: (...a: unknown[]) => putMock(...(a as [string, unknown])),
  },
}));

import { NewOutletCutoffCard, isRealYmd, istTodayYmd } from '../new-outlet-cutoff-card';
import { getGifsySettings } from '@/lib/gifsy-settings';

beforeEach(() => {
  localStorage.clear();
  getMock.mockClear();
  putMock.mockClear();
  serverCutoff = null;
});

describe('NewOutletCutoffCard', () => {
  it('NC1: not set → "not set" copy; a Gifsy Admin saves a date → PUT newOutletCutoffDate; cache updated', async () => {
    render(<NewOutletCutoffCard isGifsyAdmin />);
    expect(await screen.findByText(/Current: not set/)).toBeInTheDocument();
    expect(getMock).toHaveBeenCalled();
    const input = screen.getByTestId('new-outlet-cutoff-input');
    expect(input).toHaveValue('');
    expect(screen.getByTestId('new-outlet-cutoff-save')).toBeDisabled(); // nothing changed yet
    fireEvent.change(input, { target: { value: '2026-05-01' } });
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-save'));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/api/admin/settings', { key: 'newOutletCutoffDate', value: '2026-05-01' }));
    expect(await screen.findByTestId('new-outlet-cutoff-saved')).toBeInTheDocument();
    expect(screen.getByTestId('new-outlet-cutoff-current')).toHaveTextContent('Current: 1 May 2026');
    expect(getGifsySettings().newOutletCutoffDate).toBe('2026-05-01');
  });

  it('NC2: loads the stored date; Clear + Save sends "" (no cut-off)', async () => {
    serverCutoff = '2026-05-01';
    render(<NewOutletCutoffCard isGifsyAdmin />);
    await waitFor(() => expect(screen.getByTestId('new-outlet-cutoff-input')).toHaveValue('2026-05-01'));
    expect(screen.getByTestId('new-outlet-cutoff-current')).toHaveTextContent('Current: 1 May 2026');
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-clear'));
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-save'));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/api/admin/settings', { key: 'newOutletCutoffDate', value: '' }));
    expect(await screen.findByText(/Current: not set/)).toBeInTheDocument();
  });

  it('NC3: the server refuses → its message is shown, the saved value is unchanged', async () => {
    putMock.mockResolvedValueOnce({ success: false, error: 'The new-outlet cut-off must be a real date written YYYY-MM-DD' });
    render(<NewOutletCutoffCard isGifsyAdmin />);
    await screen.findByText(/Current: not set/);
    fireEvent.change(screen.getByTestId('new-outlet-cutoff-input'), { target: { value: '2026-04-30' } });
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-save'));
    expect(await screen.findByTestId('new-outlet-cutoff-error')).toHaveTextContent('must be a real date written YYYY-MM-DD');
    expect(screen.getByTestId('new-outlet-cutoff-current')).toHaveTextContent('not set');
  });

  it('NC4: a client admin sees the value read-only (no Save / Clear)', async () => {
    serverCutoff = '2026-05-01';
    render(<NewOutletCutoffCard isGifsyAdmin={false} />);
    await waitFor(() => expect(screen.getByTestId('new-outlet-cutoff-current')).toHaveTextContent('Current: 1 May 2026'));
    expect(screen.getByTestId('new-outlet-cutoff-input')).toBeDisabled();
    expect(screen.queryByTestId('new-outlet-cutoff-save')).not.toBeInTheDocument();
    expect(screen.getByText('The new-outlet cut-off is a Gifsy-operated setting — only a Gifsy Admin can change it.')).toBeInTheDocument();
  });

  it('NC6: a date after today (IST) is refused on screen with a clear message and never sent', async () => {
    render(<NewOutletCutoffCard isGifsyAdmin />);
    await screen.findByText(/Current: not set/);
    const tomorrow = istTodayYmd(new Date(Date.now() + 86_400_000));
    const input = screen.getByTestId('new-outlet-cutoff-input');
    expect(input).toHaveAttribute('max', istTodayYmd());
    fireEvent.change(input, { target: { value: tomorrow } });
    expect(screen.getByTestId('new-outlet-cutoff-future')).toHaveTextContent("can't be in the future");
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-save'));
    expect(await screen.findByTestId('new-outlet-cutoff-error')).toHaveTextContent("can't be in the future");
    expect(putMock).not.toHaveBeenCalled();
  });

  it('NC7: the server future-date 400 is shown verbatim', async () => {
    putMock.mockResolvedValueOnce({ success: false, error: "The new-outlet cut-off can't be in the future (today is 2026-12-05)." });
    render(<NewOutletCutoffCard isGifsyAdmin />);
    await screen.findByText(/Current: not set/);
    fireEvent.change(screen.getByTestId('new-outlet-cutoff-input'), { target: { value: istTodayYmd() } });
    fireEvent.click(screen.getByTestId('new-outlet-cutoff-save'));
    expect(await screen.findByTestId('new-outlet-cutoff-error')).toHaveTextContent("can't be in the future");
  });

  it('NC5: date validation mirrors the backend (real calendar dates only)', () => {
    expect(isRealYmd('2026-05-01')).toBe(true);
    expect(isRealYmd('2024-02-29')).toBe(true);
    expect(isRealYmd('2026-02-30')).toBe(false);
    expect(isRealYmd('01/05/2026')).toBe(false);
  });
});
