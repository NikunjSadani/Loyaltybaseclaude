/**
 * Scheme broadcast — role gate + honest history (staging 2026-12-16).
 *   BA1  GIFSY_STAFF (e.g. Project Manager): the standard P6 AccessDenied panel, NO form / Send button, and the
 *        broadcast endpoints are never called (the backend is @Roles('GIFSY_ADMIN') — every call would 403).
 *   BA2  GIFSY_ADMIN: the form + Send are shown and the history loads.
 *   BA3  a FAILED history read (403) is shown as an error with Retry — never as "No broadcasts sent yet".
 *   BA4  an EMPTY history (success, []) still reads "No broadcasts sent yet".
 */
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...p}>{children}</a>,
}));
vi.mock('react', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('react');
  return {
    ...actual,
    use: (val: unknown) =>
      val && typeof val === 'object' && 'then' in (val as object) ? { id: 'SCH1' } : actual.use(val as never),
  };
});

const listBroadcasts = vi.fn();
vi.mock('@/lib/schemes', () => ({
  schemeApi: {
    listBroadcasts: (...a: unknown[]) => listBroadcasts(...a),
    previewBroadcast: vi.fn(),
    broadcast: vi.fn(),
  },
}));

const stored = { role: 'GIFSY_ADMIN' as string };
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: stored.role }),
}));
// Staff permission fetch (/api/auth/me) — the page's decision does not depend on it, but the hook may call it.
vi.mock('@/lib/api-client', () => ({
  api: { get: vi.fn(() => Promise.resolve({ success: true, data: { permissions: ['schemes:read', 'schemes:write'] } })) },
}));

import { __resetPermissionsForTests } from '@/lib/use-permissions';
import BroadcastPage from '../page';

const params = Promise.resolve({ id: 'SCH1' });

beforeEach(() => {
  vi.clearAllMocks();
  __resetPermissionsForTests();
  stored.role = 'GIFSY_ADMIN';
});

describe('Scheme broadcast — role gate + history', () => {
  it('BA1: GIFSY_STAFF sees AccessDenied, no Send button, and no broadcast endpoint is called', async () => {
    stored.role = 'GIFSY_STAFF';
    render(<BroadcastPage params={params} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/don.t have permission/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/only be sent by a Gifsy Admin/);
    expect(screen.queryByRole('button', { name: /send broadcast/i })).toBeNull();
    expect(screen.queryByText(/No broadcasts sent yet/)).toBeNull();
    expect(listBroadcasts).not.toHaveBeenCalled();
  });

  it('BA2: GIFSY_ADMIN sees the form + Send and the history loads', async () => {
    listBroadcasts.mockResolvedValue({ success: true, data: { broadcasts: [] } });
    render(<BroadcastPage params={params} />);
    expect(await screen.findByRole('button', { name: /send broadcast/i })).not.toBeDisabled();
    await waitFor(() => expect(listBroadcasts).toHaveBeenCalledWith('SCH1'));
  });

  it('BA3: a 403 history read shows an error + Retry, never "No broadcasts sent yet"', async () => {
    listBroadcasts.mockResolvedValueOnce({ success: false, status: 403, error: 'Forbidden. Required: GIFSY_ADMIN' });
    render(<BroadcastPage params={params} />);
    const err = await screen.findByTestId('broadcast-history-error');
    expect(err).toHaveTextContent(/Couldn.t load the send history: Forbidden/);
    expect(screen.queryByText(/No broadcasts sent yet/)).toBeNull();
    listBroadcasts.mockResolvedValueOnce({ success: true, data: { broadcasts: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No broadcasts sent yet/)).toBeInTheDocument();
    expect(screen.queryByTestId('broadcast-history-error')).toBeNull();
  });

  it('BA4: an empty history reads "No broadcasts sent yet"', async () => {
    listBroadcasts.mockResolvedValue({ success: true, data: { broadcasts: [] } });
    render(<BroadcastPage params={params} />);
    expect(await screen.findByText(/No broadcasts sent yet/)).toBeInTheDocument();
  });
});
