/**
 * Programme T&C on the sales KYC consent (owner request 2026-12-14; audit round 1).
 *   PT-1  NO document (Deoleo before upload, Bajaj) → the consent row is EXACTLY as before (same nested button, same
 *         classes), no "Read the Terms" control, and the consent request carries no programTermsId.
 *   PT-2  document → label text unchanged with NO interactive element inside role="checkbox"; a separate
 *         "Read the Terms & Conditions (PDF)" button below it opens a blank tab synchronously, mints a signed URL via
 *         POST /api/program-terms/view-url and points the tab at it; the checkbox is never toggled.
 *   PT-3  no tab handle → a tappable "Open the PDF" fallback link with the signed URL.
 *   PT-4  mint fails → the blank tab is closed and a clear message is shown (never raw JSON).
 *   PT-10 the fallback link is cleared when the offered document changes (staging bug 2026-12-15).
 *   PT-11/12 the "agree again" notice appears only if the rep HAD agreed (ticked, or a notice already showing).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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

import NewKYCPage from '../page';

const LOAD = { timeout: 15_000 };
const TERMS_TEXT = 'Terms and Conditions of the Programme';

const existingKyc = {
  partnerName: 'Verma Traders', mobile: '7766554433',
  gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
  address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
  bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
  upiId: '', upiCaptureMethod: null, paymentMode: 'bank',
};
const SUBMISSION = { success: true, data: { submission: {
  id: 'K1', status: 'RE_KYC_REQUIRED',
  documents: ['GST_CERTIFICATE', 'SELFIE', 'SHOP_ESTABLISHMENT', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'].map((t) => ({
    documentType: t, fileKey: `k/${t}.jpg`, fileUrl: `https://s/${t}.jpg`,
    viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
  })),
  boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: '2026-06-01T00:00:00.000Z',
  paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: '2026-06-01T00:00:00.000Z',
} } };

const consentBodies: Array<Record<string, unknown>> = [];
/** When set, overrides the /api/program-terms reply (later re-reads). */
let termsReply: (() => Promise<unknown>) | null = null;
let consentReply: () => Promise<unknown> = () => ok({ success: true, data: { verified: true } });
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

function install(terms: unknown, mint: () => Promise<unknown> = () => ok({ success: true, data: { url: '/api/help/media?token=SIGNED', id: 'ptd-1', versionLabel: 'V2' } })) {
  const fetchMock = vi.fn((url: string, opts?: RequestInit) => {
    const u = String(url);
    if (u === '/api/program-terms') return termsReply ? termsReply() : ok({ success: true, data: { terms } });
    if (u === '/api/program-terms/view-url' && opts?.method === 'POST') return mint();
    if (u === '/api/kyc' && opts?.method === 'POST') return ok({ success: true, data: { submissionId: 'S1' } });
    if (u === '/api/kyc/consent') {
      consentBodies.push(JSON.parse(String(opts?.body)));
      return consentReply();
    }
    if (u.includes('/api/sales/outlets'))
      return ok({ success: true, data: { outlets: [{
        id: 'OUT1', outletCode: 'OUT-1', name: 'Verma Traders', mobile: '7766554433',
        type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', existingKyc, reKycFlags: { remarks: 'Please re-check.' },
      }] } });
    if (u.includes('/api/kyc/K1')) return ok(SUBMISSION);
    return ok({ success: true, data: {} });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function walkToConsent() {
  render(<NewKYCPage />);
  await screen.findAllByDisplayValue('7766554433', {}, LOAD);
  await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  await screen.findByPlaceholderText('City', {}, LOAD);
  await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  await screen.findByText('Bank Details', {}, LOAD);
  return screen.getByRole('checkbox', { name: /I agree to the/i });
}

const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), drawImage: vi.fn(),
    // one opaque pixel = an inked pad (blank-signature guard)
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 })),
  })) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,SIG') as any;
  consentBodies.length = 0;
  termsReply = null;
  consentReply = () => ok({ success: true, data: { verified: true } });
  // jsdom has no navigation: swallow anchor default actions so a link click stays a pure event test.
  document.addEventListener('click', preventNav);
});
afterEach(() => {
  vi.unstubAllGlobals();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toDataURL = origToDataURL;
  document.removeEventListener('click', preventNav);
});
function preventNav(e: Event) {
  if ((e.target as HTMLElement | null)?.closest?.('a')) e.preventDefault();
}

