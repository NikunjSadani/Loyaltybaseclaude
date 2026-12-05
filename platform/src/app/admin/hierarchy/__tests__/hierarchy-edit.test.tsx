/// <reference types="vitest/globals" />
/**
 * Employee Hierarchy tab — edit affordance (reuses the shared /admin/users EditUserModal)
 *
 * HE1: an ACTIVE, named employee row shows the edit pencil; a PLACEHOLDER row does NOT
 * HE2: clicking edit fetches the user (by employeeCode) + the level/manager options, then opens the modal
 * HE3: saving a change PATCHes /api/admin/sales-users/:id (the employee endpoint) and refreshes the list
 * HE4: when the employee can't be loaded (404), an honest error toast is shown (no silent failure, no modal)
 * HE11: search by phone narrows the list; clearing restores it
 * HE12: stat cards count total / active / vacant positions from the loaded list
 */

import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/admin/hierarchy',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('xlsx', () => ({
  utils: { book_new: vi.fn(() => ({})), aoa_to_sheet: vi.fn(() => ({})), book_append_sheet: vi.fn() },
  writeFile: vi.fn(),
  write: vi.fn(() => new ArrayBuffer(8)),
}));
Object.defineProperty(globalThis, 'URL', {
  value: { createObjectURL: vi.fn(() => 'blob:test-url'), revokeObjectURL: vi.fn() },
  configurable: true,
});

import HierarchyPage from '../page';

// One ACTIVE named position (editable) + one PLACEHOLDER (no linked user → no edit).
const EMPLOYEES = [
  {
    id: 'Pune101', tenantId: 'deoleo', roleCode: 'XSR', roleLabel: 'XSR',
    reportsToId: 'Pune001', hierarchyPath: '/Pune001/Pune101/',
    name: 'Asha Patel', mobile: '9800000009', status: 'ACTIVE',
    hasOutlets: true, hasSubReports: false,
  },
  {
    id: 'Pune102', tenantId: 'deoleo', roleCode: 'XSR', roleLabel: 'XSR',
    reportsToId: 'Pune001', hierarchyPath: '/Pune001/Pune102/',
    name: null, mobile: null, status: 'PLACEHOLDER',
    hasOutlets: false, hasSubReports: false,
  },
];

const MATCHED_USER = {
  id: 'u1', name: 'Asha Patel', email: null, phone: '9800000009',
  role: 'SALES_SO', status: 'ACTIVE',
  salesUser: { id: 's1', employeeCode: 'Pune101', hierarchyLevelId: 'lvl1', reportingToId: null },
};

const OPTIONS = {
  levels: [
    { id: 'lvl1', code: 'XSR', name: 'XSR', level: 1 },
    { id: 'lvl2', code: 'SO', name: 'SO', level: 2 },
  ],
  managers: [
    { id: 's2', name: 'Boss Man', employeeCode: 'Pune001', hierarchyLevelId: 'lvl2' },
  ],
};

function jsonRes(ok: boolean, status: number, body: unknown) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

