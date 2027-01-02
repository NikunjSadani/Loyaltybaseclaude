/**
 * Re-KYC "NOTHING ON FILE ⇒ PAYMENT OPENS" (owner-approved PLATFORM-WIDE 2027-01-01).
 *
 * Proven on Bajaj prod (outlet 50580935, vendor-imported, NO bank / UPI / cheque on file): the admin re-KYC Excel
 * flagged only "Mobile Number". The wizard locked the payment method ("Payment method can't be changed in this re-KYC")
 * with empty greyed bank fields, the rep submitted without payout details, and reviewers kept rejecting it.
 *
 * Rule (lib/rekyc-fields withPayoutNotOnFile, server common/rekyc-fields + payout-rail.helper): on a FIELD-FLAGGED
 * re-KYC whose partner has NO payout method on file (server-judged: existingKyc.payoutNotOnFile) the payment group
 * OPENS as if flagged — the rep picks bank or UPI within the permitted rails, the fields are REQUIRED, and a bank
 * account needs a cancelled cheque. A partner WITH a payout on file keeps today's behaviour (payment locked).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  withPayoutNotOnFile, isPayoutGroupOpen, PAYOUT_NOT_ON_FILE_NOTICE, PAYOUT_HIDDEN_ON_FILE_NOTE, flaggedLabels,
  viewerCanActNow,
} from '@/lib/rekyc-fields';
import { decidePayoutRail, isPayoutFieldEditable } from '@/lib/payout-rail';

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
const upi = { enabled: true };
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return {
    ...actual,
    getGifsySettings: () => {
      const s = actual.getGifsySettings();
      return { ...s, salesApp: { ...s.salesApp, upiEnabled: upi.enabled, upiManualEntry: true } };
    },
  };
});

import NewKYCPage from '../page';

type Json = Record<string, unknown>;
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

const MOBILE_ONLY = { mobileNumber: true };
const ON_FILE_DOCS = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT'];

/** An imported partner: identity on file, NO bank / UPI (the 50580935 shape). */
const NOTHING = {
  partnerName: 'Verma Traders', mobile: '7766554433',
  gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
  address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
  bankName: '', accountHolderName: '', accountNumber: '', ifscCode: '', upiId: '', paymentMode: null,
  onFileDocTypes: ON_FILE_DOCS, payoutNotOnFile: true,
};
const WITH_BANK = {
  ...NOTHING, bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma', accountNumber: '123456789012',
  ifscCode: 'HDFC0001234', paymentMode: 'bank', payoutNotOnFile: undefined,
};

function outlet(existing: Json, requiredPaymentType: 'ANY' | 'BANK' | 'UPI' = 'ANY'): Json {
  return {
    id: 'OUT1', outletCode: '50580935', name: 'Verma Traders', mobile: '7766554433',
    type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', requiredPaymentType,
    existingKyc: existing, reKycFlags: MOBILE_ONLY,
  };
}

const posted: Json[] = [];
let submitReply: { ok: boolean; body: unknown } = { ok: true, body: { success: true, data: { submissionId: 'S1' } } };

function install(o: Json) {
  vi.stubGlobal('fetch', vi.fn((url: string, opts?: RequestInit) => {
    const u = String(url);
    if (u === '/api/kyc' && opts?.method === 'POST') {
      posted.push(JSON.parse(String(opts.body)));
      return Promise.resolve({ ok: submitReply.ok, status: submitReply.ok ? 200 : 400, json: () => Promise.resolve(submitReply.body) });
    }
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [o] } });
    if (u.includes('/api/kyc/K1')) {
      return ok({ success: true, data: { submission: {
        id: 'K1', status: 'APPROVED', addressNameMismatch: false,
        documents: ON_FILE_DOCS.map((t) => ({
          documentType: t, fileKey: `kyc/${t}.jpg`, fileUrl: `https://storage.googleapis.com/b/${t}.jpg`,
          viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
        })),
        boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: new Date().toISOString(),
        paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: new Date().toISOString(),
      } } });
    }
    return ok({ success: true, data: {} });
  }));
}

