/**
 * GRD — Sales New-KYC: Government Registration Document capture (KYC-GOV-REGISTRATION-DESIGN.md §8.1 / §11.3).
 *
 * Per-tenant flag `kycGovRegistrationDoc` (from /api/sales/me features):
 *   OFF → no dropdown, "GST Certificate" upload, a GOVREG_* doc on re-entry is NOT carried, request unchanged.
 *   ON  → dropdown (default GST Certificate, today's GST/PAN flow), per-type fields + inline server-worded errors,
 *         PAN typed + compulsory for non-GST (group PAN lock wins), upload under the selected type, a type change
 *         clears the upload + GST, re-entry pre-selects the previous type/number/name, re-KYC locks, same-GST-ness
 *         options when the GST number is locked, checklist ↔ gate parity, payload shape, SO optional-but-valid.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// requireLocation explicitly OFF at the shared seam (as the other pre-gate wizard tests) — this file is about
// the registration document, not the location gate.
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
// The SO-Declaration variant is offered only to a Sales Officer; individual tests set the role.
const storedRole = { role: 'SALES_ISR' as string };
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: storedRole.role }),
}));

import NewKYCPage from '../page';

/* ─── Fixtures ──────────────────────────────────────────────────────────────────────────────────────────────── */

type Json = Record<string, unknown>;
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

const FRESH_OUTLET: Json = {
  id: 'OUT1', outletCode: 'OUT-1', name: 'Sharma Stores', mobile: '', type: 'SSS', kycStatus: 'NOT_STARTED', kycId: '',
};

function reentryOutlet(extra: Json = {}, existing: Json = {}): Json {
  return {
    id: 'OUT9', outletCode: 'OUT-9', name: 'Sharma Branch 9', mobile: '9812345678',
    type: 'SSS', kycStatus: 'REJECTED', kycId: 'K9', kycRejectionReason: 'Document blurry',
    existingKyc: {
      partnerName: 'Anil Sharma', mobile: '9812345678', gstNumber: '', panNumber: 'ABCDE1234F',
      address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
      bankName: 'HDFC Bank', accountHolderName: 'Anil K Sharma', accountNumber: '50100000000012',
      ifscCode: 'HDFC0004832', upiId: '',
      ...existing,
    },
    ...extra,
  };
}

function submissionWith(registrationType: string | null): Json {
  const types = ['SELFIE', 'SHOP_ESTABLISHMENT', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'];
  if (registrationType) types.unshift(registrationType);
  return { success: true, data: { submission: {
    id: 'K9', status: 'REJECTED', addressNameMismatch: false,
    documents: types.map((t) => ({
      documentType: t, fileKey: `kyc/${t}.jpg`, fileUrl: `https://storage.googleapis.com/b/${t}.jpg`,
      viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
    })),
    boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: new Date().toISOString(),
    paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: new Date().toISOString(),
  } } };
}

interface Harness { posted: Json[]; uploads: string[] }

function installFetch(opts: { on: boolean; outlets: Json[]; submission?: Json; extraFeatures?: Json; meFailures?: number }): Harness {
  const h: Harness = { posted: [], uploads: [] };
  let meFailuresLeft = opts.meFailures ?? 0;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: opts.outlets } });
    if (u.includes('/api/sales/me') && meFailuresLeft > 0) {
      meFailuresLeft -= 1;
      return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ success: false }) });
    }
    if (u.includes('/api/sales/me'))
      return ok({ success: true, data: { features: { ...(opts.on ? { kycGovRegistrationDoc: true } : {}), ...opts.extraFeatures } } });
    if (u === '/api/kyc/documents' && init?.method === 'POST') {
      h.uploads.push(String((init.body as FormData).get('documentType')));
      return ok({ success: true, data: { fileKey: `kyc/up-${h.uploads.length}.pdf`, fileUrl: 'https://storage.googleapis.com/b/up.pdf',
        fileName: 'reg.pdf', mimeType: 'application/pdf', fileSizeBytes: 900 } });
    }
    if (u === '/api/kyc' && init?.method === 'POST') {
      h.posted.push(JSON.parse(String(init.body)));
      return ok({ success: true, data: { submissionId: 'S9' } });
    }
    if (u.includes('/api/kyc/K9') && opts.submission) return ok(opts.submission);
    return ok({ success: true, data: {} });
  }));
  return h;
}

/** Fresh outlet → Details step (via the outlet dropdown). */
async function gotoDetailsFresh() {
  fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
  fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}

/** Deep-linked re-entry outlet (REJECTED stays on the outlet step) → Details. */
async function gotoDetailsReentry() {
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
  const c = render(<NewKYCPage />);
  const outletContinue = await screen.findByRole('button', { name: /continue/i });
  await waitFor(() => expect(outletContinue).not.toBeDisabled());
  fireEvent.click(outletContinue);
  await screen.findByPlaceholderText('AAPFU0939F'); // Details step mounted
  return c;
}

const gate = () => screen.queryByTestId('step-gate');
const gateItems = () => {
  const g = gate();
  return g ? within(g).queryAllByRole('listitem').map((li) => li.textContent?.trim()) : [];
};

