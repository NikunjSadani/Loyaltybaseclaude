/// <reference types="vitest/globals" />
/**
 * Admin User Accounts page — UI tests
 *
 * AU1: the list renders from the real {success,data:{users}} envelope
 * AU2: the Create modal POSTs the right body (name/phone/role[/email]) and refreshes the list
 * AU3: role options are gated by the CALLER role AND context
 *        - a CLIENT_ADMIN caller sees ONLY MIS_USER
 *        - a GIFSY_ADMIN caller in PLATFORM (gifsy) context sees all three (GIFSY_ADMIN, CLIENT_ADMIN, MIS_USER)
 *        - a GIFSY_ADMIN caller ASSUMED INTO A TENANT does NOT see GIFSY_ADMIN (footgun guard)
 * AU4: a 400 (phone exists) and a 403 (disallowed role) surface the backend error verbatim
 */

import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// ── Mock the role source (admin session) — the page gates the form by session.role ──
// userId defaults to a value that matches NO row in USERS, so the Deactivate button
// renders for every row in the existing assertions. Individual tests override userId.
// No clientId: the admin session no longer carries one (it was hard-coded 'deoleo' for every tenant admin).
const mockSession = { role: 'GIFSY_ADMIN', name: 'Op', userId: 'self-op', canManageSchemes: true };
vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => mockSession,
}));

// ── Mock tenant context sources ──
let mockDisplayName = 'Deoleo India';
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ branding: { displayName: mockDisplayName } }),
}));
// getAssumedBrand is controllable per-test: null = platform (gifsy) context,
// a brand string = the GIFSY operator has assumed that tenant.
const mockGetAssumedBrand = vi.fn((): string | null => null);
vi.mock('@/lib/auth-client', () => ({
  getAssumedBrand: () => mockGetAssumedBrand(),
}));

// ── Mock the permission source (RBAC Option-X) — controllable per test. Mirrors the real hook's
// semantics: non-staff are never gated (has() true); staff are gated on their granted keys, and
// `ready` is false until GET /api/auth/me resolves.
const mockPerms = { role: 'GIFSY_ADMIN' as string | null, permissions: [] as string[], ready: true, error: false };
const mockRetry = vi.fn();
vi.mock('@/lib/use-permissions', () => ({
  STAFF_ROLE: 'GIFSY_STAFF',
  usePermissions: () => ({
    role: mockPerms.role,
    permissions: mockPerms.permissions,
    ready: mockPerms.ready,
    error: mockPerms.error,
    has: (p: string) => (mockPerms.role !== 'GIFSY_STAFF' ? true : mockPerms.permissions.includes(p)),
    retry: mockRetry,
  }),
}));

import AdminUsersPage from '../page';

const USERS = [
  { id: 'u1', name: 'Priya Sharma', email: 'priya@deoleo.com', phone: '9830011252', role: 'CLIENT_ADMIN', status: 'ACTIVE',   createdAt: '2026-06-01T00:00:00.000Z' },
  { id: 'u2', name: 'Ravi Kumar',   email: null,               phone: '9900000041', role: 'MIS_USER',     status: 'INACTIVE', createdAt: '2026-06-02T00:00:00.000Z' },
];

function jsonRes(ok: boolean, status: number, body: unknown) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

