/// <reference types="vitest/globals" />
/**
 * Login on a browser that can't keep the signed-in user (site data blocked / storage full).
 *  - probe BEFORE sending the OTP → no OTP sent, message shown (and focused);
 *  - the message survives edits to the phone number; a resend clears it;
 *  - saving the user fails after a good OTP → the new session is signed out again (logoutAction — nothing left signed in
 *    on a shared phone), digits cleared, message shown; no "Send a new code" (the normal resend countdown stays);
 *  - housekeeping failures (assumed-context / cache clear) are ignored;
 *  - the live-session (mount) path shows the same message.
 * Run: npx vitest run src/app/auth/login/__tests__/storage-blocked.test.tsx
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const apiGet = vi.fn();
const sendOTP = vi.fn();
const verifyOTP = vi.fn();
const toastError = vi.fn();
const logoutAction = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) }, authHeader: () => ({}) }));
// Stable router (as Next gives) — see the toast note below.
const routerObj = { push: vi.fn(), replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => routerObj }));
// A STABLE toast object (as the real provider gives) — a new object per render would re-create the page's verify
// callback and re-fire its auto-submit effect.
const toastObj = { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), info: vi.fn() };
vi.mock('@/components/ui/toast', () => ({ useToast: () => toastObj }));
vi.mock('../actions', () => ({ sendOTP: (...a: unknown[]) => sendOTP(...a), verifyOTP: (...a: unknown[]) => verifyOTP(...a) }));
vi.mock('@/lib/stale-deploy', () => ({ isStaleDeploymentError: () => false, recoverFromStaleDeployment: vi.fn() }));
vi.mock('@/lib/active-partner-actions', () => ({ setActivePartner: vi.fn() }));
vi.mock('@/lib/auth-actions', () => ({
  assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: () => logoutAction(),
}));

import LoginPage from '../page';
import { STORAGE_MESSAGES } from '@/lib/storage-probe';

const BLOCKED = STORAGE_MESSAGES.blocked;
const FULL = STORAGE_MESSAGES.full;
const blocked = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
const quota = () => { throw new DOMException('quota', 'QuotaExceededError'); };
let originalLocation: Location;

beforeEach(() => {
  apiGet.mockReset(); sendOTP.mockReset(); verifyOTP.mockReset(); toastError.mockReset(); logoutAction.mockReset();
  logoutAction.mockResolvedValue({ success: true });
  originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true, writable: true,
    value: { href: 'http://localhost/auth/login', search: '', pathname: '/auth/login' },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  vi.restoreAllMocks();
  localStorage.clear();
});

async function toPhoneStep() {
  apiGet.mockResolvedValue({ success: false, error: 'no session' });
  render(<LoginPage />);
  const mobile = await screen.findByPlaceholderText('9876543210');
  fireEvent.change(mobile, { target: { value: '9876543210' } });
  return mobile;
}
async function toOtpStep() {
  sendOTP.mockResolvedValue({ success: true });
  await toPhoneStep();
  fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
  await waitFor(() => expect(sendOTP).toHaveBeenCalled());
  return (await screen.findAllByRole('textbox')).slice(-6);
}

describe('login — storage that cannot keep the signed-in user (R5 #6 / #7)', () => {
  it('blocked BEFORE sending: shared "blocked" copy, focused, NO OTP sent; editing the phone keeps it', async () => {
    const mobile = await toPhoneStep();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
    const msg = await screen.findByTestId('login-storage-error');
    expect(msg).toHaveTextContent(BLOCKED);
    await waitFor(() => expect(document.activeElement).toBe(msg));
    expect(sendOTP).not.toHaveBeenCalled();
    fireEvent.change(mobile, { target: { value: '987654321' } });
    fireEvent.change(mobile, { target: { value: '9876543210' } });
    expect(screen.getByTestId('login-storage-error')).toHaveTextContent(BLOCKED);
  });

  it('storage FULL is told apart from blocked', async () => {
    await toPhoneStep();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
    expect(await screen.findByTestId('login-storage-error')).toHaveTextContent(FULL);
    expect(sendOTP).not.toHaveBeenCalled();
  });

  it('saving the user fails after a good OTP → logoutAction() (no live session left), digits cleared, message; no "Send a new code"', async () => {
    verifyOTP.mockResolvedValue({ success: true, role: 'CLIENT_ADMIN', user: { id: 'u', name: 'U', role: 'CLIENT_ADMIN', phone: '9' } });
    const boxes = await toOtpStep();
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'user') throw new DOMException('The operation is insecure.', 'SecurityError');
      realSet.call(this, k, v);
    });
    boxes.forEach((b, i) => fireEvent.change(b, { target: { value: String(i + 1) } }));
    expect(await screen.findByTestId('login-storage-error')).toHaveTextContent(BLOCKED);
    expect(logoutAction).toHaveBeenCalledTimes(1);
    expect(toastError).not.toHaveBeenCalled(); // R6 #5: shown once on the page — no toast as well
    (await screen.findAllByRole('textbox')).slice(-6).forEach((b) => expect(b).toHaveValue(''));
    expect(screen.queryByRole('button', { name: 'Send a new code' })).not.toBeInTheDocument();
    expect(screen.getByText(/Resend OTP in/)).toBeInTheDocument(); // the normal countdown stays
    expect(window.location.href).toBe('http://localhost/auth/login');
  });

  it('a resend clears the storage message', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    verifyOTP.mockResolvedValue({ success: true, role: 'CLIENT_ADMIN', user: { id: 'u', name: 'U', role: 'CLIENT_ADMIN', phone: '9' } });
    const boxes = await toOtpStep();
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    boxes.forEach((b, i) => fireEvent.change(b, { target: { value: String(i + 1) } }));
    expect(await screen.findByTestId('login-storage-error')).toBeInTheDocument();
    setSpy.mockRestore();
    for (let i = 0; i < 62; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    fireEvent.click(await screen.findByRole('button', { name: 'Resend OTP' }));
    await waitFor(() => expect(screen.queryByTestId('login-storage-error')).not.toBeInTheDocument());
    vi.useRealTimers();
  });

  it('a failure in the housekeeping (assumed-context clear) is ignored — sign-in completes', async () => {
    verifyOTP.mockResolvedValue({ success: true, role: 'CLIENT_ADMIN', user: { id: 'u', name: 'U', role: 'CLIENT_ADMIN', phone: '9' } });
    const boxes = await toOtpStep();
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked); // clearAssumedContext throws; setItem works
    boxes.forEach((b, i) => fireEvent.change(b, { target: { value: String(i + 1) } }));
    await waitFor(() => expect(window.location.href).toBe('/admin/dashboard'));
    expect(toastError).not.toHaveBeenCalled();
    expect(logoutAction).not.toHaveBeenCalled();
  });

  it('the live-session (mount) path: saving the user fails → the storage message on the form (no redirect)', async () => {
    apiGet.mockResolvedValue({ success: true, data: { role: 'CLIENT_ADMIN', user: { id: 'u', name: 'U', phone: '9' } } });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    render(<LoginPage />);
    expect(await screen.findByTestId('login-storage-error')).toHaveTextContent(BLOCKED);
    expect(window.location.href).toBe('http://localhost/auth/login');
  });
});

describe('login — final round (R6 #5 / #6)', () => {
  it('#5 the storage message is announced by focus only — no role="alert", no toast', async () => {
    await toPhoneStep();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
    const msg = await screen.findByTestId('login-storage-error');
    expect(msg).not.toHaveAttribute('role', 'alert');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(msg));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('#6 pressing Send OTP again with the same problem re-focuses the same message', async () => {
    await toPhoneStep();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
    const msg = await screen.findByTestId('login-storage-error');
    await waitFor(() => expect(document.activeElement).toBe(msg));
    screen.getByRole('button', { name: /Send OTP/i }).focus();
    fireEvent.click(screen.getByRole('button', { name: /Send OTP/i }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('login-storage-error')));
  });

  it('#6 Resend probes storage first: blocked → the message, NO OTP re-sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await toOtpStep();
    for (let i = 0; i < 62; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    sendOTP.mockClear();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    fireEvent.click(await screen.findByRole('button', { name: 'Resend OTP' }));
    expect(await screen.findByTestId('login-storage-error')).toHaveTextContent(BLOCKED);
    expect(sendOTP).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('login — R7 #4: Resend never leaves "sending" stuck', () => {
  it('sendOTP throws on Resend → the connection error, and the Resend button is usable again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await toOtpStep();
    for (let i = 0; i < 62; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    sendOTP.mockRejectedValueOnce(new Error('network'));
    fireEvent.click(await screen.findByRole('button', { name: 'Resend OTP' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not send the OTP. Please check your connection and try again.'));
    expect(screen.getByRole('button', { name: 'Resend OTP' })).not.toBeDisabled();
    vi.useRealTimers();
  });
});
