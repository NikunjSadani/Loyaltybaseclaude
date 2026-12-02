/// <reference types="vitest/globals" />
/**
 * GIFPOD — Redemption orders list × proof of delivery (owner 2026-11-30).
 *  - a Delivered physical gift the server flags `noPod` shows a "No POD" badge; others don't;
 *  - "Proof of delivery…" opens the per-order POD panel under the row (client admin: read-only, operator: upload);
 *  - PHYSICAL gifts only: no toggle on cash / gift-card orders; read-only Gifsy staff get no toggle (badge stays);
 *  - an in-place status change re-reads "No POD" and never remounts an open POD panel.
 */
import React from 'react';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach } from 'vitest';
import AdminGiftsPage from '../page';

const session = vi.hoisted(() => ({ role: 'CLIENT_ADMIN' as string | null, perms: [] as string[] }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: session.role ?? 'CLIENT_ADMIN' }) }));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    role: session.role,
    permissions: session.perms,
    ready: true,
    error: false,
    has: (p: string) => session.role !== 'GIFSY_STAFF' || session.perms.includes(p),
    retry: () => {},
  }),
}));

const base = {
  reward: { id: 'r1', name: 'Steel Bottle', redemptionMode: 'PHYSICAL_GIFT' },
  redemptionMode: 'PHYSICAL_GIFT',
  totalPointsCost: 500,
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-01T00:00:00.000Z',
};
const ORDERS = [
  { ...base, id: 'o1', orderNumber: 'RDM-1', partner: { id: 'p1', businessName: 'Store One' }, status: 'DELIVERED', noPod: true },
  { ...base, id: 'o2', orderNumber: 'RDM-2', partner: { id: 'p2', businessName: 'Store Two' }, status: 'DISPATCHED', noPod: false },
  {
    ...base, id: 'o3', orderNumber: 'RDM-3', partner: { id: 'p3', businessName: 'Store Three' }, status: 'DELIVERED',
    redemptionMode: 'BANK_TRANSFER', reward: { id: 'r2', name: 'Cash', redemptionMode: 'BANK_TRANSFER' }, noPod: false,
  },
  {
    ...base, id: 'o4', orderNumber: 'RDM-4', partner: { id: 'p4', businessName: 'Store Four' }, status: 'DELIVERED',
    redemptionMode: 'GIFT_CARD', reward: { id: 'r3', name: 'Voucher', redemptionMode: 'GIFT_CARD' }, noPod: false,
  },
  // A physical-gift item sent as a DIGITAL VOUCHER: the server's rule says no POD (podEligible false).
  { ...base, id: 'o5', orderNumber: 'RDM-5', partner: { id: 'p5', businessName: 'Store Five' }, status: 'DELIVERED', noPod: false, podEligible: false },
];

const podList = (id: string, canWrite: boolean) => ({
  orderId: id, orderNumber: id, status: 'DELIVERED', files: [], maxFiles: 5, legacyPodUrl: null,
  canUpload: canWrite, uploadBlockedReason: null, canRemove: canWrite, noPod: true,
});

function jsonOk(data: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }) });
}

function installFetch(canWrite: boolean, detailNoPod = true) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const pod = url.match(/^\/api\/rewards\/orders\/(o\d)\/pod$/);
    if (pod) return jsonOk(podList(pod[1], canWrite));
    if (url === '/api/rewards/orders/o2/transition' && init?.method === 'POST') {
      return jsonOk({ order: { id: 'o2', status: 'DELIVERED', updatedAt: '2026-05-02T00:00:00.000Z' } });
    }
    if (url === '/api/admin/gift-orders/o2') return jsonOk({ voucherFillable: false, noPod: detailNoPod });
    if (url.startsWith('/api/rewards/orders')) {
      return jsonOk({ orders: ORDERS, pagination: { page: 1, limit: 100, total: ORDERS.length, pages: 1 }, nextCursor: null });
    }
    if (url.startsWith('/api/admin/rewards/catalog')) return jsonOk({ items: [], pagination: { page: 1, limit: 200, total: 0, pages: 0 } });
    if (url.startsWith('/api/admin/rewards/categories')) return jsonOk({ categories: [] });
    return jsonOk({});
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