async function pickType(label: string) {
  const select = await screen.findByTestId('gov-registration-type');
  const option = within(select).getByRole('option', { name: label }) as HTMLOptionElement;
  fireEvent.change(select, { target: { value: option.value } });
}

/** Details → Address → Bank → sign + consents → submit (all docs/geo carried over on re-entry). */
async function submitFromDetails(container: HTMLElement) {
  const detailsContinue = await screen.findByRole('button', { name: /continue/i });
  await waitFor(() => expect(detailsContinue).not.toBeDisabled());
  fireEvent.click(detailsContinue);
  const addressContinue = await screen.findByRole('button', { name: /continue/i });
  await waitFor(() => expect(addressContinue).not.toBeDisabled());
  fireEvent.click(addressContinue);
  await screen.findByRole('checkbox', { name: /I agree to the/i });
  const canvas = container.querySelector('canvas') as HTMLCanvasElement;
  fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
  fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
  fireEvent.mouseUp(canvas);
  fireEvent.click(screen.getByRole('checkbox', { name: /I agree to the/i }));
  fireEvent.click(screen.getByRole('checkbox', { name: /programme communications/i }));
  const submit = await screen.findByRole('button', { name: /send otp to outlet owner/i });
  await waitFor(() => expect(submit).not.toBeDisabled());
  fireEvent.click(submit);
}

/* ─── jsdom canvas stubs (signature pad) ───────────────────────────────────────────────────────────────────── */
const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
const ctxStub = {
  beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
  clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(), getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })),
  fillStyle: '', lineWidth: 0, lineCap: '', strokeStyle: '',
};

beforeEach(() => {
  vi.clearAllMocks();
  storedRole.role = 'SALES_ISR';
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ctxStub) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,SIG') as any;
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toDataURL = origToDataURL;
});

/* ─── OFF ──────────────────────────────────────────────────────────────────────────────────────────────────── */