const DOC = { id: 'ptd-1', versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z' };

function fakeWindow() {
  return { closed: false, opener: {} as unknown, close: vi.fn(), document: { title: '', body: { textContent: '' } }, location: { replace: vi.fn() } };
}

describe('KYC consent — programme T&C', { timeout: 60_000 }, () => {
  it('PT-1: no document → the consent row is exactly as before; no read control', async () => {
    const fetchMock = install(null);
    const box = await walkToConsent();
    const label = box.querySelector('#consent-terms-label') as HTMLElement;
    expect(label.textContent).toBe(`I agree to the ${TERMS_TEXT}`);
    const btn = label.querySelector('button') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('type')).toBe('button');
    expect(btn.className).toBe('text-[var(--brand-primary)] font-semibold hover:underline');
    expect(btn.textContent?.trim()).toBe(TERMS_TEXT);
    fireEvent.click(btn);
    expect(box).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('consent-terms-open')).toBeNull();
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms/view-url')).toBe(false);
  });

  it('PT-2: document → unchanged label text, nothing interactive inside the checkbox, separate Read button opens the signed URL', async () => {
    const fetchMock = install(DOC);
    const box = await walkToConsent();
    const open = await screen.findByTestId('consent-terms-open', {}, LOAD);
    const label = box.querySelector('#consent-terms-label') as HTMLElement;
    expect(label.textContent).toBe(`I agree to the ${TERMS_TEXT}`);
    expect(box.querySelectorAll('a, button, input, [tabindex]:not([role="checkbox"])')).toHaveLength(0);
    expect(box.contains(open)).toBe(false);
    expect(open).toHaveTextContent('Read the Terms & Conditions V2 (PDF)');

    const w = fakeWindow();
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    fireEvent.click(open);
    expect(openSpy).toHaveBeenCalledWith('', '_blank'); // synchronously inside the tap
    await waitFor(() => expect(w.location.replace).toHaveBeenCalledWith('/api/help/media?token=SIGNED'));
    expect(w.opener).toBeNull();
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms/view-url' && c[1]?.method === 'POST')).toBe(true);
    expect(box).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('consent-terms-error')).toBeNull();
    openSpy.mockRestore();
  });

  it('PT-3: no tab handle → tappable "Open the PDF" fallback with the signed URL', async () => {
    install(DOC);
    await walkToConsent();
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(await screen.findByTestId('consent-terms-open', {}, LOAD));
    const fb = await screen.findByTestId('consent-terms-fallback');
    expect(fb.getAttribute('href')).toBe('/api/help/media?token=SIGNED');
    expect(fb.getAttribute('target')).toBe('_blank');
    openSpy.mockRestore();
  });

  it.each([
    ['network error', () => Promise.reject(new Error('offline'))],
    ['500', () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ success: false, error: 'boom' }) })],
    ['a non-signed / foreign URL', () => ok({ success: true, data: { url: 'https://evil.example/x.pdf', id: 'ptd-1' } })],
  ])('PT-4: mint fails (%s) → blank tab closed + clear message, never raw JSON', async (_n, mint) => {
    install(DOC, mint as () => Promise<unknown>);
    await walkToConsent();
    const w = fakeWindow();
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    fireEvent.click(await screen.findByTestId('consent-terms-open', {}, LOAD));
    expect(await screen.findByTestId('consent-terms-error')).toHaveTextContent(/Could not open the Terms & Conditions/);
    expect(w.close).toHaveBeenCalled();
    expect(w.location.replace).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  async function signSubmitAndVerify(box: HTMLElement) {
    const canvas = document.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
    fireEvent.mouseUp(canvas);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('checkbox', { name: /programme communications/i }));
    const submit = await screen.findByRole('button', { name: /send otp to outlet owner/i });
    await waitFor(() => expect(submit).not.toBeDisabled(), LOAD);
    fireEvent.click(submit);
    const otp = await screen.findByPlaceholderText('· · · · · ·', {}, LOAD);
    fireEvent.change(otp, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  }

  it('PT-5: the consent request carries the SHOWN document id; none shown → the field is omitted (request unchanged)', async () => {
    install(DOC);
    const box = await walkToConsent();
    await screen.findByTestId('consent-terms-open', {}, LOAD);
    await signSubmitAndVerify(box);
    await waitFor(() => expect(consentBodies).toHaveLength(1), LOAD);
    expect(consentBodies[0]).toEqual({ submissionId: 'S1', mobile: '7766554433', otp: '123456', programTermsId: 'ptd-1' });
  });

  it('PT-5b: no document → consent body has no programTermsId key', async () => {
    install(null);
    const box = await walkToConsent();
    await signSubmitAndVerify(box);
    await waitFor(() => expect(consentBodies).toHaveLength(1), LOAD);
    expect(consentBodies[0]).toEqual({ submissionId: 'S1', mobile: '7766554433', otp: '123456' });
  });

  const DOC3 = { id: 'ptd-3', versionLabel: 'V3', uploadedAt: '2026-12-15T10:00:00.000Z' };
  const becomeVisible = () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it('PT-6: server 409 → box unticked, re-agree block on the OTP screen gates Verify; after re-agreeing the NEW id is sent', async () => {
    install(DOC);
    let calls = 0;
    consentReply = () => (++calls === 1
      ? Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ success: false, error: 'The programme terms were updated — please reopen the terms, then verify again.' }) })
      : ok({ success: true, data: { verified: true } }));
    const box = await walkToConsent();
    await screen.findByTestId('consent-terms-open', {}, LOAD);
    termsReply = () => ok({ success: true, data: { terms: DOC3 } }); // the re-read after the 409 finds V3
    await signSubmitAndVerify(box);
    expect(await screen.findByText(/please reopen the terms, then verify again/i, {}, LOAD)).toBeInTheDocument();
    const block = await screen.findByTestId('otp-terms-reagree', {}, LOAD);
    await waitFor(() => expect(block).toHaveTextContent('The programme terms were updated to V3 — please open and agree again.'));
    expect(block).toHaveTextContent('Read the Terms & Conditions V3 (PDF)');
    const verify = screen.getByRole('button', { name: 'Verify' });
    expect(verify).toBeDisabled(); // the same OTP cannot pass without agreeing again
    fireEvent.click(screen.getByTestId('otp-terms-agree'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify' })).not.toBeDisabled());
    expect(screen.queryByTestId('otp-terms-reagree')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(consentBodies).toHaveLength(2), LOAD);
    expect(consentBodies[1].programTermsId).toBe('ptd-3');
  });

  it('PT-7: a re-read (tab visible again) that finds a NEW document unticks the box and says so, with the label', async () => {
    install(DOC);
    const box = await walkToConsent();
    await screen.findByTestId('consent-terms-open', {}, LOAD);
    fireEvent.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
    termsReply = () => ok({ success: true, data: { terms: DOC3 } });
    becomeVisible();
    await waitFor(() => expect(box).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByTestId('consent-terms-notice')).toHaveTextContent('The programme terms were updated to V3 — please open and agree again.');
    expect(screen.getByTestId('consent-terms-open')).toHaveTextContent('Read the Terms & Conditions V3 (PDF)');
    fireEvent.click(box); // re-agreeing clears the notice
    expect(box).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByTestId('consent-terms-notice')).toBeNull();
  });

  it('PT-8: a FAILED re-read keeps the link and the tick (no false "updated" loop on weak signal)', async () => {
    install(DOC);
    const box = await walkToConsent();
    await screen.findByTestId('consent-terms-open', {}, LOAD);
    fireEvent.click(box);
    termsReply = () => Promise.reject(new Error('offline'));
    becomeVisible();
    termsReply = () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ success: false, error: 'down' }) });
    becomeVisible();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('consent-terms-open')).toHaveTextContent('Read the Terms & Conditions V2 (PDF)');
    expect(box).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByTestId('consent-terms-notice')).toBeNull();
  });

  it.each([
    ['a document → unticked + notice', DOC, true],
    ['no document → tick kept, no notice (doc-less tenants unchanged)', null, false],
  ])('PT-9: the FIRST terms read settles after the rep ticked: %s', async (_n, terms, expectUntick) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    install(terms);
    termsReply = () => gate.then(() => ok({ success: true, data: { terms } }));
    const box = await walkToConsent();
    fireEvent.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
    release();
    if (expectUntick) {
      await waitFor(() => expect(box).toHaveAttribute('aria-checked', 'false'));
      expect(screen.getByTestId('consent-terms-notice')).toHaveTextContent('The programme terms V2 are now available — please open and agree again.');
      expect(await screen.findByTestId('consent-terms-open')).toHaveTextContent('Read the Terms & Conditions V2 (PDF)');
    } else {
      await new Promise((r) => setTimeout(r, 50));
      expect(box).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('consent-terms-notice')).toBeNull();
      expect(screen.queryByTestId('consent-terms-open')).toBeNull();
    }
  });

  it('PT-10: fallback link for V2 is cleared when the offered document becomes V3 (never opens the old version)', async () => {
    install(DOC);
    const box = await walkToConsent();
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(await screen.findByTestId('consent-terms-open', {}, LOAD));
    expect((await screen.findByTestId('consent-terms-fallback')).getAttribute('href')).toBe('/api/help/media?token=SIGNED');
    fireEvent.click(box);
    termsReply = () => ok({ success: true, data: { terms: DOC3 } });
    becomeVisible();
    await waitFor(() => expect(screen.getByTestId('consent-terms-notice')).toHaveTextContent('The programme terms were updated to V3 — please open and agree again.'));
    expect(screen.queryByTestId('consent-terms-fallback')).toBeNull();
    expect(screen.getByTestId('consent-terms-open')).toHaveTextContent('Read the Terms & Conditions V3 (PDF)');
    openSpy.mockRestore();
  });

  it('PT-11: page open before ANY document, box NOT ticked → the first document appears with no notice, just the link', async () => {
    install(null);
    const box = await walkToConsent();
    await new Promise((r) => setTimeout(r, 50)); // first read (no document) settled
    expect(screen.queryByTestId('consent-terms-open')).toBeNull();
    termsReply = () => ok({ success: true, data: { terms: DOC } });
    becomeVisible();
    expect(await screen.findByTestId('consent-terms-open', {}, LOAD)).toHaveTextContent('Read the Terms & Conditions V2 (PDF)');
    expect(screen.queryByTestId('consent-terms-notice')).toBeNull();
    expect(box).toHaveAttribute('aria-checked', 'false');
  });

  it('PT-11b: page open before any document, box TICKED → first document unticks with the "now available" notice', async () => {
    install(null);
    const box = await walkToConsent();
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
    termsReply = () => ok({ success: true, data: { terms: DOC } });
    becomeVisible();
    await waitFor(() => expect(box).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByTestId('consent-terms-notice')).toHaveTextContent('The programme terms V2 are now available — please open and agree again.');
  });

  it('PT-12: document changes V2 → V3 while the box was never ticked → no "agree again" notice, link shows V3', async () => {
    install(DOC);
    const box = await walkToConsent();
    await screen.findByTestId('consent-terms-open', {}, LOAD);
    termsReply = () => ok({ success: true, data: { terms: DOC3 } });
    becomeVisible();
    await waitFor(() => expect(screen.getByTestId('consent-terms-open')).toHaveTextContent('Read the Terms & Conditions V3 (PDF)'));
    expect(screen.queryByTestId('consent-terms-notice')).toBeNull();
    expect(box).toHaveAttribute('aria-checked', 'false');
  });
});
