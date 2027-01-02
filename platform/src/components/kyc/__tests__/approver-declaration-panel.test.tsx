/**
 * ADP — Bajaj Sub-D ASM declaration panel (SUBSTOCKIST-KYC.md §5; server-rendered document + server-built PDF).
 *
 * ADP1 GPS fix → the GET carries lat/lng; the server document is shown with filled values highlighted; Approve is held
 *      until confirmed + signed + OTP sent + 6 digits
 * ADP2 Approve & Sign uploads ONLY the signature, then first-approve with key + hash + OTP + lat/lng (no PDF)
 * ADP3 no location → required Place box; "Use this place" re-reads with ?place=; the typed place is sent on approve
 * ADP4 missing data → the loud list (field + who fixes it); no confirm / signature / OTP; Approve disabled
 * ADP5 409 text changed → re-reads, asks to confirm + sign again
 * ADP6 wrong OTP → server message, OTP cleared; retry reuses the uploaded signature
 * ADP7 double tap → ONE first-approve
 * ADP8 no phone → the message, no Send OTP
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// A fake pad: "Sign" inks it, getDataUrl returns a PNG data URL, clear un-inks.
vi.mock('@/components/signature-pad', async () => {
  const R = await import('react');
  const SignaturePad = R.forwardRef(function SignaturePad(
    props: { onInkedChange?: (v: boolean) => void },
    ref: React.Ref<{ getDataUrl: () => string | null; clear: () => void }>,
  ) {
    const inked = R.useRef(false);
    R.useImperativeHandle(ref, () => ({
      getDataUrl: () => (inked.current ? 'data:image/png;base64,SIGA' : null),
      clear: () => { inked.current = false; props.onInkedChange?.(false); },
    }));
    return <button type="button" data-testid="fake-sign" onClick={() => { inked.current = true; props.onInkedChange?.(true); }}>Sign</button>;
  });
  return { SignaturePad, SignatureClearButton: ({ onClear }: { onClear: () => void }) => <button type="button" onClick={onClear}>Clear</button> };
});

let mockFix: { lat: number; lng: number; accuracy: number; lockMs: number } | null = { lat: 18.52, lng: 73.85, accuracy: 20, lockMs: 10 };
vi.mock('@/lib/geo-acquire', () => ({
  GEO_ACQUIRE_PHOTO_MAX_MS: 15000,
  acquirePreciseFix: vi.fn(async () => mockFix),
}));

import { ApproverDeclarationPanel } from '../approver-declaration-panel';

type Json = Record<string, unknown>;
const res = (status: number, body: unknown) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), blob: () => Promise.resolve(new Blob(['x'])) });

const DOC = {
  title: 'DECLARATION BY AREA SALES MANAGER (ASM)',
  subtitle: '(Confirmation of Genuineness of Sub-D and KYC)',
  addressee: ['To,', 'Bajaj Consumer Care Limited (BCCL)'],
  subject: [{ t: 'Subject: Confirmation of Genuineness and KYC of Sub-D M/s ' }, { t: 'Shree Traders', v: true }],
  intro: [{ t: 'I, ' }, { t: 'Ravi Kumar', v: true }, { t: ', hereby declare and certify that:' }],
  points: [[{ t: 'I have reviewed the KYC.' }]],
  approvedBy: { designation: 'Area Sales Manager', name: 'Ravi Kumar', date: '02-01-2027', place: 'Pune' },
};
const DECL: Json = {
  kycPolicy: 'SUBSTOCKIST', requiredAtThisStep: true, ready: true, missing: [], missingMessage: null,
  placeRequired: false, placeSource: 'GPS', gpsCityNotFound: false, document: DOC, text: 'TEXT', textHash: 'hash-1',
  approver: { name: 'Ravi Kumar', designation: 'Area Sales Manager', employeeCode: 'EMP0042', phoneMasked: '******3210', hasPhone: true },
};

interface H {
  calls: { url: string; init?: RequestInit }[]; approves: Json[]; uploads: string[];
  /** Bodies of the declaration reads (POST — the location never goes in the URL). */
  gets: Json[];
  otps: Json[];
}
function install(opts: {
  decl?: Json | Json[]; approve?: (n: number) => Promise<unknown>; read?: (n: number) => Promise<unknown> | null;
  otp?: () => Promise<unknown>;
} = {}): H {
  const h: H = { calls: [], approves: [], uploads: [], gets: [], otps: [] };
  const decls = Array.isArray(opts.decl) ? [...opts.decl] : [opts.decl ?? DECL];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const u = String(url);
    h.calls.push({ url: u, init });
    if (u.startsWith('data:')) return res(200, {});
    if (u === '/api/kyc/K1/approver-declaration') {
      expect(init?.method).toBe('POST');
      h.gets.push(JSON.parse(String(init?.body ?? '{}')));
      const custom = opts.read?.(h.gets.length);
      if (custom) return custom;
      return res(200, { success: true, data: decls.length > 1 ? decls.shift() : decls[0] });
    }
    if (u === '/api/kyc/K1/approver-declaration/otp') {
      h.otps.push(JSON.parse(String(init?.body ?? '{}')));
      if (opts.otp) return opts.otp();
      return res(200, { success: true, data: { success: true, expiresIn: 600, phoneMasked: '******3210' } });
    }
    if (u === '/api/kyc/documents') {
      h.uploads.push(String((init?.body as FormData).get('documentType')));
      return res(200, { success: true, data: { fileKey: `kyc/bajaj/sig-${h.uploads.length}.png` } });
    }
    if (u === '/api/kyc/K1/first-approve') {
      h.approves.push(JSON.parse(String(init?.body)));
      return opts.approve ? opts.approve(h.approves.length) : res(200, { success: true, data: { message: 'ok', nextStatus: 'PENDING_GIFSY' } });
    }
    return res(404, { success: false, error: 'unexpected ' + u });
  }));
  return h;
}

