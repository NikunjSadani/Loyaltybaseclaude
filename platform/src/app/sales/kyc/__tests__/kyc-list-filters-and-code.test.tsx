/**
 * Sales KYC list — "Approval Pending" vs "Under Review" exclusivity, and the outlet
 * code on list rows (incl. search by outlet code).
 *
 * Replaces the mock-era filter-mutual-exclusive.test.tsx (AE1–AE5) and
 * outlet-code-kyc-list.test.tsx (S6–S8), which asserted against retired in-page fake
 * data. Same fetch harness as program-and-filters.test.tsx: stub global fetch for
 * /api/kyc, /api/sales/outlets and /api/sales/team; role via localStorage.
 *
 * FM1: SO's status filter offers "Approval Pending" + "Under Review" (never "Approval Required")
 * FM2: "Approval Pending" (SO) shows only the rows the server marks canAct (here the PENDING_SO_APPROVAL row)
 * FM3: "Under Review" (SO) shows PENDING_ASM_APPROVAL + PENDING_GIFSY, NOT PENDING_SO_APPROVAL
 * FM4: the two filters never share a row
 * FM5: XSR has no "Approval Pending" option; its "Under Review" includes PENDING_SO_APPROVAL
 * OC1: every row shows its outlet code in a monospace chip
 * OC2: searching by outlet code (case-insensitive) narrows the list to that outlet
 *
 * Run: npx vitest run src/app/sales/kyc/__tests__/kyc-list-filters-and-code.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import KYCListPage from '../page';

function submission(id: string, status: string, name: string, outletCode: string, day: number, extra: Record<string, unknown> = {}) {
  const ts = `2026-06-${String(day).padStart(2, '0')}T00:00:00Z`;
  return {
    id, status, createdAt: ts, updatedAt: ts, userId: 'u1',
    user: { id: 'u1', name: 'Rep One', phone: '9000000001' },
    partner: {
      id: `p-${id}`, businessName: name, ownerName: `${name} Owner`, phone: `98765000${day}0`,
      outlets: [{ name, outletCode, phone: `98765000${day}0` }],
    },
    ...extra,
  };
}

const KYC_SUBMISSIONS = {
  success: true,
  data: {
    submissions: [
      // Live hierarchy (2026-12-22): the SERVER says the caller can act on k1 (canAct) — that drives "Approval Pending".
      submission('k1', 'PENDING_SO_APPROVAL',  'Sharma Kirana',    'OUT-A1', 1, { canAct: true }),
      submission('k2', 'PENDING_GIFSY',        'Mehta Provisions', 'OUT-B2', 2),
      submission('k3', 'PENDING_ASM_APPROVAL', 'Desai Grocers',    'OUT-C3', 3),
      submission('k4', 'APPROVED',             'Verma Traders',    'OUT-D4', 4),
    ],
  },
};

const ALL_NAMES = ['Sharma Kirana', 'Mehta Provisions', 'Desai Grocers', 'Verma Traders'];

function setRole(role: string) {
  localStorage.setItem('loyaltybase_sales_role', role);
}

async function renderLoaded() {
  render(<KYCListPage />);
  expect(await screen.findByText('Verma Traders')).toBeInTheDocument();
}

/** Live hierarchy tests: serve a custom /api/kyc payload (the server's canAct per row). */
function serveKyc(submissions: unknown[]) {
  const base = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string) =>
    String(url).includes('/api/kyc')
      ? Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { submissions } }) })
      : base(url),
  );
}

function selectStatus(value: string) {
  fireEvent.change(screen.getByTestId('kyc-status-filter'), { target: { value } });
}

function visibleCodes(): string[] {
  return screen.queryAllByTestId('kyc-entry-outlet-code').map((el) => el.textContent ?? '').sort();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setRole('SO');
  fetchMock.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
    }
    if (u.includes('/api/sales/team')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { members: [] } }) });
    }
    if (u.includes('/api/kyc')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(KYC_SUBMISSIONS) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
  });
});

