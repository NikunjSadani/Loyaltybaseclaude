'use client';

/**
 * Bajaj Sub-D — the ASM-step "read, confirm, sign, verify OTP, approve" panel on the sales KYC detail
 * (revived from the 2026-12-23 build, updated to the owner's 2027-01-02 document; platform/docs/plans/SUBSTOCKIST-KYC.md
 * §5). Shown only to the LIVE approver on the step whose detail says `approverDeclaration.requiredAtThisStep`.
 *
 * The SERVER renders the document (with the approver's city from their GPS fix — or the Place they type when no
 * location is available), sends the OTP to the approver's OWN phone, re-checks the text hash, verifies the OTP and
 * builds the signed PDF. This panel builds NO PDF: it uploads only the signature image, then calls first-approve with
 * { approverSignatureFileKey, declarationTextHash, declarationOtp, declarationLat/Lng | declarationPlace }.
 * Missing data (e.g. no distributor code / employee code) is shown loudly and blocks signing.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle, Loader2, MapPin, RefreshCw, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SignaturePad, SignatureClearButton, type SignaturePadHandle } from '@/components/signature-pad';
import { AsmDeclarationView } from '@/components/kyc/asm-declaration-view';
import { acquirePreciseFix, GEO_ACQUIRE_PHOTO_MAX_MS } from '@/lib/geo-acquire';
import {
  displayMaskedPhone,
  parseDeclarationDocument,
  type ApproverDeclarationResponse,
} from '@/lib/asm-declaration';

const RESEND_COOLDOWN_S = 30;
const DECL_CHANGED_FRAGMENT = 'declaration text changed';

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
  /** A reviewer warning the parent shows on every approve card (e.g. "no payout method after approval"). */
  warning?: ReactNode;
}

type Fix = { lat: number; lng: number } | null;

