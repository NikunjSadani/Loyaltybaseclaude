/// <reference types="vitest/globals" />
/**
 * GIFVM — masked voucher codes on the Fulfilment queue (owner 2026-12-08, "Mask + permission").
 * A Gifsy staff who manages orders WITHOUT the reserved `rewards:view_voucher_code` receives the code
 * masked ("••••WXYZ" / "••••") with voucherCodeMasked: true and a stored PIN as "••••":
 *  - the row shows "•••• WXYZ" + the "needs 'View full voucher codes'" hint, the PIN as "saved
 *    (hidden)" with NO Show toggle (nothing to reveal);
 *  - the masked value is NEVER sent back on a transition (not the code, not the PIN);
 *  - the set-once PIN box still works for them — only the typed PIN is sent;
 *  - a write echo (masked) keeps the row masked.
 */

import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach } from 'vitest';
import AdminGiftsPage from '../page';

const session = vi.hoisted(() => ({ role: 'GIFSY_STAFF' as string, perms: ['rewards:read', 'rewards:manage_orders'] as string[] }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: session.role }) }));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    role: session.role, permissions: session.perms, ready: true, error: false,
    has: (p: string) => session.role !== 'GIFSY_STAFF' || session.perms.includes(p), retry: () => {},
  }),
}));

const base = {
  reward: { id: 'r1', name: 'Amazon Voucher 500', redemptionMode: 'GIFT_CARD' },
  partner: { id: 'p1', businessName: 'Store One' },
  redemptionMode: 'GIFT_CARD', totalPointsCost: 500,
  createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z',
};
const masked = { voucherCode: '••••WXYZ', voucherIssued: true, voucherCodeMasked: true, voucherProvider: 'Gifsy' };

function jsonOk(data: unknown) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data }) });
}

function installFetch(orders: unknown[], extra?: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const c = extra?.(url, init);
    if (c !== undefined) return c as Promise<unknown>;
    if (url.startsWith('/api/rewards/orders?')) {
      return jsonOk({ orders, pagination: { page: 1, limit: 100, total: orders.length, pages: 1 }, nextCursor: null });
    }
    if (url.startsWith('/api/admin/rewards/catalog')) return jsonOk({ items: [], pagination: { page: 1, limit: 200, total: 0, pages: 0 } });
    if (url.startsWith('/api/admin/rewards/categories')) return jsonOk({ categories: [] });
    return jsonOk({});
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

async function openRow(orderNumber: string) {
  render(<AdminGiftsPage />);
  await userEvent.click(await screen.findByRole('button', { name: /fulfilment/i }));
  return (await screen.findByText(orderNumber)).closest('tr') as HTMLElement;
}
const transitionBody = (calls: { url: string; init?: RequestInit }[]) =>
  JSON.parse(String(calls.find((c) => c.url.endsWith('/transition'))!.init!.body));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  session.role = 'GIFSY_STAFF';
  session.perms = ['rewards:read', 'rewards:manage_orders'];
});

const HINT = "needs the 'View full voucher codes' permission";