const gateItems = () => {
  const g = screen.queryByTestId('step-gate');
  return g ? within(g).queryAllByRole('listitem').map((li) => li.textContent?.trim()) : [];
};
async function continueFrom() {
  const btn = await screen.findByRole('button', { name: /continue/i });
  await waitFor(() => expect(btn).not.toBeDisabled());
  fireEvent.click(btn);
}
async function gotoBank(o: Json) {
  install(o);
  render(<NewKYCPage />);
  await waitFor(() =>
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/api/kyc/K1'))).toBe(true),
  );
  await screen.findByTestId('rekyc-summary-banner');
  await continueFrom(); // Details → Address
  await screen.findByPlaceholderText('City');
  await continueFrom(); // Address → Bank
  await screen.findByText('Bank Details');
}

const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
const ctxStub = {
  beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(),
  getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 })),
  fillStyle: '', lineWidth: 0, lineCap: '', strokeStyle: '',
};

beforeEach(() => {
  vi.clearAllMocks();
  upi.enabled = true;
  posted.length = 0;
  submitReply = { ok: true, body: { success: true, data: { submissionId: 'S1' } } };
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ctxStub) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,SIG') as any;
  // A NEW UPI needs a fresh payment location — grant one.
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition: (ok: PositionCallback) =>
        ok({ coords: { latitude: 18.52, longitude: 73.85, accuracy: 10 }, timestamp: Date.now() } as GeolocationPosition),
      watchPosition: () => 1,
      clearWatch: () => undefined,
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toDataURL = origToDataURL;
});

async function signAndSubmit() {
  const canvas = document.querySelector('canvas') as HTMLCanvasElement;
  fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
  fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
  fireEvent.mouseUp(canvas);
  fireEvent.click(screen.getByRole('checkbox', { name: /I agree to the/i }));
  fireEvent.click(screen.getByRole('checkbox', { name: /programme communications/i }));
  const submit = await screen.findByRole('button', { name: /send otp to outlet owner/i });
  await waitFor(() => expect(submit).not.toBeDisabled(), { timeout: 15_000 });
  fireEvent.click(submit);
}

describe('wizard — stale page: a payout saved while the form was open', () => {
  it('declares paymentDetails in reKycOpenedFields and shows the server refusal verbatim (never advances to OTP)', async () => {
    const MSG = 'Payment details were added for this outlet while you had this form open — reload the outlet to see them; nothing was saved.';
    submitReply = { ok: false, body: { success: false, error: MSG } };
    await gotoBank(outlet(NOTHING));
    fireEvent.click(await screen.findByRole('button', { name: /upi id/i }));
    fireEvent.change(await screen.findByTestId('manual-upi-input'), { target: { value: 'verma@okaxis' } });
    await signAndSubmit();
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].paymentMode).toBe('upi');
    expect(posted[0].upiId).toBe('verma@okaxis');
    expect(posted[0].reKycOpenedFields).toEqual(['paymentDetails']);
    expect(await screen.findByText(MSG)).toBeInTheDocument();
    expect(screen.queryByText(/enter the otp/i)).not.toBeInTheDocument();
  }, 30000);

  it('CONTROL — the ADMIN flagged payment itself → paymentDetails is NOT declared', async () => {
    submitReply = { ok: false, body: { success: false, error: 'stop' } };
    await gotoBank({ ...outlet({ ...NOTHING, payoutNotOnFile: true }), reKycFlags: { mobileNumber: true, upiId: true } });
    fireEvent.change(await screen.findByTestId('manual-upi-input'), { target: { value: 'verma@okaxis' } });
    await signAndSubmit();
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].reKycOpenedFields ?? []).not.toContain('paymentDetails');
  }, 30000);
});

