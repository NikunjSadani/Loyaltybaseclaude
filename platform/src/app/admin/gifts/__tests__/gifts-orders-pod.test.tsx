/// <reference types="vitest/globals" />
/**
 * GIFPOD — Redemption orders list × proof of delivery (owner 2026-11-30).
 *  - a Delivered physical gift the server flags `noPod` shows a "No POD" badge; others don't;
 *  - "Proof of delivery…" opens the per-order POD panel under the row (client admin: read-only, operator: upload);
 *  - cash orders have no POD toggle.
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach } from 'vitest';
import AdminGiftsPage from '../page';

const session = vi.hoisted(() => ({ role: 'CLIENT_ADMIN' as string | null }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: session.role ?? 'CLIENT_ADMIN' }) }));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ role: session.role, permissions: [], ready: true, error: false, has: () => true, retry: () => {} }),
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
  { ...base, id: 'o2', orderNumber: 'RDM-2', partner: { id: 'p2', businessName: 'Store Two' }, status: 'DELIVERED', noPod: false },
  {
    ...base, id: 'o3', orderNumber: 'RDM-3', partner: { id: 'p3', businessName: 'Store Three' }, status: 'DELIVERED',
    redemptionMode: 'BANK_TRANSFER', reward: { id: 'r2', name: 'Cash', redemptionMode: 'BANK_TRANSFER' }, noPod: false,
  },
];

const podList = (canWrite: boolean) => ({
  orderId: 'o1', orderNumber: 'RDM-1', status: 'DELIVERED', files: [], maxFiles: 5, legacyPodUrl: null,
  canUpload: canWrite, uploadBlockedReason: null, canRemove: canWrite, noPod: true,
});

function jsonOk(data: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }) });
}

function installFetch(canWrite: boolean) {
  const fn = vi.fn((url: string) => {
    if (url === '/api/rewards/orders/o1/pod') return jsonOk(podList(canWrite));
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  session.role = 'CLIENT_ADMIN';
});

describe('GIFPOD — Redemption orders × proof of delivery', () => {
  it('GIFPOD1: "No POD" badge only on the flagged row; cash orders get no POD toggle', async () => {
    installFetch(false);
    await openFulfilment();
    const row1 = (await screen.findByText('RDM-1')).closest('tr') as HTMLElement;
    const row2 = screen.getByText('RDM-2').closest('tr') as HTMLElement;
    const row3 = screen.getByText('RDM-3').closest('tr') as HTMLElement;
    expect(within(row1).getByTestId('no-pod-badge').textContent).toBe('No POD');
    expect(within(row2).queryByTestId('no-pod-badge')).toBeNull();
    expect(within(row1).getByTestId('order-pod-toggle')).toBeTruthy();
    expect(within(row3).queryByTestId('order-pod-toggle')).toBeNull();
  });

  it('GIFPOD2: client admin opens a READ-ONLY POD panel (no upload control)', async () => {
    const fn = installFetch(false);
    await openFulfilment();
    const row1 = (await screen.findByText('RDM-1')).closest('tr') as HTMLElement;
    const toggle = within(row1).getByTestId('order-pod-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByTestId('pod-empty')).toBeTruthy();
    expect(screen.queryByTestId('pod-input')).toBeNull();
    expect(screen.getByText(/View only — Gifsy adds proof of delivery/)).toBeTruthy();
    expect((fn.mock.calls as [string][]).some(([u]) => u === '/api/rewards/orders/o1/pod')).toBe(true);
  });

  it('GIFPOD3: a Gifsy operator gets the upload control in the panel', async () => {
    session.role = 'GIFSY_ADMIN';
    installFetch(true);
    await openFulfilment();
    const row1 = (await screen.findByText('RDM-1')).closest('tr') as HTMLElement;
    await userEvent.click(within(row1).getByTestId('order-pod-toggle'));
    const input = (await screen.findByTestId('pod-input')) as HTMLInputElement;
    expect(input.disabled).toBe(false);
  });
});