function installFetch(over?: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const custom = over?.(url, init);
    if (custom !== undefined) return custom as Promise<unknown>;

    if (url.startsWith('/api/admin/hierarchy-config')) {
      return jsonRes(true, 200, { success: true, data: { employees: EMPLOYEES } });
    }
    if (url.startsWith('/api/admin/sales-users/options')) {
      return jsonRes(true, 200, { success: true, data: OPTIONS });
    }
    if (url.startsWith('/api/admin/sales-users/by-code/') && (!init || !init.method || init.method === 'GET')) {
      return jsonRes(true, 200, { success: true, data: { user: MATCHED_USER } });
    }
    if (/\/api\/admin\/sales-users\/s1$/.test(url) && init?.method === 'PATCH') {
      return jsonRes(true, 200, { success: true, data: { user: { id: 'u1' } } });
    }
    return jsonRes(true, 200, { success: true, data: {} });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Employee Hierarchy — edit affordance', () => {
  beforeEach(() => { localStorage.clear(); });

  it('HE1: edit pencil shows for an ACTIVE named row, and a PLACEHOLDER row offers "Fill vacant position"', async () => {
    installFetch();
    render(<HierarchyPage />);
    // Wait for the list to load from hierarchy-config.
    expect(await screen.findByTestId('hierarchy-edit-Pune101')).toBeInTheDocument();
    // The pencil is labelled for the specific employee.
    expect(await screen.findByRole('button', { name: /edit asha patel/i })).toBeInTheDocument();
    // A vacant position can be opened to be filled with a new person.
    expect(screen.getByRole('button', { name: /fill vacant position pune102/i })).toBeInTheDocument();
  });

  // Helper: open Pune101's editor and wait for the prefill.
  async function openPune101() {
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('hierarchy-edit-Pune101'));
    const scope = within(await screen.findByRole('dialog'));
    await waitFor(() => expect((scope.getByLabelText('Full name') as HTMLInputElement).value).toBe('Asha Patel'));
    return scope;
  }
  async function clearBoth(scope: ReturnType<typeof within>) {
    await userEvent.clear(scope.getByLabelText('Full name'));
    await userEvent.clear(scope.getByLabelText('Phone (10 digits)'));
  }
  const patchCalls = (calls: { url: string; init?: RequestInit }[]) =>
    calls.filter((c) => /\/api\/admin\/sales-users\/s1$/.test(c.url) && c.init?.method === 'PATCH');

  it('HE5: clearing BOTH asks for confirmation (exact wording, focused + announced), then PATCHes blank and shows "<pos> marked vacant"', async () => {
    const { calls } = installFetch();
    const scope = await openPune101();
    expect(scope.getByText('Leave name and phone blank to mark the position vacant (e.g. the employee left)')).toBeInTheDocument();

    await clearBoth(scope);
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    const confirm = await scope.findByRole('alertdialog', { name: /mark xsr pune101 as vacant\?/i });
    expect(within(confirm).getByText('Mark XSR Pune101 as vacant?')).toBeInTheDocument();
    expect(confirm).toHaveAccessibleDescription(
      'Asha Patel will be signed out and can no longer log in, and their phone number will be freed. The position keeps its place in the hierarchy.',
    );
    expect(confirm).toHaveFocus();
    // The Save button is gone while confirming — the confirm has its own button.
    expect(scope.queryByRole('button', { name: /^save changes$/i })).not.toBeInTheDocument();
    expect(patchCalls(calls)).toHaveLength(0);

    const yes = scope.getByRole('button', { name: /yes, mark vacant/i });
    await waitFor(() => expect(yes).toBeEnabled());
    await userEvent.click(yes);
    await waitFor(() => {
      expect(patchCalls(calls)).toHaveLength(1);
      expect(JSON.parse(String(patchCalls(calls)[0].init!.body))).toEqual({ name: '', phone: '' });
    });
    expect(await screen.findByText('XSR Pune101 marked vacant')).toBeInTheDocument();
  });

  it('HE5a: a double-click on Save (or Enter twice) can NOT confirm — the confirm button is disarmed at first and Enter never confirms', async () => {
    const { calls } = installFetch();
    const scope = await openPune101();
    await clearBoth(scope);
    const save = scope.getByRole('button', { name: /^save changes$/i });
    await userEvent.dblClick(save);
    await scope.findByTestId('confirm-vacate');
    // The confirm button exists but is not armed yet.
    expect(scope.getByRole('button', { name: /yes, mark vacant/i })).toBeDisabled();
    // Enter in a field submits the form — which never confirms while the confirmation is open.
    await userEvent.type(scope.getByLabelText('Email (optional)', { exact: false }), '{enter}');
    await userEvent.keyboard('{Enter}{Enter}');
    await new Promise((r) => setTimeout(r, 50));
    expect(patchCalls(calls)).toHaveLength(0);
  });

  it('HE5b: "Back" sends nothing and returns focus to Save; Esc also backs out; editing a field cancels the confirm', async () => {
    const { calls } = installFetch();
    const scope = await openPune101();
    await clearBoth(scope);
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    await scope.findByTestId('confirm-vacate');
    await userEvent.click(scope.getByRole('button', { name: /^back$/i }));
    expect(scope.queryByTestId('confirm-vacate')).not.toBeInTheDocument();
    await waitFor(() => expect(scope.getByRole('button', { name: /^save changes$/i })).toHaveFocus());

    // Esc while confirming → back to the form (dialog stays open).
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    await scope.findByTestId('confirm-vacate');
    await userEvent.keyboard('{Escape}');
    expect(scope.queryByTestId('confirm-vacate')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Any field change cancels a pending confirm.
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    await scope.findByTestId('confirm-vacate');
    await userEvent.type(scope.getByLabelText('Full name'), 'A');
    expect(scope.queryByTestId('confirm-vacate')).not.toBeInTheDocument();
    expect(patchCalls(calls)).toHaveLength(0);
  });

  it('HE6: clearing only ONE shows the plain-words error on SAVE (not while typing) and sends nothing', async () => {
    const { calls } = installFetch();
    const scope = await openPune101();
    await userEvent.clear(scope.getByLabelText('Phone (10 digits)'));
    // No flash while typing.
    expect(scope.queryByText(/To mark this position vacant/)).not.toBeInTheDocument();
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    expect(scope.getByRole('alert')).toHaveTextContent(
      'To mark this position vacant, clear both the name and the phone. Otherwise enter a 10-digit phone.',
    );
    expect(patchCalls(calls)).toHaveLength(0);
    // Typing again clears it.
    await userEvent.type(scope.getByLabelText('Phone (10 digits)'), '9');
    expect(scope.queryByText(/To mark this position vacant/)).not.toBeInTheDocument();
  });

  const VACANT_USER = {
    id: 'u2', name: '(vacant) Pune102', email: 'old@x.com', phone: '__vacant__:Pune102',
    role: 'SALES_SO', status: 'INACTIVE',
    salesUser: { id: 's1', employeeCode: 'Pune102', hierarchyLevelId: 'lvl1', reportingToId: null },
  };
  const vacantByCode = (url: string, init?: RequestInit) =>
    url.startsWith('/api/admin/sales-users/by-code/') && (!init || !init.method || init.method === 'GET')
      ? jsonRes(true, 200, { success: true, data: { user: VACANT_USER } })
      : undefined;

  it('HE7: a vacant position opens blank (name, phone AND email) and is filled → "<pos> filled — <name>"', async () => {
    const { calls } = installFetch(vacantByCode);
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByRole('button', { name: /fill vacant position pune102/i }));
    const scope = within(await screen.findByRole('dialog'));
    expect(scope.getByText(/this position is vacant/i)).toBeInTheDocument();
    expect((scope.getByLabelText('Full name') as HTMLInputElement).value).toBe('');
    expect((scope.getByLabelText('Phone (10 digits)') as HTMLInputElement).value).toBe('');
    expect((scope.getByLabelText(/^Email/) as HTMLInputElement).value).toBe('');

    await userEvent.type(scope.getByLabelText('Full name'), 'New Person');
    await userEvent.type(scope.getByLabelText('Phone (10 digits)'), '9833333333');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    await waitFor(() => {
      expect(patchCalls(calls)).toHaveLength(1);
      expect(JSON.parse(String(patchCalls(calls)[0].init!.body))).toEqual({ name: 'New Person', phone: '9833333333' });
    });
    expect(await screen.findByText('XSR Pune102 filled — New Person')).toBeInTheDocument();
  });

  it('HE7b: filling with only a name shows the FILL message (not the vacate one) on Save', async () => {
    const { calls } = installFetch(vacantByCode);
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByRole('button', { name: /fill vacant position pune102/i }));
    const scope = within(await screen.findByRole('dialog'));
    await userEvent.type(scope.getByLabelText('Full name'), 'New Person');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    expect(scope.getByRole('alert')).toHaveTextContent(
      "To fill this vacant position, enter both the new person's name and a 10-digit phone.",
    );
    expect(patchCalls(calls)).toHaveLength(0);
  });

  it('HE8: sign-out failed → warning with a WORKING "Retry sign-out" (posts the login id; success closes)', async () => {
    let retries = 0;
    const { calls } = installFetch((url, init) => {
      if (/\/api\/admin\/sales-users\/s1$/.test(url) && init?.method === 'PATCH') {
        return jsonRes(true, 200, {
          success: true,
          data: { vacated: true, sessionRevokeFailures: [{ userId: 'u1', error: 'x' }], signOutUserId: 'u1',
            message: 'Position marked vacant, but the previous person could not be signed out yet. Their login is already blocked; use "Retry sign-out" to finish.' },
        });
      }
      if (/\/api\/admin\/sales-users\/s1\/revoke-sessions$/.test(url)) {
        retries++;
        return retries === 1
          ? jsonRes(false, 500, { success: false, error: 'Still failing' })
          : jsonRes(true, 200, { success: true, data: { revoked: 1 } });
      }
      return undefined;
    });
    const scope = await openPune101();
    await clearBoth(scope);
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    const yes = await scope.findByRole('button', { name: /yes, mark vacant/i });
    await waitFor(() => expect(yes).toBeEnabled());
    await userEvent.click(yes);

    const warn = await scope.findByTestId('signout-warning');
    expect(warn).toHaveTextContent(/could not be signed out/);
    // Never a green success while the warning stands.
    expect(screen.queryByText('XSR Pune101 marked vacant')).not.toBeInTheDocument();

    await userEvent.click(scope.getByRole('button', { name: /retry sign-out/i }));
    await waitFor(() => expect(warn).toHaveTextContent('Still failing'));
    await userEvent.click(scope.getByRole('button', { name: /retry sign-out/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const posts = calls.filter((c) => /revoke-sessions$/.test(c.url));
    expect(posts).toHaveLength(2);
    expect(JSON.parse(String(posts[0].init!.body))).toEqual({ userId: 'u1' });
    expect(await screen.findByText(/XSR Pune101 marked vacant — previous login signed out/)).toBeInTheDocument();
  });

  it('HE9: a failed list refresh after a save is reported, not silent', async () => {
    let gets = 0;
    installFetch((url, init) => {
      if (url.startsWith('/api/admin/hierarchy-config') && (!init || !init.method || init.method === 'GET')) {
        gets++;
        if (gets > 1) return Promise.reject(new Error('offline'));
      }
      return undefined;
    });
    const scope = await openPune101();
    await userEvent.clear(scope.getByLabelText('Full name'));
    await userEvent.type(scope.getByLabelText('Full name'), 'Asha P');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));
    expect(await screen.findByText(/list could not be refreshed/i)).toBeInTheDocument();
  });

  it('HE10: the Reports-to list offers a vacant position as "Vacant (code)", and the badge says "Vacant"', async () => {
    installFetch((url) =>
      url.startsWith('/api/admin/sales-users/options')
        ? jsonRes(true, 200, { success: true, data: { ...OPTIONS, managers: [...OPTIONS.managers, { id: 's9', name: 'Vacant (Pune009)', employeeCode: 'Pune009', hierarchyLevelId: 'lvl2', vacant: true }] } })
        : undefined,
    );
    const scope = await openPune101();
    expect(scope.getByRole('option', { name: 'Vacant (Pune009)' })).toBeInTheDocument();
    expect(screen.getAllByTestId('status-badge').map((b) => b.textContent)).toEqual(['Active', 'Vacant']);
    expect(screen.getByText('Vacant positions')).toBeInTheDocument();
  });

  it('HE2/HE3: clicking edit fetches user + options, opens the modal, and saving PATCHes the employee endpoint', async () => {
    const { calls } = installFetch();
    render(<HierarchyPage />);
    await screen.findByTestId('hierarchy-edit-Pune101');

    await userEvent.click(await screen.findByTestId('hierarchy-edit-Pune101'));

    // Modal opens with the fetched user pre-filled.
    const dialog = await screen.findByRole('dialog');
    const scope = within(dialog);
    expect(scope.getByText('Edit User')).toBeInTheDocument();
    await waitFor(() =>
      expect((scope.getByPlaceholderText('e.g. Priya Sharma') as HTMLInputElement).value).toBe('Asha Patel'),
    );
    // Employee editor renders Level + Reports-to (not the raw role select) and the options loaded.
    expect(scope.getByLabelText('Level')).toBeInTheDocument();
    expect(scope.getByLabelText('Reports to')).toBeInTheDocument();

    // The user was fetched by the dedicated by-code endpoint and the options were fetched.
    expect(calls.some((c) => c.url.includes('/api/admin/sales-users/by-code/Pune101'))).toBe(true);
    expect(calls.some((c) => c.url.startsWith('/api/admin/sales-users/options'))).toBe(true);

    // Change the name and save → PATCH the dedicated employee endpoint.
    await userEvent.clear(scope.getByPlaceholderText('e.g. Priya Sharma'));
    await userEvent.type(scope.getByPlaceholderText('e.g. Priya Sharma'), 'Asha P');
    await userEvent.click(scope.getByRole('button', { name: /^save changes$/i }));

    await waitFor(() => {
      const patch = calls.find((c) => /\/api\/admin\/sales-users\/s1$/.test(c.url) && c.init?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String(patch!.init!.body));
      expect(body.name).toBe('Asha P');
    });

    // Modal closes and the hierarchy list is re-fetched (>1 GET to hierarchy-config).
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const gets = calls.filter((c) => c.url.startsWith('/api/admin/hierarchy-config'));
      expect(gets.length).toBeGreaterThan(1);
    });
  });

  it('HE11: search by phone narrows the list (ported from H40); clearing restores it', async () => {
    installFetch();
    render(<HierarchyPage />);
    expect(await screen.findByTestId('hierarchy-edit-Pune101')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fill vacant position pune102/i })).toBeInTheDocument();

    const search = screen.getByTestId('employee-search');
    await userEvent.type(search, '9800000009'); // Asha Patel's phone
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /fill vacant position pune102/i })).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('hierarchy-edit-Pune101')).toBeInTheDocument();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    await userEvent.clear(search);
    expect(await screen.findByRole('button', { name: /fill vacant position pune102/i })).toBeInTheDocument();
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
  });

  it('HE12: stat cards count the loaded positions (ported from H48) — total / active / vacant', async () => {
    installFetch();
    render(<HierarchyPage />);
    await screen.findByTestId('hierarchy-edit-Pune101');
    await waitFor(() => expect(screen.getByTestId('stat-total')).toHaveTextContent('2'));
    expect(screen.getByTestId('stat-active')).toHaveTextContent('1');
    expect(screen.getByTestId('stat-placeholder')).toHaveTextContent('1');
  });

  it('HE4: when the employee can\'t be loaded (404), an honest error is shown and no modal opens', async () => {
    // by-code returns 404 (e.g. the employee was since deactivated) → honest toast, no modal.
    installFetch((url, init) => {
      if (url.startsWith('/api/admin/sales-users/by-code/') && (!init || !init.method || init.method === 'GET')) {
        return jsonRes(false, 404, { success: false, error: 'Employee not found.' });
      }
      return undefined;
    });
    render(<HierarchyPage />);
    await screen.findByTestId('hierarchy-edit-Pune101');

    await userEvent.click(await screen.findByTestId('hierarchy-edit-Pune101'));

    expect(await screen.findByText(/couldn't load this employee to edit/i)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