describe('GRD-OFF — flag OFF is today\'s form', () => {
  it('GRD-OFF1: no dropdown; "GST Certificate" upload + checklist item; GST Number field present', async () => {
    installFetch({ on: false, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    expect(await screen.findByPlaceholderText('27AAPFU0939F1Z5')).toBeInTheDocument();
    expect(screen.queryByTestId('gov-registration-picker')).not.toBeInTheDocument();
    expect(screen.getAllByText('GST Certificate').length).toBeGreaterThan(0); // upload label (+ checklist item)
    expect(screen.queryByText(/Government Registration Document/)).not.toBeInTheDocument();
    await waitFor(() => expect(gateItems()).toContain('GST Certificate'));
    expect(gateItems()).not.toContain('Government Registration Document');
  });

  it('GRD-OFF2: re-entry skips a GOVREG_* document (not carried into the GST Certificate slot)', async () => {
    installFetch({ on: false, outlets: [reentryOutlet({}, { gstNumber: '27AABCS1429B1Z5' })], submission: submissionWith('GOVREG_FSSAI_LICENSE') });
    await gotoDetailsReentry();
    // The owner photo is carried (prefill ran) but the FSSAI doc is not → GST Certificate still demanded.
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(gateItems()).toContain('GST Certificate');
  });

  it('GRD-OFF3: request carries no govRegistration key and the GST certificate as GST_CERTIFICATE', async () => {
    const h = installFetch({ on: false, outlets: [reentryOutlet({}, { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B' })], submission: submissionWith('GST_CERTIFICATE') });
    const { container } = await gotoDetailsReentry();
    await submitFromDetails(container);
    await waitFor(() => expect(h.posted.length).toBe(1));
    expect('govRegistration' in h.posted[0]).toBe(false);
    expect(h.posted[0].gstNumber).toBe('27AABCS1429B1Z5');
    const types = (h.posted[0].documents as Json[]).map((d) => d.type);
    expect(types).toContain('GST_CERTIFICATE');
  });
});

/* ─── ON — fresh KYC ───────────────────────────────────────────────────────────────────────────────────────── */

describe('GRD-ON — fresh KYC', () => {
  it('GRD-ON1: dropdown defaults to GST Certificate in the documented order; GST flow as today', async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    const select = (await screen.findByLabelText(/Government Registration Document/)) as HTMLSelectElement;
    expect(select.value).toBe('GST_CERTIFICATE');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'GST Certificate', 'FSSAI License', 'Trade License', 'Shop & Establishment', 'Udyam Certificate', 'Others',
    ]);
    // GST path: GST field + PAN auto-fill from GST (read-only) exactly as today.
    const gst = screen.getByPlaceholderText('27AAPFU0939F1Z5');
    fireEvent.change(gst, { target: { value: '27AABCS1429B1Z5' } });
    const pan = screen.getByPlaceholderText('AAPFU0939F');
    expect(pan).toHaveValue('AABCS1429B');
    expect(pan).toHaveAttribute('readonly');
    expect(screen.queryByTestId('gov-registration-number')).not.toBeInTheDocument();
    expect(screen.getByText('Government Registration Document (GST Certificate)')).toBeInTheDocument();
    await waitFor(() => expect(gateItems()).toContain('Government Registration Document'));
    expect(gateItems()).not.toContain('GST Certificate');
  });

  it('GRD-ON2: GST Certificate with a blank GSTIN demands it (flag replaces kycGstinRequired)', async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    await screen.findByTestId('gov-registration-type');
    await waitFor(() => expect(gateItems()).toContain('GST Number'));
  });

  it('GRD-ON3: FSSAI hides + clears the GST number; Registration No. + typed PAN compulsory; inline error', async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    fireEvent.change(await screen.findByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '27AABCS1429B1Z5' } });
    await pickType('FSSAI License');

    expect(screen.queryByPlaceholderText('27AAPFU0939F1Z5')).not.toBeInTheDocument();
    const number = await screen.findByLabelText(/Registration No\./);
    expect(gateItems()).toEqual(expect.arrayContaining(['Government Registration Document', 'Registration No.']));
    expect(gateItems()).not.toContain('GST Number');

    // Inline, server-worded error once the rep leaves the field.
    fireEvent.change(number, { target: { value: '1234567890123' } });
    fireEvent.blur(number);
    expect(await screen.findByText('FSSAI License number must be exactly 14 digits.')).toBeInTheDocument();
    expect(gateItems()).toContain('A valid Registration No.');
    fireEvent.change(number, { target: { value: '12345678901234' } });
    await waitFor(() => expect(screen.queryByText('FSSAI License number must be exactly 14 digits.')).not.toBeInTheDocument());

    // PAN: typed (no GSTIN to derive from), editable, compulsory + format-checked.
    const pan = screen.getByPlaceholderText('AAPFU0939F');
    expect(pan).not.toHaveAttribute('readonly');
    fireEvent.change(pan, { target: { value: '' } });
    await waitFor(() => expect(gateItems()).toContain('PAN'));
    fireEvent.change(pan, { target: { value: 'abcde12345' } });
    expect(pan).toHaveValue('ABCDE12345');
    expect(await screen.findByText('PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).')).toBeInTheDocument();
    expect(gateItems()).toContain('A valid PAN');
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(gateItems()).not.toContain('A valid PAN'));
    expect(gateItems()).not.toContain('PAN');
    expect(gateItems()).not.toContain('A valid Registration No.');
    expect(gateItems()).not.toContain('Registration No.');
    // Switching back to GST: the GST field returns EMPTY (it was cleared, not hidden with a stale value).
    await pickType('GST Certificate');
    expect(await screen.findByPlaceholderText('27AAPFU0939F1Z5')).toHaveValue('');
  });

  it('GRD-ON4: Udyam upper-cases + validates the pattern; Trade free text', async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    await pickType('Udyam Certificate');
    const number = await screen.findByLabelText(/Registration No\./);
    fireEvent.change(number, { target: { value: 'udyam-mh-01-12' } });
    expect(number).toHaveValue('UDYAM-MH-01-12');
    fireEvent.blur(number);
    expect(await screen.findByText('Udyam number must look like UDYAM-XX-00-0000000.')).toBeInTheDocument();
    fireEvent.change(number, { target: { value: 'udyam-mh-01-0001234' } });
    await waitFor(() => expect(screen.queryByText(/Udyam number must look like/)).not.toBeInTheDocument());

    await pickType('Trade License');
    const trade = await screen.findByLabelText(/Registration No\./);
    expect(trade).toHaveValue(''); // a type change clears the number
    fireEvent.blur(trade);
    expect(await screen.findByText('Trade License number is required (up to 50 characters).')).toBeInTheDocument();
  });

  it('GRD-ON5: Others — Document name compulsory (2–80), Registration No. optional', async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    await pickType('Others');
    const name = await screen.findByLabelText(/Document name/);
    await waitFor(() => expect(gateItems()).toContain('Document name'));
    expect(gateItems()).not.toContain('Registration No.');
    expect(screen.getByLabelText(/Registration No\./)).toHaveAttribute('aria-required', 'false');
    fireEvent.change(name, { target: { value: 'D' } });
    fireEvent.blur(name);
    expect(await screen.findByText('Document name is required (2–80 characters).')).toBeInTheDocument();
    fireEvent.change(name, { target: { value: 'Drug License' } });
    await waitFor(() => expect(gateItems()).not.toContain('Document name'));
    expect(gateItems().some((i) => i?.startsWith('A valid document name'))).toBe(false);
    expect(screen.getByText('Government Registration Document (Others — Drug License)')).toBeInTheDocument();
  });

  it('GRD-ON6: upload goes up as the selected type; changing the dropdown clears it', async () => {
    const h = installFetch({ on: true, outlets: [FRESH_OUTLET] });
    const { container } = render(<NewKYCPage />);
    await gotoDetailsFresh();
    await pickType('FSSAI License');
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['%PDF-1.4'], 'fssai.pdf', { type: 'application/pdf' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(h.uploads).toEqual(['GOVREG_FSSAI_LICENSE']));
    expect(await screen.findByText('fssai.pdf')).toBeInTheDocument();
    expect(gateItems()).not.toContain('Government Registration Document');

    await pickType('Shop & Establishment');
    await waitFor(() => expect(screen.queryByText('fssai.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('Tap to upload')).toBeInTheDocument();
    expect(gateItems()).toContain('Government Registration Document');
  });

  it('GRD-ON7: group PAN lock wins on a non-GST document (PAN pinned, never demanded)', async () => {
    installFetch({ on: true, outlets: [{ ...FRESH_OUTLET, parentPrefill: { groupPan: 'AABCS1429B', panNumber: 'AABCS1429B' } }] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    await pickType('FSSAI License');
    const pan = screen.getByPlaceholderText('AAPFU0939F');
    expect(pan).toHaveValue('AABCS1429B');
    expect(pan).toBeDisabled();
    expect(screen.getByTestId('group-pan-locked-badge')).toBeInTheDocument();
    await waitFor(() => expect(gateItems()).toContain('Registration No.'));
    expect(gateItems()).not.toContain('PAN');
  });
});

/* ─── ON — re-entry / re-KYC ───────────────────────────────────────────────────────────────────────────────── */

describe('GRD-RE — re-entry pre-selection, locks and payload', () => {
  it('GRD-RE1: pre-selects the previous type + number, carries the GOVREG doc, posts the documented payload', async () => {
    const h = installFetch({
      on: true,
      outlets: [reentryOutlet({}, { govRegistration: { type: 'GOVREG_UDYAM_CERTIFICATE', number: 'UDYAM-MH-01-0001234', name: null } })],
      submission: submissionWith('GOVREG_UDYAM_CERTIFICATE'),
    });
    const { container } = await gotoDetailsReentry();
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    expect(select.value).toBe('GOVREG_UDYAM_CERTIFICATE');
    expect(screen.getByLabelText(/Registration No\./)).toHaveValue('UDYAM-MH-01-0001234');
    expect(screen.queryByPlaceholderText('27AAPFU0939F1Z5')).not.toBeInTheDocument();
    expect(await screen.findByText('GOVREG_UDYAM_CERTIFICATE.jpg')).toBeInTheDocument();

    await submitFromDetails(container);
    await waitFor(() => expect(h.posted.length).toBe(1));
    const body = h.posted[0];
    expect(body.govRegistration).toEqual({ type: 'GOVREG_UDYAM_CERTIFICATE', number: 'UDYAM-MH-01-0001234' });
    expect(body.gstNumber).toBe('');
    expect(body.panNumber).toBe('ABCDE1234F');
    const docTypes = (body.documents as Json[]).map((d) => d.type);
    expect(docTypes).toContain('GOVREG_UDYAM_CERTIFICATE');
    expect(docTypes).not.toContain('GST_CERTIFICATE');
  });

  it('GRD-RE2: Others re-entry pre-fills the name; payload carries name and omits a blank number', async () => {
    const h = installFetch({
      on: true,
      outlets: [reentryOutlet({}, { govRegistration: { type: 'GOVREG_OTHER', number: null, name: 'Drug License' } })],
      submission: submissionWith('GOVREG_OTHER'),
    });
    const { container } = await gotoDetailsReentry();
    expect(await screen.findByLabelText(/Document name/)).toHaveValue('Drug License');
    await submitFromDetails(container);
    await waitFor(() => expect(h.posted.length).toBe(1));
    expect(h.posted[0].govRegistration).toEqual({ type: 'GOVREG_OTHER', name: 'Drug License' });
  });

  it('GRD-RE3: legacy (no summary) re-entry defaults to GST; GST payload is { type } only', async () => {
    const h = installFetch({
      on: true,
      outlets: [reentryOutlet({}, { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B', govRegistration: null })],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    const { container } = await gotoDetailsReentry();
    expect(((await screen.findByTestId('gov-registration-type')) as HTMLSelectElement).value).toBe('GST_CERTIFICATE');
    expect(screen.getByPlaceholderText('27AAPFU0939F1Z5')).toHaveValue('27AABCS1429B1Z5');
    await submitFromDetails(container);
    await waitFor(() => expect(h.posted.length).toBe(1));
    expect(h.posted[0].govRegistration).toEqual({ type: 'GST_CERTIFICATE' });
    expect(h.posted[0].gstNumber).toBe('27AABCS1429B1Z5');
    expect((h.posted[0].documents as Json[]).map((d) => d.type)).toContain('GST_CERTIFICATE');
  });

  it('GRD-RE4: a doc that disagrees with the pre-selected type is not carried', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet({}, { govRegistration: { type: 'GOVREG_TRADE_LICENSE', number: 'TL-77', name: null } })],
      submission: submissionWith('GOVREG_FSSAI_LICENSE'),
    });
    await gotoDetailsReentry();
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(gateItems()).toContain('Government Registration Document');
  });

  it('GRD-RE5: field-level re-KYC that did not reopen the document → dropdown + number locked, nothing demanded; only same-GST-ness types', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { ownerPhoto: true } },
        { panNumber: '', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234', name: null } },
      )],
      submission: submissionWith('GOVREG_FSSAI_LICENSE'),
    });
    // RE_KYC_REQUIRED deep-link skips the outlet step straight to Details.
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    // Settled value (the pre-fill is a passive effect one commit after the select mounts).
    await waitFor(() => expect(select.value).toBe('GOVREG_FSSAI_LICENSE'));
    expect(select).toBeDisabled();
    expect(screen.getByLabelText(/Registration No\./)).toBeDisabled();
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).not.toContain('GST Certificate');
    // Locked registration + locked, stored-blank PAN → never demanded.
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    for (const item of ['Government Registration Document', 'Registration No.', 'PAN', 'A valid PAN', 'GST Number']) {
      expect(gateItems()).not.toContain(item);
    }
  });

  it('GRD-RE6: document reopened but GST number locked → editable dropdown offering only the same GST-ness', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true } },
        { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B', govRegistration: { type: 'GST_CERTIFICATE', number: '27AABCS1429B1Z5', name: null } },
      )],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    expect(select).not.toBeDisabled();
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['GST Certificate']);
  });

  it('GRD-RE7: GST_DOCUMENT reject (gstCertificate + gstNumber + panNumber reopened) → every type offered', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true, gstNumber: true, panNumber: true } },
        { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B', govRegistration: { type: 'GST_CERTIFICATE', number: '27AABCS1429B1Z5', name: null } },
      )],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    expect(within(select).getAllByRole('option')).toHaveLength(6);
  });
});

