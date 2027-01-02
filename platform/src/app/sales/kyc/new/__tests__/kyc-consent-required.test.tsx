/**
 * The KYC form cannot be submitted without the required consent (test audit 2027-01-02, F43).
 *
 * The Bank step needs THREE consent items from the outlet owner: the T&C box, the SMS / WhatsApp box and the
 * signature. Each case leaves exactly one out with everything else complete, so it fails if that one line is removed
 * from the gate in ../page.tsx:
 *   `if (!agreedToTerms) bankMissing.push(...)` / `if (!agreedToComms) ...` / `if (!hasSigned) ...`
 * and every case fails if the button loses `disabled={!isSubmitted && bankBlocked}` (the standard "Send OTP" button and
 * the SO Declaration "Continue" button are separate lines — both are covered).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...p}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));
const storedRole = { role: 'SALES_ISR' as string };
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: storedRole.role }),
}));

import NewKYCPage from '../page';

const LOAD = { timeout: 15_000 };
const TERMS_ITEM = 'Agree to the Terms & Conditions';
const COMMS_ITEM = 'Agree to SMS / WhatsApp communications';
const SIGNATURE_ITEM = 'Digital signature';

const existingKyc = {
  partnerName: 'Verma Traders', mobile: '7766554433',
  gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
  address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
  bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
  upiId: '', upiCaptureMethod: null, paymentMode: 'bank',
};

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

/** Everything except consent comes prefilled from the previous submission. Returns the bodies POSTed to /api/kyc. */
function install(features: Record<string, unknown> = {}) {
  const posted: Array<Record<string, unknown>> = [];
  const geoAt = new Date().toISOString();
  const submission = { success: true, data: { submission: {
    id: 'K1', status: 'RE_KYC_REQUIRED',
    documents: ['GST_CERTIFICATE', 'SELFIE', 'SHOP_ESTABLISHMENT', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'].map((t) => ({
      documentType: t, fileKey: `k/${t}.jpg`, fileUrl: `https://s/${t}.jpg`,
      viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
    })),
    boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: geoAt,
    paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: geoAt,
  } } };
  vi.stubGlobal('fetch', vi.fn((url: string, opts?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [{
      id: 'OUT1', outletCode: 'OUT-1', name: 'Verma Traders', mobile: '7766554433',
      type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', existingKyc, reKycFlags: { remarks: 'Please re-check.' },
    }] } });
    if (u.includes('/api/sales/me')) return ok({ success: true, data: { features } });
    if (u === '/api/kyc' && opts?.method === 'POST') {
      posted.push(JSON.parse(String(opts.body)));
      return ok({ success: true, data: { submissionId: 'S1' } });
    }
    if (u.includes('/api/kyc/K1')) return ok(submission);
    return ok({ success: true, data: {} });
  }));
  return posted;
}

async function continueStep() {
  await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}
async function walkToBankStep() {
  render(<NewKYCPage />);
  await screen.findAllByDisplayValue('7766554433', {}, LOAD);
  await continueStep();
  await screen.findByPlaceholderText('City', {}, LOAD);
  await continueStep();
  await screen.findByText('Bank Details', {}, LOAD);
}

function sign() {
  const canvas = screen.getByRole('img', { name: /signature pad/i });
  fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
  fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
  fireEvent.mouseUp(canvas);
}
const termsBox = () => screen.getByRole('checkbox', { name: /I agree to the/i });
const commsBox = () => screen.getByRole('checkbox', { name: /programme communications/i });
/** What the "To continue, complete:" list says is still missing ([] = the list is gone). */
const missing = () => {
  const gate = screen.queryByTestId('step-gate');
  return gate ? within(gate).queryAllByRole('listitem').map((li) => li.textContent?.trim()) : [];
};

const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
beforeEach(() => {
  storedRole.role = 'SALES_ISR';
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), drawImage: vi.fn(),
    // one opaque pixel = an inked pad (the blank-signature guard)
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 })),
  })) as unknown as typeof origGetContext;
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,SIG') as unknown as typeof origToDataURL;
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toDataURL = origToDataURL;
});

describe('KYC submit needs consent (F43)', { timeout: 60_000 }, () => {
  it.each([
    { left: 'the T&C box', terms: false, comms: true, signed: true, item: TERMS_ITEM },
    { left: 'the SMS / WhatsApp box', terms: true, comms: false, signed: true, item: COMMS_ITEM },
    { left: 'the signature', terms: true, comms: true, signed: false, item: SIGNATURE_ITEM },
  ])('everything complete except $left → submit is disabled, says why, and sends nothing', async ({ terms, comms, signed, item }) => {
    const posted = install();
    await walkToBankStep();
    if (signed) sign();
    if (terms) fireEvent.click(termsBox());
    if (comms) fireEvent.click(commsBox());

    // ONLY this item is missing — so it alone is what disables the button.
    await waitFor(() => expect(missing()).toEqual([item]), LOAD);
    const submit = screen.getByRole('button', { name: /send otp to outlet owner/i });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(posted).toEqual([]);
  });

  it('with all three given the KYC is sent, carrying both agreements; un-ticking T&C first blocks it again', async () => {
    const posted = install();
    await walkToBankStep();
    sign();
    fireEvent.click(termsBox());
    fireEvent.click(commsBox());
    const submit = screen.getByRole('button', { name: /send otp to outlet owner/i });
    await waitFor(() => expect(submit).not.toBeDisabled(), LOAD);

    fireEvent.click(termsBox()); // changed their mind
    await waitFor(() => expect(submit).toBeDisabled());
    fireEvent.click(termsBox());
    await waitFor(() => expect(submit).not.toBeDisabled());

    fireEvent.click(submit);
    await waitFor(() => expect(posted).toHaveLength(1), LOAD);
    expect(posted[0]).toMatchObject({ agreedToTerms: true, agreedToComms: true });
  });

  it('SO Declaration flow: its own Continue button is blocked until the owner agrees too', async () => {
    storedRole.role = 'SALES_SO';
    install({ soDeclarationKyc: true });
    render(<NewKYCPage />);
    fireEvent.click(await screen.findByTestId('flow-choice-so-declaration', {}, LOAD));
    fireEvent.change(await screen.findByTestId('so-father-name', {}, LOAD), { target: { value: 'Mohan Verma' } });
    await continueStep();
    fireEvent.change(await screen.findByTestId('owner-residence', {}, LOAD), { target: { value: '4 Park Road, Pune' } });
    await continueStep();
    await screen.findByText('Bank Details', {}, LOAD);

    sign();
    fireEvent.click(commsBox());
    await waitFor(() => expect(missing()).toEqual([TERMS_ITEM]), LOAD);
    const next = screen.getByRole('button', { name: /continue/i });
    expect(next).toBeDisabled();
    fireEvent.click(next);
    expect(screen.queryByTestId('so-decl-confirm')).toBeNull(); // still on the Bank step

    fireEvent.click(termsBox());
    await waitFor(() => expect(next).not.toBeDisabled());
    fireEvent.click(next);
    expect(await screen.findByTestId('so-decl-confirm')).toBeInTheDocument();
  });
});
