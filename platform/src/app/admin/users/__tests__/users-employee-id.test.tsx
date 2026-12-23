/// <reference types="vitest/globals" />
/**
 * Admin User Accounts page — search by sales EMPLOYEE ID (owner 2026-12-22).
 *
 * EID1: the search box placeholder + label mention employee ID
 * EID2: typing an employee code sends it to the API as the `search` param (server-side,
 *       pagination-safe — the API matches SalesUser.employeeCode case-insensitively)
 * EID3: a sales employee's row shows "Employee ID: <code>"; admin rows and vacant-position
 *       logins (code already in their label) do not get the extra line
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach } from 'vitest';

const mockSession = { role: 'GIFSY_ADMIN', name: 'Op', userId: 'self-op', canManageSchemes: true };
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => mockSession }));
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ branding: { displayName: 'Bajaj Consumer Care' } }),
}));
vi.mock('@/lib/auth-client', () => ({ getAssumedBrand: () => 'Bajaj Consumer Care' }));
// Non-staff caller: the permission layer is inert (ready, has() always true).
vi.mock('@/lib/use-permissions', () => ({
  STAFF_ROLE: 'GIFSY_STAFF',
  usePermissions: () => ({ role: 'GIFSY_ADMIN', permissions: [], ready: true, error: false, has: () => true, retry: () => {} }),
}));

import AdminUsersPage from '../page';

const USERS = [
  { id: 'a1', name: 'Priya Sharma', email: null, phone: '9830011252', role: 'CLIENT_ADMIN', status: 'ACTIVE', outletCode: null, additionalOutletCount: 0 },
  {
    id: 's1', name: 'Rahul ISR', email: null, phone: '9900000051', role: 'SALES_ISR', status: 'ACTIVE', outletCode: null, additionalOutletCount: 0,
    salesUser: { id: 'su1', employeeCode: 'PUNE101', hierarchyLevelId: 'l1', reportingToId: null, hierarchyLevel: { name: 'ISR' } },
  },
  {
    id: 'v1', name: '(vacant) PUNE102', email: null, phone: '__vacant__:PUNE102', role: 'SALES_ISR', status: 'INACTIVE', outletCode: null, additionalOutletCount: 0,
    salesUser: { id: 'su2', employeeCode: 'PUNE102', hierarchyLevelId: 'l1', reportingToId: null },
  },
];

function installFetch() {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    calls.push(url);
    const body = url.startsWith('/api/admin/users')
      ? { success: true, data: { users: USERS, pagination: { page: 1, limit: 20, total: USERS.length, pages: 1, hasNextPage: false, hasPrevPage: false } } }
      : { success: true, data: {} };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }));
  return { calls };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('User Accounts — employee ID search', () => {
  it('EID1: placeholder + accessible label mention employee ID', async () => {
    installFetch();
    render(<AdminUsersPage />);
    const box = await screen.findByPlaceholderText('Name, phone, employee ID, email or outlet ID');
    expect(box).toHaveAttribute('aria-label', 'Search users by name, phone, employee ID, email or outlet ID');
  });

  it('EID2: typing an employee code searches server-side via the search param', async () => {
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    await screen.findByTestId('employee-id-s1');
    await userEvent.type(screen.getByPlaceholderText('Name, phone, employee ID, email or outlet ID'), 'pune1');
    await waitFor(() => {
      const last = calls.filter((u) => u.startsWith('/api/admin/users')).at(-1)!;
      const sp = new URL(last, 'http://x').searchParams;
      expect(sp.get('search')).toBe('pune1');
      expect(sp.get('page')).toBe('1');
    });
  });

  it('EID3: an employee row shows its Employee ID; admin + vacant rows do not', async () => {
    installFetch();
    render(<AdminUsersPage />);
    const line = await screen.findByTestId('employee-id-s1');
    expect(line.textContent).toBe('Employee ID: PUNE101');
    expect(screen.queryByTestId('employee-id-a1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('employee-id-v1')).not.toBeInTheDocument();
    // The vacant login still shows its code via its label.
    expect(screen.getByText('Vacant position PUNE102')).toBeInTheDocument();
  });
});
