/**
 * Re-KYC "nothing on file" + PAYMENT GROUP (owner-approved PLATFORM-WIDE 2026-12-07).
 *
 * Proven on Bajaj staging (outlet 50207610, imported): with only the bank fields flagged the wizard stuck at
 * Details ("complete: Owner photo", camera disabled) — the owner-photo slot was LOCKED (not flagged) yet REQUIRED,
 * and the imported outlet has no owner photo on file. Same for address proof / cheque / GST certificate.
 *
 * Rules (lib/rekyc-fields, mirrored by the server's common/rekyc-fields):
 *   - an UNFLAGGED slot with nothing on file (server: existingKyc.onFileDocTypes / onFileTextIssues) is EDITABLE and
 *     required wherever the normal rules require it, with a "Not on file — …" note; a slot that HAS a document stays
 *     locked unless flagged, and a LOCKED slot is never demanded by the step gates;
 *   - Option A scope (owner): a missing cheque opens only when payment details are being changed (bank OR UPI flag),
 *     a missing registration document only when GST number / PAN is flagged;
 *   - payment details are ONE group: any payout flag opens the whole payment section (both rails, the toggle, cheque).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  isWizardFieldEditable, isWizardFieldMissingOnFile, flaggedLabels, notOnFileScope, PAYOUT_GROUP_LABEL,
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
// UPI on + manual entry on (the payment-group toggle cases need both rails permitted).
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return {
    ...actual,
    getGifsySettings: () => {
      const s = actual.getGifsySettings();
      return { ...s, salesApp: { ...s.salesApp, upiEnabled: true, upiManualEntry: true } };
    },
  };
});

// The SO-Declaration variant is offered only to a Sales Officer; the U3 case sets the role.
const storedRole = { role: 'SALES_ISR' as string };
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: storedRole.role }),
}));

import NewKYCPage from '../page';

type Json = Record<string, unknown>;
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

/** The prod flag set on the Bajaj imported outlet. */
const BANK_FLAGS = { bankName: true, accountHolderName: true, accountNumber: true, ifscCode: true, upiId: true };

const EXISTING = {
  partnerName: 'Verma Traders', mobile: '7766554433',
  gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
  address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
  bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma',
  accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: '', paymentMode: 'bank',
};

function outlet(onFile: string[] | undefined, flags: Json = BANK_FLAGS, existing: Json = {}): Json {
  return {
    id: 'OUT1', outletCode: '50207610', name: 'Verma Traders', mobile: '7766554433',
    type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', requiredPaymentType: 'ANY',
    existingKyc: { ...EXISTING, ...existing, ...(onFile ? { onFileDocTypes: onFile } : {}) },
    reKycFlags: flags,
  };
}

/** The previous submission (GET /api/kyc/K1) carries exactly `types` (+ geo proofs). */
function submission(types: string[]): Json {
  return { success: true, data: { submission: {
    id: 'K1', status: 'APPROVED', addressNameMismatch: false,
    documents: types.map((t) => ({
      documentType: t, fileKey: `kyc/${t}.jpg`, fileUrl: `https://storage.googleapis.com/b/${t}.jpg`,
      viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
    })),
    boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: new Date().toISOString(),
    paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: new Date().toISOString(),
  } } };
}

function install(o: Json, docs: string[], features: Json = {}, opts: { previewable?: boolean } = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [o] } });
    if (u.includes('/api/sales/me')) return ok({ success: true, data: { features } });
    if (u.includes('/api/kyc/K1')) {
      const sub = submission(docs);
      if (opts.previewable === false) {
        // every document is on file but NOT previewable (pending:// / foreign / too large / storage error)
        for (const d of (sub.data as Json & { submission: { documents: Json[] } }).submission.documents) d.viewUrl = null;
      }
      return ok(sub);
    }
    return ok({ success: true, data: {} });
  }));
}

const gateItems = () => {
  const g = screen.queryByTestId('step-gate');
  return g ? within(g).queryAllByRole('listitem').map((li) => li.textContent?.trim()) : [];
};
const waitPrefill = () =>
  waitFor(() =>
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/api/kyc/K1'))).toBe(true),
  );