describe('KYC list — Approval Pending / Under Review are mutually exclusive', () => {
  it('FM1: SO status filter offers "Approval Pending" and "Under Review", never "Approval Required"', async () => {
    await renderLoaded();
    const options = Array.from(screen.getByTestId('kyc-status-filter').querySelectorAll('option'))
      .map((o) => o.textContent ?? '');
    expect(options).toContain('Approval Pending');
    expect(options).toContain('Under Review');
    expect(options).not.toContain('Approval Required');
  });

  it('FM2: "Approval Pending" (SO) shows only the rows awaiting the SO', async () => {
    await renderLoaded();
    selectStatus('APPROVAL_REQUIRED');
    await waitFor(() => expect(screen.queryByText('Mehta Provisions')).not.toBeInTheDocument());
    expect(screen.getByText('Sharma Kirana')).toBeInTheDocument();
    expect(screen.queryByText('Desai Grocers')).not.toBeInTheDocument();
    expect(screen.queryByText('Verma Traders')).not.toBeInTheDocument();
  });

  it('FM3: "Under Review" (SO) shows ASM/Gifsy-pending rows but NOT the SO-pending row', async () => {
    await renderLoaded();
    selectStatus('UNDER_REVIEW');
    await waitFor(() => expect(screen.queryByText('Sharma Kirana')).not.toBeInTheDocument());
    expect(screen.getByText('Mehta Provisions')).toBeInTheDocument(); // PENDING_GIFSY
    expect(screen.getByText('Desai Grocers')).toBeInTheDocument();    // PENDING_ASM_APPROVAL
    expect(screen.queryByText('Verma Traders')).not.toBeInTheDocument();
  });

  it('FM4: no row appears under both filters', async () => {
    await renderLoaded();
    selectStatus('APPROVAL_REQUIRED');
    await waitFor(() => expect(visibleCodes()).toEqual(['OUT-A1']));
    const approval = visibleCodes();

    selectStatus('UNDER_REVIEW');
    await waitFor(() => expect(visibleCodes()).toEqual(['OUT-B2', 'OUT-C3']));
    const review = visibleCodes();

    expect(approval.filter((c) => review.includes(c))).toHaveLength(0);
  });

  it('FM5: an XSR (does not approve) has no "Approval Pending" option and sees SO-pending rows under "Under Review"', async () => {
    setRole('XSR');
    serveKyc(KYC_SUBMISSIONS.data.submissions.map((s) => ({ ...s, canAct: false }))); // the server never marks an XSR
    await renderLoaded();
    const options = Array.from(screen.getByTestId('kyc-status-filter').querySelectorAll('option'))
      .map((o) => o.textContent ?? '');
    expect(options).not.toContain('Approval Pending');
    expect(options).toContain('Under Review');

    selectStatus('UNDER_REVIEW');
    await waitFor(() => expect(visibleCodes()).toEqual(['OUT-A1', 'OUT-B2', 'OUT-C3']));
  });
  it('FM6: live hierarchy — an NSM who is the live approver sees the KYC (stored PENDING_ASM) under "Approval Pending"', async () => {
    setRole('NSM');
    serveKyc(KYC_SUBMISSIONS.data.submissions.map((s) => ({ ...s, canAct: s.id === 'k3' })));
    await renderLoaded();
    selectStatus('APPROVAL_REQUIRED');
    await waitFor(() => expect(visibleCodes()).toEqual(['OUT-C3']));
  });

  it('FM7: live hierarchy — an SO with NO canAct rows sees an empty "Approval Pending" even with a PENDING_SO row', async () => {
    serveKyc(KYC_SUBMISSIONS.data.submissions.map((s) => ({ ...s, canAct: false })));
    await renderLoaded();
    selectStatus('APPROVAL_REQUIRED');
    await waitFor(() => expect(visibleCodes()).toEqual([]));
  });
});

describe('KYC list — outlet code on rows', () => {  it('OC1: every row shows its outlet code in a monospace chip', async () => {
    await renderLoaded();
    for (const name of ALL_NAMES) expect(screen.getByText(name)).toBeInTheDocument();
    expect(visibleCodes()).toEqual(['OUT-A1', 'OUT-B2', 'OUT-C3', 'OUT-D4']);
    for (const el of screen.getAllByTestId('kyc-entry-outlet-code')) {
      expect(el.className).toMatch(/font-mono/);
    }
  });

  it('OC2: searching by outlet code (any case) narrows the list to that outlet', async () => {
    await renderLoaded();
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'out-c3' } });
    await waitFor(() => expect(visibleCodes()).toEqual(['OUT-C3']));
    expect(screen.getByText('Desai Grocers')).toBeInTheDocument();
    expect(screen.queryByText('Sharma Kirana')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: '' } });
    await waitFor(() => expect(visibleCodes()).toHaveLength(4));
  });
});