describe('GIFVM — masked voucher codes (staff without "View full voucher codes")', () => {
  it('GIFVM1: masked code (dots aria-hidden + screen-reader text), tooltip hint, PIN hidden with no Show toggle', async () => {
    installFetch([{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'DELIVERED', ...masked, voucherPin: '••••' }]);
    const row = await openRow('RDM-1');
    const cell = await within(row).findByTestId('order-voucher-code');
    expect(cell).toHaveTextContent('•••• WXYZ');
    expect(cell).toHaveAttribute('title', expect.stringContaining(HINT));
    expect(cell.querySelector('[aria-hidden="true"]')).toHaveTextContent('•••• WXYZ');
    expect(within(cell).getByText('Voucher code ending in WXYZ (full code hidden)')).toHaveClass('sr-only');
    expect(within(row).getByTestId('order-voucher-pin')).toHaveTextContent('PIN saved (hidden)');
    expect(within(row).queryByRole('button', { name: /show pin/i })).toBeNull();
    expect(within(row).queryByRole('button', { name: /copy/i })).toBeNull();
  });

  it('GIFVM1b: the permission hint appears ONCE above the table, not on every row', async () => {
    installFetch([
      { ...base, id: 'o1', orderNumber: 'RDM-1', status: 'DELIVERED', ...masked },
      { ...base, id: 'o2', orderNumber: 'RDM-2', status: 'DELIVERED', ...masked, voucherCode: '••••ABCD' },
    ]);
    await openRow('RDM-1');
    expect(screen.getAllByTestId('orders-voucher-masked-note')).toHaveLength(1);
    expect(screen.getByTestId('orders-voucher-masked-note')).toHaveTextContent(HINT);
    expect(screen.getAllByText(new RegExp(HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toHaveLength(1);
  });

  it('GIFVM2: a short code arrives fully masked — dots only, read as "Voucher code (full code hidden)"', async () => {
    installFetch([{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'DELIVERED', ...masked, voucherCode: '••••' }]);
    const row = await openRow('RDM-1');
    const cell = await within(row).findByTestId('order-voucher-code');
    expect(cell.querySelector('[aria-hidden="true"]')!.textContent).toBe('••••');
    expect(within(cell).getByText('Voucher code (full code hidden)')).toBeInTheDocument();
  });

  it('GIFVM3: a forward move never sends the masked code or PIN back (read-only masked display in the form)', async () => {
    const calls = installFetch([{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'CONFIRMED', ...masked, voucherPin: '••••', voucherFillable: true }]);
    const row = await openRow('RDM-1');
    await userEvent.click(await within(row).findByRole('button', { name: /advance/i }));
    expect(await screen.findByTestId('voucher-code-readonly')).toHaveTextContent('•••• WXYZ');
    expect(screen.getByTestId('voucher-pin-readonly')).toHaveTextContent('Saved (hidden)');
    expect(screen.queryByLabelText('Card no. / code')).toBeNull();
    expect(screen.queryByLabelText('PIN (if the card has one)')).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: /confirm → PROCESSING/i }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/transition'))).toBe(true));
    expect(transitionBody(calls)).toEqual({ toStatus: 'PROCESSING' });
    expect(JSON.stringify(calls.map((c) => c.init?.body ?? ''))).not.toContain('•');
  });

  it('GIFVM4: the set-once PIN box still works — only the typed PIN is sent, never the masked code', async () => {
    const calls = installFetch([{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'CONFIRMED', ...masked, voucherPin: null, voucherFillable: true }]);
    const row = await openRow('RDM-1');
    await userEvent.click(await within(row).findByRole('button', { name: /advance/i }));
    await userEvent.type(await screen.findByLabelText('PIN (if the card has one)'), ' 4829 ');
    await userEvent.click(await screen.findByRole('button', { name: /confirm → PROCESSING/i }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/transition'))).toBe(true));
    expect(transitionBody(calls)).toEqual({ toStatus: 'PROCESSING', voucherPin: '4829' });
  });

  it('GIFVM5: issuing a code from an UNMASKED no-code row → the masked echo turns the row masked (flags merged)', async () => {
    const calls = installFetch(
      [{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'CONFIRMED', voucherCode: null, voucherProvider: null }],
      (url) => (url.endsWith('/transition')
        ? jsonOk({ order: {
            id: 'o1', status: 'PROCESSING', voucherCode: '••••5678', voucherPin: '••••',
            voucherCodeMasked: true, voucherIssued: true, voucherProvider: null,
          } })
        : undefined),
    );
    const row = await openRow('RDM-1');
    expect(within(row).queryByTestId('order-voucher-code')).toBeNull();
    expect(screen.queryByTestId('orders-voucher-masked-note')).toBeNull();
    await userEvent.click(await within(row).findByRole('button', { name: /advance/i }));
    await userEvent.type(await screen.findByLabelText('Card no. / code'), 'AMZN-1111-2222-5678');
    await userEvent.type(await screen.findByLabelText('PIN (if the card has one)'), '9911');
    await userEvent.click(await screen.findByRole('button', { name: /confirm → PROCESSING/i }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/transition'))).toBe(true));
    const updated = (await screen.findByText('RDM-1')).closest('tr') as HTMLElement;
    await waitFor(() => expect(within(updated).getByText('PROCESSING')).toBeInTheDocument());
    const cell = within(updated).getByTestId('order-voucher-code');
    expect(cell).toHaveTextContent('•••• 5678');
    expect(cell).not.toHaveTextContent('AMZN');
    expect(cell).toHaveAttribute('title', expect.stringContaining(HINT));
    expect(within(updated).getByTestId('order-voucher-pin')).toHaveTextContent('PIN saved (hidden)');
    expect(within(updated).queryByRole('button', { name: /show pin/i })).toBeNull();
    expect(screen.getByTestId('orders-voucher-masked-note')).toBeInTheDocument();
  });

  it('GIFVM5b: the follow-up re-read takes code + PIN + masked flags together', async () => {
    installFetch(
      [{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'CONFIRMED', voucherCode: null, voucherProvider: null }],
      (url) => {
        if (url.endsWith('/transition')) return jsonOk({ order: { id: 'o1', status: 'PROCESSING' } });
        if (url === '/api/admin/gift-orders/o1') {
          return jsonOk({ id: 'o1', voucherCode: '••••5678', voucherPin: null, voucherCodeMasked: true, voucherIssued: true, voucherFillable: true });
        }
        return undefined;
      },
    );
    const row = await openRow('RDM-1');
    await userEvent.click(await within(row).findByRole('button', { name: /advance/i }));
    await userEvent.type(await screen.findByLabelText('Card no. / code'), 'AMZN-1111-2222-5678');
    await userEvent.click(await screen.findByRole('button', { name: /confirm → PROCESSING/i }));
    const updated = (await screen.findByText('RDM-1')).closest('tr') as HTMLElement;
    await waitFor(() => expect(within(updated).getByTestId('order-voucher-code')).toHaveTextContent('•••• 5678'));
    expect(within(updated).getByTestId('order-voucher-code')).toHaveAttribute('title', expect.stringContaining(HINT));
  });

  it('GIFVM6: GIFSY_ADMIN (full code, no mask flag) is unchanged — full code, no note, no tooltip', async () => {
    session.role = 'GIFSY_ADMIN'; session.perms = [];
    installFetch([{ ...base, id: 'o1', orderNumber: 'RDM-1', status: 'DELIVERED', voucherCode: 'AMZN-1234-5678-WXYZ', voucherProvider: 'Gifsy' }]);
    const row = await openRow('RDM-1');
    const cell = await within(row).findByTestId('order-voucher-code');
    expect(cell).toHaveTextContent('AMZN-1234-5678-WXYZ');
    expect(cell).not.toHaveAttribute('title');
    expect(screen.queryByTestId('orders-voucher-masked-note')).toBeNull();
  });
});
