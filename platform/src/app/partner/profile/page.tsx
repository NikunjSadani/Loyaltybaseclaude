'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  User, CreditCard, Shield, Coins,
  LogOut, ChevronRight, CheckCircle, Clock, AlertTriangle, RefreshCw, PlayCircle,
} from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Modal } from '@/components/ui/modal';
import { maskAccountNumber } from '@/lib/utils';
import { formatSignedPoints, negativeBalanceNote } from '@/lib/wallet-negative';
import { KYCStatus } from '@/types';
import { usePartnerIdentity } from '@/lib/partner-identity';
import { useOpenProgramTerms, useProgramTerms } from '@/lib/program-terms';
import { api } from '@/lib/api-client';
import { logout } from '@/lib/auth-client';
import PwaAppSettings from '@/components/pwa/PwaAppSettings';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

interface ProfileData {
  user: { name: string; mobile: string };
  partner: {
    firmName: string;
    kycStatus?: KYCStatus;        // shown only when the API supplies a real status
    outletCode: string;
    gstNumber: string;
    panNumber: string;
  };
  wallet: { redeemable: number; locked: number; owedFromReversal?: boolean; owedFromDeduction?: boolean; owedDeductionFields?: string[] };
  /** Beneficiary on file (from /auth/me). Any field may be null when not captured yet. */
  bank: {
    bankName: string | null;
    accountNumber: string | null;
    ifscCode: string | null;
    upiId: string | null;
  };
  /**
   * JOB B (PAYMENT-DETAILS-AT-REDEMPTION): payout-details verification state. 'VERIFIED' (the
   * default for every existing/KYC-captured record) → show the Payment Details card. Anything else
   * (UNVERIFIED redemption-captured-but-unpaid, NEEDS_RECAPTURE) → the beneficiary exists on the raw
   * record (the rewards flow still uses it) but is NOT shown here until a payout confirms it.
   */
  paymentDetailsStatus: string;
}

/* ─── Config ─────────────────────────────────────────────────────────────────── */

const kycConfig: Record<KYCStatus, { icon: React.ReactNode; label: string; variant: 'success' | 'warning' | 'danger' | 'info' | 'default' }> = {
  [KYCStatus.APPROVED]: { icon: <CheckCircle className="h-4 w-4" />, label: 'KYC Approved', variant: 'success' },
  [KYCStatus.PENDING]: { icon: <Clock className="h-4 w-4" />, label: 'KYC Pending', variant: 'warning' },
  [KYCStatus.DRAFT]: { icon: <Clock className="h-4 w-4" />, label: 'Pending', variant: 'warning' },
  [KYCStatus.SUBMITTED]: { icon: <Clock className="h-4 w-4" />, label: 'KYC Submitted', variant: 'info' },
  [KYCStatus.UNDER_REVIEW]: { icon: <Clock className="h-4 w-4" />, label: 'Under Review', variant: 'info' },
  // Live hierarchy (2026-12-22): the stored field level may lag the live approver, and an owner never sees staff
  // levels/names anyway — every field stage reads the same, accurate label.
  [KYCStatus.PENDING_SO_APPROVAL]:  { icon: <Clock className="h-4 w-4" />, label: 'Awaiting manager approval', variant: 'warning' },
  [KYCStatus.PENDING_ASM_APPROVAL]: { icon: <Clock className="h-4 w-4" />, label: 'Awaiting manager approval', variant: 'warning' },
  [KYCStatus.PENDING_RSM_APPROVAL]: { icon: <Clock className="h-4 w-4" />, label: 'Awaiting manager approval', variant: 'warning' },
  [KYCStatus.PENDING_GIFSY]:        { icon: <Clock className="h-4 w-4" />, label: 'Awaiting Gifsy', variant: 'info'    },
  [KYCStatus.REJECTED]: { icon: <AlertTriangle className="h-4 w-4" />, label: 'KYC Rejected', variant: 'danger' },
  [KYCStatus.RE_UPLOAD_REQUIRED]: { icon: <AlertTriangle className="h-4 w-4" />, label: 'KYC Rejected', variant: 'danger' },
  [KYCStatus.RESUBMISSION_REQUIRED]: { icon: <AlertTriangle className="h-4 w-4" />, label: 'KYC Rejected', variant: 'danger' },
  [KYCStatus.RE_KYC_REQUIRED]:      { icon: <AlertTriangle className="h-4 w-4" />, label: 'Re-KYC Required',    variant: 'warning' },
  [KYCStatus.NOT_STARTED]:          { icon: <Clock className="h-4 w-4" />,         label: 'KYC Pending',        variant: 'default' },
  [KYCStatus.NOT_INTERESTED]:       { icon: <Clock className="h-4 w-4" />,         label: 'Not Interested',     variant: 'default' },
};

