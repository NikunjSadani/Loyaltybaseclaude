'use client';

/**
 * Sub-Stockist KYC — the ASM-level "read, sign, verify OTP, approve" panel on the sales KYC detail
 * (platform/docs/plans/SUBSTOCKIST-KYC.md §5.2–§5.4, §7). Shown only to the LIVE approver on the step whose detail says
 * `approverDeclaration.requiredAtThisStep`. The SERVER renders the text, sends the OTP to the approver's OWN phone,
 * re-checks the text hash, verifies the OTP and builds the signed PDF — this panel builds NO PDF: it uploads only the
 * signature image, then calls first-approve with { approverSignatureFileKey, declarationTextHash, declarationOtp }.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SignaturePad, SignatureClearButton, type SignaturePadHandle } from '@/components/signature-pad';
import { DECLARATION_NOT_SET_UI_MESSAGE } from '@/lib/substockist-kyc';

/** GET /v1/kyc/:id/approver-declaration (contract §5.2). */
export interface ApproverDeclarationResponse {
  kycPolicy: string;
  requiredAtThisStep: boolean;
  configured?: boolean;
  message?: string | null;
  text?: string | null;
  textHash?: string | null;
  approver?: { name?: string | null; levelName?: string | null; employeeCode?: string | null; phoneMasked?: string | null; hasPhone?: boolean };
}

const RESEND_COOLDOWN_S = 30;
const DECL_CHANGED_FRAGMENT = 'declaration text changed';
const NOT_CONFIGURED_FRAGMENT = 'Declaration text not set';

/** "******3210" → "••••3210" (display only). */
export function displayMaskedPhone(masked: string | null | undefined): string | null {
  const d = String(masked ?? '').replace(/\D/g, '');
  return d.length >= 4 ? `••••${d.slice(-4)}` : null;
}

function errorText(body: unknown, fallback: string): string {
  const b = body as { error?: unknown; message?: unknown } | null;
  if (typeof b?.error === 'string' && b.error.trim()) return b.error;
  if (typeof b?.message === 'string' && b.message.trim()) return b.message;
  if (Array.isArray(b?.message) && b.message.length) return b.message.map(String).join(', ');
  return fallback;
}

/** Accept `{ success, data }` or the bare object. */
function unwrap<T>(body: unknown): T | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { data?: unknown };
  return (b.data && typeof b.data === 'object' ? b.data : body) as T;
}

interface Props {
  kycId: string;
  /** Approved → the parent re-reads the KYC (authoritative status + history). */
  onApproved: () => void | Promise<void>;
  /** Opens the parent's existing reject modal (reject is unchanged by the declaration). */
  onReject: () => void;
  /** The server says no declaration is needed at this step after all → the parent shows its normal Approve card. */
  onNotRequired?: () => void;
  /** The parent is busy with a reject → the panel's actions are held too. */
  parentBusy?: boolean;
}