/* ─── ON — SO-Declaration variant ──────────────────────────────────────────────────────────────────────────── */

describe('GRD-SO — SO Declaration + flag ON: optional but valid', () => {
  async function gotoSoDetails() {
    storedRole.role = 'SALES_SO';
    installFetch({ on: true, outlets: [FRESH_OUTLET], extraFeatures: { soDeclarationKyc: true } });
    render(<NewKYCPage />);
    fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
    fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(await screen.findByTestId('flow-choice-so-declaration'));
    await screen.findByTestId('so-father-name');
  }

  it('GRD-SO1: dropdown shown without asterisks; nothing compulsory; a typed value must be valid', async () => {
    await gotoSoDetails();
    const select = await screen.findByTestId('gov-registration-type');
    expect(select).toHaveAttribute('aria-required', 'false');
    await pickType('FSSAI License');
    expect(screen.queryByTestId('decl-gstin')).not.toBeInTheDocument();
    const number = await screen.findByLabelText(/Registration No\./);
    expect(number).toHaveAttribute('aria-required', 'false');
    fireEvent.change(screen.getByTestId('so-father-name'), { target: { value: 'Ram Sharma' } });
    await waitFor(() => expect(gateItems()).not.toContain("Owner's father's name"));
    for (const item of ['Government Registration Document', 'Registration No.', 'PAN']) expect(gateItems()).not.toContain(item);

    fireEvent.change(number, { target: { value: '123' } });
    await waitFor(() => expect(gateItems()).toContain('A valid Registration No. (or leave it blank)'));
    fireEvent.change(number, { target: { value: '' } });
    await waitFor(() => expect(gateItems()).not.toContain('A valid Registration No. (or leave it blank)'));

    fireEvent.change(screen.getByTestId('decl-pan'), { target: { value: 'BAD' } });
    await waitFor(() => expect(gateItems()).toContain('A valid PAN (or leave it blank)'));
  });
});

