/// <reference types="vitest/globals" />
/**
 * INVGF — both "Generate invoices" screens surface `gstFlags` (§14-3) as their own alert; absent → no alert.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({ role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Test Admin', userId: 'u1', canManageSchemes: true }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import AdminInvoiceListPage from '../page';
import InvoiceUploadPage from '../upload/page';

const FLAG = {
  outletCode: 'BJ101',
  reason: "Invoiced without GST — the outlet has no GSTIN of its own and its PAN (…234F) does not match the PAN inside its group's GSTIN (…999Z) — correct the PAN, or give the outlet its own GSTIN",
};

afterEach(() => { vi.unstubAllGlobals(); });

function stubGenerate(data: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: { method?: string }) =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve(
        String(url).includes('/generate') && init?.method === 'POST'
          ? { success: true, data }
          : { success: true, data: { invoices: [], pagination: { page: 1, limit: 50, total: 0, pages: 0 } } },
      ),
    }),
  ));
}

async function runListGenerate() {
  const { container } = render(<AdminInvoiceListPage />);
  await screen.findByText(/no invoices match your filters/i);
  fireEvent.click(screen.getByText(/generate invoices/i));
  fireEvent.change(container.querySelector('input[type="month"]')!, { target: { value: '2026-04' } });
  fireEvent.click(screen.getByRole('button', { name: /^generate$/i }));
  await screen.findByText(/invoices? generated/i);
}

async function runUploadGenerate() {
  render(<InvoiceUploadPage />);
  fireEvent.change(document.getElementById('invoice-period')!, { target: { value: '2026-04' } });
  fireEvent.click(screen.getByRole('button', { name: /generate invoices/i }));
  await screen.findByText(/invoices? generated/i);
}

describe('INVGF — Generate invoices: group-GSTIN flags', () => {
  it('INVGF1: /admin/invoices shows the flags as their own alert (separate from released-GST warnings)', async () => {
    stubGenerate({
      generated: 1,
      skipped: [{ outletCode: 'BJ200', reason: 'REGULAR GST retailer missing gstNumber — the outlet has no GSTIN of its own and its parent–child group has no valid GSTIN to invoice on' }],
      warnings: [{ outletCode: 'OUT001', reason: 'GST already released' }],
      gstFlags: [FLAG],
    });
    await runListGenerate();
    const box = await screen.findByTestId('invoice-gst-flags');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent("1 outlet was invoiced without GST — the group GSTIN couldn't be used:");
    expect(box).toHaveTextContent('BJ101');
    expect(box).toHaveTextContent('(…234F)');
    expect(box).not.toHaveTextContent('OUT001');
    expect(screen.getByTestId('generate-gst-warnings')).not.toHaveTextContent('BJ101');
    // The existing skipped list still shows the group-caused skip with its reason.
    expect(await screen.findByText('BJ200')).toBeInTheDocument();
  });

  it('INVGF2: /admin/invoices — no gstFlags key → no alert', async () => {
    stubGenerate({ generated: 2, skipped: [] });
    await runListGenerate();
    expect(screen.queryByTestId('invoice-gst-flags')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('INVGF3: /admin/invoices/upload shows the flags', async () => {
    stubGenerate({ generated: 1, skipped: [], warnings: [], gstFlags: [FLAG] });
    await runUploadGenerate();
    const box = await screen.findByTestId('invoice-gst-flags');
    expect(box).toHaveTextContent("1 outlet was invoiced without GST — the group GSTIN couldn't be used:");
    expect(box).toHaveTextContent('BJ101');
  });

  it('INVGF4: /admin/invoices/upload — no gstFlags key → no alert', async () => {
    stubGenerate({ generated: 1, skipped: [] });
    await runUploadGenerate();
    expect(screen.queryByTestId('invoice-gst-flags')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