async function ready(onApproved = vi.fn()) {
  render(<ApproverDeclarationPanel kycId="K1" onApproved={onApproved} onReject={vi.fn()} />);
  await screen.findByTestId('approver-declaration-panel', {}, { timeout: 4000 });
  return onApproved;
}
async function confirmSignSendType(code = '123456') {
  fireEvent.click(screen.getByTestId('approver-decl-confirm'));
  fireEvent.click(screen.getByTestId('fake-sign'));
  fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
  const input = await screen.findByTestId('approver-decl-otp-input', {}, { timeout: 4000 });
  fireEvent.change(input, { target: { value: code } });
}

beforeEach(() => {
  vi.useRealTimers();
  mockFix = { lat: 18.52, lng: 73.85, accuracy: 20, lockMs: 10 };
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('ADP — ASM declaration panel', () => {
  it('ADP1: GET carries the GPS fix; the document is shown, filled values highlighted; Approve held until all parts', async () => {
    const h = install();
    await ready();
    expect(h.gets[0]).toEqual({ lat: 18.52, lng: 73.85 });
    expect(h.calls.every((c) => !/lat=|lng=/.test(c.url))).toBe(true); // never in a URL
    const view = screen.getByTestId('asm-declaration-view');
    expect(view).toHaveTextContent('DECLARATION BY AREA SALES MANAGER (ASM)');
    expect([...view.querySelectorAll('[data-decl-value]')].map((e) => e.textContent)).toContain('Shree Traders');
    const approve = screen.getByTestId('approver-decl-approve');
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByTestId('fake-sign'));
    fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
    const input = await screen.findByTestId('approver-decl-otp-input', {}, { timeout: 4000 });
    fireEvent.change(input, { target: { value: '123456' } });
    expect(approve).toBeDisabled(); // not confirmed yet
    fireEvent.click(screen.getByTestId('approver-decl-confirm'));
    expect(approve).not.toBeDisabled();
  });

  it('ADP2: Approve & Sign uploads only the signature; sends key + hash + OTP + the fix (no PDF)', async () => {
    const h = install();
    const onApproved = await ready();
    await confirmSignSendType('654321');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled(), { timeout: 4000 });
    expect(h.uploads).toEqual(['SIGNATURE']);
    expect(h.approves).toEqual([{
      approverSignatureFileKey: 'kyc/bajaj/sig-1.png', declarationTextHash: 'hash-1', declarationOtp: '654321',
      declarationLat: 18.52, declarationLng: 73.85,
    }]);
  });

  it('ADP3: no location → required Place box; the typed place re-reads the document and is sent on approve', async () => {
    mockFix = null;
    const h = install({
      decl: [
        { ...DECL, ready: false, placeRequired: true, placeSource: null, approvedBy: undefined },
        { ...DECL, placeSource: 'TYPED', textHash: 'hash-typed' },
      ],
    });
    const onApproved = await ready();
    expect(h.gets[0]).toEqual({});
    expect(screen.getByTestId('approver-decl-place')).toHaveTextContent('Your location is not available');
    expect(screen.queryByTestId('approver-decl-confirm')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('approver-decl-place-input'), { target: { value: ' Navi  Mumbai ' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-place-apply')); });
    await waitFor(() => expect(h.gets[1]).toEqual({ place: 'Navi Mumbai' }), { timeout: 4000 });
    await confirmSignSendType();
    expect(h.otps[0]).toEqual({ place: 'Navi Mumbai' }); // the OTP is bound to the text with THIS place
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled(), { timeout: 4000 });
    expect(h.approves[0]).toMatchObject({ declarationTextHash: 'hash-typed', declarationPlace: 'Navi Mumbai' });
    expect(h.approves[0]).not.toHaveProperty('declarationLat');
  });

  it('ADP4: missing data → the loud list (field + who fixes it); nothing to sign, Approve disabled', async () => {
    install({
      decl: {
        ...DECL, ready: false,
        missing: [
          { field: 'distributorCode', label: 'Distributor code', fixBy: 'Gifsy or your client admin (Outlet Master upload)' },
          { field: 'approverEmployeeCode', label: 'Your employee code (HQ)', fixBy: 'your client admin (Employee Hierarchy)' },
        ],
      },
    });
    await ready();
    const box = screen.getByTestId('approver-decl-missing');
    expect(box).toHaveTextContent('Distributor code — who can fix it: Gifsy or your client admin (Outlet Master upload)');
    expect(box).toHaveTextContent('Your employee code (HQ) — who can fix it: your client admin (Employee Hierarchy)');
    expect(screen.queryByTestId('approver-decl-confirm')).not.toBeInTheDocument();
    expect(screen.queryByTestId('approver-decl-send-otp')).not.toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
  });

  it('ADP5: 409 text changed → re-reads and asks to confirm + sign again', async () => {
    const h = install({
      decl: [DECL, { ...DECL, textHash: 'hash-2' }],
      approve: () => res(409, { success: false, error: 'The declaration text changed — reload it, then sign and verify again.' }),
    });
    await ready();
    await confirmSignSendType();
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-text-changed', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-action-error')).toHaveTextContent(/declaration changed/i);
    expect(screen.getByTestId('approver-decl-confirm')).not.toBeChecked();
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
    expect(h.gets).toHaveLength(2);
  });

  it('ADP6: wrong OTP → server message, OTP cleared; the retry reuses the uploaded signature', async () => {
    const h = install({
      approve: (n) => (n === 1 ? res(400, { success: false, error: 'Invalid OTP. 2 attempt(s) remaining.' }) : res(200, { success: true, data: {} })),
    });
    const onApproved = await ready();
    await confirmSignSendType('111111');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-action-error', {}, { timeout: 4000 })).toHaveTextContent('Invalid OTP. 2 attempt(s) remaining.');
    expect(screen.getByTestId('approver-decl-otp-input')).toHaveValue('');
    fireEvent.change(screen.getByTestId('approver-decl-otp-input'), { target: { value: '222222' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled(), { timeout: 4000 });
    expect(h.uploads).toEqual(['SIGNATURE']);
    expect(h.approves.map((a) => a.declarationOtp)).toEqual(['111111', '222222']);
  });

  it('ADP7: a double tap while in flight sends ONE first-approve', async () => {
    let release: (v: unknown) => void = () => {};
    const h = install({ approve: () => new Promise((r) => { release = r; }) });
    await ready();
    await confirmSignSendType();
    const btn = screen.getByTestId('approver-decl-approve');
    await act(async () => { fireEvent.click(btn); fireEvent.click(btn); });
    await waitFor(() => expect(h.approves).toHaveLength(1), { timeout: 4000 });
    await act(async () => { release({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }); });
    expect(h.approves).toHaveLength(1);
  });

  it('ADP9: "Change place" on a GPS city → typed correction sent WITH the fix; OTP + approve carry it', async () => {
    const h = install({ decl: [DECL, { ...DECL, placeSource: 'TYPED', gpsCity: 'Pune', textHash: 'hash-fixed' }] });
    const onApproved = await ready();
    expect(screen.getByTestId('approver-decl-place-current')).toHaveTextContent('Place: Pune');
    fireEvent.click(screen.getByTestId('approver-decl-place-change'));
    fireEvent.change(screen.getByTestId('approver-decl-place-input'), { target: { value: 'Pimpri' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-place-apply')); });
    await waitFor(() => expect(h.gets[1]).toEqual({ lat: 18.52, lng: 73.85, place: 'Pimpri' }), { timeout: 4000 });
    expect(await screen.findByTestId('approver-decl-place-use-gps', {}, { timeout: 4000 })).toHaveTextContent('Use Pune');
    await confirmSignSendType();
    expect(h.otps[0]).toEqual({ lat: 18.52, lng: 73.85, place: 'Pimpri' });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled(), { timeout: 4000 });
    expect(h.approves[0]).toMatchObject({ declarationTextHash: 'hash-fixed', declarationPlace: 'Pimpri', declarationLat: 18.52 });
  });

  it('ADP10: a failed RE-read keeps the old text visible but says so, offers Retry and blocks signing', async () => {
    install({
      decl: [DECL, { ...DECL, textHash: 'hash-2' }],
      read: (n) => (n === 2 ? res(500, { success: false, error: 'Server busy.' }) : null),
    });
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-place-change'));
    fireEvent.change(screen.getByTestId('approver-decl-place-input'), { target: { value: 'Pimpri' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-place-apply')); });
    const box = await screen.findByTestId('approver-decl-reload-failed', {}, { timeout: 4000 });
    expect(box).toHaveTextContent('Server busy. Signing is paused until the declaration reloads.');
    expect(screen.queryByTestId('approver-decl-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /retry/i })); });
    await waitFor(() => expect(screen.queryByTestId('approver-decl-reload-failed')).toBeNull(), { timeout: 4000 });
    expect(screen.getByTestId('approver-decl-confirm')).toBeInTheDocument();
  });

  it('ADP10b: Retry after a failed "Use this place" re-sends the NEWLY typed place', async () => {
    const h = install({
      decl: [DECL, { ...DECL, placeSource: 'TYPED', gpsCity: 'Pune', textHash: 'hash-p' }],
      read: (n) => (n === 2 ? res(500, { success: false, error: 'Server busy.' }) : null),
    });
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-place-change'));
    fireEvent.change(screen.getByTestId('approver-decl-place-input'), { target: { value: 'Pimpri' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-place-apply')); });
    await screen.findByTestId('approver-decl-reload-failed', {}, { timeout: 4000 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /retry/i })); });
    await waitFor(() => expect(h.gets).toHaveLength(3), { timeout: 4000 });
    expect(h.gets[2]).toEqual({ lat: 18.52, lng: 73.85, place: 'Pimpri' });
  });

  it('ADP5b: after a 409 "text changed", a FAILED reload says so and keeps signing blocked', async () => {
    install({
      approve: () => res(409, { success: false, error: 'The declaration text changed — reload it, then sign and verify again.' }),
      read: (n) => (n === 2 ? res(500, { success: false, error: 'Server busy.' }) : null),
    });
    await ready();
    await confirmSignSendType();
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-reload-failed', {}, { timeout: 4000 })).toHaveTextContent('Signing is paused');
    expect(screen.queryByTestId('approver-decl-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
  });

  it('ADP14: Send OTP finding a changed text → re-reads it and CLEARS the "I have read this" tick', async () => {
    const h = install({
      decl: [DECL, { ...DECL, textHash: 'hash-new' }],
      otp: () => res(200, { success: true, data: { success: true, expiresIn: 600, phoneMasked: '******3210', textHash: 'hash-new' } }),
    });
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-confirm'));
    expect(screen.getByTestId('approver-decl-confirm')).toBeChecked();
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-send-otp')); });
    expect(await screen.findByTestId('approver-decl-otp-error', {}, { timeout: 4000 })).toHaveTextContent('The declaration changed');
    expect(h.gets).toHaveLength(2);
    expect(screen.getByTestId('approver-decl-confirm')).not.toBeChecked();
    expect(screen.queryByTestId('approver-decl-otp-input')).not.toBeInTheDocument(); // the old OTP is dropped
  });

  it('ADP15: a failed PDF save keeps the OTP in the box (the message says the same OTP works)', async () => {
    const msg = 'The signed declaration could not be saved, so the KYC was NOT approved. Tap Approve & Sign again (the same OTP works until it expires).';
    const h = install({ approve: (n) => (n === 1 ? res(503, { success: false, error: msg }) : res(200, { success: true, data: {} })) });
    const onApproved = await ready();
    await confirmSignSendType('482913');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-action-error', {}, { timeout: 4000 })).toHaveTextContent('could not be saved');
    expect(screen.getByTestId('approver-decl-otp-input')).toHaveValue('482913');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled(), { timeout: 4000 });
    expect(h.approves.map((a) => a.declarationOtp)).toEqual(['482913', '482913']);
  });

  it('ADP11: Reject is available while locating and after a failed first load', async () => {
    let releaseFix: (v: unknown) => void = () => {};
    const { acquirePreciseFix } = await import('@/lib/geo-acquire');
    (acquirePreciseFix as unknown as { mockImplementationOnce: (f: () => Promise<unknown>) => void })
      .mockImplementationOnce(() => new Promise((r) => { releaseFix = r; }));
    install({ read: () => res(500, { success: false, error: 'Server busy.' }) });
    const onReject = vi.fn();
    render(<ApproverDeclarationPanel kycId="K1" onApproved={vi.fn()} onReject={onReject} />);
    expect(await screen.findByTestId('approver-decl-loading')).toHaveAttribute('role', 'status');
    fireEvent.click(screen.getByRole('button', { name: /reject/i }));
    expect(onReject).toHaveBeenCalledTimes(1);
    await act(async () => { releaseFix(null); });
    expect(await screen.findByTestId('approver-decl-load-failed', {}, { timeout: 4000 })).toHaveTextContent('Server busy.');
    fireEvent.click(screen.getByRole('button', { name: /reject/i }));
    expect(onReject).toHaveBeenCalledTimes(2);
  });

  it('ADP12: characters the PDF cannot print → the loud list naming the field; nothing to sign', async () => {
    install({
      decl: { ...DECL, ready: false, unprintable: [{ field: 'outletName', label: 'Sub-D outlet name', fixBy: 'Gifsy or your client admin (Outlet Master upload)' }] },
    });
    await ready();
    expect(screen.getByTestId('approver-decl-unprintable')).toHaveTextContent('Sub-D outlet name — who can fix it');
    expect(screen.queryByTestId('approver-decl-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
  });

  it('ADP13: "OTP sent" is announced (status region)', async () => {
    install();
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-confirm'));
    fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
    const s = await screen.findByText('OTP sent to ••••3210', {}, { timeout: 4000 });
    expect(s).toHaveAttribute('role', 'status');
    expect(s).toHaveAttribute('aria-live', 'polite');
  });

  it('ADP8: no phone on the profile → the message, no Send OTP', async () => {
    install({ decl: { ...DECL, approver: { ...(DECL.approver as Json), hasPhone: false, phoneMasked: null } } });
    await ready();
    expect(screen.getByTestId('approver-decl-no-phone')).toHaveTextContent('Your profile has no mobile number');
    expect(screen.queryByTestId('approver-decl-send-otp')).not.toBeInTheDocument();
  });
});