describe('lib — viewerCanActNow (audit #11: reviewer warning only for whoever can act now)', () => {
  it('field stage → the server canAct; Gifsy stage → Gifsy operators only', () => {
    expect(viewerCanActNow('PENDING_ASM_APPROVAL', true, 'SALES_ASM')).toBe(true);
    expect(viewerCanActNow('PENDING_ASM_APPROVAL', false, 'GIFSY_ADMIN')).toBe(false); // Gifsy can't act at a field stage
    expect(viewerCanActNow('PENDING_GIFSY', false, 'GIFSY_ADMIN')).toBe(true);
    expect(viewerCanActNow('PENDING_GIFSY', false, 'GIFSY_STAFF')).toBe(true);
    expect(viewerCanActNow('PENDING_GIFSY', false, 'CLIENT_ADMIN')).toBe(false);
    expect(viewerCanActNow('APPROVED', false, 'GIFSY_ADMIN')).toBe(false);
  });
});

describe('lib — withPayoutNotOnFile', () => {
  it('mobile-only flags + nothing on file → payment group open, both rails free; on file → unchanged', () => {
    const eff = withPayoutNotOnFile(MOBILE_ONLY, true);
    expect(isPayoutGroupOpen(eff)).toBe(true);
    const ctx = { isNewKyc: false, flags: eff, stored: {}, liveRail: null, permittedRails: ['bank', 'upi'] as ('bank' | 'upi')[] };
    for (const f of ['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'upiId', 'cheque'] as const) {
      expect(isPayoutFieldEditable(f, ctx)).toBe(true);
    }
    const d = decidePayoutRail(ctx);
    expect(d.lockedRail).toBeNull();
    expect(d.lockedByReKyc).toBe(false);
    // mandate BANK → locked to bank, NOT "because of the re-KYC"
    const b = decidePayoutRail({ ...ctx, permittedRails: ['bank'] });
    expect(b).toMatchObject({ lockedRail: 'bank', lockedByReKyc: false });
    expect(withPayoutNotOnFile(MOBILE_ONLY, false)).toBe(MOBILE_ONLY);
    expect(withPayoutNotOnFile(null, true)).toBeNull();
    // the admin's own request wording is unaffected (the wizard reads the raw flags for it)
    expect(flaggedLabels(MOBILE_ONLY)).toEqual(['Mobile Number']);
  });
});

describe('wizard — nothing on file ⇒ payment opens', () => {
  it('ANY mandate (UPI on): toggle FREE, no rail-lock note, bank fields editable + REQUIRED, cheque required, honest notice', async () => {
    await gotoBank(outlet(NOTHING));
    expect(screen.queryByTestId('rekyc-rail-lock-note')).not.toBeInTheDocument();
    expect(screen.queryByText("Payment method can't be changed in this re-KYC")).not.toBeInTheDocument();
    expect(await screen.findByTestId('payment-mode-toggle')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('HDFC Bank')).not.toBeDisabled();
    expect(screen.getByPlaceholderText('Account number')).not.toBeDisabled();
    await waitFor(() => expect(gateItems()).toEqual(expect.arrayContaining(['Bank name', 'Account number', 'IFSC code', 'Cancelled cheque'])));
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent(PAYOUT_NOT_ON_FILE_NOTICE);
    // opened by "nothing on file", not by the admin → never "Re-enter required"
    expect(screen.getByTestId('payout-note-accountNumber')).toHaveTextContent('Open in this re-KYC');
    // the summary banner lists what the ADMIN asked for + tells the rep up front that payment is required (audit #6)
    expect(screen.getByTestId('rekyc-summary-banner')).toHaveTextContent(
      'Re-KYC requested for: Mobile Number. + Payment details (Bank or UPI) — none on file, required.',
    );
  }, 30000);

  it('FIRST bank account (none on file): cheque wording says "for this bank account", never "changed / new"', async () => {
    await gotoBank(outlet(NOTHING));
    fireEvent.change(screen.getByPlaceholderText('Account number'), { target: { value: '998877665544' } });
    fireEvent.change(screen.getByPlaceholderText('HDFC0001234'), { target: { value: 'SBIN0001234' } });
    await waitFor(() => expect(gateItems()).toContain('A cancelled cheque for this bank account'));
    expect(gateItems()).not.toContain('A new cancelled cheque for the changed bank account');
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('Please upload a cancelled cheque for this bank account.');
    expect(screen.getByTestId('rekyc-bank-notice')).not.toHaveTextContent(/changed/);
  }, 30000);

  it('cheque parity (audit #7): a HIDDEN bank on file (server bankOnFile) → "changed account" wording, like the server', async () => {
    // admin flagged payment; the bank on file is hidden (blank prefill) but the server says a complete bank IS on file
    await gotoBank({ ...outlet({ ...NOTHING, payoutNotOnFile: undefined, bankOnFile: true }), reKycFlags: { accountNumber: true } });
    fireEvent.change(screen.getByPlaceholderText('Account number'), { target: { value: '998877665544' } });
    fireEvent.change(screen.getByPlaceholderText('HDFC0001234'), { target: { value: 'SBIN0001234' } });
    await waitFor(() => expect(gateItems()).toContain('A new cancelled cheque for the changed bank account'));
  }, 30000);

  it('HIDDEN payout on file (captured at redemption, not verified): payment stays locked WITH a lock note (audit #8)', async () => {
    await gotoBank(outlet({ ...NOTHING, payoutNotOnFile: undefined, payoutHiddenOnFile: true }));
    expect(screen.getByTestId('rekyc-payment-hidden-note')).toHaveTextContent(PAYOUT_HIDDEN_ON_FILE_NOTE);
    expect(screen.queryByTestId('rekyc-payment-not-on-file-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rekyc-bank-notice')).not.toBeInTheDocument();
  }, 30000);

  it('ANY mandate: switching to UPI → the UPI ID is editable + REQUIRED, no cheque needed', async () => {
    await gotoBank(outlet(NOTHING));
    fireEvent.click(await screen.findByRole('button', { name: /upi id/i }));
    expect(await screen.findByTestId('manual-upi-input')).not.toBeDisabled();
    await waitFor(() => expect(gateItems()).toContain('UPI ID'));
    expect(gateItems()).not.toContain('Cancelled cheque');
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('No cancelled cheque is needed for UPI.');
  }, 30000);

  it('BANK mandate: no toggle (bank only), bank fields editable + required; the notice names only bank (audit #5)', async () => {
    await gotoBank(outlet(NOTHING, 'BANK'));
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('No payment details are on file for this outlet — enter the bank details.');
    expect(screen.getByTestId('rekyc-bank-notice')).not.toHaveTextContent(/choose Bank or UPI/);
    expect(screen.queryByTestId('payment-mode-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rekyc-rail-lock-note')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Account number')).not.toBeDisabled();
    await waitFor(() => expect(gateItems()).toContain('Account number'));
  }, 30000);

  it('UPI-off tenant (ANY mandate → bank only): no toggle, bank required', async () => {
    upi.enabled = false;
    await gotoBank(outlet(NOTHING));
    expect(screen.queryByTestId('payment-mode-toggle')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('HDFC0001234')).not.toBeDisabled();
    await waitFor(() => expect(gateItems()).toContain('IFSC code'));
  }, 30000);

  it('CONTROL — a payout ON FILE + mobile-only flags: payment stays LOCKED (unchanged), nothing demanded', async () => {
    await gotoBank(outlet(WITH_BANK));
    expect(await screen.findByPlaceholderText('Account number')).toBeDisabled();
    expect(screen.queryByTestId('rekyc-bank-notice')).not.toBeInTheDocument();
    expect(gateItems()).not.toContain('Account number');
  }, 30000);
});
