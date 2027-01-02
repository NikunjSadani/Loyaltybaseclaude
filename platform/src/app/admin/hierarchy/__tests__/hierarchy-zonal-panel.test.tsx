/// <reference types="vitest/globals" />
/**
 * ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) — the zonal admin panel on the Employee Hierarchy page.
 *
 * HZ1: no `zonal` block (Deoleo / Bajaj) → no panel; the page is unchanged
 * HZ2: panel off → "Turn on" POSTs the label to /zonal-level and reloads
 * HZ3: panel on → one row per ZTMSE with zone + status; ZTMSEs are never chain rows (filtered even if sent)
 * HZ4: "Change zone" previews first (dryRun, nothing saved); a warning is shown and saved only on confirm
 * HZ4b: no warning → saves straight after the preview
 * HZ8: edit dialog — a ZNM move that changes a ZTMSE's NSM shows the warning BEFORE saving; "Save anyway" confirms
 * HZ5: "Add" POSTs the new ZTMSE (ID, name, phone, zone) — disabled until the phone is 10 digits
 * HZ6: a refusal (409) is shown in plain words (no silent failure)
 * HZ7: the edit dialog for a ZTMSE fixes level + reports-to; chain edits never offer the zonal level or a ZTMSE manager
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
import { roleDisplayLabel } from '@/components/admin/EditUserModal';

const base = { tenantId: 'pladis', hierarchyPath: '/', hasOutlets: false, hasSubReports: false };
const EMPLOYEES = [
  { ...base, id: 'N1', roleCode: 'NSM', roleLabel: 'NSM', reportsToId: null, name: 'Nisha', mobile: '9800000001', status: 'ACTIVE' },
  { ...base, id: 'Z1', roleCode: 'ZNM', roleLabel: 'ZNM', reportsToId: 'N1', name: 'Zubin', mobile: '9800000002', status: 'ACTIVE' },
  { ...base, id: 'Z2', roleCode: 'ZNM', roleLabel: 'ZNM', reportsToId: 'N1', name: null, mobile: null, status: 'PLACEHOLDER' },
  { ...base, id: 'X1', roleCode: 'XSR', roleLabel: 'XSR', reportsToId: 'Z1', name: 'Xavier', mobile: '9800000003', status: 'ACTIVE' },
  // A stray side-level row must never show as a chain row.
  { ...base, id: 'ZT-STRAY', roleCode: 'ZONAL', roleLabel: 'ZTMSE', reportsToId: null, name: 'Stray', mobile: '9800000099', status: 'ACTIVE' },
];
const ROW = {
  salesUserId: 'su-zt1', code: 'ZT1', name: 'Tara', mobile: '9800000009', status: 'ACTIVE',
  znmCode: 'Z1', znmName: 'Zubin', zoneStatus: 'OK', nsmCode: 'N1', nsmName: 'Nisha', cardsHeld: 12,
};

function jsonRes(ok: boolean, status: number, body: unknown) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

function installFetch(zonal: unknown, over?: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const custom = over?.(url, init);
    if (custom !== undefined) return custom as Promise<unknown>;
    if (url === '/api/admin/hierarchy-config' && (!init?.method || init.method === 'GET')) {
      return jsonRes(true, 200, { success: true, data: { employees: EMPLOYEES, ...(zonal ? { zonal } : {}) } });
    }
    return jsonRes(true, 200, { success: true, data: {} });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}
const bodyOf = (c: { init?: RequestInit }) => JSON.parse(String(c.init?.body ?? '{}'));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('role badge label (User Accounts)', () => {
  it('a zonal admin shows the client label, else "Zonal admin" — never ZONAL_ADMIN; other roles unchanged', () => {
    expect(roleDisplayLabel('ZONAL_ADMIN', 'ZTMSE')).toBe('ZTMSE');
    expect(roleDisplayLabel('ZONAL_ADMIN', null)).toBe('Zonal admin');
    expect(roleDisplayLabel('ZONAL_ADMIN', '  ')).toBe('Zonal admin');
    expect(roleDisplayLabel('CLIENT_ADMIN', 'ignored')).toBe('Client Admin');
    expect(roleDisplayLabel('SALES_ISR')).toBe('SALES_ISR');
  });
});

describe('Employee Hierarchy — zonal admin panel', () => {
  beforeEach(() => { localStorage.clear(); });

  it('HZ1: no zonal block → no panel', async () => {
    installFetch(undefined);
    render(<HierarchyPage />);
    expect(await screen.findByText('Xavier')).toBeInTheDocument();
    expect(screen.queryByTestId('zonal-panel')).not.toBeInTheDocument();
  });

  it('HZ2: panel off → Turn on posts the label and reloads', async () => {
    const { calls } = installFetch({ enabled: false, label: 'Zonal admin', rows: [] });
    render(<HierarchyPage />);
    const panel = await screen.findByTestId('zonal-panel');
    await userEvent.type(within(panel).getByTestId('zonal-label-input'), 'ZTMSE');
    await userEvent.click(within(panel).getByTestId('zonal-enable'));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/admin/hierarchy-config/zonal-level' && c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.url === '/api/admin/hierarchy-config/zonal-level')!;
    expect(bodyOf(post)).toEqual({ label: 'ZTMSE' });
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/admin/hierarchy-config').length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText('Role turned on.')).toBeInTheDocument();
  });

  it('HZ3: rows show zone + status; ZTMSEs are never chain rows', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW, { ...ROW, code: 'ZT2', name: 'Uma', znmCode: null, znmName: null, zoneStatus: 'NO_ZONE', nsmCode: null, nsmName: null, cardsHeld: 0 }, { ...ROW, code: 'ZT3', name: 'Vani', znmCode: 'Z2', znmName: null, zoneStatus: 'ZNM_INACTIVE' }] });
    render(<HierarchyPage />);
    const row = await screen.findByTestId('zonal-row-ZT1');
    expect(within(row).getByText('Z1 — Zubin')).toBeInTheDocument();
    expect(within(row).getByTestId('zonal-status-ZT1')).toHaveTextContent('Zone set');
    expect(within(row).getByText('Nisha (N1)')).toBeInTheDocument();
    expect(within(row).getByText('12')).toBeInTheDocument();
    expect(screen.getByTestId('zonal-status-ZT2')).toHaveTextContent('Zone not set');
    expect(screen.getByTestId('zonal-status-ZT3')).toHaveTextContent('ZNM post vacant');
    expect(screen.getByRole('heading', { name: 'ZTMSEs' })).toBeInTheDocument();
    // The stray side-level row is not in the chain table / stats.
    expect(screen.queryByText('Stray')).not.toBeInTheDocument();
    expect(screen.getByTestId('stat-total')).toHaveTextContent('4');
  });

  const introText = () => screen.getByTestId('zonal-panel').querySelector('p')!.textContent;
  const CARDS_ON = "A ZTMSE looks after one ZNM's zone (the ZNM and everyone under them) for scratch cards: gives cards from their own stock, takes unused cards back, and sees the zone's reports. They never redeem or approve. They are not part of the chain file.";
  const CARDS_OFF = 'A zonal admin looks after one zone for scratch cards. Turn the role on and give it the name your team uses (for example “ZTMSE”).';

  it('HZ9: scratch-card client (no usedFor) → the original wording and the Cards held column, word for word', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] });
    const { unmount } = render(<HierarchyPage />);
    await screen.findByTestId('zonal-row-ZT1');
    expect(introText()).toBe(CARDS_ON);
    expect(screen.getByRole('columnheader', { name: 'Cards held' })).toBeInTheDocument();
    unmount();
    installFetch({ enabled: false, label: 'Zonal admin', rows: [] });
    render(<HierarchyPage />);
    await screen.findByTestId('zonal-panel');
    expect(introText()).toBe(CARDS_OFF);
  });

  it('HZ10: wheel without scratch cards → wheel wording, no cards anywhere, edit row still spans the table', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [{ ...ROW, cardsHeld: 0 }], usedFor: ['SPIN_WHEEL'] });
    const { unmount } = render(<HierarchyPage />);
    await screen.findByTestId('zonal-row-ZT1');
    expect(introText()).toMatch(/for Spin the Wheel: sees the zone's wheel results\. They can only view\./);
    expect(screen.getByTestId('zonal-panel')).not.toHaveTextContent(/card/i);
    await userEvent.click(screen.getByTestId('zonal-change-zone-ZT1'));
    const columns = within(screen.getByTestId('zonal-table')).getAllByRole('columnheader').length;
    expect(within(screen.getByTestId('zonal-edit-row-ZT1')).getByRole('cell')).toHaveAttribute('colspan', String(columns));
    unmount();
    installFetch({ enabled: false, label: 'Zonal admin', rows: [], usedFor: ['SPIN_WHEEL'] });
    render(<HierarchyPage />);
    await screen.findByTestId('zonal-panel');
    expect(introText()).toBe(CARDS_OFF.replace('scratch cards', 'Spin the Wheel'));
  });

  it('HZ11: both modules → names both; cards left over after scratch cards were switched off still show', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW], usedFor: ['SCRATCH_CARDS', 'SPIN_WHEEL'] });
    const { unmount } = render(<HierarchyPage />);
    await screen.findByTestId('zonal-row-ZT1');
    expect(introText()).toMatch(/for scratch cards and Spin the Wheel: gives cards .* card reports and wheel results/);
    expect(screen.getByRole('columnheader', { name: 'Cards held' })).toBeInTheDocument();
    unmount();
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW], usedFor: ['SPIN_WHEEL'] });
    render(<HierarchyPage />);
    expect(within(await screen.findByTestId('zonal-row-ZT1')).getByText('12')).toBeInTheDocument();
  });

  it('HZ4: Change zone previews first, shows the warning, and saves only on confirm', async () => {
    const W = '3 cards they gave are still with people in the old zone.';
    const { calls } = installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] }, (url, init) =>
      url === '/api/admin/hierarchy-config/zonal-zone' && init?.method === 'PUT'
        ? jsonRes(true, 200, { success: true, data: bodyOf({ init }).dryRun ? { dryRun: true, warning: W } : { warning: W } })
        : undefined,
    );
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('zonal-change-zone-ZT1'));
    const select = screen.getByLabelText('Zone for ZT1');
    // ZNM options: chain ZNMs only (a vacant one included), never the ZTMSE or other rungs.
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['No zone', 'Z1 — Zubin', 'Z2 (vacant)']);
    await userEvent.selectOptions(select, 'Z2');
    await userEvent.click(within(screen.getByTestId('zonal-edit-row-ZT1')).getByRole('button', { name: 'Save' }));
    // Preview only — the confirm box shows the warning; nothing saved yet.
    const confirm = await screen.findByTestId('zonal-zone-confirm-ZT1');
    expect(confirm).toHaveTextContent(W);
    const zoneCalls = () => calls.filter((c) => c.url === '/api/admin/hierarchy-config/zonal-zone');
    expect(zoneCalls().map(bodyOf)).toEqual([{ zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2', dryRun: true }]);
    await userEvent.click(screen.getByTestId('zonal-zone-confirm-yes-ZT1'));
    await waitFor(() => expect(zoneCalls()).toHaveLength(2));
    expect(bodyOf(zoneCalls()[1])).toEqual({ zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    expect(await screen.findByTestId('zonal-notice')).toHaveTextContent(`Zone saved. ${W}`);
  });

  it('HZ4c: Change zone opens BELOW the row — the row keeps its cells (ID, name, current zone, status), so columns never shift', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] });
    render(<HierarchyPage />);
    const row = await screen.findByTestId('zonal-row-ZT1');
    const before = within(row).getAllByRole('cell').length;
    await userEvent.click(screen.getByTestId('zonal-change-zone-ZT1'));
    expect(within(row).getAllByRole('cell')).toHaveLength(before);
    expect(within(row).getByText('Z1 — Zubin')).toBeInTheDocument();
    expect(within(row).getByTestId('zonal-status-ZT1')).toHaveTextContent('Zone set');
    expect(within(row).queryByLabelText('Zone for ZT1')).toBeNull();
    expect(screen.getByTestId('zonal-change-zone-ZT1')).toBeDisabled();
    expect(within(row).getAllByRole('cell')[0].className).toMatch(/whitespace-nowrap/);
    const edit = screen.getByTestId('zonal-edit-row-ZT1');
    expect(edit.previousElementSibling).toBe(row);
    expect(within(edit).getByRole('cell')).toHaveAttribute('colspan', '7');
    expect(within(edit).getByLabelText('Zone for ZT1')).toBeInTheDocument();
    await userEvent.click(within(edit).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('zonal-edit-row-ZT1')).toBeNull();
    expect(screen.getByTestId('zonal-change-zone-ZT1')).toBeEnabled();
  });

  it('HZ4b: no warning → saves straight after the preview; "Don\'t change" never saves', async () => {
    const { calls } = installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] }, (url, init) =>
      url === '/api/admin/hierarchy-config/zonal-zone' && init?.method === 'PUT'
        ? jsonRes(true, 200, { success: true, data: bodyOf({ init }).dryRun ? { dryRun: true } : {} })
        : undefined,
    );
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('zonal-change-zone-ZT1'));
    await userEvent.selectOptions(screen.getByLabelText('Zone for ZT1'), 'Z2');
    await userEvent.click(within(screen.getByTestId('zonal-edit-row-ZT1')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/admin/hierarchy-config/zonal-zone')).toHaveLength(2));
    expect(screen.queryByTestId('zonal-zone-confirm-ZT1')).not.toBeInTheDocument();
    expect(await screen.findByTestId('zonal-notice')).toHaveTextContent('Zone saved.');
  });

  it('HZ8: edit dialog — a ZNM move that changes a ZTMSE NSM is shown before saving; "Save anyway" resends with confirm', async () => {
    const OPTIONS = {
      levels: [{ id: 'lz', code: 'ZNM', name: 'ZNM', level: 5 }, { id: 'ln', code: 'NSM', name: 'NSM', level: 6 }],
      managers: [
        { id: 'su-n1', name: 'Nisha', employeeCode: 'N1', hierarchyLevelId: 'ln' },
        { id: 'su-n2', name: 'Naveen', employeeCode: 'N2', hierarchyLevelId: 'ln' },
      ],
    };
    const Z1 = { id: 'u-z1', name: 'Zubin', email: null, phone: '9800000002', role: 'SALES_STATE_HEAD', status: 'ACTIVE',
      salesUser: { id: 'su-z1', employeeCode: 'Z1', hierarchyLevelId: 'lz', reportingToId: 'su-n1' } };
    const W = "ZTMSE Tara (ZT1) will report to Naveen, N2 instead of Nisha, N1. 7 cards came to them from Nisha, N1; those stay counted as given by that NSM, so that NSM's Summary table will no longer add up for them.";
    const { calls } = installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] }, (url, init) => {
      if (url.startsWith('/api/admin/sales-users/options')) return jsonRes(true, 200, { success: true, data: OPTIONS });
      if (url.includes('/by-code/Z1')) return jsonRes(true, 200, { success: true, data: { user: Z1 } });
      if (url === '/api/admin/sales-users/su-z1' && init?.method === 'PATCH') {
        return bodyOf({ init }).confirmZonalMove
          ? jsonRes(true, 200, { success: true, data: { employee: {} } })
          : jsonRes(false, 409, { success: false, error: W, details: { code: 'ZONAL_MOVE_CONFIRM', warning: W } });
      }
      return undefined;
    });
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('hierarchy-edit-Z1'));
    const dialog = within(await screen.findByRole('dialog'));
    await waitFor(() => expect(within(dialog.getByLabelText('Reports to')).getAllByRole('option').length).toBeGreaterThan(1));
    await userEvent.selectOptions(dialog.getByLabelText('Reports to'), 'su-n2');
    await userEvent.click(dialog.getByRole('button', { name: /^save changes$/i }));
    const warn = await dialog.findByTestId('zonal-move-warning');
    expect(warn).toHaveTextContent(W);
    const patches = () => calls.filter((c) => c.url === '/api/admin/sales-users/su-z1');
    expect(patches().map(bodyOf)).toEqual([{ reportingToId: 'su-n2' }]);
    await userEvent.click(dialog.getByTestId('zonal-move-confirm'));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(bodyOf(patches()[1])).toEqual({ reportingToId: 'su-n2', confirmZonalMove: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('HZ5: Add posts the new ZTMSE; disabled until the phone is 10 digits', async () => {
    const { calls } = installFetch({ enabled: true, label: 'ZTMSE', rows: [] });
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('zonal-add-open'));
    const form = screen.getByTestId('zonal-add-form');
    await userEvent.type(within(form).getByLabelText('Employee ID'), 'ZT9');
    await userEvent.type(within(form).getByLabelText('Name'), 'Vani');
    await userEvent.type(within(form).getByLabelText('Phone'), '98765');
    expect(screen.getByTestId('zonal-add-submit')).toBeDisabled();
    await userEvent.type(within(form).getByLabelText('Phone'), '43210');
    await userEvent.selectOptions(within(form).getByLabelText('Zone (ZNM)'), 'Z1');
    expect(screen.getByTestId('zonal-add-submit')).toBeEnabled();
    await userEvent.click(screen.getByTestId('zonal-add-submit'));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/admin/hierarchy-config/zonal-employee')).toBe(true));
    expect(bodyOf(calls.find((c) => c.url === '/api/admin/hierarchy-config/zonal-employee')!)).toEqual({
      employeeCode: 'ZT9', name: 'Vani', phone: '9876543210', znmEmployeeCode: 'Z1',
    });
  });

  it('HZ6: a refusal is shown in plain words', async () => {
    installFetch({ enabled: true, label: 'ZTMSE', rows: [] }, (url, init) =>
      url === '/api/admin/hierarchy-config/zonal-level' && init?.method === 'DELETE'
        ? jsonRes(false, 409, { success: false, error: 'The ZTMSE role can’t be turned off: 1 removed ZTMSE still keeps their card history under it.' })
        : undefined,
    );
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByTestId('zonal-disable'));
    expect(await screen.findByTestId('zonal-error')).toHaveTextContent('1 removed ZTMSE still keeps their card history');
  });

  it('HZ7: edit dialog — a ZTMSE has a fixed level + reports-to; a chain person never sees the zonal level or a ZTMSE manager', async () => {
    const OPTIONS = {
      levels: [
        { id: 'lx', code: 'XSR', name: 'XSR', level: 1 },
        { id: 'lz', code: 'ZNM', name: 'ZNM', level: 5 },
        { id: 'lzt', code: 'ZONAL', name: 'ZTMSE', level: 50 },
      ],
      managers: [
        { id: 'su-z1', name: 'Zubin', employeeCode: 'Z1', hierarchyLevelId: 'lz' },
        { id: 'su-zt1', name: 'Tara', employeeCode: 'ZT1', hierarchyLevelId: 'lzt' },
      ],
    };
    const users: Record<string, unknown> = {
      ZT1: { id: 'u-zt', name: 'Tara', email: null, phone: '9800000009', role: 'ZONAL_ADMIN', status: 'ACTIVE',
        salesUser: { id: 'su-zt1', employeeCode: 'ZT1', hierarchyLevelId: 'lzt', reportingToId: 'su-n1' } },
      X1: { id: 'u-x', name: 'Xavier', email: null, phone: '9800000003', role: 'SALES_ISR', status: 'ACTIVE',
        salesUser: { id: 'su-x1', employeeCode: 'X1', hierarchyLevelId: 'lx', reportingToId: 'su-z1' } },
    };
    installFetch({ enabled: true, label: 'ZTMSE', rows: [ROW] }, (url) => {
      if (url.startsWith('/api/admin/sales-users/options')) return jsonRes(true, 200, { success: true, data: OPTIONS });
      const m = /by-code\/(.+)$/.exec(url);
      if (m) return jsonRes(true, 200, { success: true, data: { user: users[decodeURIComponent(m[1])] } });
      return undefined;
    });
    render(<HierarchyPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit ZT1' }));
    let dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByLabelText('Level')).toBeDisabled();
    expect(dialog.getByLabelText('Reports to')).toBeDisabled();
    expect(within(dialog.getByLabelText('Level')).getAllByRole('option').map((o) => o.textContent)).toEqual(['ZTMSE']);
    expect(dialog.getByTestId('zonal-fixed-note')).toHaveTextContent('ZTMSE panel');
    await userEvent.click(dialog.getByRole('button', { name: /cancel/i }));

    await userEvent.click(await screen.findByTestId('hierarchy-edit-X1'));
    dialog = within(await screen.findByRole('dialog'));
    expect(within(dialog.getByLabelText('Level')).getAllByRole('option').map((o) => o.textContent)).toEqual(['XSR', 'ZNM']);
    const mgrs = within(dialog.getByLabelText('Reports to')).getAllByRole('option').map((o) => o.textContent);
    expect(mgrs.some((t) => t?.includes('Tara'))).toBe(false);
    expect(mgrs.some((t) => t?.includes('Zubin'))).toBe(true);
  });
});