const cameraButton = () => screen.getByText('Tap to open camera').closest('button') as HTMLButtonElement;
/** The card container whose label starts with `label`. */
const cardFor = (label: RegExp) => {
  const lab = screen.getAllByText(label).find((el) => el.tagName === 'LABEL') as HTMLElement;
  return lab.parentElement as HTMLElement;
};
const uploadButtonFor = (label: RegExp) =>
  within(cardFor(label)).getByText('Tap to upload').closest('button') as HTMLButtonElement;
async function continueFrom() {
  const btn = await screen.findByRole('button', { name: /continue/i });
  await waitFor(() => expect(btn).not.toBeDisabled());
  fireEvent.click(btn);
}
async function gotoBank(o: Json, docs: string[]) {
  install(o, docs);
  render(<NewKYCPage />);
  await waitPrefill();
  await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
  await continueFrom(); // Details → Address
  await screen.findByPlaceholderText('City');
  await continueFrom(); // Address → Bank
  await screen.findByText('Bank Details');
}

beforeEach(() => {
  vi.clearAllMocks();
  storedRole.role = 'SALES_ISR';
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

/* ─── The shared rules (lib) ────────────────────────────────────────────────────────────────────────────────── */
describe('lib/rekyc-fields — nothing-on-file + Option A + payment group', () => {
  const onFile = { docTypes: ['GST_CERTIFICATE', 'STORE_BOARD_PHOTO'], textIssues: { pincode: 'MISSING' as const } };
  it('unflagged doc slot with nothing on file → missing + editable; on file → locked', () => {
    expect(isWizardFieldMissingOnFile(BANK_FLAGS, 'ownerPhoto', onFile)).toBe(true);
    expect(isWizardFieldEditable(BANK_FLAGS, 'ownerPhoto', onFile)).toBe(true);
    expect(isWizardFieldEditable(BANK_FLAGS, 'shopAddressDoc', onFile)).toBe(true);
    expect(isWizardFieldEditable(BANK_FLAGS, 'storeBoardPhoto', onFile)).toBe(false);
    expect(isWizardFieldEditable(BANK_FLAGS, 'businessDoc', onFile)).toBe(false);
  });
  it('Option A is the active scope: a missing registration doc opens only with GST/PAN flagged; a missing cheque only with a payout flag', () => {
    expect(notOnFileScope()).toBe('WHEN_RELATED_FIELDS_FLAGGED');
    const none = { docTypes: [] as string[] };
    expect(isWizardFieldEditable({ ownerPhoto: true }, 'businessDoc', none)).toBe(false);
    expect(isWizardFieldEditable({ panNumber: true }, 'businessDoc', none)).toBe(true);
    expect(isWizardFieldEditable({ ownerPhoto: true }, 'cheque', none)).toBe(false);
    expect(isWizardFieldEditable({ upiId: true }, 'cheque', none)).toBe(true); // payment group
    expect(isWizardFieldEditable({ ownerPhoto: true }, 'shopAddressDoc', none)).toBe(true); // always open
  });
  it('required text: server-judged issues only (never re-judged here); mobile / GST never', () => {
    expect(isWizardFieldEditable(BANK_FLAGS, 'pincode', onFile)).toBe(true);
    expect(isWizardFieldEditable(BANK_FLAGS, 'city', onFile)).toBe(false); // valid on file per the server
    expect(isWizardFieldEditable(BANK_FLAGS, 'mobile', onFile)).toBe(false); // mobile not reported (server reports it only when EMPTY on file)
  });
  it('unknown on-file (older server) → strict lock; flagged → editable; no flags → everything editable', () => {
    expect(isWizardFieldEditable(BANK_FLAGS, 'ownerPhoto', { docTypes: null })).toBe(false);
    expect(isWizardFieldEditable({ ownerPhoto: true }, 'ownerPhoto', { docTypes: ['SELFIE'] })).toBe(true);
    expect(isWizardFieldEditable(null, 'ownerPhoto', { docTypes: ['SELFIE'] })).toBe(true);
  });
  it('PAYMENT GROUP: a single upiId flag opens every bank field + the cheque; a single ifscCode flag frees the toggle', () => {
    const ctx = (flags: Record<string, boolean>) => ({
      isNewKyc: false, flags, stored: { accountNumber: '123', ifscCode: 'HDFC0001234', upiId: '' }, liveRail: 'bank' as const,
      permittedRails: ['bank', 'upi'] as ('bank' | 'upi')[],
    });
    for (const f of ['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'cheque'] as const) {
      expect(isPayoutFieldEditable(f, ctx({ upiId: true }))).toBe(true);
    }
    const d = decidePayoutRail({ ...ctx({ ifscCode: true }), permittedRails: ['bank', 'upi'] });
    expect(d.lockedRail).toBeNull(); // both rails allowed → the rep may switch to UPI
    expect(d.allowed).toEqual(['bank', 'upi']);
    expect(isPayoutFieldEditable('upiId', ctx({ ownerPhoto: true }))).toBe(false); // no payout flag → locked
  });
  it('the payment group is listed ONCE as "Payment details (bank or UPI)"', () => {
    expect(flaggedLabels({ ownerPhoto: true, upiId: true, ifscCode: true })).toEqual([PAYOUT_GROUP_LABEL, 'Owner Photo']);
  });
});

/* ─── Details: owner photo + GST / registration document ────────────────────────────────────────────────────── */
describe('Details step', () => {
  it('owner photo NOT on file (imported, bank-only flags) → camera ENABLED, required, "Not on file — please capture"', async () => {
    const docs = ['GST_CERTIFICATE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByText('Tap to open camera');
    expect(cameraButton()).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-ownerPhoto')).toHaveTextContent('Not on file — please capture');
    expect(cameraButton()).toHaveAttribute('aria-describedby', 'rekyc-note-ownerPhoto');
    await waitFor(() => expect(gateItems()).toContain('Owner photo'));
    expect(screen.queryByTestId('not-on-file-businessDoc')).not.toBeInTheDocument();
  });

  it('owner photo ON file → stays LOCKED (carried, Retake disabled), no note, Details passes', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    expect(await screen.findByRole('button', { name: 'Retake' })).toBeDisabled();
    expect(screen.queryByTestId('not-on-file-ownerPhoto')).not.toBeInTheDocument();
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
  });

  it('U2: owner photo + GST cert ON file but NOT previewable → "On file (kept)" and the gate does NOT demand them', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs), docs, {}, { previewable: false });
    render(<NewKYCPage />);
    await waitPrefill();
    expect(await screen.findByTestId('kept-on-file-ownerPhoto')).toHaveTextContent('On file (kept)');
    expect(screen.getByTestId('kept-on-file-businessDoc')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled());
    expect(gateItems()).not.toContain('Owner photo');
    expect(gateItems()).not.toContain('GST Certificate');
  });

  it('U1: the server could not read what is on file → blocking notice + Retry (never a silent strict fallback)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE'];
    install(outlet(undefined, BANK_FLAGS, { onFileUnavailable: true }), docs);
    render(<NewKYCPage />);
    expect(await screen.findByTestId('kyc-details-held')).toBeInTheDocument();
    const notice = screen.getByTestId('kyc-settings-unavailable');
    expect(within(notice).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    // U6: the message names what failed — the outlet's documents on file, not "settings"
    expect(notice).toHaveTextContent("Couldn't load this outlet's documents on file");
    expect(notice).not.toHaveTextContent(/settings/i);
    expect(screen.queryByText('Tap to open camera')).not.toBeInTheDocument(); // nothing guessed while unknown
  });

  it('older server (no onFileDocTypes, no failure flag) → the strict lock is unchanged (camera disabled)', async () => {
    const docs = ['GST_CERTIFICATE', 'STORE_BOARD_PHOTO'];
    install(outlet(undefined), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByText('Tap to open camera');
    expect(cameraButton()).toBeDisabled();
  });

  it('Option A: GST certificate NOT on file, only bank flags → NOT opened, NOT demanded ("not needed")', async () => {
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    expect(await screen.findByTestId('not-needed-businessDoc')).toHaveTextContent('Not on file — not needed in this re-KYC');
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(gateItems()).not.toContain('GST Certificate');
  });

  it('Option A: GST certificate NOT on file + GST number flagged (flag OFF) → upload ENABLED + required + note', async () => {
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, { gstNumber: true }), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByText('Tap to upload');
    expect(uploadButtonFor(/^GST Certificate/)).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-businessDoc')).toHaveTextContent('Not on file — please upload');
    await waitFor(() => expect(gateItems()).toContain('GST Certificate'));
  });

  it('Option A: Government Registration Document NOT on file (flag ON) + PAN flagged → editable + REQUIRED, ONE note', async () => {
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(
      outlet(docs, { panNumber: true }, { govRegistration: { type: 'GST_CERTIFICATE', number: EXISTING.gstNumber, name: null, priorGstness: 'GST' } }),
      docs,
      { kycGovRegistrationDoc: true },
    );
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByTestId('gov-registration-type');
    expect(screen.getByTestId('gov-registration-type')).not.toBeDisabled();
    expect(uploadButtonFor(/^Government Registration Document \(GST Certificate\)/)).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-businessDoc')).toHaveTextContent('Not on file — please upload');
    expect(screen.queryByTestId('not-on-file-badge-businessDoc')).not.toBeInTheDocument(); // not doubled on the picker
    await waitFor(() => expect(gateItems()).toContain('Government Registration Document'));
    // the GST number stays locked (valid on file) → only GST-type documents are offered
    expect(within(screen.getByTestId('gov-registration-type')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value))
      .toEqual(['GST_CERTIFICATE']);
  });

  it('S3: registration slot opened + GST number locked AND blank on file (flag ON) → ONLY non-GST types offered', async () => {
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(
      outlet(docs, { panNumber: true }, { gstNumber: '', govRegistration: { type: null, number: null, name: null, priorGstness: null } }),
      docs,
      { kycGovRegistrationDoc: true },
    );
    render(<NewKYCPage />);
    await waitPrefill();
    const select = await screen.findByTestId('gov-registration-type');
    await waitFor(() => {
      const values = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
      expect(values).not.toContain('GST_CERTIFICATE');
      expect(values.length).toBeGreaterThan(0);
      expect((select as HTMLSelectElement).value).not.toBe('GST_CERTIFICATE');
    });
  });

  it('U3: SO-Declaration variant — an opened but OPTIONAL slot reads "Not on file — optional" and is not demanded', async () => {
    storedRole.role = 'SALES_SO';
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, { gstNumber: true }), docs, { soDeclarationKyc: true });
    render(<NewKYCPage />);
    await waitPrefill();
    fireEvent.click(await screen.findByTestId('flow-choice-so-declaration'));
    await screen.findByTestId('so-father-name');
    expect(await screen.findByTestId('not-on-file-businessDoc')).toHaveTextContent('Not on file — optional');
    expect(gateItems()).not.toContain('GST Certificate');
  });

  it('Option A: owner-photo-only flags (flag ON) → a missing registration doc is NOT demanded', async () => {
    const docs = ['SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(
      outlet(docs, { ownerPhoto: true }, { govRegistration: { type: 'GST_CERTIFICATE', number: EXISTING.gstNumber, name: null, priorGstness: 'GST' } }),
      docs,
      { kycGovRegistrationDoc: true },
    );
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByTestId('gov-registration-type');
    expect(screen.getByTestId('gov-registration-type')).toBeDisabled();
    await waitFor(() => expect(gateItems()).not.toContain('Government Registration Document'));
  });
});