export function ApproverDeclarationPanel({ kycId, onApproved, onReject, onNotRequired, parentBusy = false }: Props) {
  const [decl, setDecl] = useState<ApproverDeclarationResponse | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [textChangedNotice, setTextChangedNotice] = useState(false);

  const sigRef = useRef<SignaturePadHandle>(null);
  const [hasSigned, setHasSigned] = useState(false);

  const [otpSentTo, setOtpSentTo] = useState<string | null>(null);
  const [otpSending, setOtpSending] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [otp, setOtp] = useState('');

  const [approving, setApproving] = useState(false);
  const approvingRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The uploaded signature for the CURRENT drawing (a retry after a wrong OTP reuses it — no second upload). */
  const uploadedSigRef = useRef<{ dataUrl: string; key: string } | null>(null);

  const load = useCallback(async (opts?: { afterChange?: boolean }) => {
    setLoadState('loading');
    setLoadError(null);
    try {
      const r = await fetch(`/api/kyc/${kycId}/approver-declaration`, { cache: 'no-store' });
      const body = await r.json().catch(() => null);
      if (!r.ok) {
        setLoadError(errorText(body, 'Couldn’t load the declaration. Please try again.'));
        setLoadState('failed');
        return;
      }
      const d = unwrap<ApproverDeclarationResponse>(body);
      if (!d) {
        setLoadError('Couldn’t load the declaration. Please try again.');
        setLoadState('failed');
        return;
      }
      setDecl(d);
      setLoadState('ok');
      if (opts?.afterChange) setTextChangedNotice(true);
      if (d.requiredAtThisStep === false) onNotRequired?.();
    } catch {
      setLoadError('Couldn’t load the declaration — check your connection and try again.');
      setLoadState('failed');
    }
  }, [kycId, onNotRequired]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown((c) => (c <= 1 ? 0 : c - 1)), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const configured = decl?.configured !== false && !!decl?.text && !!decl?.textHash;
  const hasPhone = decl?.approver?.hasPhone !== false;
  const busy = approving || parentBusy;

  const sendOtp = async () => {
    if (otpSending || cooldown > 0 || !configured || busy) return;
    setOtpSending(true);
    setOtpError(null);
    try {
      const r = await fetch(`/api/kyc/${kycId}/approver-declaration/otp`, { method: 'POST' });
      const body = await r.json().catch(() => null);
      if (!r.ok) {
        const msg = errorText(body, 'Couldn’t send the OTP. Please try again.');
        if (msg.includes(NOT_CONFIGURED_FRAGMENT)) setDecl((d) => (d ? { ...d, configured: false, text: null } : d));
        setOtpError(msg);
        return;
      }
      const d = unwrap<{ phoneMasked?: string | null }>(body);
      setOtpSentTo(displayMaskedPhone(d?.phoneMasked ?? decl?.approver?.phoneMasked) ?? 'your registered mobile');
      setOtp('');
      setCooldown(RESEND_COOLDOWN_S);
    } catch {
      setOtpError('Couldn’t send the OTP — check your connection and try again.');
    } finally {
      setOtpSending(false);
    }
  };

  const approveAndSign = async () => {
    if (approvingRef.current || parentBusy) return; // double-submit guard (a second tap while in flight)
    if (!decl?.textHash || !configured) return;
    const sig = sigRef.current?.getDataUrl();
    if (!sig) { setActionError('Please sign the declaration before approving.'); return; }
    if (!/^\d{6}$/.test(otp)) { setActionError('Enter the 6-digit OTP sent to your mobile.'); return; }
    approvingRef.current = true;
    setApproving(true);
    setActionError(null);
    try {
      // 1. Upload the signature image (PNG) — reused when the same drawing is retried.
      let sigKey: string;
      if (uploadedSigRef.current?.dataUrl === sig) {
        sigKey = uploadedSigRef.current.key;
      } else {
        const blob = await (await fetch(sig)).blob();
        const fd = new FormData();
        fd.append('file', blob, 'approver-signature.png');
        fd.append('documentType', 'SIGNATURE');
        const ur = await fetch('/api/kyc/documents', { method: 'POST', body: fd });
        const ub = await ur.json().catch(() => ({}));
        const key = (unwrap<{ fileKey?: string }>(ub))?.fileKey;
        if (!ur.ok || ub?.success === false || !key) throw new Error(errorText(ub, 'Couldn’t upload your signature. Please try again.'));
        sigKey = key;
        uploadedSigRef.current = { dataUrl: sig, key };
      }
      // 2. First-approve with the signature key + the text hash we showed + the OTP. No PDF (server-built).
      const res = await fetch(`/api/kyc/${kycId}/first-approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approverSignatureFileKey: sigKey, declarationTextHash: decl.textHash, declarationOtp: otp }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        const msg = errorText(json, 'Approval failed. Please try again.');
        if (res.status === 409 && msg.toLowerCase().includes(DECL_CHANGED_FRAGMENT)) {
          // The text changed (template edit / data change / date rollover): re-read it and ask for a fresh signature.
          sigRef.current?.clear();
          setHasSigned(false);
          uploadedSigRef.current = null;
          setOtp('');
          setActionError('The declaration text changed. Read the updated text below, then sign and verify again.');
          await load({ afterChange: true });
          return;
        }
        if (msg.includes(NOT_CONFIGURED_FRAGMENT)) setDecl((d) => (d ? { ...d, configured: false, text: null } : d));
        if (/OTP/i.test(msg)) setOtp('');
        setActionError(msg);
        return;
      }
      await onApproved();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Approval failed. Please try again.');
    } finally {
      approvingRef.current = false;
      setApproving(false);
    }
  };

  if (loadState === 'loading' && !decl) {
    return (
      <div data-testid="approver-decl-loading" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex items-center gap-2 text-sm text-amber-800">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading the declaration…
      </div>
    );
  }
  if (loadState === 'failed' && !decl) {
    return (
      <div role="alert" data-testid="approver-decl-load-failed" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 space-y-2">
        <p className="text-sm text-red-700">{loadError}</p>
        <Button variant="outline" size="sm" onClick={() => void load()}><RefreshCw className="h-3.5 w-3.5" /> Retry</Button>
      </div>
    );
  }
  if (decl && decl.requiredAtThisStep === false) return null;

  const approveDisabled = !configured || !hasSigned || !otpSentTo || otp.length !== 6 || busy;

  return (
    <div data-testid="approver-declaration-panel" className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3">
      <p className="text-xs text-amber-700 font-medium">
        Sub-Stockist KYC — read the declaration, sign it, and verify the OTP sent to your mobile to approve. It then goes to Gifsy.
      </p>

      {!configured ? (
        <div role="alert" data-testid="approver-decl-not-configured" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
          <p className="text-sm font-semibold text-red-800">{DECLARATION_NOT_SET_UI_MESSAGE}</p>
        </div>
      ) : (
        <>
          {textChangedNotice && (
            <p data-testid="approver-decl-text-changed" className="text-xs font-semibold text-amber-800">
              The declaration text was updated — please read it again.
            </p>
          )}
          <div className="rounded-xl bg-white border border-gray-200 p-3 max-h-72 overflow-y-auto">
            <p data-testid="approver-decl-text" className="text-sm text-gray-800 whitespace-pre-wrap leading-relaxed">{decl?.text}</p>
          </div>
          {decl?.approver?.name && (
            <p className="text-[11px] text-gray-500">
              Signing as <span className="font-semibold text-gray-700">{decl.approver.name}</span>
              {decl.approver.levelName ? ` (${decl.approver.levelName}${decl.approver.employeeCode ? `, ${decl.approver.employeeCode}` : ''})` : ''}
            </p>
          )}

          {/* Signature */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-gray-700">Your signature</p>
              {hasSigned && !busy && <SignatureClearButton onClear={() => sigRef.current?.clear()} />}
            </div>
            <SignaturePad ref={sigRef} onInkedChange={(v) => { setHasSigned(v); if (!v) uploadedSigRef.current = null; }}
              ariaLabel="Approver signature pad" placeholder="Sign here" />
          </div>

          {/* OTP */}
          <div className="space-y-2">
            {!hasPhone ? (
              <p role="alert" data-testid="approver-decl-no-phone" className="text-xs text-red-700">
                Your profile has no mobile number — ask your admin to add it.
              </p>
            ) : (
              <div className="flex items-center gap-2 flex-wrap">
                <Button variant="outline" size="sm" data-testid="approver-decl-send-otp" onClick={sendOtp}
                  disabled={otpSending || cooldown > 0 || busy}>
                  {otpSending ? 'Sending…' : otpSentTo ? (cooldown > 0 ? `Resend OTP in ${cooldown}s` : 'Resend OTP') : 'Send OTP'}
                </Button>
                {otpSentTo && (
                  <span data-testid="approver-decl-otp-sent" className="text-xs text-gray-600">OTP sent to {otpSentTo}</span>
                )}
              </div>
            )}
            {otpError && <p role="alert" data-testid="approver-decl-otp-error" className="text-xs text-red-700">{otpError}</p>}
            {otpSentTo && (
              <input
                data-testid="approver-decl-otp-input"
                aria-label="OTP"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={otp}
                disabled={busy}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6-digit OTP"
                className="w-40 border border-gray-200 rounded-xl px-3 py-2 text-sm tracking-widest bg-white focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
              />
            )}
          </div>
        </>
      )}

      {actionError && (
        <p role="alert" data-testid="approver-decl-action-error" className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {actionError}
        </p>
      )}

      <div className="flex gap-3">
        <Button variant="outline" className="flex-1 border-red-300 text-red-600 hover:bg-red-50" onClick={onReject} disabled={busy}>
          <XCircle className="h-4 w-4" /> Reject
        </Button>
        <Button variant="primary" className="flex-1" data-testid="approver-decl-approve" onClick={approveAndSign}
          loading={approving} disabled={approveDisabled}>
          <CheckCircle className="h-4 w-4" /> Approve &amp; Sign
        </Button>
      </div>
    </div>
  );
}
