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
import { pendingKycSentence } from '@/components/kyc/pending-kyc-panel';

const PENDING = {
  kycId: 'k-pending', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-10T05:00:00.000Z',
  submittedByName: 'Ishaan ISR', awaitingName: 'Sunil Kumar', awaitingRole: 'Sales Officer', filedViaOutlet: null,
};

let OUTLETS: Array<Record<string, unknown>> = [];
const baseOutlets = () => [
  { id: 'o-pending', partnerId: 'cp1', outletCode: 'OC-P', name: 'Pending Store', district: 'B', type: 'SSS',
    kycStatus: 'PENDING_SO_APPROVAL', kycId: 'k-pending', pendingKyc: PENDING },
  // Older DRAFT is the latest row, but a KYC is waiting (server pendingKyc) → still not startable.
  { id: 'o-draft-pending', partnerId: 'cp2', outletCode: 'OC-DP', name: 'Draft But Pending', district: 'B', type: 'SSS',
    kycStatus: 'DRAFT', pendingKyc: { ...PENDING, kycId: '', submittedByName: null, awaitingName: null, awaitingRole: 'Gifsy KYC team' } },
  // N1/I3: filed via ANOTHER outlet of the same owner that this rep can't open → owner wording, code only, generic role.
  { id: 'o-via', partnerId: 'cp4', outletCode: 'OC-V', name: 'Sibling Store', district: 'B', type: 'SSS',
    kycStatus: 'PENDING_SO_APPROVAL', pendingKyc: { ...PENDING, kycId: '', submittedByName: null, awaitingName: null,
      awaitingRole: 'SO', filedViaOutlet: { name: null, code: 'OC-OTHER' } } },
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

  it('N1/I3: filed via another outlet of the owner, not openable → "This owner\'s KYC (filed via OC-OTHER)", generic role, no names', async () => {
    deepLink('o-via');
    render(<NewKYCPage />);
    expect(await screen.findByTestId('kyc-pending-sentence')).toHaveTextContent(
      "This owner's KYC (filed via OC-OTHER) is already submitted and waiting for approval by the SO (submitted 10 Dec 2026). Nothing to do here.",
    );
    expect(screen.queryByTestId('kyc-pending-view')).toBeNull();
  });

  it('I1: server could not check (pendingKycUnavailable) → amber warning, the wizard stays usable (fail OPEN)', async () => {
    OUTLETS = [{ id: 'o-free', partnerId: 'cp9', outletCode: 'OC-F', name: 'Free Store', district: 'B', type: 'SSS',
      kycStatus: 'NOT_STARTED', pendingKyc: null, pendingKycUnavailable: true }];
    deepLink('o-free');
    const user = userEvent.setup();
    render(<NewKYCPage />);
    const warn = await screen.findByTestId('kyc-pending-unavailable');
    expect(warn).toHaveTextContent(
      "Couldn't check whether this outlet already has a KYC waiting — you can continue; if one exists you'll be told before anything is sent.",
    );
    expect(warn).not.toHaveTextContent(/connection/i);
    expect(screen.queryByTestId('kyc-pending-panel')).toBeNull();
    // The wizard is usable: outlet pre-selected and Continue enabled.
    expect(screen.getByTestId('outlet-dropdown-trigger')).toHaveTextContent('Free Store');
    expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled();
    // Check again succeeds → the warning goes away.
    OUTLETS = [{ ...OUTLETS[0], pendingKycUnavailable: false }];
    await user.click(screen.getByRole('button', { name: /check again/i }));
    await waitFor(() => expect(screen.queryByTestId('kyc-pending-unavailable')).toBeNull());
  });

  it('2026-12-21: the VIEWER is the awaited approver (server awaitingYou) → "Waiting for your approval" + Review & approve; never their own name / "Nothing to do here"', async () => {
    OUTLETS = [{ id: 'o-mine', partnerId: 'cp7', outletCode: 'OC-M', name: 'Mine Store', district: 'B', type: 'SSS',
      kycStatus: 'PENDING_SO_APPROVAL', pendingKyc: { ...PENDING, awaitingYou: true } }];
    deepLink('o-mine');
    render(<NewKYCPage />);
    const panel = await screen.findByTestId('kyc-pending-panel');
    expect(screen.getByRole('heading', { name: 'Waiting for your approval' })).toBeInTheDocument();
    // The line under the heading says only when/who — never repeats the heading, never all-caps.
    expect(screen.getByTestId('kyc-pending-sentence').textContent).toBe('Submitted 10 Dec 2026 by Ishaan ISR.');
    expect(panel).not.toHaveTextContent('YOUR');
    expect((panel.textContent!.match(/waiting for your approval/gi) ?? []).length).toBe(1);
    expect(panel).not.toHaveTextContent('Sunil Kumar');
    expect(panel).not.toHaveTextContent('Nothing to do here');
    expect(screen.getByTestId('kyc-pending-review')).toHaveAttribute('href', '/sales/kyc/k-pending');
    expect(screen.getByTestId('kyc-pending-review')).toHaveTextContent('Review & approve');
    expect(screen.queryByTestId('kyc-pending-view')).toBeNull();
  });

  it('2026-12-21: the one-sentence form (KYC detail banner, no heading) says "waiting for your approval" in lower case', () => {
    expect(pendingKycSentence({ ...PENDING, awaitingYou: true })).toBe(
      "This outlet's KYC is waiting for your approval (submitted 10 Dec 2026 by Ishaan ISR).",
    );
  });

  it('2026-12-21: awaitingYou without an openable kycId degrades to the neutral sentence (no dead button)', async () => {
    OUTLETS = [{ id: 'o-mine', partnerId: 'cp7', outletCode: 'OC-M', name: 'Mine Store', district: 'B', type: 'SSS',
      kycStatus: 'PENDING_SO_APPROVAL', pendingKyc: { ...PENDING, kycId: '', awaitingYou: true } }];
    deepLink('o-mine');
    render(<NewKYCPage />);
    expect(await screen.findByTestId('kyc-pending-sentence')).toHaveTextContent('waiting for approval by Sunil Kumar');
    expect(screen.queryByTestId('kyc-pending-review')).toBeNull();
  });

  it('N2: Check again when the outlet is no longer in the rep\'s list → "isn\'t assigned to you any more"', async () => {
    OUTLETS = [{ id: 'o-free', partnerId: 'cp9', outletCode: 'OC-F', name: 'Free Store', district: 'B', type: 'SSS',
      kycStatus: 'NOT_STARTED', pendingKyc: null, pendingKycUnavailable: true }];
    deepLink('o-free');
    const user = userEvent.setup();
    render(<NewKYCPage />);
    await screen.findByTestId('kyc-pending-unavailable');
    OUTLETS = [];
    await user.click(screen.getByRole('button', { name: /check again/i }));
    await waitFor(() =>
      expect(screen.getByTestId('kyc-pending-unavailable')).toHaveTextContent("This outlet isn't assigned to you any more."),
    );
  });
});