/* ─── Address: address proof + text ─────────────────────────────────────────────────────────────────────────── */
describe('Address step', () => {
  it('address proof NOT on file → upload ENABLED + required + note; board photo on file stays locked', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'];
    install(outlet(docs), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByRole('button', { name: 'Retake' });
    await continueFrom();
    await screen.findByPlaceholderText('City');
    expect(uploadButtonFor(/^Address Proof/)).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-shopAddressDoc')).toHaveTextContent('Not on file — please upload');
    await waitFor(() => expect(gateItems()).toContain('Address proof'));
    expect(screen.getByRole('button', { name: 'Retake' })).toBeDisabled(); // board photo locked
    // copy: the locked board photo says it is kept, not "replace if it needs changing"
    expect(screen.getByRole('button', { name: 'Retake' }).closest('.border')).toHaveTextContent(
      'From previous submission · kept (not part of this re-KYC)',
    );
  });

  it('pincode MISSING on file (server-judged) → editable, "Not on file — please enter", aria-describedby; valid city stays locked', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, BANK_FLAGS, { pincode: '', onFileTextIssues: { pincode: 'MISSING' } }), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByRole('button', { name: 'Retake' });
    await continueFrom();
    const pin = await screen.findByPlaceholderText('400001');
    expect(pin).not.toBeDisabled();
    expect(pin).toHaveAttribute('aria-describedby', 'rekyc-note-pincode');
    expect(screen.getByTestId('not-on-file-badge-pincode')).toHaveTextContent('Not on file — please enter');
    expect(screen.getByPlaceholderText('City')).toBeDisabled();
    await waitFor(() => expect(gateItems()).toContain('Pincode'));
    fireEvent.change(pin, { target: { value: '411001' } });
    await waitFor(() => expect(gateItems()).not.toContain('Pincode'));
  });

  it('U4: a non-empty but INVALID value on file → "Invalid on file — please correct"', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, BANK_FLAGS, { pincode: '4110', onFileTextIssues: { pincode: 'INVALID' } }), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByRole('button', { name: 'Retake' });
    await continueFrom();
    await screen.findByPlaceholderText('400001');
    expect(screen.getByTestId('not-on-file-badge-pincode')).toHaveTextContent('Invalid on file — please correct');
  });

  it('S1: the wizard uses the SERVER judgement — a prefill that looks invalid but has no server issue stays locked', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, BANK_FLAGS, { city: 'X', onFileTextIssues: {} }), docs);
    render(<NewKYCPage />);
    await waitPrefill();
    await screen.findByRole('button', { name: 'Retake' });
    await continueFrom();
    expect(await screen.findByPlaceholderText('City')).toBeDisabled();
  });
});