/** Outlet types that can see Visibility Invoices */
const VISIBILITY_INVOICE_TYPES = new Set<string>(['SSS', 'SSS_TOT']);

/** Display helper — show a real value, else an em-dash (never a fabricated placeholder). */
const orDash = (v?: string | null): string => (v && v.trim() ? v : '—');

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function ProfilePage() {
  const identity = usePartnerIdentity(); // REAL outlet type + points-presence signal (replaces demo session)
  // Tenant's programme T&C PDF; null → the "Terms & Conditions" row renders exactly as before.
  const { terms: programTerms } = useProgramTerms();
  const openTerms = useOpenProgramTerms(undefined, programTerms?.id ?? null);

  const [profile,     setProfile]     = useState<ProfileData | null>(null);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState<string | null>(null);
  const [logoutModal, setLogoutModal] = useState(false);
  // "Log out from all devices" — two-step confirm inside the same modal.
  const [confirmAllDevices, setConfirmAllDevices] = useState(false);
  const [loggingOutAll,     setLoggingOutAll]     = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    // The partner's OWN profile from /auth/me — real identity, wallet, and the
    // beneficiary (bank/UPI) the server holds. No mock fallback: a missing field
    // renders as "—" and a failed load shows an honest error, never fabricated data.
    api.get<{
      user: {
        name?:  string;
        phone?: string;
        channelPartner?: {
          businessName?:      string;
          partnerCode?:       string;
          /** The client's own Outlet ID (outlets.outletCode) — shown instead of the internal partnerCode. */
          outletCode?:        string | null;
          gstNumber?:         string;
          panNumber?:         string;
          kycStatus?:         string;
          bankName?:          string | null;
          bankAccountNumber?: string | null;
          ifscCode?:          string | null;
          upiId?:             string | null;
          paymentDetailsStatus?: string | null;
          wallets?: Array<{ redeemablePoints?: number; lockedPoints?: number }>;
        } | null;
      };
    }>('/api/auth/me')
      .then((result) => {
        if (result.success && result.data?.user) {
          const u  = result.data.user;
          const cp = u.channelPartner;
          const w  = cp?.wallets?.[0];
          setProfile({
            user: {
              name:   u.name  ?? '',
              mobile: u.phone ?? '',
            },
            partner: {
              firmName:   cp?.businessName ?? '',
              kycStatus:  (cp?.kycStatus as KYCStatus | undefined) ?? undefined,
              // Client's Outlet ID; the internal partnerCode only for a login with no outlet (bare parent).
              outletCode: cp?.outletCode || cp?.partnerCode || '',
              gstNumber:  cp?.gstNumber ?? '',
              panNumber:  cp?.panNumber ?? '',
            },
            wallet: {
              redeemable: w?.redeemablePoints ?? 0,
              locked:     w?.lockedPoints     ?? 0,
            },
            bank: {
              bankName:      cp?.bankName          ?? null,
              accountNumber: cp?.bankAccountNumber ?? null,
              ifscCode:      cp?.ifscCode          ?? null,
              upiId:         cp?.upiId             ?? null,
            },
            // Default VERIFIED so an older record / Deoleo (no status, or always VERIFIED) shows.
            paymentDetailsStatus: cp?.paymentDetailsStatus ?? 'VERIFIED',
          });
          // Fix round 4 (item 6): a NEGATIVE balance also reads the wallet page's own "from a reversed credit" signal.
          if ((w?.redeemablePoints ?? 0) < 0) {
            api
              .get<{ owedFromReversal?: boolean; owedFromDeduction?: boolean; owedDeductionFields?: string[] }>('/api/wallet')
              .then((r) => {
                const d = r.success ? r.data : undefined;
                if (d?.owedFromReversal || d?.owedFromDeduction) {
                  setProfile((p) => (p ? {
                    ...p,
                    wallet: {
                      ...p.wallet,
                      ...(d.owedFromReversal ? { owedFromReversal: true } : {}),
                      // F4: an upload deduction behind the negative stretch (field names may be empty).
                      ...(d.owedFromDeduction
                        ? { owedFromDeduction: true, owedDeductionFields: Array.isArray(d.owedDeductionFields) ? d.owedDeductionFields : [] }
                        : {}),
                    },
                  } : p));
                }
              })
              .catch(() => {});
          }
        } else {
          setError('Could not load your profile. Please try again.');
        }
      })
      .catch(() => setError('Could not load your profile. Please try again.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleLogout = () => {
    // The `token`/`refresh_token` cookies are httpOnly (AF-6) — `document.cookie` CANNOT
    // clear them, so the old inline clear left the session fully alive and the login page's
    // auto-forward bounced straight back to the dashboard. The shared logout() clears the
    // httpOnly cookies server-side (via logoutAction), drops local display state + the push
    // subscription, and hard-navigates to /auth/login.
    void logout();
  };

  // Revoke every session server-side (all devices), then clear THIS device's cookies
  // and bounce to login. Other devices are signed out within the session window / on
  // their next refresh — not instantly (access tokens live until they expire).
  const handleLogoutAllDevices = async () => {
    setLoggingOutAll(true);
    try {
      await api.post('/api/auth/logout-all', {});
    } finally {
      // Route through the shared logout() so "all devices" cleans THIS device exactly as
      // thoroughly as plain logout: clears the httpOnly cookies + localStorage identity +
      // this browser's push subscription, then hard-navigates (no stale authed-UI flash). `force`: the session is
      // already revoked, so nothing in flight may prompt or veto — the logout must always complete.
      await logout({ force: true });
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-64">
        <Spinner size="lg" />
      </div>
    );
  }

  if (error || !profile) {
    return (
      <div className="flex flex-col items-center justify-center min-h-64 gap-3 text-center px-6">
        <p className="text-sm text-gray-600">{error ?? 'Profile unavailable.'}</p>
        <Button variant="outline" size="sm" onClick={load}>
          <RefreshCw className="h-4 w-4" /> Retry
        </Button>
      </div>
    );
  }

  const kycCfg = profile.partner.kycStatus ? kycConfig[profile.partner.kycStatus] : null;
  const showVisibilityInvoices = identity.outletType !== null && VISIBILITY_INVOICE_TYPES.has(identity.outletType);
  const showPointsSummary      = identity.hasPointsActivity;

  const { bankName, accountNumber, ifscCode, upiId } = profile.bank;
  const hasBank = Boolean(bankName || accountNumber || ifscCode);
  const hasPaymentDetails = hasBank || Boolean(upiId);
  // JOB B: show the beneficiary only once it is VERIFIED (a payout on it has completed). Details
  // captured in-flow at redemption are UNVERIFIED until paid, so they stay hidden here even though
  // the rewards flow uses the raw fields. Default VERIFIED → existing records + Deoleo unchanged.
  const payoutVerified = profile.paymentDetailsStatus === 'VERIFIED';

  return (
    <div className="space-y-5 fade-in">

      {/* ── Profile header ── */}
      <div
        data-testid="profile-header"
        className="bg-gradient-to-br from-[#1A1A2E] to-[#16213E] rounded-2xl p-6 text-white"
      >
        <div className="flex items-center gap-4">
          <div className="w-16 h-16 bg-[var(--brand-primary)] rounded-2xl flex items-center justify-center text-white text-2xl font-bold shrink-0">
            {(profile.user.name || profile.partner.firmName || '?').charAt(0)}
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold text-white">{orDash(profile.user.name)}</h2>
            <p className="text-white/60 text-sm">{orDash(profile.partner.firmName)}</p>
            <div className="flex items-center gap-1.5 mt-2">
              <span className="text-[10px] text-white/40 uppercase tracking-wide">Outlet Code</span>
              <span
                data-testid="outlet-code-value"
                className="text-[11px] font-mono font-semibold text-white/80 bg-white/10 px-2 py-0.5 rounded"
              >
                {orDash(profile.partner.outletCode)}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ── KYC status (only when the server supplies a real status) ── */}
      {kycCfg && (
        <Card>
          <CardContent className="px-4 py-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-gray-50 rounded-lg">
                <Shield className="h-5 w-5 text-gray-500" />
              </div>
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-900">KYC Status</p>
                <p className="text-xs text-gray-500">Identity verification</p>
              </div>
              <Badge variant={kycCfg.variant}>{kycCfg.label}</Badge>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Business Details (GST, PAN) ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Shield className="h-4 w-4" /> Business Details
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {[
              { label: 'GST Number', value: orDash(profile.partner.gstNumber), testId: 'gst-number-value' },
              { label: 'PAN Number', value: orDash(profile.partner.panNumber), testId: 'pan-number-value' },
            ].map((row) => (
              <div key={row.label} className="flex items-center justify-between py-1">
                <span className="text-sm text-gray-500">{row.label}</span>
                <span
                  data-testid={row.testId}
                  className="text-sm font-medium text-gray-900 font-mono tracking-wide"
                >
                  {row.value}
                </span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* ── Contact details ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <User className="h-4 w-4" /> Contact Details
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {[
              { label: 'Full Name', value: orDash(profile.user.name) },
              { label: 'Mobile',    value: orDash(profile.user.mobile) },
            ].map((row) => (
              <div key={row.label} className="flex items-center justify-between py-1">
                <span className="text-sm text-gray-500">{row.label}</span>
                <span className="text-sm font-medium text-gray-900">{row.value}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* ── Points summary (Wholesalers only) ── */}
      {showPointsSummary && (
        <Card data-testid="points-summary">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Coins className="h-4 w-4" /> Points Summary
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex justify-center">
              <div className="text-center p-3 bg-gray-50 rounded-xl w-full">
                <p
                  data-testid="profile-redeemable"
                  className={`text-lg font-bold ${profile.wallet.redeemable < 0 ? 'text-amber-700' : 'text-[var(--brand-primary)]'}`}
                >
                  {formatSignedPoints(profile.wallet.redeemable)}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">Redeemable</p>
                {/* Owner decision 2 (2026-11-19): a negative balance is shown as it is, with what it means */}
                {profile.wallet.redeemable < 0 && (
                  <p data-testid="profile-negative-note" className="text-xs text-amber-700 mt-1">
                    {negativeBalanceNote({
                      redeemable:          profile.wallet.redeemable,
                      owedFromReversal:    profile.wallet.owedFromReversal,
                      owedFromDeduction:   profile.wallet.owedFromDeduction,
                      owedDeductionFields: profile.wallet.owedDeductionFields,
                    })}
                  </p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Payment details (real beneficiary, or an honest empty state) ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CreditCard className="h-4 w-4" /> Payment Details
          </CardTitle>
        </CardHeader>
        <CardContent>
          {!payoutVerified ? (
            <p data-testid="payment-pending-verification" className="text-sm text-gray-500 py-1">
              Payment details are pending verification. They will appear here once your first payout is processed.
            </p>
          ) : hasPaymentDetails ? (
            <div className="space-y-2">
              {hasBank && (
                <>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-sm text-gray-500">Bank</span>
                    <span className="text-sm font-medium text-gray-900 font-mono">{orDash(bankName)}</span>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-sm text-gray-500">Account</span>
                    <span data-testid="bank-account-value" className="text-sm font-medium text-gray-900 font-mono">
                      {accountNumber ? maskAccountNumber(accountNumber) : '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-sm text-gray-500">IFSC</span>
                    <span className="text-sm font-medium text-gray-900 font-mono">{orDash(ifscCode)}</span>
                  </div>
                </>
              )}
              {upiId && (
                <div className="flex items-center justify-between py-1">
                  <span className="text-sm text-gray-500">UPI</span>
                  <span className="text-sm font-medium text-gray-900 font-mono">{upiId}</span>
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-500 py-1">No payment details on file yet.</p>
          )}
        </CardContent>
      </Card>

      {/* ── Help & videos (tenant flag helpVideos — read from the identity this page already loads, no extra
             request). Same row as the sales Profile entry: icon + title + subtitle. ── */}
      {identity.features?.helpVideos === true && (
        <a
          href="/partner/help"
          data-testid="profile-help-videos"
          className="flex items-center gap-3 p-4 bg-white rounded-xl border border-gray-200 hover:bg-gray-50 active:bg-gray-100 transition-colors"
        >
          <div className="p-2 rounded-lg shrink-0 bg-gray-50">
            <span className="text-gray-500"><PlayCircle className="h-4 w-4" /></span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-gray-800">Help &amp; videos</p>
            <p className="text-xs text-gray-400 mt-0.5 truncate">Short videos on how to use the app</p>
          </div>
          <ChevronRight className="h-4 w-4 text-gray-400 shrink-0" />
        </a>
      )}

      {/* ── Menu links ── Programme T&C (2026-12-14): a tenant WITH an uploaded document gets a "Terms & Conditions"
             row that opens the PDF in a new tab (signed URL minted on tap); without one the list is exactly as before. ── */}
      {[
        ...(showVisibilityInvoices
          ? [{ label: 'Visibility Invoices', href: '/partner/invoices' }]
          : []),
        { label: 'Terms & Conditions', href: '#' },
        { label: 'Privacy Policy',     href: '#' },
      ].map((link) => (
        programTerms && link.label === 'Terms & Conditions' ? (
          <div key={link.label} className="space-y-1">
            <button
              type="button"
              data-testid="profile-terms-open"
              onClick={() => void openTerms.open()}
              disabled={openTerms.opening}
              className="w-full flex items-center justify-between p-4 bg-white rounded-xl border border-gray-200 text-sm text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-60"
            >
              {openTerms.opening ? 'Opening Terms & Conditions…' : link.label}
              <ChevronRight className="h-4 w-4 text-gray-400" />
            </button>
            {openTerms.fallbackUrl && (
              <p className="px-1 text-xs text-gray-600">
                Your browser did not open a new tab.{' '}
                <a data-testid="profile-terms-fallback" href={openTerms.fallbackUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
                  Open the PDF
                </a>
              </p>
            )}
            {openTerms.error && <p role="alert" data-testid="profile-terms-error" className="px-1 text-xs text-red-600">{openTerms.error}</p>}
          </div>
        ) : (
        <a
          key={link.label}
          href={link.href}
          className="flex items-center justify-between p-4 bg-white rounded-xl border border-gray-200 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
        >
          {link.label}
          <ChevronRight className="h-4 w-4 text-gray-400" />
        </a>
        )
      ))}

      {/* ── App & Notifications (PWA install / push) ── */}
      <PwaAppSettings />

      {/* ── Sign out ── */}
      <Button
        variant="outline"
        className="w-full text-red-600 border-red-200 hover:bg-red-50"
        onClick={() => setLogoutModal(true)}
      >
        <LogOut className="h-4 w-4" />
        Sign Out
      </Button>

      {/* ── Logout confirmation modal ── */}
      <Modal
        open={logoutModal}
        onOpenChange={(open) => { setLogoutModal(open); if (!open) setConfirmAllDevices(false); }}
        title="Sign Out"
        description={
          confirmAllDevices
            ? 'This signs you out on all your devices. Other devices are signed out within the session window (on their next refresh), not instantly.'
            : 'Are you sure you want to sign out of your account?'
        }
      >
        {confirmAllDevices ? (
          <div className="flex gap-3 mt-2">
            <Button
              variant="outline"
              className="flex-1"
              disabled={loggingOutAll}
              onClick={() => setConfirmAllDevices(false)}
            >
              Back
            </Button>
            <Button
              variant="destructive"
              className="flex-1"
              disabled={loggingOutAll}
              onClick={handleLogoutAllDevices}
            >
              {loggingOutAll ? 'Signing out…' : 'Log out everywhere'}
            </Button>
          </div>
        ) : (
          <div className="space-y-2 mt-2">
            <div className="flex gap-3">
              <Button variant="outline" className="flex-1" onClick={() => setLogoutModal(false)}>
                Cancel
              </Button>
              <Button variant="destructive" className="flex-1" onClick={handleLogout}>
                Sign Out
              </Button>
            </div>
            <Button
              variant="ghost"
              className="w-full text-red-600 hover:bg-red-50"
              onClick={() => setConfirmAllDevices(true)}
            >
              Log out from all devices
            </Button>
          </div>
        )}
      </Modal>
    </div>
  );
}