export function ApproverDeclarationPanel({ kycId, onApproved, onReject, onNotRequired, parentBusy = false, warning = null }: Props) {
  const [decl, setDecl] = useState<ApproverDeclarationResponse | null>(null);
  const [loadState, setLoadState] = useState<'locating' | 'loading' | 'ok' | 'failed'>('locating');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [textChangedNotice, setTextChangedNotice] = useState(false);

  /** The GPS fix used for Place (null = unavailable / denied → typed place). */
  const fixRef = useRef<Fix>(null);
  const [placeDraft, setPlaceDraft] = useState('');
  /** The typed place the CURRENT document was rendered with (sent on approve). */
  const [placeApplied, setPlaceApplied] = useState<string | null>(null);

  const [confirmed, setConfirmed] = useState(false);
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

  const load = useCallback(
    async (opts?: { afterChange?: boolean; place?: string | null }) => {
      setLoadState('loading');
      setLoadError(null);
      const qs = new URLSearchParams();
      const fix = fixRef.current;
      if (fix) {
        qs.set('lat', String(fix.lat));
        qs.set('lng', String(fix.lng));
      }
      const place = opts?.place ?? null;
      if (place) qs.set('place', place);
      try {
        const q = qs.toString();
        const r = await fetch(`/api/kyc/${kycId}/approver-declaration${q ? `?${q}` : ''}`, { cache: 'no-store' });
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
        setPlaceApplied(d.placeSource === 'TYPED' ? place : null);
        setLoadState('ok');
        if (opts?.afterChange) setTextChangedNotice(true);
        if (d.requiredAtThisStep === false) onNotRequired?.();
      } catch {
        setLoadError('Couldn’t load the declaration — check your connection and try again.');
        setLoadState('failed');
      }
    },
    [kycId, onNotRequired],
  );

  // Locate once (Place = the approver's current city), then render the declaration.
  useEffect(() => {
    let live = true;
    void (async () => {
      let fix: Fix = null;
      try {
        const f = await acquirePreciseFix({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS, targetAccuracyM: 500 });
        fix = f ? { lat: f.lat, lng: f.lng } : null;
      } catch {
        fix = null;
      }
      if (!live) return;
      fixRef.current = fix;
      await load();
    })();
    return () => {
      live = false;
    };
  }, [load]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown((c) => (c <= 1 ? 0 : c - 1)), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const doc = parseDeclarationDocument(decl?.document);
  const missing = decl?.missing ?? [];
  const hasPhone = decl?.approver?.hasPhone !== false;
  const placeRequired = decl?.placeRequired === true;
  const busy = approving || parentBusy;
  const canSign = !!doc && !!decl?.textHash && missing.length === 0 && !placeRequired;

  const applyPlace = async () => {
    const p = placeDraft.replace(/\s+/g, ' ').trim();
    if (p.length < 2) {
      setActionError('Type your current city (at least 2 letters).');
      return;
    }
    setActionError(null);
    // The text (and its hash) changes with the place → a fresh read + a fresh confirmation.
    setConfirmed(false);
    await load({ place: p });
  };

  const sendOtp = async () => {
    if (otpSending || cooldown > 0 || busy || missing.length) return;
    setOtpSending(true);
    setOtpError(null);
    try {
      const r = await fetch(`/api/kyc/${kycId}/approver-declaration/otp`, { method: 'POST' });
      const body = await r.json().catch(() => null);
      if (!r.ok) {
        setOtpError(errorText(body, 'Couldn’t send the OTP. Please try again.'));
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
    if (approvingRef.current || parentBusy) return; // double-submit guard
    if (!decl?.textHash || !canSign) return;
    if (!confirmed) { setActionError('Tick the confirmation to sign the declaration.'); return; }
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
        const key = unwrap<{ fileKey?: string }>(ub)?.fileKey;
        if (!ur.ok || ub?.success === false || !key) throw new Error(errorText(ub, 'Couldn’t upload your signature. Please try again.'));
        sigKey = key;
        uploadedSigRef.current = { dataUrl: sig, key };
      }
      // 2. First-approve with what we showed: signature key + text hash + OTP + the place inputs. No PDF (server-built).
      const fix = fixRef.current;
      const res = await fetch(`/api/kyc/${kycId}/first-approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approverSignatureFileKey: sigKey,
          declarationTextHash: decl.textHash,
          declarationOtp: otp,
          ...(fix ? { declarationLat: fix.lat, declarationLng: fix.lng } : {}),
          ...(placeApplied ? { declarationPlace: placeApplied } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        const msg = errorText(json, 'Approval failed. Please try again.');
        if (res.status === 409 && msg.toLowerCase().includes(DECL_CHANGED_FRAGMENT)) {
          // Data / date changed since it was read: re-read it and ask for a fresh confirmation + signature.
          sigRef.current?.clear();
          setHasSigned(false);
          setConfirmed(false);
          uploadedSigRef.current = null;
          setOtp('');
          setActionError('The declaration changed. Read the updated text below, then confirm, sign and verify again.');
          await load({ afterChange: true, place: placeApplied });
          return;
        }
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

  if ((loadState === 'locating' || loadState === 'loading') && !decl) {
    return (
      <div data-testid="approver-decl-loading" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex items-center gap-2 text-sm text-amber-800">
        <Loader2 className="h-4 w-4 animate-spin" />
        {loadState === 'locating' ? 'Finding your current city for the declaration…' : 'Loading the declaration…'}
      </div>
    );
  }
  if (loadState === 'failed' && !decl) {
    return (
      <div role="alert" data-testid="approver-decl-load-failed" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 space-y-2">
        <p className="text-sm text-red-700">{loadError}</p>
        <Button variant="outline" size="sm" onClick={() => void load({ place: placeApplied })}><RefreshCw className="h-3.5 w-3.5" /> Retry</Button>
      </div>
    );
  }
  if (decl && decl.requiredAtThisStep === false) return null;

  const approveDisabled = !canSign || !confirmed || !hasSigned || !otpSentTo || otp.length !== 6 || busy;

  return (
    <div data-testid="approver-declaration-panel" className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3">
      <p className="text-xs text-amber-700 font-medium">
        Sub-D KYC — read the ASM declaration, confirm it, sign it and verify the OTP sent to your mobile to approve. It then goes to Gifsy.
      </p>

      {missing.length > 0 && (
        <div role="alert" data-testid="approver-decl-missing" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 space-y-1.5">
          <p className="text-sm font-semibold text-red-800 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
            The declaration cannot be signed yet — these details are missing:
          </p>
          <ul className="list-disc pl-9 text-xs text-red-800 space-y-0.5">
            {missing.map((m) => (
              <li key={m.field} data-testid={`approver-decl-missing-${m.field}`}>
                <span className="font-semibold">{m.label}</span> — who can fix it: {m.fixBy}
              </li>
            ))}
          </ul>
        </div>
      )}

      {placeRequired && (
        <div data-testid="approver-decl-place" className="rounded-xl border border-amber-300 bg-white px-3 py-2.5 space-y-2">
          <p className="text-xs text-amber-800 flex items-start gap-1.5">
            <MapPin className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            {decl?.gpsCityNotFound
              ? 'We could not find your city from your location. Type the Place (your current city) — it is printed on the declaration.'
              : 'Your location is not available. Type the Place (your current city) — it is printed on the declaration.'}
          </p>
          <div className="flex gap-2">
            <input
              data-testid="approver-decl-place-input"
              aria-label="Place (your current city)"
              required
              maxLength={80}
              value={placeDraft}
              disabled={busy}
              onChange={(e) => setPlaceDraft(e.target.value)}
              placeholder="e.g. Pune"
              className="flex-1 border border-gray-200 rounded-xl px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
            />
            <Button variant="outline" size="sm" data-testid="approver-decl-place-apply" onClick={() => void applyPlace()} disabled={busy || loadState === 'loading'}>
              Use this place
            </Button>
          </div>
        </div>
      )}

      {textChangedNotice && (
        <p data-testid="approver-decl-text-changed" className="text-xs font-semibold text-amber-800">
          The declaration was updated — please read it again.
        </p>
      )}

      {doc ? (
        <div className="max-h-[28rem] overflow-y-auto">
          <AsmDeclarationView doc={doc} />
        </div>
      ) : (
        <p role="alert" className="text-sm text-red-700">The declaration could not be shown — reload the page.</p>
      )}

      {canSign && (
        <>
          <label className="flex items-start gap-2 text-xs text-gray-800 cursor-pointer">
            <input
              type="checkbox"
              data-testid="approver-decl-confirm"
              className="mt-0.5"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>
              I, {decl?.approver?.name ?? 'the approver'}, have read this declaration and confirm that it is true. I am signing it as{' '}
              {decl?.approver?.designation ?? 'the approver'}.
            </span>
          </label>

          {/* Signature */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-gray-700">Your signature</p>
              {hasSigned && !busy && <SignatureClearButton onClear={() => sigRef.current?.clear()} />}
            </div>
            <SignaturePad
              ref={sigRef}
              onInkedChange={(v) => { setHasSigned(v); if (!v) uploadedSigRef.current = null; }}
              ariaLabel="Approver signature pad"
              placeholder="Sign here"
            />
          </div>

          {/* OTP */}
          <div className="space-y-2">
            {!hasPhone ? (
              <p role="alert" data-testid="approver-decl-no-phone" className="text-xs text-red-700">
                Your profile has no mobile number — ask your client admin to add it in Employee Hierarchy.
              </p>
            ) : (
              <div className="flex items-center gap-2 flex-wrap">
                <Button variant="outline" size="sm" data-testid="approver-decl-send-otp" onClick={sendOtp} disabled={otpSending || cooldown > 0 || busy}>
                  {otpSending ? 'Sending…' : otpSentTo ? (cooldown > 0 ? `Resend OTP in ${cooldown}s` : 'Resend OTP') : 'Send OTP'}
                </Button>
                {otpSentTo && <span data-testid="approver-decl-otp-sent" className="text-xs text-gray-600">OTP sent to {otpSentTo}</span>}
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

      {warning}
      {actionError && (
        <p role="alert" data-testid="approver-decl-action-error" className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {actionError}
        </p>
      )}

      <div className="flex gap-3">
        <Button variant="outline" className="flex-1 border-red-300 text-red-600 hover:bg-red-50" onClick={onReject} disabled={busy}>
          <XCircle className="h-4 w-4" /> Reject
        </Button>
        <Button variant="primary" className="flex-1" data-testid="approver-decl-approve" onClick={approveAndSign} loading={approving} disabled={approveDisabled}>
          <CheckCircle className="h-4 w-4" /> Approve &amp; Sign
        </Button>
      </div>
    </div>
  );
}
