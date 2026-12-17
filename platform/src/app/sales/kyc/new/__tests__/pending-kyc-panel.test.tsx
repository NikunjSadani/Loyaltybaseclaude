/**
 * Owner 2026-12-17 (Bajaj staging): an outlet whose KYC is ALREADY waiting for approval must not open the wizard — the
 * server would refuse the submit only at "Send OTP" (POST /kyc duplicate guard). /api/sales/outlets carries
 * `pendingKyc` (same predicate as that guard, api/src/kyc/kyc-pending.helper.ts); the page shows "Awaiting approval"
 * naming the approver instead. Re-entry outlets (rejected / re-KYC) are unaffected.
 *
 * Run: npx vitest run src/app/sales/kyc/new/__tests__/pending-kyc-panel.test.tsx
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import NewKYCPage from '../page';

const PENDING = {
  kycId: 'k-pending', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-10T05:00:00.000Z',
  submittedByName: 'Ishaan ISR', awaitingName: 'Sunil Kumar', awaitingRole: 'Sales Officer',
};

let OUTLETS: Array<Record<string, unknown>> = [];
const baseOutlets = () => [
  { id: 'o-pending', partnerId: 'cp1', outletCode: 'OC-P', name: 'Pending Store', district: 'B', type: 'SSS',
    kycStatus: 'PENDING_SO_APPROVAL', kycId: 'k-pending', pendingKyc: PENDING },
  // Older DRAFT is the latest row, but a KYC is waiting (server pendingKyc) → still not startable.
  { id: 'o-draft-pending', partnerId: 'cp2', outletCode: 'OC-DP', name: 'Draft But Pending', district: 'B', type: 'SSS',
    kycStatus: 'DRAFT', pendingKyc: { ...PENDING, kycId: '', awaitingName: null, awaitingRole: 'Gifsy KYC team' } },
  { id: 'o-rejected', partnerId: 'cp3', outletCode: 'OC-R', name: 'Rejected Store', district: 'B', type: 'SSS',
    kycStatus: 'REJECTED', pendingKyc: null,
    existingKyc: { partnerName: 'A', mobile: '9876500001', gstNumber: '', panNumber: '', address: 'a', city: 'c', state: 's',
      pincode: '110001', bankName: '', accountHolderName: '', accountNumber: '', ifscCode: '', upiId: '' } },
  { id: 'o-free', outletCode: 'OC-F', name: 'Free Store', district: 'B', type: 'SSS', kycStatus: 'NOT_STARTED', pendingKyc: null },
];

beforeEach(() => {
  vi.clearAllMocks();
  OUTLETS = baseOutlets();
  mockFetch.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/api/sales/outlets')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { outlets: OUTLETS } }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) });
  });
});
afterEach(() => window.history.replaceState({}, '', '/'));

const deepLink = (id: string) => window.history.replaceState({}, '', `/sales/kyc/new?outletId=${id}`);

describe('KYC already waiting for approval → panel, never the wizard', () => {
  it('deep-link to a pending outlet → "Awaiting approval" naming the approver, date and rep; no wizard', async () => {
    deepLink('o-pending');
    render(<NewKYCPage />);
    const panel = await screen.findByTestId('kyc-pending-panel');
    expect(screen.getByTestId('kyc-pending-sentence')).toHaveTextContent(
      "This outlet's KYC is already submitted and waiting for approval by Sunil Kumar (Sales Officer) (submitted 10 Dec 2026 by Ishaan ISR). Nothing to do here.",
    );
    expect(panel).toHaveTextContent('Pending Store · OC-P');
    expect(screen.getByTestId('kyc-pending-view')).toHaveAttribute('href', '/sales/kyc/k-pending');
    expect(screen.getByTestId('kyc-pending-back')).toHaveAttribute('href', '/sales/kyc');
    // No wizard: no step-1 picker, no Continue, no Not-interested.
    expect(screen.queryByTestId('outlet-dropdown-trigger')).toBeNull();
    expect(screen.queryByRole('button', { name: /continue/i })).toBeNull();
    expect(screen.queryByTestId('ni-btn')).toBeNull();
  });

  it('a team (Gifsy) approver and an un-openable submission → "the Gifsy KYC team", no View link', async () => {
    deepLink('o-draft-pending');
    render(<NewKYCPage />);
    expect(await screen.findByTestId('kyc-pending-sentence')).toHaveTextContent('waiting for approval by the Gifsy KYC team');
    expect(screen.queryByTestId('kyc-pending-view')).toBeNull();
  });

  it('the picker never offers a pending outlet (even one whose latest row is a DRAFT)', async () => {
    const user = userEvent.setup();
    render(<NewKYCPage />);
    await user.click(screen.getByTestId('outlet-dropdown-trigger'));
    expect(await screen.findByTestId('outlet-option-o-free')).toBeInTheDocument();
    expect(screen.queryByTestId('outlet-option-o-pending')).toBeNull();
    expect(screen.queryByTestId('outlet-option-o-draft-pending')).toBeNull();
  });

  it('re-entry (REJECTED, no pendingKyc) is unaffected → the wizard opens', async () => {
    deepLink('o-rejected');
    render(<NewKYCPage />);
    expect(await screen.findByTestId('outlet-dropdown-trigger')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('outlet-dropdown-trigger')).toHaveTextContent('Rejected Store'));
    expect(screen.queryByTestId('kyc-pending-panel')).toBeNull();
  });

  it('server could not check (pendingKycUnavailable) → BLOCKS with Retry; Retry re-reads and opens the wizard', async () => {
    OUTLETS = [{ id: 'o-free', partnerId: 'cp9', outletCode: 'OC-F', name: 'Free Store', district: 'B', type: 'SSS',
      kycStatus: 'NOT_STARTED', pendingKyc: null, pendingKycUnavailable: true }];
    deepLink('o-free');
    const user = userEvent.setup();
    render(<NewKYCPage />);
    expect(await screen.findByTestId('kyc-pending-unavailable')).toHaveTextContent(/Couldn't check/);
    expect(screen.queryByTestId('outlet-dropdown-trigger')).toBeNull();
    OUTLETS = [{ ...OUTLETS[0], pendingKycUnavailable: false }];
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('outlet-dropdown-trigger')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-pending-unavailable')).toBeNull();
  });
});