function installFetch(over?: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const custom = over?.(url, init);
    if (custom !== undefined) return custom as Promise<unknown>;

    if (url.startsWith('/api/admin/users') && (!init || init.method === 'GET' || !init.method)) {
      return jsonRes(true, 200, {
        success: true,
        data: {
          users: USERS,
          pagination: { page: 1, limit: 20, total: USERS.length, pages: 1, hasNextPage: false, hasPrevPage: false },
        },
      });
    }
    if (url.startsWith('/api/admin/users') && init?.method === 'POST') {
      return jsonRes(true, 200, { success: true, data: { user: { id: 'u3' } } });
    }
    return jsonRes(true, 200, { success: true, data: {} });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

beforeEach(() => {
  mockSession.role = 'GIFSY_ADMIN';
  mockSession.userId = 'self-op';
  mockGetAssumedBrand.mockReturnValue(null); // default: platform (gifsy) context
  mockDisplayName = 'Deoleo India';
  mockPerms.role = 'GIFSY_ADMIN';
  mockPerms.permissions = [];
  mockPerms.ready = true;
  mockPerms.error = false;
  mockRetry.mockReset();
});

/** Sign in as an ASSUMED GIFSY_STAFF with the given granted keys. */
function asStaff(permissions: string[], ready = true) {
  mockSession.role = 'GIFSY_STAFF';
  mockGetAssumedBrand.mockReturnValue('Bajaj Consumer Care');
  mockPerms.role = 'GIFSY_STAFF';
  mockPerms.permissions = permissions;
  mockPerms.ready = ready;
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Admin User Accounts page', () => {
  it('AU1: renders the user list from the {success,data:{users}} envelope', async () => {
    installFetch();
    render(<AdminUsersPage />);
    expect(await screen.findByText('Priya Sharma')).toBeInTheDocument();
    expect(await screen.findByText('Ravi Kumar')).toBeInTheDocument();
    expect(await screen.findByText('9830011252')).toBeInTheDocument();
  });

  it('AU2: the Create modal POSTs name/phone/role/email and refreshes', async () => {
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /create user/i }));
    const dialog = await screen.findByRole('dialog');
    const scope = within(dialog);

    await userEvent.type(scope.getByPlaceholderText('e.g. Priya Sharma'), 'New Admin');
    await userEvent.type(scope.getByPlaceholderText('9830011252'), '9123456780');
    await userEvent.type(scope.getByPlaceholderText('user@company.com'), 'new@deoleo.com');
    // GIFSY_ADMIN default role is the first option (GIFSY_ADMIN); pick CLIENT_ADMIN
    await userEvent.selectOptions(scope.getByLabelText('Role'), 'CLIENT_ADMIN');

    await userEvent.click(scope.getByRole('button', { name: /^create user$/i }));

    await waitFor(() => {
      const post = calls.find((c) => c.url.startsWith('/api/admin/users') && c.init?.method === 'POST');
      expect(post).toBeTruthy();
      const body = JSON.parse(String(post!.init!.body));
      expect(body).toEqual({ name: 'New Admin', phone: '9123456780', role: 'CLIENT_ADMIN', email: 'new@deoleo.com' });
    });

    // modal closes + list re-fetched (>1 GET to /api/admin/users)
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const gets = calls.filter((c) => c.url.startsWith('/api/admin/users') && (!c.init || !c.init.method || c.init.method === 'GET'));
      expect(gets.length).toBeGreaterThan(1);
    });
  });

  it('AU3a: a CLIENT_ADMIN caller sees ONLY MIS_USER in the role select', async () => {
    mockSession.role = 'CLIENT_ADMIN';
    installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /create user/i }));
    const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
    const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(['MIS_USER']);
  });

  it.each([['Deoleo India'], ['Bajaj Consumer Care']])(
    'AU3a-tenants: a CLIENT_ADMIN of %s sees ONLY MIS_USER (no client-side clientId involved)',
    async (tenant) => {
      mockSession.role = 'CLIENT_ADMIN';
      mockDisplayName = tenant;
      installFetch();
      render(<AdminUsersPage />);
      await screen.findByText('Priya Sharma');
      await userEvent.click(screen.getByRole('button', { name: /create user/i }));
      const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
      const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
      expect(options).toEqual(['MIS_USER']);
    },
  );

  it.each([['Deoleo India'], ['Bajaj Consumer Care']])(
    'AU3c-tenants: a GIFSY_ADMIN assumed into %s sees CLIENT_ADMIN + MIS_USER (never GIFSY_ADMIN)',
    async (tenant) => {
      mockSession.role = 'GIFSY_ADMIN';
      mockGetAssumedBrand.mockReturnValue(tenant);
      installFetch();
      render(<AdminUsersPage />);
      await screen.findByText('Priya Sharma');
      await userEvent.click(screen.getByRole('button', { name: /create user/i }));
      const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
      const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
      expect(options).toEqual(['CLIENT_ADMIN', 'MIS_USER']);
    },
  );

  it('AU3b: a GIFSY_ADMIN caller in PLATFORM (gifsy) context sees all three admin roles', async () => {
    mockSession.role = 'GIFSY_ADMIN';
    mockGetAssumedBrand.mockReturnValue(null); // platform context
    installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /create user/i }));
    const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
    const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER']);
  });

  it('AU3c: a GIFSY_ADMIN caller ASSUMED INTO A TENANT does NOT see the GIFSY_ADMIN option', async () => {
    mockSession.role = 'GIFSY_ADMIN';
    mockGetAssumedBrand.mockReturnValue('Deoleo India'); // assumed into a tenant
    installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /create user/i }));
    const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
    const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    // GIFSY_ADMIN is withheld in a tenant context — the footgun guard.
    expect(options).toEqual(['CLIENT_ADMIN', 'MIS_USER']);
    expect(options).not.toContain('GIFSY_ADMIN');
  });

  it('AU5: the Deactivate/Reactivate button is NOT rendered for the signed-in user own row', async () => {
    // The current operator IS u1 (Priya, ACTIVE) — their own row must not offer self-deactivation.
    mockSession.userId = 'u1';
    installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    // u1 (self) row: no Deactivate button, a muted dash instead.
    const selfRow = (await screen.findByText('Priya Sharma')).closest('tr')!;
    expect(within(selfRow).queryByRole('button', { name: /deactivate/i })).not.toBeInTheDocument();
    // (Scoped to the actions cell — the Outlet ID column also shows "—" for an admin row.)
    const actionsCell = selfRow.querySelector('td:last-child') as HTMLElement;
    expect(await within(actionsCell).findByText('—')).toBeInTheDocument();

    // u2 (someone else, INACTIVE) row: the Reactivate button is still present.
    const otherRow = (await screen.findByText('Ravi Kumar')).closest('tr')!;
    expect(await within(otherRow).findByRole('button', { name: /reactivate/i })).toBeInTheDocument();
  });

  it('AU6: "Revoke sessions" opens a confirm modal and POSTs /api/admin/users/:id/revoke-sessions', async () => {
    // Operator is not any listed user → both rows show the Revoke sessions action.
    mockSession.userId = 'self-op';
    const { calls } = installFetch((url, init) => {
      if (url.includes('/revoke-sessions') && init?.method === 'POST') {
        return jsonRes(true, 200, { success: true, data: { revoked: 2 } });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    // Open the confirm modal from Ravi Kumar's (u2) row.
    const row = (await screen.findByText('Ravi Kumar')).closest('tr')!;
    await userEvent.click(await within(row).findByRole('button', { name: /revoke sessions/i }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/log this user out of all devices/i)).toBeInTheDocument();

    await userEvent.click(await within(dialog).findByRole('button', { name: /^revoke sessions$/i }));

    await waitFor(() => {
      const post = calls.find((c) => c.url === '/api/admin/users/u2/revoke-sessions' && c.init?.method === 'POST');
      expect(post).toBeTruthy();
    });
    // Modal closes after success.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('AU7: the Edit modal pre-fills, PATCHes /api/admin/users/:id with name/phone/role/email, and refreshes', async () => {
    mockSession.userId = 'self-op'; // not a listed user → every row shows the Edit action
    const { calls } = installFetch((url, init) => {
      if (/\/api\/admin\/users\/u1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: { user: { id: 'u1' } } });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const dialog = await screen.findByRole('dialog');
    const scope = within(dialog);

    // Pre-filled from the row.
    expect((scope.getByPlaceholderText('e.g. Priya Sharma') as HTMLInputElement).value).toBe('Priya Sharma');
    expect((scope.getByPlaceholderText('9830011252') as HTMLInputElement).value).toBe('9830011252');
    expect((scope.getByPlaceholderText('user@company.com') as HTMLInputElement).value).toBe('priya@deoleo.com');
    expect((scope.getByLabelText('Role') as HTMLSelectElement).value).toBe('CLIENT_ADMIN');

    // Rename and save.
    await userEvent.clear(scope.getByPlaceholderText('e.g. Priya Sharma'));
    await userEvent.type(scope.getByPlaceholderText('e.g. Priya Sharma'), 'Priya S');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/users\/u1$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String(patch!.init!.body));
      // Rename only (role unchanged) → sends name/phone/email but NOT role (the backend runs its
      // role-assignable guard on presence, so sending an unchanged role would 403 a CLIENT_ADMIN
      // editing a fellow admin). Never status.
      expect(body).toEqual({ name: 'Priya S', phone: '9830011252', email: 'priya@deoleo.com' });
      expect(body).not.toHaveProperty('role');
      expect(body).not.toHaveProperty('status');
    });

    // Modal closes + list re-fetched (>1 GET).
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const gets = calls.filter((c) => c.url.startsWith('/api/admin/users') && (!c.init || !c.init.method || c.init.method === 'GET'));
      expect(gets.length).toBeGreaterThan(1);
    });
  });

  it('AU8: an Edit PATCH clearing the email sends email:null', async () => {
    mockSession.userId = 'self-op';
    const { calls } = installFetch((url, init) => {
      if (/\/api\/admin\/users\/u1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: { user: { id: 'u1' } } });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const scope = within(await screen.findByRole('dialog'));
    await userEvent.clear(scope.getByPlaceholderText('user@company.com'));
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/users\/u1$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String(patch!.init!.body));
      expect(body.email).toBeNull();
    });
  });

  it('AU9: the Edit role select always includes the user CURRENT role, even if the caller cannot assign it', async () => {
    // A CLIENT_ADMIN caller can only assign MIS_USER, but must still SEE + keep u1's CLIENT_ADMIN role.
    mockSession.role = 'CLIENT_ADMIN';
    mockSession.userId = 'self-op';
    installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const select = await within(await screen.findByRole('dialog')).findByLabelText('Role');
    const options = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).toContain('MIS_USER');       // assignable
    expect(options).toContain('CLIENT_ADMIN');   // current role, kept even though not assignable
    expect((select as HTMLSelectElement).value).toBe('CLIENT_ADMIN'); // pre-selected to current
  });

  it('AU9b: a CLIENT_ADMIN editing a fellow CLIENT_ADMIN\'s name does NOT send role (would 403 on the backend)', async () => {
    // Regression lock: the backend runs assertRoleAssignable on dto.role PRESENCE. A CLIENT_ADMIN
    // caller cannot assign CLIENT_ADMIN, so if the modal echoed the unchanged current role the
    // save would 403 with a misleading role error. The body must omit role when it didn't change.
    mockSession.role = 'CLIENT_ADMIN';
    mockSession.userId = 'self-op';
    const { calls } = installFetch((url, init) => {
      if (/\/api\/admin\/users\/u1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: { user: { id: 'u1' } } });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const scope = within(await screen.findByRole('dialog'));
    await userEvent.clear(scope.getByPlaceholderText('e.g. Priya Sharma'));
    await userEvent.type(scope.getByPlaceholderText('e.g. Priya Sharma'), 'Priya S');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/users\/u1$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String(patch!.init!.body));
      expect(body).not.toHaveProperty('role'); // unchanged role is NOT sent → no spurious 403
      expect(body.name).toBe('Priya S');
    });
  });

  it('AU9c: a GIFSY_ADMIN who CHANGES the role sends role in the PATCH body', async () => {
    mockSession.role = 'GIFSY_ADMIN';
    mockSession.userId = 'self-op';
    const { calls } = installFetch((url, init) => {
      if (/\/api\/admin\/users\/u1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: { user: { id: 'u1' } } });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const scope = within(await screen.findByRole('dialog'));
    await userEvent.selectOptions(scope.getByLabelText('Role'), 'MIS_USER');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/users\/u1$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String(patch!.init!.body));
      expect(body.role).toBe('MIS_USER'); // changed role IS sent
    });
  });

  it('AU10: an Edit backend 409 (phone clash) surfaces verbatim and the modal stays open', async () => {
    mockSession.userId = 'self-op';
    installFetch((url, init) => {
      if (/\/api\/admin\/users\/u1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(false, 409, { success: false, error: 'Phone number already in use' });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /edit priya sharma/i }));
    const scope = within(await screen.findByRole('dialog'));
    await userEvent.clear(scope.getByPlaceholderText('9830011252'));
    await userEvent.type(scope.getByPlaceholderText('9830011252'), '9900000041');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    expect(await screen.findByText('Phone number already in use')).toBeInTheDocument();
    expect(await screen.findByRole('dialog')).toBeInTheDocument(); // stays open to correct
  });

  it('AU4: a backend 400/403 surfaces the error message inline (not swallowed)', async () => {
    installFetch((url, init) => {
      if (url.startsWith('/api/admin/users') && init?.method === 'POST') {
        return jsonRes(false, 400, { success: false, error: 'User with this phone already exists' });
      }
      return undefined;
    });
    render(<AdminUsersPage />);
    await screen.findByText('Priya Sharma');

    await userEvent.click(await screen.findByRole('button', { name: /create user/i }));
    const dialog = await screen.findByRole('dialog');
    const scope = within(dialog);

    await userEvent.type(scope.getByPlaceholderText('e.g. Priya Sharma'), 'Dup User');
    await userEvent.type(scope.getByPlaceholderText('9830011252'), '9830011252');
    await userEvent.click(scope.getByRole('button', { name: /^create user$/i }));

    expect(await screen.findByText('User with this phone already exists')).toBeInTheDocument();
    // modal stays open so the operator can correct the input
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

// ── Row actions for GIFSY_STAFF (owner decision 2026-12-23, after two audits): Revoke sessions + Deactivate /
// Reactivate ONLY for a staff role holding users:write — never Edit, never Create, and no actions on a client-admin,
// vendor or operator row (a muted "—" with the reason instead). ──
describe('Admin User Accounts page — GIFSY_STAFF row actions', () => {
  function rowOf(name: string) {
    return screen.findByText(name).then((el) => el.closest('tr')!);
  }
  const actionsCell = (row: HTMLElement) => row.querySelector('td:last-child') as HTMLElement;

  // USERS + an ACTIVE MIS_USER (Meera), a VENDOR login and a sales employee.
  const MEERA = { id: 'u3', name: 'Meera Rao', email: null, phone: '9900000042', role: 'MIS_USER', status: 'ACTIVE', createdAt: '2026-06-03T00:00:00.000Z' };
  const VENDOR = { id: 'v1', name: 'Gift Vendor Co', email: null, phone: '9900000043', role: 'VENDOR', status: 'ACTIVE', createdAt: '2026-06-04T00:00:00.000Z' };
  const EMP = {
    id: 'e1', name: 'Rahul ISR', email: null, phone: '9900000051', role: 'SALES_ISR', status: 'ACTIVE',
    createdAt: '2026-06-05T00:00:00.000Z',
    salesUser: { id: 'su1', employeeCode: 'PUNE101', hierarchyLevelId: 'l1', reportingToId: null },
  };
  // A pending-verification outlet login (e.g. a group parent awaiting KYC) and a suspended one.
  const PENDING = { id: 'pv1', name: 'Grp Parent Pending', email: null, phone: '9900000071', role: 'WHOLESALER', status: 'PENDING_VERIFICATION', createdAt: '2026-06-06T00:00:00.000Z' };
  const SUSP = { id: 'sp1', name: 'Suspended Store', email: null, phone: '9900000072', role: 'SSS', status: 'SUSPENDED', createdAt: '2026-06-07T00:00:00.000Z' };
  const ALL = [...USERS, MEERA, VENDOR, EMP, PENDING, SUSP];
  function withAll(extra?: (url: string, init?: RequestInit) => unknown) {
    return (url: string, init?: RequestInit) => {
      const custom = extra?.(url, init);
      if (custom !== undefined) return custom;
      return url.startsWith('/api/admin/users?') && (!init || !init.method)
        ? jsonRes(true, 200, {
            success: true,
            data: { users: ALL, pagination: { page: 1, limit: 20, total: ALL.length, pages: 1, hasNextPage: false, hasPrevPage: false } },
          })
        : undefined;
    };
  }

  it('ST1: staff WITH users:write get Revoke sessions + Deactivate/Reactivate (named) — NO Edit — on MIS, sales and other client rows; no Create', async () => {
    asStaff(['users:read', 'users:write', 'sales_org:manage_hierarchy']);
    installFetch(withAll());
    render(<AdminUsersPage />);
    for (const name of ['Meera Rao', 'Rahul ISR']) {
      const row = await rowOf(name);
      expect(within(row).getByRole('button', { name: `Revoke sessions for ${name}` })).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: `Deactivate ${name}` })).toBeInTheDocument();
      expect(within(row).queryByRole('button', { name: /^edit /i })).not.toBeInTheDocument();
    }
    expect(within(await rowOf('Ravi Kumar')).getByRole('button', { name: 'Reactivate Ravi Kumar' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^edit /i })).not.toBeInTheDocument(); // no Edit anywhere
    expect(screen.queryByRole('button', { name: /create user/i })).not.toBeInTheDocument();
  });

  it.each([['Priya Sharma', 'u1'], ['Gift Vendor Co', 'v1']])(
    'ST1b: a client-admin / vendor row (%s) shows staff a muted "—" with the owner-only reason, no buttons',
    async (name, id) => {
      asStaff(['users:read', 'users:write']);
      installFetch(withAll());
      render(<AdminUsersPage />);
      const row = await rowOf(name);
      expect(within(row).queryByRole('button')).not.toBeInTheDocument();
      const dash = within(actionsCell(row)).getByTestId(`owner-only-${id}`);
      expect(dash).toHaveAttribute('title', 'Only the Gifsy owner can change this account');
      expect(within(dash).getByText('Only the Gifsy owner can change this account')).toHaveClass('sr-only');
    },
  );

  it('ST2: staff WITHOUT users:write see no row actions, no Create, and "Managing users in:"', async () => {
    asStaff(['users:read']);
    installFetch(withAll());
    render(<AdminUsersPage />);
    expect(within(await rowOf('Meera Rao')).queryByRole('button')).not.toBeInTheDocument();
    expect(within(await rowOf('Ravi Kumar')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create user/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Managing users in:/)).toBeInTheDocument();
    expect(screen.queryByText(/Creating users in:/)).not.toBeInTheDocument();
    expect(screen.getByText('Find and view the user accounts of this program.')).toBeInTheDocument();
  });

  it('ST3: nothing renders in the actions cell while the staff permissions are still loading (no flash)', async () => {
    asStaff(['users:read', 'users:write'], /* ready */ false);
    installFetch(withAll());
    render(<AdminUsersPage />);
    expect(within(await rowOf('Meera Rao')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('owner-only-u1')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create user/i })).not.toBeInTheDocument();
  });

  it('ST4: fails closed if the permission source does not agree the caller is staff', async () => {
    asStaff(['users:write']);
    mockPerms.role = null; // stored user not hydrated / inconsistent
    installFetch(withAll());
    render(<AdminUsersPage />);
    expect(within(await rowOf('Meera Rao')).queryByRole('button')).not.toBeInTheDocument();
  });

  it('ST5: a permission-load FAILURE shows a "Couldn\'t load your permissions" banner whose Retry calls perms.retry()', async () => {
    asStaff([], /* ready */ false);
    mockPerms.error = true;
    installFetch(withAll());
    render(<AdminUsersPage />);
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/Couldn.t load your permissions/);
    await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  it('ST5b: no permission banner for non-staff or a healthy staff load', async () => {
    asStaff(['users:write']);
    installFetch(withAll());
    render(<AdminUsersPage />);
    await rowOf('Meera Rao');
    expect(screen.queryByText(/Couldn.t load your permissions/)).not.toBeInTheDocument();
  });

  it('ST6: staff Deactivate asks first; confirming PATCHes ONLY { status: INACTIVE } (cancel sends nothing)', async () => {
    asStaff(['users:read', 'users:write']);
    const { calls } = installFetch(withAll((url, init) => {
      if (/\/api\/admin\/users\/u3$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: { user: { id: 'u3' } } });
      }
      return undefined;
    }));
    render(<AdminUsersPage />);
    const row = await rowOf('Meera Rao');
    // Cancel → nothing sent.
    await userEvent.click(within(row).getByRole('button', { name: 'Deactivate Meera Rao' }));
    let dialog = await screen.findByRole('dialog', { name: 'Deactivate this user?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(false);
    // Confirm → status-only PATCH.
    await userEvent.click(within(row).getByRole('button', { name: 'Deactivate Meera Rao' }));
    dialog = await screen.findByRole('dialog', { name: 'Deactivate this user?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/users\/u3$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      expect(JSON.parse(String(patch!.init!.body))).toEqual({ status: 'INACTIVE' });
    });
    expect(await within(row).findByRole('button', { name: 'Reactivate Meera Rao' })).toBeInTheDocument();
  });

  it('ST7: in-flight rows are tracked per row — a slow toggle stays busy (aria-busy) while another row\'s finishes', async () => {
    asStaff(['users:read', 'users:write']);
    let releaseRavi: (v: unknown) => void = () => {};
    installFetch(withAll((url, init) => {
      if (/\/api\/admin\/users\/u2$/.test(url) && init?.method === 'PATCH') {
        return new Promise((res) => { releaseRavi = () => res({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: {} }) }); });
      }
      if (/\/api\/admin\/users\/e1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, { success: true, data: {} });
      }
      return undefined;
    }));
    render(<AdminUsersPage />);
    // Ravi (INACTIVE) → Reactivate goes straight through and hangs.
    const raviRow = await rowOf('Ravi Kumar');
    await userEvent.click(within(raviRow).getByRole('button', { name: 'Reactivate Ravi Kumar' }));
    const raviBtn = within(raviRow).getByRole('button', { name: 'Reactivate Ravi Kumar' });
    await waitFor(() => expect(raviBtn).toHaveAttribute('aria-busy', 'true'));
    expect(raviBtn).toBeDisabled();
    // Rahul (ACTIVE) → confirm + finish while Ravi is still in flight.
    const rahulRow = await rowOf('Rahul ISR');
    await userEvent.click(within(rahulRow).getByRole('button', { name: 'Deactivate Rahul ISR' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Deactivate this user?' })).getByRole('button', { name: 'Deactivate' }));
    expect(await within(rahulRow).findByRole('button', { name: 'Reactivate Rahul ISR' })).toHaveAttribute('aria-busy', 'false');
    // Ravi's busy state was NOT cleared by Rahul's request settling.
    expect(raviBtn).toHaveAttribute('aria-busy', 'true');
    releaseRavi(undefined);
    expect(await within(raviRow).findByRole('button', { name: 'Deactivate Ravi Kumar' })).toHaveAttribute('aria-busy', 'false');
  });

  it.each([['GIFSY_ADMIN'], ['CLIENT_ADMIN']])(
    'ST8: %s is unchanged — Edit + named Revoke/Deactivate + Create; "Creating users in:"',
    async (role) => {
      mockSession.role = role;
      mockPerms.role = role;
      installFetch();
      render(<AdminUsersPage />);
      const row = await rowOf('Priya Sharma');
      expect(within(row).getByRole('button', { name: /edit priya sharma/i })).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: 'Revoke sessions for Priya Sharma' })).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: 'Deactivate Priya Sharma' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /create user/i })).toBeInTheDocument();
      expect(screen.getByText(/Creating users in:/)).toBeInTheDocument();
      expect(screen.queryByTestId('owner-only-u1')).not.toBeInTheDocument();
    },
  );

  it('ST10: the status badge shows the REAL status — "Pending verification" / "Suspended", never "Inactive" (everyone)', async () => {
    for (const role of ['GIFSY_STAFF', 'GIFSY_ADMIN']) {
      if (role === 'GIFSY_STAFF') asStaff(['users:write']);
      else { mockSession.role = role; mockPerms.role = role; }
      installFetch(withAll());
      const { unmount } = render(<AdminUsersPage />);
      await rowOf('Grp Parent Pending');
      expect(screen.getByTestId('status-pv1')).toHaveTextContent('Pending verification');
      expect(screen.getByTestId('status-sp1')).toHaveTextContent('Suspended');
      expect(screen.getByTestId('status-u2')).toHaveTextContent('Inactive');
      expect(screen.getByTestId('status-u3')).toHaveTextContent('Active');
      unmount();
    }
  });

  it('ST11: staff see NO Deactivate/Reactivate on a pending-verification or suspended login — a "—" with the reason (Revoke stays)', async () => {
    asStaff(['users:read', 'users:write']);
    installFetch(withAll());
    render(<AdminUsersPage />);
    for (const [name, id] of [['Grp Parent Pending', 'pv1'], ['Suspended Store', 'sp1']] as const) {
      const row = await rowOf(name);
      expect(within(row).queryByRole('button', { name: /^(deactivate|reactivate) /i })).not.toBeInTheDocument();
      expect(within(row).getByRole('button', { name: `Revoke sessions for ${name}` })).toBeInTheDocument();
      const locked = within(row).getByTestId(`status-locked-${id}`);
      expect(locked.getAttribute('title')).toMatch(/only active logins can be deactivated and only deactivated logins reactivated/i);
      expect(locked.querySelector('.sr-only')?.textContent).toMatch(/ask the Gifsy owner/);
    }
    // ACTIVE → Deactivate, INACTIVE → Reactivate still offered.
    expect(within(await rowOf('Meera Rao')).getByRole('button', { name: 'Deactivate Meera Rao' })).toBeInTheDocument();
    expect(within(await rowOf('Ravi Kumar')).getByRole('button', { name: 'Reactivate Ravi Kumar' })).toBeInTheDocument();
  });

  it('ST12: the GIFSY_ADMIN button logic is unchanged — Reactivate on a pending-verification login', async () => {
    mockSession.role = 'GIFSY_ADMIN';
    mockPerms.role = 'GIFSY_ADMIN';
    installFetch(withAll());
    render(<AdminUsersPage />);
    const row = await rowOf('Grp Parent Pending');
    expect(within(row).getByRole('button', { name: 'Reactivate Grp Parent Pending' })).toBeInTheDocument();
    expect(within(row).queryByTestId('status-locked-pv1')).not.toBeInTheDocument();
  });

  it('ST9: MIS_USER — no row actions, no Create, "Managing users in:"', async () => {
    mockSession.role = 'MIS_USER';
    mockPerms.role = 'MIS_USER';
    installFetch();
    render(<AdminUsersPage />);
    const row = await rowOf('Priya Sharma');
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create user/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Managing users in:/)).toBeInTheDocument();
  });
});