/* ─── UI-audit fixes (2026-11-28) ──────────────────────────────────────────────────────────────────────────── */

describe('GRD-AUD — UI audit fixes', () => {
  async function gotoSoDetails() {
    storedRole.role = 'SALES_SO';
    installFetch({ on: true, outlets: [FRESH_OUTLET], extraFeatures: { soDeclarationKyc: true } });
    render(<NewKYCPage />);
    fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
    fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(await screen.findByTestId('flow-choice-so-declaration'));
    fireEvent.change(await screen.findByTestId('so-father-name'), { target: { value: 'Ram Sharma' } });
  }

  it('AUD1: SO + non-GST — a typed Registration No. / Others name requires the upload', async () => {
    await gotoSoDetails();
    await pickType('FSSAI License');
    await waitFor(() => expect(gateItems()).not.toContain("Owner's father's name"));
    expect(gateItems()).not.toContain('Government Registration Document');
    const number = await screen.findByLabelText(/Registration No\./);
    fireEvent.change(number, { target: { value: '12345678901234' } });
    await waitFor(() => expect(gateItems()).toContain('Government Registration Document'));
    fireEvent.change(number, { target: { value: '' } });
    await waitFor(() => expect(gateItems()).not.toContain('Government Registration Document'));

    await pickType('Others');
    fireEvent.change(await screen.findByLabelText(/Document name/), { target: { value: 'Drug License' } });
    await waitFor(() => expect(gateItems()).toContain('Government Registration Document'));
  });

  it("AUD2: SO + GST — a typed PAN that differs from the GSTIN's PAN is refused, server-worded", async () => {
    await gotoSoDetails();
    fireEvent.change(await screen.findByTestId('decl-gstin'), { target: { value: '27AABCS1429B1Z5' } });
    const pan = screen.getByTestId('decl-pan');
    expect(pan).toHaveValue('AABCS1429B'); // auto-derived — matches → no error
    expect(screen.queryByTestId('decl-pan-gst-mismatch')).not.toBeInTheDocument();
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    expect(await screen.findByText('PAN must match the PAN inside the GSTIN (AABCS1429B).')).toBeInTheDocument();
    expect(gateItems()).toContain('PAN matching the GSTIN (AABCS1429B)');
    fireEvent.change(pan, { target: { value: 'AABCS1429B' } });
    await waitFor(() => expect(screen.queryByTestId('decl-pan-gst-mismatch')).not.toBeInTheDocument());
  });

  it('AUD3: re-entry with a non-GST previous document never restores the stored GSTIN (PAN stays typed)', async () => {
    const h = installFetch({
      on: true,
      outlets: [reentryOutlet({}, {
        gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234', name: null },
      })],
      submission: submissionWith('GOVREG_FSSAI_LICENSE'),
    });
    const { container } = await gotoDetailsReentry();
    const pan = screen.getByPlaceholderText('AAPFU0939F');
    expect(pan).toHaveValue('AABCS1429B');
    expect(pan).not.toHaveAttribute('readonly');
    expect(screen.queryByText(/Auto-filled from GST/)).not.toBeInTheDocument();
    // Switching to GST shows an EMPTY GST field (the stale GSTIN was never restored).
    await pickType('GST Certificate');
    expect(await screen.findByPlaceholderText('27AAPFU0939F1Z5')).toHaveValue('');
    await pickType('FSSAI License');
    fireEvent.change(await screen.findByLabelText(/Registration No\./), { target: { value: '12345678901234' } });
    // Re-upload the FSSAI doc (the type change cleared it) and submit: no GSTIN is sent.
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'fssai.pdf', { type: 'application/pdf' })] } });
    await waitFor(() => expect(h.uploads).toEqual(['GOVREG_FSSAI_LICENSE']));
    await submitFromDetails(container);
    await waitFor(() => expect(h.posted.length).toBe(1));
    expect(h.posted[0].gstNumber).toBe('');
  });

  it('AUD4: GST + locked GST number with none stored + editable PAN → PAN demanded and format-checked', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { panNumber: true } },
        { gstNumber: '', panNumber: '', govRegistration: null },
      )],
      submission: submissionWith(null),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const pan = await screen.findByPlaceholderText('AAPFU0939F');
    expect(pan).not.toBeDisabled();
    await waitFor(() => expect(gateItems()).toContain('PAN'));
    fireEvent.change(pan, { target: { value: 'abcde12345' } });
    expect(await screen.findByText('PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).')).toBeInTheDocument();
    expect(gateItems()).toContain('A valid PAN');
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(gateItems()).not.toContain('A valid PAN'));
    expect(gateItems()).not.toContain('PAN');
  });

  it('AUD4b: same lock with a GSTIN stored → PAN not demanded (the server derives it)', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { panNumber: true } },
        { gstNumber: '27AABCS1429B1Z5', panNumber: '', govRegistration: { type: 'GST_CERTIFICATE', number: '27AABCS1429B1Z5', name: null } },
      )],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    await screen.findByTestId('gov-registration-type');
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(gateItems()).not.toContain('PAN');
  });

  it("AUD5: settings read FAILS → blocking \"Couldn't load settings\" notice with Retry; a successful retry clears it", async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET], meFailures: 1 });
    render(<NewKYCPage />);
    const notice = await screen.findByTestId('kyc-settings-unavailable');
    expect(notice).toHaveTextContent("Couldn't load settings — check your connection and tap Retry.");
    await gotoDetailsFresh();
    // Details step HELD: nothing can be typed / uploaded against an unknown form.
    expect(await screen.findByTestId('kyc-details-held')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('AAPFU0939F')).not.toBeInTheDocument();
    expect(screen.queryByTestId('gov-registration-picker')).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('kyc-settings-unavailable')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('kyc-settings-unavailable')).not.toBeInTheDocument());
    expect(await screen.findByTestId('gov-registration-picker')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-details-held')).not.toBeInTheDocument();
    expect(gateItems()).not.toContain('KYC settings (tap Retry above)');
  });

  it.each([
    [true, 'Re-KYC requested for: PAN Number, Government Registration Document.'],
    [false, 'Re-KYC requested for: PAN Number, GST Certificate.'],
  ])('AUD6: re-KYC summary banner labels the flagged document by the flag (ON=%s)', async (on, expected) => {
    installFetch({
      on,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true, panNumber: true } },
        { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B' },
      )],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    await waitFor(() => expect(screen.getByTestId('rekyc-summary-banner')).toHaveTextContent(expected));
  });

  it('R2-1: legacy (type null, priorGstness null) + GST number locked → every type offered', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true } },
        { gstNumber: '', panNumber: 'ABCDE1234F', govRegistration: { type: null, number: null, name: null }, priorGstness: null },
      )],
      submission: submissionWith(null),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    expect(select.value).toBe('GST_CERTIFICATE');
    expect(within(select).getAllByRole('option')).toHaveLength(6);
  });

  it("R2-1b: the server's priorGstness decides the restriction (NON_GST → only non-GST types)", async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true } },
        { gstNumber: '', govRegistration: { type: 'GOVREG_TRADE_LICENSE', number: 'TL-1', name: null }, priorGstness: 'NON_GST' },
      )],
      submission: submissionWith('GOVREG_TRADE_LICENSE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const select = (await screen.findByTestId('gov-registration-type')) as HTMLSelectElement;
    const labels = within(select).getAllByRole('option').map((o) => o.textContent);
    expect(labels).toHaveLength(5);
    expect(labels).not.toContain('GST Certificate');
  });

  it("R2-2: pre-selection comes from existingKyc, never from the latest attempt's document", async () => {
    installFetch({
      on: true,
      // Last ACCEPTED submission: legacy (no registration doc) → GST. The latest ATTEMPT carries an FSSAI doc.
      outlets: [reentryOutlet({}, { gstNumber: '', govRegistration: null })],
      submission: submissionWith('GOVREG_FSSAI_LICENSE'),
    });
    await gotoDetailsReentry();
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(((await screen.findByTestId('gov-registration-type')) as HTMLSelectElement).value).toBe('GST_CERTIFICATE');
    expect(screen.queryByText('GOVREG_FSSAI_LICENSE.jpg')).not.toBeInTheDocument();
    expect(gateItems()).toContain('Government Registration Document');
  });

  it("R2-4: Retry shows a busy, disabled state; a second failure says \"Still couldn't load\"", async () => {
    installFetch({ on: true, outlets: [FRESH_OUTLET], meFailures: 1 });
    render(<NewKYCPage />);
    const notice = await screen.findByTestId('kyc-settings-unavailable');
    // Hold the retry probe open so the busy state is observable, then fail it.
    let finishProbe: (v: unknown) => void = () => {};
    const prevFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
      String(url).includes('/api/sales/me')
        ? new Promise((res) => { finishProbe = res; })
        : (prevFetch as typeof fetch)(url, init)));
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    const busy = await within(notice).findByRole('button', { name: 'Retrying…' });
    expect(busy).toBeDisabled();
    finishProbe({ ok: false, status: 503, json: () => Promise.resolve({ success: false }) });
    expect(await within(notice).findByText("Still couldn't load — check your connection and try again.")).toBeInTheDocument();
    expect(within(notice).getByRole('button', { name: 'Retry' })).not.toBeDisabled();
  });

  it('R3-1: a late re-entry pre-fill never drops the old GST certificate in after the rep switched type', async () => {
    let releaseSubmission: () => void = () => {};
    const gate$ = new Promise<void>((res) => { releaseSubmission = res; });
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets'))
        return ok({ success: true, data: { outlets: [reentryOutlet({}, { gstNumber: '27AABCS1429B1Z5', panNumber: 'AABCS1429B', govRegistration: null })] } });
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: { kycGovRegistrationDoc: true } } });
      if (u.includes('/api/kyc/K9')) return gate$.then(() => ok(submissionWith('GST_CERTIFICATE')));
      return ok({ success: true, data: {} });
    }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const outletContinue = await screen.findByRole('button', { name: /continue/i });
    await waitFor(() => expect(outletContinue).not.toBeDisabled());
    fireEvent.click(outletContinue);
    await pickType('FSSAI License'); // switched BEFORE the previous submission arrives
    releaseSubmission();
    // Other carried docs land (owner photo no longer missing) — the GST certificate does not.
    await waitFor(() => expect(gateItems()).not.toContain('Owner photo'));
    expect(screen.queryByText('GST_CERTIFICATE.jpg')).not.toBeInTheDocument();
    expect(screen.getByText('Tap to upload')).toBeInTheDocument();
    expect(gateItems()).toContain('Government Registration Document');
  });

  it('R3-2: PAN-only re-KYC on a GST outlet → PAN filled from the locked GSTIN and read-only', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { panNumber: true } },
        { gstNumber: '27AABCS1429B1Z5', panNumber: 'ZZZZZ9999Z', govRegistration: { type: 'GST_CERTIFICATE', number: '27AABCS1429B1Z5', name: null } },
      )],
      submission: submissionWith('GST_CERTIFICATE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const pan = await screen.findByPlaceholderText('AAPFU0939F');
    await waitFor(() => expect(pan).toHaveValue('AABCS1429B'));
    expect(pan).toHaveAttribute('readonly');
    expect(screen.queryByText(/PAN must match the PAN inside the GSTIN/)).not.toBeInTheDocument();
    expect(gateItems()).not.toContain('PAN matching the GSTIN (AABCS1429B)');
  });

  it("R3-3: Retry settles on its own result — a failing re-read never leaves it stuck on \"Retrying…\"", async () => {
    // /api/sales/me: initial read FAILS, the retry probe answers OK, the hook's re-read FAILS again.
    const meResults = [false, true, false];
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [FRESH_OUTLET] } });
      if (u.includes('/api/sales/me')) {
        const good = meResults.length ? meResults.shift() : false;
        return good
          ? ok({ success: true, data: { features: { kycGovRegistrationDoc: true } } })
          : Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ success: false }) });
      }
      return ok({ success: true, data: {} });
    }));
    render(<NewKYCPage />);
    const notice = await screen.findByTestId('kyc-settings-unavailable');
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    // The Retry's OWN successful read decides (its features are used) — the hook's later failing re-read can neither
    // keep it on "Retrying…" nor bring the notice back.
    await waitFor(() => expect(screen.queryByTestId('kyc-settings-unavailable')).not.toBeInTheDocument());
    await gotoDetailsFresh();
    expect(await screen.findByTestId('gov-registration-picker')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-settings-unavailable')).not.toBeInTheDocument();
  });

  it('R4-2: govRegistrationUnavailable holds the Details step (nothing typed before Retry); Retry pre-fills cleanly', async () => {
    let outletCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) {
        outletCalls += 1;
        const existing = outletCalls === 1
          ? { gstNumber: '', panNumber: 'ABCDE1234F', govRegistrationUnavailable: true }
          : { gstNumber: '', panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_UDYAM_CERTIFICATE', number: 'UDYAM-MH-01-0001234', name: null } };
        return ok({ success: true, data: { outlets: [reentryOutlet({ kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true } }, existing)] } });
      }
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: { kycGovRegistrationDoc: true } } });
      if (u.includes('/api/kyc/K9')) return ok(submissionWith('GOVREG_UDYAM_CERTIFICATE'));
      return ok({ success: true, data: {} });
    }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    // RE_KYC_REQUIRED deep-link lands on Details → held, no inputs.
    expect(await screen.findByTestId('kyc-details-held')).toBeInTheDocument();
    expect(screen.queryByTestId('gov-registration-type')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('AAPFU0939F')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('kyc-settings-unavailable')).getByRole('button', { name: 'Retry' }));
    // The select mounts on the render that swaps in the fresh outlet; the pre-fill (a passive effect) lands one commit
    // later — so wait for the SETTLED values instead of reading them synchronously after findBy (flaked under load).
    await waitFor(() =>
      expect((screen.getByTestId('gov-registration-type') as HTMLSelectElement).value).toBe('GOVREG_UDYAM_CERTIFICATE'));
    await waitFor(() => expect(screen.getByLabelText(/Registration No\./)).toHaveValue('UDYAM-MH-01-0001234'));
    // The slot holds only a document of the selected type.
    expect(await screen.findByText('GOVREG_UDYAM_CERTIFICATE.jpg')).toBeInTheDocument();
  });

  it('R4-7: re-KYC banner omits "GST Number" when a non-GST document hides the GST field; PAN star is aria-hidden', async () => {
    installFetch({
      on: true,
      outlets: [reentryOutlet(
        { kycStatus: 'RE_KYC_REQUIRED', reKycFlags: { gstCertificate: true, gstNumber: true, panNumber: true } },
        { gstNumber: '', panNumber: '', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234', name: null } },
      )],
      submission: submissionWith('GOVREG_FSSAI_LICENSE'),
    });
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    const { container } = render(<NewKYCPage />);
    await waitFor(() =>
      expect(screen.getByTestId('rekyc-summary-banner')).toHaveTextContent('Re-KYC requested for: PAN Number, Government Registration Document.'));
    expect(screen.getByTestId('rekyc-summary-banner')).not.toHaveTextContent('GST Number');
    // Back to GST → the GST field is actionable again and listed.
    await pickType('GST Certificate');
    await waitFor(() => expect(screen.getByTestId('rekyc-summary-banner')).toHaveTextContent('GST Number'));
    await pickType('FSSAI License');
    const star = await waitFor(() => {
      const s = container.querySelector('label span.text-red-500[aria-hidden="true"]');
      expect(s).not.toBeNull();
      return s;
    });
    expect(star).toHaveTextContent('*');
  });

  it('R3-4: existingKyc.govRegistrationUnavailable → same blocking notice; Retry re-reads the outlet list', async () => {
    let outletCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) {
        outletCalls += 1;
        const existing = outletCalls === 1
          ? { gstNumber: '', govRegistrationUnavailable: true }
          : { gstNumber: '', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234', name: null } };
        return ok({ success: true, data: { outlets: [reentryOutlet({}, existing)] } });
      }
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: { kycGovRegistrationDoc: true } } });
      if (u.includes('/api/kyc/K9')) return ok(submissionWith('GOVREG_FSSAI_LICENSE'));
      return ok({ success: true, data: {} });
    }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT9');
    render(<NewKYCPage />);
    const notice = await screen.findByTestId('kyc-settings-unavailable');
    expect(notice).toHaveTextContent("Couldn't load settings — check your connection and tap Retry.");
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('kyc-settings-unavailable')).not.toBeInTheDocument());
    expect(outletCalls).toBe(2);
    const outletContinue = await screen.findByRole('button', { name: /continue/i });
    await waitFor(() => expect(outletContinue).not.toBeDisabled());
    fireEvent.click(outletContinue);
    expect(((await screen.findByTestId('gov-registration-type')) as HTMLSelectElement).value).toBe('GOVREG_FSSAI_LICENSE');
    expect(await screen.findByText('GOVREG_FSSAI_LICENSE.jpg')).toBeInTheDocument();
  });

  it('AUD5b: settings read OK + flag OFF → no notice (OFF tenants unaffected)', async () => {
    installFetch({ on: false, outlets: [FRESH_OUTLET] });
    render(<NewKYCPage />);
    await gotoDetailsFresh();
    await screen.findByPlaceholderText('27AAPFU0939F1Z5');
    expect(screen.queryByTestId('kyc-settings-unavailable')).not.toBeInTheDocument();
    expect(gateItems()).not.toContain('KYC settings (tap Retry above)');
  });
});
