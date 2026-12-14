/**
 * RequireAuth keeps where a signed-out user was going (`/auth/login?next=<path+query>`).
 * "Signed out" = no stored user AND GET /api/auth/me answers 401 AND the one silent refresh answers 401
 * (a live cookie is stored + reloaded instead — see require-auth-hydrate.test.tsx).
 * Run: npx vitest run src/components/auth/__tests__/require-auth-next.test.tsx
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace, push: vi.fn() }) }));
vi.mock('@/lib/auth-client', () => ({
  getStoredUser: () => null,
  getRoleHome: () => '/auth/login',
  storedUserFromAuthMe: vi.fn(),
  PORTAL_ROLES: { partner: [] },
}));

import { RequireAuth, __resetRequireAuthForTests } from '../require-auth';

beforeEach(() => {
  replace.mockReset();
  __resetRequireAuthForTests();
  window.history.replaceState(null, '', '/admin/tickets?ticket=t1');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RequireAuth return-to', () => {
  it('a signed-out visit to a deep link redirects to login carrying ?next=', async () => {
    render(<RequireAuth><p>secret</p></RequireAuth>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/auth/login?next=%2Fadmin%2Ftickets%3Fticket%3Dt1'));
  });
});