/* ─── Bank: cheque (Option A) + payment group + copy ────────────────────────────────────────────────────────── */
describe('Bank step', () => {
  it('payment group open (bank flags), bank mode, NO cheque on file → upload ENABLED + REQUIRED + note + honest copy', async () => {
    await gotoBank(outlet(['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT']), ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT']);
    expect(uploadButtonFor(/^Cancelled Cheque/)).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-cheque')).toHaveTextContent('Not on file — please upload');
    await waitFor(() => expect(gateItems()).toContain('Cancelled cheque'));
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent(
      `${PAYOUT_GROUP_LABEL} can be changed in this re-KYC — check or update the highlighted payment fields. Please upload a cancelled cheque (none is on file).`,
    );
  });

  it('payment group open, cheque ON file → not demanded (kept), copy says it is kept — no "re-upload"', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    await gotoBank(outlet(docs), docs);
    await waitFor(() => expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent(
      'The cancelled cheque on file is kept — replace it if the bank account changes.',
    ));
    expect(screen.getByTestId('rekyc-bank-notice')).not.toHaveTextContent(/re-upload/);
    expect(gateItems()).not.toContain('Cancelled cheque');
  });

  it('Option A: owner-photo-only flags + NO cheque on file → the cheque is NOT demanded (payment not being changed)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT'];
    await gotoBank(outlet(docs, { ownerPhoto: true }), docs);
    expect(screen.queryByTestId('rekyc-bank-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('not-needed-cheque')).toBeInTheDocument();
    expect(gateItems()).not.toContain('Cancelled cheque');
  });

  it('Option A: UPI-only flag + bank mode + NO cheque on file → the cheque IS demanded; the whole bank rail is editable', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT'];
    await gotoBank(outlet(docs, { upiId: true }), docs);
    // U5: the form opens on the FLAGGED rail (UPI); the rep switches to bank
    expect(screen.getByRole('button', { name: /upi id/i })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /bank account/i }));
    await waitFor(() => expect(gateItems()).toContain('Cancelled cheque'));
    expect(screen.getByPlaceholderText('HDFC Bank')).not.toBeDisabled(); // bank name — group
    expect(screen.getByPlaceholderText('Account number')).not.toBeDisabled();
    expect(screen.getByTestId('payment-mode-toggle')).toBeInTheDocument(); // the method toggle is free
  });

  it('payment group: UPI mode → no cheque needed (not demanded, copy says so)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT'];
    await gotoBank(outlet(docs, { upiId: true }, { upiId: 'verma@okaxis', paymentMode: 'upi' }), docs);
    await waitFor(() => expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('No cancelled cheque is needed for UPI.'));
    expect(gateItems()).not.toContain('Cancelled cheque');
  });

  it('M1: group open, cheque ON file, bank account CHANGED → a NEW cheque is demanded; uploading one clears it', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    await gotoBank(outlet(docs, { accountNumber: true }), docs);
    await waitFor(() => expect(gateItems()).not.toContain('A new cancelled cheque for the changed bank account'));
    fireEvent.change(screen.getByPlaceholderText('Account number'), { target: { value: '998877665544' } });
    await waitFor(() => expect(gateItems()).toContain('A new cancelled cheque for the changed bank account'));
    expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('The bank account has changed — please upload a new cancelled cheque for it.');
    const input = cardFor(/^Cancelled Cheque/).querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'cheque.pdf', { type: 'application/pdf' })] } });
    await waitFor(() => expect(gateItems()).not.toContain('A new cancelled cheque for the changed bank account'));
    // copy follows the real state: once a fresh cheque is in the slot, the notice confirms it (no more "please upload")
    await waitFor(() => expect(screen.getByTestId('rekyc-bank-notice')).toHaveTextContent('New cancelled cheque added for the changed bank account.'));
    expect(screen.getByTestId('rekyc-bank-notice')).not.toHaveTextContent(/please upload/i);
  });

  it('copy: a LOCKED carried-forward cheque says it is kept — never "replace" (owner-photo-only re-KYC)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    await gotoBank(outlet(docs, { ownerPhoto: true }), docs);
    const card = cardFor(/^Cancelled Cheque/);
    await waitFor(() => expect(card).toHaveTextContent('From previous submission · kept (not part of this re-KYC)'));
    expect(card).not.toHaveTextContent('replace if it needs changing');
    expect(within(card).getByRole('button', { name: 'Change' })).toBeDisabled();
  });

  it('copy: an EDITABLE carried-forward cheque keeps "replace if it needs changing" (payment group open)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    await gotoBank(outlet(docs, { bankName: true }), docs);
    const card = cardFor(/^Cancelled Cheque/);
    await waitFor(() => expect(card).toHaveTextContent('From previous submission · replace if it needs changing'));
    expect(within(card).getByRole('button', { name: 'Change' })).not.toBeDisabled();
  });

  it('M2: cheque on file but NOT previewable + new bank details → new cheque demanded, then the payment-location panel follows', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    install(outlet(docs, { ifscCode: true }), docs, {}, { previewable: false });
    render(<NewKYCPage />);
    await waitPrefill();
    await continueFrom(); // Details (photos kept on file) → Address
    await screen.findByPlaceholderText('City');
    await continueFrom(); // → Bank (board fix carried; location gate off here)
    await screen.findByText('Bank Details');
    fireEvent.change(screen.getByPlaceholderText('HDFC0001234'), { target: { value: 'ICIC0000001' } });
    await waitFor(() => expect(gateItems()).toContain('A new cancelled cheque for the changed bank account'));
    expect(screen.queryByTestId('payment-geo-tag')).not.toBeInTheDocument();
    const input = cardFor(/^Cancelled Cheque/).querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'cheque.pdf', { type: 'application/pdf' })] } });
    expect(await screen.findByTestId('payment-geo-tag')).toBeInTheDocument(); // the location panel follows the upload
    await waitFor(() => expect(gateItems()).not.toContain('A new cancelled cheque for the changed bank account'));
  });

  it('payment group: a single ifscCode flag → the rep can switch to UPI (toggle offered, no rail-lock note)', async () => {
    const docs = ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE'];
    await gotoBank(outlet(docs, { ifscCode: true }), docs);
    const toggle = screen.getByTestId('payment-mode-toggle');
    fireEvent.click(within(toggle).getByRole('button', { name: /upi/i }));
    expect(await screen.findByTestId('manual-upi-input')).not.toBeDisabled();
    expect(screen.queryByTestId('rekyc-rail-lock-note')).not.toBeInTheDocument();
  });
});
