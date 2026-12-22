/// <reference types="vitest/globals" />
/**
 * "Follow the LIVE hierarchy" (owner 2026-12-22): the sales KYC detail's Approve / Reject come from the SERVER's
 * `canAct` (the caller is the live approver), never from role-vs-status.
 *
 * LA1: an NSM (no role-vs-status mapping) who is the live approver → the review card with Approve + Reject
 * LA2: an ASM looking at a PENDING_ASM KYC the server says they can NOT act on (not the live approver) → no card
 * LA3: nobody live above the rep → the one no-approver text, as a status notice
 */
import React, { Suspense, act } from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import SalesKYCDetailPage from '../page';
import { NO_ACTIVE_APPROVER_TEXT } from '@/lib/kyc-live-approver';

const base = {
  id: 'kyc-1',
  submittedAt: '2026-12-01T00:00:00.000Z',
  rejectionReason: null,
  reKycFlags: null,
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: { id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', outlets: [{ id: 'o1', name: 'Verma Traders', outletCode: 'OUT-1', phone: '7766554433' }] },
  documents: [],
  statusHistory: [],
};

async function renderDetail(submission: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: { submission } }) }));
  const params = Promise.resolve({ id: 'kyc-1' });
  await act(async () => {
    render(<Suspense fallback={<div>Loading…</div>}><SalesKYCDetailPage params={params} /></Suspense>);
    await params;
  });
  await screen.findByText('Verma Traders');
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { localStorage.clear(); });

describe('sales KYC detail — Approve / Reject follow the server canAct', () => {
  it('LA1: an NSM who is the live approver gets Approve + Reject', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'NSM');
    await renderDetail({ ...base, status: 'PENDING_RSM_APPROVAL', canAct: true, awaitingApprover: { name: 'Neha', level: 'NSM' } });
    expect(await screen.findByText(/requires your review/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reject/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
  });

  it('LA2: an ASM on a PENDING_ASM KYC who is NOT the live approver (canAct false) gets no review card', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'ASM');
    await renderDetail({ ...base, status: 'PENDING_ASM_APPROVAL', canAct: false, awaitingApprover: { name: 'Sunil', level: 'SO' } });
    expect(screen.queryByText(/requires your review/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^reject$/i })).not.toBeInTheDocument();
  });

  it('LA3: nobody live above the rep → the one no-approver text as a status notice', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'ASM');
    await renderDetail({ ...base, status: 'PENDING_SO_APPROVAL', canAct: false, noActiveApprover: true, awaitingMessage: NO_ACTIVE_APPROVER_TEXT });
    const notice = await screen.findByTestId('kyc-no-active-approver');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent(NO_ACTIVE_APPROVER_TEXT);
  });
});
