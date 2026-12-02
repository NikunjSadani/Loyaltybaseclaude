/// <reference types="vitest/globals" />
/**
 * Client admin Settings → "Daily payout-tracker email" (owner 2026-12-02: the client's own admin may edit the
 * recipients). Shown only to CLIENT_ADMIN (or an assumed Gifsy Admin), and only when the client HAS the daily email.
 * Run: npx vitest run src/app/admin/settings/__tests__/payout-tracker-card.test.tsx
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const roleRef: { current: string } = { current: 'CLIENT_ADMIN' };
vi.mock('@/lib/auth-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-client')>();
  return {
    ...actual,
    getStoredUser: () => ({ id: 'u1', name: 'Admin', role: roleRef.current, phone: '900' }),
    getAssumedBrand: () => null,
  };
});
vi.mock('@/lib/auth-actions', () => ({ getAssumedContext: vi.fn(async () => ({ brandName: null })) }));

import SettingsPage from '../page';

const TRACKER = {
  slug: 'bajaj', configured: true, enabled: true, recipients: ['a@bajaj.com'], cc: [], sendTimeIst: '10:00',
  days: [1, 2, 3, 4, 5, 6], sendOnHolidays: true, parseError: null, problems: [], updatedAt: new Date().toISOString(),
  version: 'v1', canEdit: true, maxTotalRecipients: 1000, lastChange: null,
};
const respond = (data: unknown) => Promise.resolve({ status: 200, ok: true, text: async () => JSON.stringify({ success: true, data }), json: async () => ({ success: true, data }) });

function stubFetch(tracker: unknown) {
  const fetchMock = vi.fn((url: string) => (String(url) === '/api/admin/payout-tracker' ? respond(tracker) : Promise.reject(new Error('no server in test'))));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Admin Settings → Daily payout-tracker email', () => {
  beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); roleRef.current = 'CLIENT_ADMIN'; });

  it('CLIENT_ADMIN of a client with the daily email: the card shows the lists and client wording', async () => {
    stubFetch(TRACKER);
    render(<SettingsPage />);
    expect(await screen.findByTestId('tracker-client-card')).toBeInTheDocument();
    expect(screen.getByTestId('tracker-summary')).toHaveTextContent('On · 10:00 IST · Mon–Sat · 1 recipient');
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('contact your Gifsy team');
    expect(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' })).toBeInTheDocument();
  });

  it('CLIENT_ADMIN of a client WITHOUT the daily email (e.g. Deoleo): nothing is shown', async () => {
    const fetchMock = stubFetch({ ...TRACKER, configured: false, recipients: [], version: null, updatedAt: null });
    render(<SettingsPage />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/admin/payout-tracker')).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('tracker-client-card')).toBeNull();
    expect(screen.queryByText('Daily payout-tracker email')).toBeNull();
  });

  it('MIS_USER (and other roles) never get the card or the request', async () => {
    roleRef.current = 'MIS_USER';
    const fetchMock = stubFetch(TRACKER);
    render(<SettingsPage />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('tracker-client-card')).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/admin/payout-tracker')).toBe(false);
  });
});
