/**
 * ADP — Sub-Stockist approver declaration panel (SUBSTOCKIST-KYC.md §5.2–§5.4, §7; server-built PDF).
 *
 * ADP1 shows the server text read-only; Approve is held until signed + OTP sent + 6 digits
 * ADP2 Send OTP → "OTP sent to ••••3210"; resend cooldown
 * ADP3 Approve & Sign → uploads ONLY the signature (SIGNATURE), then first-approve with
 *      { approverSignatureFileKey, declarationTextHash, declarationOtp } — no PDF key, no PDF upload
 * ADP4 not configured → "Declaration text isn't set up yet — ask Gifsy.", Approve disabled
 * ADP5 409 text changed → re-reads the text, asks to sign again (signature cleared)
 * ADP6 wrong OTP → the server message, OTP cleared; a retry reuses the uploaded signature (one upload)
 * ADP7 double tap while in flight → ONE first-approve
 * ADP8 OTP send refused (429) → the server message
 * ADP9 no phone on profile → the message, no Send OTP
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

import { ApproverDeclarationPanel } from '../approver-declaration-panel';

type Json = Record<string, unknown>;
const res = (status: number, body: unknown) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), blob: () => Promise.resolve(new Blob(['x'])) });

const DECL: Json = {
  kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', requiredAtThisStep: true, configured: true, message: null,
  text: 'I, Ravi Kumar (Area Sales Manager), declare that\nthe outlet exists.', textHash: 'hash-1',
  approver: { name: 'Ravi Kumar', levelName: 'Area Sales Manager', employeeCode: 'EMP0042', phoneMasked: '******3210', hasPhone: true },
};

interface H { calls: { url: string; init?: RequestInit }[]; approves: Json[]; uploads: string[] }
function install(opts: {
  decl?: Json | Json[]; otp?: () => Promise<unknown>; approve?: (n: number) => Promise<unknown>;
} = {}): H {
  const h: H = { calls: [], approves: [], uploads: [] };
  const decls = Array.isArray(opts.decl) ? [...opts.decl] : [opts.decl ?? DECL];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const u = String(url);
    h.calls.push({ url: u, init });
    if (u.startsWith('data:')) return res(200, {});
    if (u === '/api/kyc/K1/approver-declaration') return res(200, { success: true, data: decls.length > 1 ? decls.shift() : decls[0] });
    if (u === '/api/kyc/K1/approver-declaration/otp') return opts.otp ? opts.otp() : res(200, { success: true, data: { success: true, expiresIn: 600, phoneMasked: '******3210' } });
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
  await screen.findByTestId('approver-declaration-panel');
  return onApproved;
}
async function signSendType(code = '123456') {
  fireEvent.click(screen.getByTestId('fake-sign'));
  fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
  const input = await screen.findByTestId('approver-decl-otp-input');
  fireEvent.change(input, { target: { value: code } });
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('ADP — approver declaration panel', () => {
  it('ADP1: server text read-only; Approve held until signed + OTP sent + 6 digits', async () => {
    install();
    await ready();
    expect(screen.getByTestId('approver-decl-text').textContent).toBe(DECL.text);
    expect(screen.queryByRole('textbox', { name: /declaration/i })).not.toBeInTheDocument();
    const approve = screen.getByTestId('approver-decl-approve');
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByTestId('fake-sign'));
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
    const input = await screen.findByTestId('approver-decl-otp-input');
    fireEvent.change(input, { target: { value: '12a34' } });
    expect(input).toHaveValue('1234');
    expect(approve).toBeDisabled();
    fireEvent.change(input, { target: { value: '123456' } });
    expect(approve).not.toBeDisabled();
  });

  it('ADP2: Send OTP → masked "sent to ••••3210" + resend cooldown', async () => {
    install();
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
    expect(await screen.findByTestId('approver-decl-otp-sent')).toHaveTextContent('OTP sent to ••••3210');
    expect(screen.getByTestId('approver-decl-send-otp')).toHaveTextContent(/Resend OTP in \d+s/);
    expect(screen.getByTestId('approver-decl-send-otp')).toBeDisabled();
  });

  it('ADP3: Approve & Sign uploads only the signature and sends key + hash + OTP (no PDF)', async () => {
    const h = install();
    const onApproved = await ready();
    await signSendType('654321');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled());
    expect(h.uploads).toEqual(['SIGNATURE']);
    expect(h.approves).toEqual([{ approverSignatureFileKey: 'kyc/bajaj/sig-1.png', declarationTextHash: 'hash-1', declarationOtp: '654321' }]);
    expect(JSON.stringify(h.approves[0])).not.toMatch(/Pdf/i);
  });

  it('ADP4: template not configured → the blocking message, Approve disabled', async () => {
    install({ decl: { ...DECL, configured: false, text: null, textHash: null, message: 'Declaration text not set — ask Gifsy to configure it' } });
    await ready();
    expect(screen.getByTestId('approver-decl-not-configured')).toHaveTextContent('Declaration text isn’t set up yet — ask Gifsy.');
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled();
    expect(screen.queryByTestId('approver-decl-send-otp')).not.toBeInTheDocument();
  });

  it('ADP5: 409 text changed → re-reads the text and asks to sign again', async () => {
    const h = install({
      decl: [DECL, { ...DECL, text: 'Updated wording.', textHash: 'hash-2' }],
      approve: () => res(409, { success: false, error: 'The declaration text changed — reload it, then sign and verify again.' }),
    });
    await ready();
    await signSendType();
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-text-changed')).toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-text')).toHaveTextContent('Updated wording.');
    expect(screen.getByTestId('approver-decl-action-error')).toHaveTextContent(/text changed/i);
    expect(screen.getByTestId('approver-decl-approve')).toBeDisabled(); // signature cleared + OTP cleared
    expect(h.calls.filter((c) => c.url === '/api/kyc/K1/approver-declaration')).toHaveLength(2);
  });

  it('ADP6: wrong OTP → server message, OTP cleared; the retry reuses the uploaded signature', async () => {
    const h = install({
      approve: (n) => (n === 1
        ? res(400, { success: false, error: 'Invalid OTP. 2 attempt(s) remaining.' })
        : res(200, { success: true, data: {} })),
    });
    const onApproved = await ready();
    await signSendType('111111');
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    expect(await screen.findByTestId('approver-decl-action-error')).toHaveTextContent('Invalid OTP. 2 attempt(s) remaining.');
    expect(screen.getByTestId('approver-decl-otp-input')).toHaveValue('');
    fireEvent.change(screen.getByTestId('approver-decl-otp-input'), { target: { value: '222222' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approver-decl-approve')); });
    await waitFor(() => expect(onApproved).toHaveBeenCalled());
    expect(h.uploads).toEqual(['SIGNATURE']);
    expect(h.approves.map((a) => a.declarationOtp)).toEqual(['111111', '222222']);
  });

  it('ADP7: a double tap while in flight sends ONE first-approve', async () => {
    let release: (v: unknown) => void = () => {};
    const h = install({ approve: () => new Promise((r) => { release = r; }) });
    await ready();
    await signSendType();
    const btn = screen.getByTestId('approver-decl-approve');
    await act(async () => { fireEvent.click(btn); fireEvent.click(btn); });
    await waitFor(() => expect(h.approves).toHaveLength(1));
    await act(async () => { release({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }); });
    expect(h.approves).toHaveLength(1);
  });

  it('ADP8: OTP send refused (429) → the server message', async () => {
    install({ otp: () => res(429, { success: false, error: 'Too many OTPs sent to this number. Please try again later.' }) });
    await ready();
    fireEvent.click(screen.getByTestId('approver-decl-send-otp'));
    expect(await screen.findByTestId('approver-decl-otp-error')).toHaveTextContent('Too many OTPs sent to this number.');
    expect(screen.queryByTestId('approver-decl-otp-input')).not.toBeInTheDocument();
  });

  it('ADP9: no phone on the profile → the message, no Send OTP', async () => {
    install({ decl: { ...DECL, approver: { ...(DECL.approver as Json), hasPhone: false, phoneMasked: null } } });
    await ready();
    expect(screen.getByTestId('approver-decl-no-phone')).toHaveTextContent('Your profile has no mobile number');
    expect(screen.queryByTestId('approver-decl-send-otp')).not.toBeInTheDocument();
  });
});
