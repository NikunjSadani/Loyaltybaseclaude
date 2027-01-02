/// <reference types="vitest/globals" />
/**
 * Audit #11 (owner 2027-01-01) — Admin KYC detail: the "no payout method" warning (server getOne
 * payoutMissingAfterApproval) shows beside Approve ONLY when the viewer can act at the current stage:
 * Gifsy operators at PENDING_GIFSY, or the server's live approver (canAct) at a field stage.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('react');
  return {
    ...actual,
    use: vi.fn((val: unknown) => {
      if (val && typeof val === 'object' && 'then' in val) return { id: 'KYC001' };
      return actual.use(val as React.Context<unknown>);
    }),
  };
});
const viewer = { role: 'GIFSY_ADMIN' as string };
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ ready: true, role: viewer.role, has: () => true }),
}));

import KYCDetailPage from '../page';
import { PAYOUT_MISSING_REVIEW_WARNING } from '@/lib/rekyc-fields';

const submission = (over: Record<string, unknown>) => ({
  id: 'KYC001', status: 'PENDING_GIFSY',
  submittedAt: '2026-05-01T00:00:00.000Z', createdAt: '2026-05-01T00:00:00.000Z',
  user: { id: 'u1', name: 'Rohit Verma', phone: '9820184321', role: 'SALES_SO' },
  partner: {
    id: 'p1', businessName: 'Sharma General Store', ownerName: 'Anil Sharma', partnerCode: 'CP777',
    upiId: null, bankAccountNumber: null, ifscCode: null,
    outlets: [{ outletCode: 'O999', name: 'Sharma General Store', city: 'Mumbai', state: 'Maharashtra', pincode: '400053' }],
  },
  proposedPartner: null, documents: [], statusHistory: [],
  payoutMissingAfterApproval: true,
  ...over,
});

function stubFetch(s: unknown) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true, json: () => Promise.resolve({ success: true, data: { submission: s } }),
  }));
}

beforeEach(() => { viewer.role = 'GIFSY_ADMIN'; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Admin KYC — payout-missing warning only for whoever can act now', () => {
  it('Gifsy operator at PENDING_GIFSY → warning beside Approve', async () => {
    stubFetch(submission({}));
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    expect(await screen.findByTestId('approve-warning')).toHaveTextContent(PAYOUT_MISSING_REVIEW_WARNING);
  });

  it('a non-Gifsy viewer at PENDING_GIFSY → no warning', async () => {
    viewer.role = 'CLIENT_ADMIN';
    stubFetch(submission({}));
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    await screen.findAllByText('Sharma General Store');
    expect(screen.queryByTestId('approve-warning')).not.toBeInTheDocument();
  });

  it('a FIELD stage the viewer cannot act on (canAct false) → no warning; the live approver (canAct) → warning', async () => {
    stubFetch(submission({ status: 'PENDING_ASM_APPROVAL', canAct: false }));
    const { unmount } = render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    await screen.findAllByText('Sharma General Store');
    expect(screen.queryByTestId('approve-warning')).not.toBeInTheDocument();
    unmount();
    stubFetch(submission({ status: 'PENDING_ASM_APPROVAL', canAct: true }));
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    expect(await screen.findByTestId('approve-warning')).toHaveTextContent(PAYOUT_MISSING_REVIEW_WARNING);
  });
});
