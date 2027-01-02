'use client';

/**
 * Bajaj Sub-D — the ASM-step "read, confirm, sign, verify OTP, approve" panel on the sales KYC detail
 * (revived from the 2026-12-23 build, updated to the owner's 2027-01-02 document; platform/docs/plans/SUBSTOCKIST-KYC.md
 * §5). Shown only to the LIVE approver on the step whose detail says `approverDeclaration.requiredAtThisStep`.
 *
 * The SERVER renders the document (Place = the approver's city from their GPS fix, or what they type — they can always
 * correct it), sends the OTP to the approver's OWN phone bound to the exact text shown, re-checks the text hash,
 * verifies the OTP and builds the signed PDF. This panel builds NO PDF: it uploads only the signature image, then calls
 * first-approve with { approverSignatureFileKey, declarationTextHash, declarationOtp, declarationLat/Lng, declarationPlace }.
 * The location travels in POST bodies only (never a URL). Missing / unprintable data is shown loudly and blocks signing.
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
  type MissingDeclField,
} from '@/lib/asm-declaration';

const RESEND_COOLDOWN_S = 30;
const DECL_CHANGED_FRAGMENTS = ['declaration text changed', 'declaration changed after your otp'];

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

function FieldList({ testId, title, items }: { testId: string; title: string; items: MissingDeclField[] }) {
  return (
    <div role="alert" data-testid={testId} className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 space-y-1.5">
      <p className="text-sm font-semibold text-red-800 flex items-start gap-2">
        <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" aria-hidden />
        {title}
      </p>
      <ul className="list-disc pl-9 text-xs text-red-800 space-y-0.5">
        {items.map((m) => (
          <li key={m.field} data-testid={`${testId}-${m.field}`}>
            <span className="font-semibold">{m.label}</span> — who can fix it: {m.fixBy}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ApproverDeclarationPanel({ kycId, onApproved, onReject, onNotRequired, parentBusy = false, warning = null }: Props) {
  const [decl, setDecl] = useState<ApproverDeclarationResponse | null>(null);
  const [loadState, setLoadState] = useState<'locating' | 'loading' | 'ok' | 'failed'>('locating');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [textChangedNotice, setTextChangedNotice] = useState(false);

  /** The GPS fix used for Place (null = unavailable / denied). Kept even when the approver types a correction. */
  const fixRef = useRef<Fix>(null);
  const [placeDraft, setPlaceDraft] = useState('');
  /** The typed place the CURRENT document was rendered with (sent on OTP + approve). */
  const [placeApplied, setPlaceApplied] = useState<string | null>(null);
  /** The approver opened "Change place" on a GPS city. */
  const [editingPlace, setEditingPlace] = useState(false);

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

  /** The place inputs for a POST body (lat/lng whenever a fix exists; `place` when one was typed). */
  const placeBody = (place: string | null) => {
    const fix = fixRef.current;
    return { ...(fix ? { lat: fix.lat, lng: fix.lng } : {}), ...(place ? { place } : {}) };
  };

  /** The place of the LAST read attempted — Retry re-sends exactly that (e.g. a newly typed place whose read failed). */
  const lastAttemptPlaceRef = useRef<string | null>(null);

  const load = useCallback(
    async (opts?: { afterChange?: boolean; place?: string | null }) => {
      setLoadState('loading');
      setLoadError(null);
      const place = opts?.place ?? null;
      lastAttemptPlaceRef.current = place;
      try {
        const fix = fixRef.current;
        const r = await fetch(`/api/kyc/${kycId}/approver-declaration`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ ...(fix ? { lat: fix.lat, lng: fix.lng } : {}), ...(place ? { place } : {}) }),
        });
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
        // A new text → the earlier OTP (bound to the old text) no longer fits: ask for a fresh one.
        setOtpSentTo(null);
        setOtp('');
        setCooldown(0);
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
  const unprintable = decl?.unprintable ?? [];
  const hasPhone = decl?.approver?.hasPhone !== false;
  const placeRequired = decl?.placeRequired === true;
  const busy = approving || parentBusy;
  // A failed RE-read (after a document was shown) leaves the shown text stale: signing is blocked until a reload works.
  const stale = loadState === 'failed' || loadState === 'loading';
  const canSign = !!doc && !!decl?.textHash && missing.length === 0 && unprintable.length === 0 && !placeRequired && !stale;
  const showPlaceInput = placeRequired || editingPlace;

  const applyPlace = async () => {
    const p = placeDraft.replace(/\s+/g, ' ').trim();
    if (p.length < 2) {
      setActionError('Type your current city (at least 2 letters).');
      return;
    }
    setActionError(null);
    // The text (and its hash) changes with the place → a fresh read, a fresh confirmation and a fresh OTP.
    setConfirmed(false);
    await load({ place: p });
    setEditingPlace(false);
  };

  const revertToGpsPlace = async () => {
    setActionError(null);
    setConfirmed(false);
    setEditingPlace(false);
    setPlaceDraft('');
    await load({ place: null });
  };

  const sendOtp = async () => {
    if (otpSending || cooldown > 0 || busy || !canSign) return;
    setOtpSending(true);
    setOtpError(null);
    try {
      const r = await fetch(`/api/kyc/${kycId}/approver-declaration/otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(placeBody(placeApplied)),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) {
        setOtpError(errorText(body, 'Couldn’t send the OTP. Please try again.'));
        return;
      }
      const d = unwrap<{ phoneMasked?: string | null; textHash?: string }>(body);
      if (d?.textHash && decl?.textHash && d.textHash !== decl.textHash) {
        // The server rendered a different text than the one on screen (data / date changed) → re-read first; the
        // "I have read this" tick was for the old text, so it is cleared like every other reload path.
        setConfirmed(false);
        setOtpError('The declaration changed — read the updated text below, then request the OTP again.');
        await load({ afterChange: true, place: placeApplied });
        return;
      }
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
        if (res.status === 409 && DECL_CHANGED_FRAGMENTS.some((f) => msg.toLowerCase().includes(f))) {
          // Data / date / text changed since it was read: re-read it and ask for a fresh confirmation, signature + OTP.
          sigRef.current?.clear();
          setHasSigned(false);
          setConfirmed(false);
          uploadedSigRef.current = null;
          setActionError('The declaration changed. Read the updated text below, then confirm, sign and verify again.');
          await load({ afterChange: true, place: placeApplied });
          return;
        }
        // Clear the box only when the OTP itself was refused (wrong / expired / locked) — a failed PDF save says the
        // same OTP still works, so it is kept for the retry.
        if (/^(Invalid OTP|OTP not found|OTP locked)/i.test(msg)) setOtp('');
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

  const rejectButton = (
    <Button variant="outline" className="flex-1 border-red-300 text-red-600 hover:bg-red-50" onClick={onReject} disabled={busy}>
      <XCircle className="h-4 w-4" aria-hidden /> Reject
    </Button>
  );

  // First load (no document yet): the status line / error + Retry — Reject stays available throughout.
  if (!decl && (loadState === 'locating' || loadState === 'loading' || loadState === 'failed')) {
    return (
      <div data-testid="approver-declaration-panel-pending" className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3">
        {loadState === 'failed' ? (
          <div role="alert" data-testid="approver-decl-load-failed" className="space-y-2">
            <p className="text-sm text-red-700">{loadError}</p>
            <Button variant="outline" size="sm" onClick={() => void load({ place: lastAttemptPlaceRef.current })}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry
            </Button>
          </div>
        ) : (
          <p role="status" aria-live="polite" data-testid="approver-decl-loading" className="flex items-center gap-2 text-sm text-amber-800">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            {loadState === 'locating' ? 'Finding your current city for the declaration…' : 'Loading the declaration…'}
          </p>
        )}
        <div className="flex gap-3">{rejectButton}</div>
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

      {/* A re-read that failed / is running after a document was shown: the text may be out of date → signing blocked. */}
      {loadState === 'failed' && (
        <div role="alert" data-testid="approver-decl-reload-failed" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 space-y-2">
          <p className="text-sm text-red-700">{loadError} Signing is paused until the declaration reloads.</p>
          <Button variant="outline" size="sm" onClick={() => void load({ place: lastAttemptPlaceRef.current })}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry
          </Button>
        </div>
      )}
      {loadState === 'loading' && (
        <p role="status" aria-live="polite" data-testid="approver-decl-reloading" className="text-xs text-amber-800 flex items-center gap-1.5">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Updating the declaration…
        </p>
      )}

      {missing.length > 0 && (
        <FieldList testId="approver-decl-missing" title="The declaration cannot be signed yet — these details are missing:" items={missing} />
      )}
      {unprintable.length > 0 && (
        <FieldList
          testId="approver-decl-unprintable"
          title="The declaration cannot be signed yet — these details have characters the PDF cannot print (use English letters):"
          items={unprintable}
        />
      )}

      {/* Place: the GPS city (with "Change place"), or a required typed value when there is no city. */}
      {!placeRequired && !editingPlace && decl?.document?.approvedBy?.place && (
        <p data-testid="approver-decl-place-current" className="text-xs text-gray-700 flex items-center gap-1.5 flex-wrap">
          <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden />
          Place: <span className="font-semibold">{decl.document.approvedBy.place}</span>
          <span className="text-gray-500">({decl.placeSource === 'GPS' ? 'from your location' : 'typed by you'})</span>
          <button
            type="button"
            data-testid="approver-decl-place-change"
            className="underline text-[var(--brand-primary)] disabled:opacity-50"
            disabled={busy}
            onClick={() => { setPlaceDraft(placeApplied ?? decl.document?.approvedBy?.place ?? ''); setEditingPlace(true); }}
          >
            Change place
          </button>
          {decl.placeSource === 'TYPED' && decl.gpsCity && (
            <button
              type="button"
              data-testid="approver-decl-place-use-gps"
              className="underline text-gray-600 disabled:opacity-50"
              disabled={busy}
              onClick={() => void revertToGpsPlace()}
            >
              Use {decl.gpsCity} (from your location)
            </button>
          )}
        </p>
      )}
      {showPlaceInput && (
        <div data-testid="approver-decl-place" className="rounded-xl border border-amber-300 bg-white px-3 py-2.5 space-y-2">
          <p className="text-xs text-amber-800 flex items-start gap-1.5">
            <MapPin className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden />
            {editingPlace && !placeRequired
              ? 'Type the Place (your current city) to print on the declaration instead.'
              : decl?.gpsCityNotFound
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
            {editingPlace && !placeRequired && (
              <Button variant="outline" size="sm" data-testid="approver-decl-place-cancel" onClick={() => setEditingPlace(false)} disabled={busy}>
                Cancel
              </Button>
            )}
          </div>
        </div>
      )}

      {textChangedNotice && (
        <p role="status" data-testid="approver-decl-text-changed" className="text-xs font-semibold text-amber-800">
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
                <span role="status" aria-live="polite" data-testid="approver-decl-otp-sent" className="text-xs text-gray-600">
                  {otpSentTo ? `OTP sent to ${otpSentTo}` : ''}
                </span>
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
        {rejectButton}
        <Button variant="primary" className="flex-1" data-testid="approver-decl-approve" onClick={approveAndSign} loading={approving} disabled={approveDisabled}>
          <CheckCircle className="h-4 w-4" aria-hidden /> Approve &amp; Sign
        </Button>
      </div>
    </div>
  );
}