async function openFulfilment() {
  render(<AdminGiftsPage />);
  await userEvent.click(await screen.findByRole('button', { name: /fulfilment/i }));
}

const rowOf = async (no: string) => (await screen.findByText(no)).closest('tr') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  session.role = 'CLIENT_ADMIN';
  session.perms = [];
});

describe('GIFPOD — Redemption orders × proof of delivery', () => {
  it('GIFPOD1: "No POD" badge only on the flagged row; no POD toggle on cash or gift-card orders', async () => {
    installFetch(false);
    await openFulfilment();
    const r1 = await rowOf('RDM-1');
    expect(within(r1).getByTestId('no-pod-badge').textContent).toBe('No POD');
    expect(within(await rowOf('RDM-2')).queryByTestId('no-pod-badge')).toBeNull();
    expect(within(r1).getByTestId('order-pod-toggle')).toBeTruthy();
    expect(within(await rowOf('RDM-3')).queryByTestId('order-pod-toggle')).toBeNull();
    expect(within(await rowOf('RDM-4')).queryByTestId('order-pod-toggle')).toBeNull();
    // Physical gift sent as a digital voucher → the server's podEligible:false hides the toggle.
    expect(within(await rowOf('RDM-5')).queryByTestId('order-pod-toggle')).toBeNull();
  });

  it('GIFPOD2: client admin opens a READ-ONLY POD panel (no upload control)', async () => {
    const fn = installFetch(false);
    await openFulfilment();
    const toggle = within(await rowOf('RDM-1')).getByTestId('order-pod-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByTestId('pod-empty')).toBeTruthy();
    expect(screen.queryByTestId('pod-input')).toBeNull();
    expect(screen.getByText(/View only — Gifsy or the fulfilment partner adds proof of delivery/)).toBeTruthy();
    expect((fn.mock.calls as [string][]).some(([u]) => u === '/api/rewards/orders/o1/pod')).toBe(true);
  });

  it('GIFPOD3: a Gifsy operator gets the upload control in the panel', async () => {
    session.role = 'GIFSY_ADMIN';
    installFetch(true);
    await openFulfilment();
    await userEvent.click(within(await rowOf('RDM-1')).getByTestId('order-pod-toggle'));
    const input = (await screen.findByTestId('pod-input')) as HTMLInputElement;
    expect(input.disabled).toBe(false);
  });

  it('GIFPOD4: read-only Gifsy staff see the "No POD" badge but get NO proof-of-delivery toggle', async () => {
    session.role = 'GIFSY_STAFF';
    session.perms = ['rewards:read'];
    const fn = installFetch(false);
    await openFulfilment();
    const r1 = await rowOf('RDM-1');
    expect(within(r1).getByTestId('no-pod-badge')).toBeTruthy();
    expect(screen.queryAllByTestId('order-pod-toggle')).toHaveLength(0);
    expect((fn.mock.calls as [string][]).some(([u]) => /\/pod$/.test(u))).toBe(false);
  });

  it('GIFPOD5: a status change re-reads "No POD" from the server and the open POD panel is NOT remounted', async () => {
    session.role = 'GIFSY_ADMIN';
    installFetch(true, true);
    await openFulfilment();
    const r2 = await rowOf('RDM-2');
    expect(within(r2).queryByTestId('no-pod-badge')).toBeNull();
    await userEvent.click(within(r2).getByTestId('order-pod-toggle'));
    const panelBefore = await screen.findByTestId('pod-panel');

    // Advance DISPATCHED → DELIVERED (the row remounts: its key carries the status).
    await userEvent.click(within(r2).getByRole('button', { name: /advance/i }));
    await userEvent.selectOptions(await screen.findByDisplayValue('DELIVERED'), 'DELIVERED');
    await userEvent.click(screen.getByRole('button', { name: /Confirm → DELIVERED/ }));

    // The re-read flags it "No POD" (the transition response did not carry it).
    await waitFor(async () => expect(within(await rowOf('RDM-2')).getByTestId('no-pod-badge')).toBeTruthy());
    // Same panel element — an upload in it would have kept running.
    expect(screen.getByTestId('pod-panel')).toBe(panelBefore);
  });
});
