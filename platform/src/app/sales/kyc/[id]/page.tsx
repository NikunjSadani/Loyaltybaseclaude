'use client';

import { use, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import Link from '@/components/navigation/no-prefetch-link';
import { OutletDetailSkeleton } from '@/components/sales/outlet-detail-skeleton';
import { getOutletTargets } from '@/lib/cached-reads';
import { asCanAct, NO_ACTIVE_APPROVER_TEXT } from '@/lib/kyc-live-approver';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft, Building2, Phone, MapPin, User, Users,
  CheckCircle, XCircle, Clock, AlertTriangle,
  Camera, ChevronRight, ChevronDown,
  BookOpen, Gift, HeadphonesIcon, ThumbsUp,
  ShoppingCart, Target, TrendingUp, SkipForward,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { KYCStatus, type ApprovalEvent, type KYCSubmitterRole } from '@/types';
import { getRole, hasTeamView, type SalesRole } from '@/lib/sales-role';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { visibilityApi } from '@/lib/visibility';
import { isChangesRequested, CAPTURE_UI_STATE_LABELS } from '@/lib/visibility-types';
import type { CaptureUiState, OutletStatusResponse, OutletStatusWindow } from '@/lib/visibility-types';
import { SalesPhotoThumbStrip, SalesPhotoLightbox } from '@/components/visibility/SalesPhotoViewer';
import { VisibilityRejectionNote } from '@/components/visibility/VisibilityRejectionNote';
import {
  hasReKycFlags, isReKycActionable, reKycRemarks, flaggedLabels, flaggedDocTypes, type ReKycFlags,
  NEWLY_CAPTURED_TAG, NOT_ON_FILE_FIELD_LABELS, NOT_ON_FILE_DOC_LABELS, PAYOUT_MISSING_REVIEW_WARNING,
  PAYOUT_NOT_ON_FILE_BANNER,
} from '@/lib/rekyc-fields';
import { SignaturePad, SignatureClearButton, type SignaturePadHandle } from '@/components/signature-pad';
import { SoDeclarationView } from '@/components/so-declaration-view';
import { renderSoDeclarationPdf, type SoDeclarationData } from '@/lib/so-declaration';
import { getStoredUser } from '@/lib/auth-client';
import { pctBg, pctBarColor, getPrimaryParam } from '@/lib/targets';
import { istMonthKey } from '@/lib/ist-date';
import { fmtAchieved, fmtTarget, fmtTargetWithUnit, fmtSoFar, displayPct, formatPairLine } from '@/lib/target-display';
import { TargetStatusLine } from '@/components/target-status-line';
import { fetchTargetTrend, type TargetTrendResult } from '@/lib/sales-trend';
import { TargetTrendChart } from '@/components/target-trend-chart';
import { OutletTrendComparisonCard } from '@/components/sales/OutletTrendComparisonCard';
import { RejectionModal } from './RejectionModal';
import { UpiCaptureMethodBadge, effectiveUpiCaptureMethod } from '@/components/kyc/upi-capture-method-badge';
import type { UpiCaptureMethod } from '@/components/bank-or-upi-section';
import { REMOVED_RAIL_NOTICE, asPayoutRail, isRemovalConsistent, type PayoutRail } from '@/lib/payout-rail';
import { FAST_TRACK_SALES_NOTE, FAST_TRACK_SKIPPED_SUBLABEL, parseFastTrack, type KycFastTrack } from '@/lib/kyc-fast-track';
import { govRegSubline, kycDocDisplayLabel, parseGovRegistration, type GovRegistrationView } from '@/lib/kyc-doc-label';
import { GOV_REG_HEADING } from '@/lib/gov-registration';
import { asPendingKyc, pendingKycSentence, type PendingKyc } from '@/components/kyc/pending-kyc-panel';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

interface KYCDetail {
  id: string;
  partnerName: string;
  ownerName: string;
  firmName: string;
  outletName: string;
  outletPhone: string;
  mobile: string;
  address: string;
  city: string;
  state: string;
  pincode?: string;
  // KYC-captured geo. boardGeo is taken when the store-board photo is shot (the
  // outlet's physical location); paymentGeo when the cheque/UPI is captured.
  boardGeo?: { lat: number; lng: number } | null;
  paymentGeo?: { lat: number; lng: number } | null;
  // Outlet-master geo-fence outcome (Bajaj-only; absent/null for every non-gated tenant → nothing rendered).
  geoFenceStatus?: 'OK' | 'UNVERIFIABLE' | null;
  geoFenceDistanceM?: number | null;
  partnerClass: string;
  outletId?: string;
  outletCode?: string;
  outletType?: 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST';
  /** Per-outlet-type "Redeem for Outlet" eligibility (backend-computed; drives the redeem gate). */
  salesRedeemEnabled?: boolean;
  // The payout method the outlet-master mandates for this outlet — lets the approver
  // verify the rep captured the required type (BANK / UPI / ANY = rep's choice).
  requiredPaymentType?: 'BANK' | 'UPI' | 'ANY';
  status: KYCStatus;
  submittedAt: string;
  submittedByRole: KYCSubmitterRole;
  submittedByName: string;
  lastOrderDate?: string;
  rejectionReason?: string;
  // The submitting rep declared the shop board name and the address-proof name do not
  // match (and, for waiver-enabled tenants, the address proof upload was skipped).
  addressNameMismatch?: boolean;
  // Admin's per-field re-KYC request (bulk-upload or reviewer flagged). Drives the
  // amber re-KYC banner + re-entry even when status stays APPROVED.
  reKycFlags?: ReKycFlags;
  // Re-KYC "nothing on file": fields / document types captured in slots that had NOTHING on file (server getOne).
  reKycNotOnFile?: { fields: string[]; docTypes: string[] };
  // Server getOne: approving leaves the outlet with NO payout method (bank or UPI) → loud reviewer warning.
  payoutMissingAfterApproval?: boolean;
  // Server getOne: the outlet's re-KYC opens payment because nothing (usable) is on file.
  payoutNotOnFile?: boolean;
  gstNumber?: string;
  panNumber?: string;
  bankName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  // How the (effective, proposed-overlaid) UPI ID was captured; null/undefined = unknown.
  upiCaptureMethod?: UpiCaptureMethod | null;
  // Re-KYC staged identity/payout changes (proposed vs current), or undefined when none.
  proposedChanges?: ProposedChanges;
  // Wave-3 grouped child: per-field "current value matches the approved parent" flags,
  // server-computed pre-mask. Keyed on panNumber/gstNumber/bankAccountNumber/ifscCode/
  // upiId/bankName/bankAccountHolder/ownerName/businessName/phone. Undefined when none.
  parentVerified?: Record<string, boolean>;
  // Wave-4 "group-leave via re-KYC" (Option A): server-computed — true iff this re-KYC's
  // proposed PAN differs from the group PAN, so approving DETACHES the outlet from its owner
  // group. Default false / absent = normal.
  willLeaveGroup?: boolean;
  // R10: server-computed — the payout rail a re-KYC approval clears ('upi' | 'bank'), or null.
  // A rail NAME, never a value → drives a value-free notice even when the values are hidden.
  removedRail?: PayoutRail | null;
  // A NEWER KYC of this outlet is waiting for approval (server `outletPendingKyc`) → "Edit & Resubmit" is replaced by
  // an "Awaiting approval" notice (POST /kyc would refuse it). null/absent = none.
  outletPendingKyc?: PendingKyc | null;
  documents: KYCDoc[];
  photos: { label: string; url: string; documentType: string }[];
  approvalHistory: ApprovalEvent[];
  // SO Declaration variant (Bajaj). STANDARD submissions leave these absent/default.
  kycVariant?: 'STANDARD' | 'SO_DECLARATION';
  declarationData?: SoDeclarationDataSnapshot | null;
  // The SO's declaration signature, resolved to a viewable data URL by getOne, so the ASM
  // client can embed the ACTUAL SO ink into the final dual-signed PDF. Null for STANDARD.
  soSignatureViewUrl?: string | null;
  // The ASM's approval signature (resolved by getOne once signed) so the dual-signed declaration
  // shows BOTH actual inks on screen. Null for STANDARD / before the ASM signs.
  asmSignatureViewUrl?: string | null;
  // GIFSY-reject fast-track (Bajaj flag gifsyRejectFastTrack): this resubmission went straight to
  // GIFSY, skipping manager approval. null/absent = normal flow (nothing extra rendered).
  fastTrack?: KycFastTrack | null;
  // Live hierarchy (2026-12-22): nobody live is left above the rep — the server's loud message (null = someone can act).
  noActiveApproverMessage?: string | null;
  // Live hierarchy: the server's verdict that THIS caller is the live approver (drives Approve / Reject).
  canAct?: boolean;
  // Government Registration Document summary — present ONLY for a kycGovRegistrationDoc tenant (null → not rendered).
  govRegistration?: GovRegistrationView | null;
}

/** The declaration snapshot persisted at submission (SO_DECLARATION only). */
interface SoDeclarationDataSnapshot {
  soName?: string;
  ownerFatherName?: string;
  ownerResidence?: string;
  verificationDate?: string;
  programName?: string | null;
  distributorName?: string | null;
  distributorCode?: string | null;
  outletAddressSnapshot?: { address?: string | null; city?: string | null; state?: string | null; pincode?: string | null } | null;
  // The REAL approving ASM's name + timestamp, stamped by the backend at first-approve. Used to
  // render the already-approved declaration with the actual approver (NOT the current viewer).
  asmName?: string | null;
  asmDesignation?: string | null;
  asmApprovedAt?: string | null;
}

/** A single uploaded KYC document, with a short-lived signed URL to open it. */
interface KYCDoc {
  id: string;
  documentType: string;
  label: string;
  viewUrl: string | null;
}

/** Friendly labels for the KycDocumentType enum (fallback: title-case the enum). */
const DOC_LABELS: Record<string, string> = {
  AADHAAR_FRONT: 'Aadhaar (Front)',
  AADHAAR_BACK: 'Aadhaar (Back)',
  PAN_CARD: 'PAN Card',
  GST_CERTIFICATE: 'GST Certificate',
  TRADE_LICENSE: 'Trade License',
  SHOP_ESTABLISHMENT: 'Shop & Establishment',
  BANK_PASSBOOK: 'Bank Passbook',
  CANCELLED_CHEQUE: 'Cancelled Cheque',
  SELFIE: 'Owner Photo',
  SIGNATURE: 'Signature',
  STORE_BOARD_PHOTO: 'Store Board Photo',
  SELF_DECLARATION: 'Self Declaration',
  OTHER: 'Other Document',
};
function docLabel(type: string): string {
  return DOC_LABELS[type] ?? type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The document types that are store/owner PHOTOS (rendered as images, not list rows). */
const PHOTO_DOC_TYPES = new Set(['STORE_BOARD_PHOTO', 'SELFIE']);

/** Friendly label for the outlet-mandated payout method (from the outlet master). */
const REQUIRED_PAYMENT_LABELS: Record<string, string> = {
  BANK: 'Bank account',
  UPI: 'UPI',
  ANY: "Any (rep's choice)",
};

/** Map a raw KycDocument row (id + documentType + viewUrl) into the view shape.
 *  NOTE: the per-document `status` is intentionally dropped — no workflow ever advances
 *  KycDocument.status off its PENDING default, so a status tag ("Pending") on an
 *  already-approved outlet was misleading noise. Approval is tracked at the submission
 *  level (KYC status), not per document. */
function mapDoc(d: {
  id?: string; documentType: string; viewUrl?: string | null;
  fileName?: string | null; metadata?: unknown;
}): KYCDoc {
  return {
    id: d.id ?? d.documentType,
    documentType: d.documentType,
    // OTHER with a non-blank metadata.label (e.g. imported Bajaj docs) → that label; every
    // other case renders docLabel(documentType) exactly as before.
    label: kycDocDisplayLabel(d, docLabel),
    viewUrl: d.viewUrl ?? null,
  };
}

/* ─── API types & mapping (leaderboard pattern) ─────────────────────────────── */

interface ApiSalesKYC {
  id: string;
  status: string;
  submittedAt: string;
  rejectionReason?: string | null;
  reKycFlags?: ReKycFlags;
  reKycNotOnFile?: { fields: string[]; docTypes: string[] };
  // Wave-3 grouped child: per-field match-with-approved-parent flags (server pre-mask).
  parentVerified?: Record<string, boolean>;
  // Wave-4: server-computed — approving this re-KYC detaches the outlet from its owner group.
  willLeaveGroup?: boolean;
  // R10: the payout rail approval clears, or null (absent on an older backend).
  removedRail?: 'upi' | 'bank' | null;
  // The submission's KYC policy (KycSubmission.kycPolicy): 'SUBSTOCKIST' or null/absent (STANDARD).
  kycPolicy?: string | null;
  user: { id: string; name: string; phone: string; role: string };
  partner: {
    id: string;
    businessName: string;
    ownerName?: string;
    gstNumber?: string;
    panNumber?: string;
    address: string;
    city: string;
    state: string;
    bankName?: string;
    bankAccountNumber?: string;
    bankAccountHolder?: string;
    ifscCode?: string;
    upiId?: string;
    upiCaptureMethod?: UpiCaptureMethod | null;
    paymentMode?: string;
    phone?: string;
    outlets?: { id: string; name: string; outletCode: string; phone?: string;
      addressLine1?: string | null; addressLine2?: string | null;
      city?: string | null; state?: string | null; pincode?: string | null }[];
  };
  // Re-KYC (stage-at-approval): the PROPOSED (new) identity/payout values, applied to the
  // live partner only at Gifsy approval. Present ONLY for a re-KYC that staged changes.
  proposedPartner?: {
    businessName?: string | null; ownerName?: string | null; phone?: string | null;
    gstNumber?: string | null; panNumber?: string | null;
    bankName?: string | null; bankAccountNumber?: string | null; bankAccountHolder?: string | null;
    ifscCode?: string | null; upiId?: string | null; paymentMode?: string | null;
    upiCaptureMethod?: UpiCaptureMethod | null;
    // Outlet address is staged the same way and applied to the live outlet only at approval.
    addressLine1?: string | null; addressLine2?: string | null;
    city?: string | null; state?: string | null; pincode?: string | null;
  } | null;
  documents?: { id?: string; documentType: string; status?: string; viewUrl?: string | null;
    fileName?: string | null; metadata?: unknown }[];
  // GIFSY-reject fast-track marker; null/absent for every normal submission (older API too).
  fastTrack?: { previousSubmissionId: string; previousRejectedAt: string } | null;
  // Live hierarchy (2026-12-22): present only when nobody live is left above the rep.
  noActiveApprover?: boolean;
  awaitingMessage?: string | null;
  canAct?: boolean;
}

/** Mimes safe to RENDER in a top-level tab. A doc's mime is client-supplied at upload,
 *  so anything else (e.g. image/svg+xml or text/html) is opened as octet-stream — the
 *  browser DOWNLOADS it instead of rendering, preventing stored-XSS via a malicious
 *  "document" opened in our origin. */
const SAFE_RENDER_MIMES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
]);

/** Open a KYC document in a new tab. The backend inlines docs as `data:` URLs (private
 *  GCS objects, K12), and modern browsers BLOCK opening a `data:` URL as a top-level
 *  tab — "View" just showed a blank page. Convert it to a `blob:` URL (allowed). */
function openDocument(viewUrl: string): void {
  if (!viewUrl) return;
  if (viewUrl.startsWith('data:')) {
    try {
      const comma = viewUrl.indexOf(',');
      const rawMime = viewUrl.slice(5, viewUrl.indexOf(';')).toLowerCase();
      // Only render known-safe types inline; otherwise download (no script execution).
      const mime = SAFE_RENDER_MIMES.has(rawMime) ? rawMime : 'application/octet-stream';
      const bin = atob(viewUrl.slice(comma + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60_000); // let the tab load, then free
      return;
    } catch {
      /* fall through */
    }
  }
  // Non-data URLs: only follow http(s) (never javascript:/other schemes).
  if (/^https?:\/\//i.test(viewUrl)) window.open(viewUrl, '_blank', 'noopener,noreferrer');
}

/** Convert a KYC document's inlined `data:` URL to a `blob:` URL for in-page preview.
 *  PDFs need an <iframe> and Chrome blocks `data:` URLs there; images work in <img>
 *  either way but blob keeps it uniform. Returns the blob URL + resolved (safe) mime,
 *  or null for a non-data / undecodable URL. The caller must revoke the blob URL. */
function dataUrlToBlob(viewUrl: string): { url: string; mime: string } | null {
  if (!viewUrl.startsWith('data:')) return null;
  try {
    const comma = viewUrl.indexOf(',');
    const rawMime = viewUrl.slice(5, viewUrl.indexOf(';')).toLowerCase();
    const mime = SAFE_RENDER_MIMES.has(rawMime) ? rawMime : 'application/octet-stream';
    const bin = atob(viewUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { url: URL.createObjectURL(new Blob([bytes], { type: mime })), mime };
  } catch {
    return null;
  }
}

/** Coerce a KYC-captured lat/lng pair (Prisma Decimal → JSON string) into numbers.
 *  Returns null unless BOTH are present and finite (a half-captured geo is not a point). */
function parseGeo(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  const la = Number(lat);
  const ln = Number(lng);
  if (lat == null || lng == null || !Number.isFinite(la) || !Number.isFinite(ln)) return null;
  return { lat: la, lng: ln };
}

/* ─── Re-KYC proposed-change diff (stage-at-approval) ─────────────────────────── */

/** Identity/payout scalars a re-KYC can stage on `proposedPartner`, plus the synthetic
 *  `address` (composed from the staged outlet address components — see computeAddressChange). */
type ProposedFieldKey =
  | 'businessName' | 'ownerName' | 'phone' | 'gstNumber' | 'panNumber'
  | 'bankName' | 'bankAccountNumber' | 'bankAccountHolder' | 'ifscCode' | 'upiId' | 'paymentMode'
  | 'address';

/** `removed` = the re-KYC switches payout rail, so approval CLEARS this field (proposed is ''). */
interface ProposedFieldChange { proposed: string; current: string; removed?: boolean }
type ProposedChanges = Partial<Record<ProposedFieldKey, ProposedFieldChange>>;

/** Partner SCALAR keys diffed field-for-field (address is handled separately, below). */
const PROPOSED_FIELD_KEYS: Exclude<ProposedFieldKey, 'address'>[] = [
  'businessName', 'ownerName', 'phone', 'gstNumber', 'panNumber',
  'bankName', 'bankAccountNumber', 'bankAccountHolder', 'ifscCode', 'upiId', 'paymentMode',
];

/** Payout-rail keys a re-KYC can CLEAR at approval: the backend sends the key with an explicit
 *  `null` when the proposal sets the OTHER rail (exclusive payout rails). */
const REMOVABLE_PAYOUT_KEYS: ReadonlySet<ProposedFieldKey> = new Set<ProposedFieldKey>([
  'bankName', 'bankAccountNumber', 'bankAccountHolder', 'ifscCode', 'upiId',
]);

const PROPOSED_FIELD_LABELS: Record<ProposedFieldKey, string> = {
  businessName: 'Firm Name', ownerName: 'Owner Name', phone: 'Mobile',
  gstNumber: 'GST', panNumber: 'PAN', bankName: 'Bank',
  bankAccountNumber: 'Account', bankAccountHolder: 'Account Holder',
  ifscCode: 'IFSC', upiId: 'UPI ID', paymentMode: 'Payment Mode', address: 'Address',
};

/** Outlet address components a re-KYC can stage on `proposedPartner`. The live values live
 *  on `partner.outlets[0]` (NOT the partner scalars) and are applied to the outlet at approval. */
const ADDRESS_PARTS = ['addressLine1', 'addressLine2', 'city', 'state', 'pincode'] as const;

/** Compose the page's single Address string (same order the rows render). */
function composeAddress(src: Record<string, unknown> | null | undefined): string {
  if (!src) return '';
  return ADDRESS_PARTS
    .map((k) => (typeof src[k] === 'string' ? (src[k] as string) : ''))
    .filter(Boolean)
    .join(', ');
}

/**
 * Diff the PROPOSED outlet address (staged on `proposedPartner`) against the current outlet
 * address (`partner.outlets[0]`). Absent proposed component = keep current (apply semantics),
 * so the proposed value is the OVERLAID full address the reviewer is approving. Address is not
 * PII-masked — rendered as-is. Returns undefined when no address staged / nothing changed.
 */
function computeAddressChange(
  currentOutlet: Record<string, unknown> | null | undefined,
  proposed: Record<string, unknown> | null | undefined,
): ProposedFieldChange | undefined {
  if (!proposed) return undefined;
  const staged = ADDRESS_PARTS.some((k) => typeof proposed[k] === 'string' && (proposed[k] as string).length > 0);
  if (!staged) return undefined;
  const overlaid: Record<string, unknown> = { ...(currentOutlet ?? {}) };
  for (const k of ADDRESS_PARTS) {
    const pv = proposed[k];
    if (typeof pv === 'string' && pv.length > 0) overlaid[k] = pv;
  }
  const proposedAddr = composeAddress(overlaid);
  const currentAddr = composeAddress(currentOutlet);
  if (proposedAddr && proposedAddr !== currentAddr) return { proposed: proposedAddr, current: currentAddr };
  return undefined;
}

/** Build the merged proposed-change map (scalar identity/payout + the outlet-address diff). */
function buildProposedChanges(
  partner: Record<string, unknown> | null | undefined,
  outlet: Record<string, unknown> | null | undefined,
  proposed: Record<string, unknown> | null | undefined,
  hasRemovedRail = false,
  removedRail: PayoutRail | null = null,
  substockistGstClear = false,
): ProposedChanges | undefined {
  const scalar = computeProposedChanges(partner, proposed, hasRemovedRail, removedRail, substockistGstClear);
  const address = computeAddressChange(outlet, proposed);
  if (!scalar && !address) return undefined;
  return { ...(scalar ?? {}), ...(address ? { address } : {}) };
}

/**
 * Diff the PROPOSED (re-KYC-staged) identity/payout values against the still-live partner
 * values. A field whose proposed value is a non-empty string AND differs from the current
 * value is a change; an absent/empty proposed key = "untouched" (backend apply semantics). A
 * payout-rail key PRESENT with an explicit `null` while the current value is non-empty is a
 * REMOVAL (the re-KYC sets the other rail → approval clears this one). Both sides are already
 * role-masked by the backend, so a sales reviewer (masked to last-4) only sees a PAN/GST/account
 * diff when the last-4 differs — the always-visible fields (name/phone/bank/IFSC/UPI/holder/mode)
 * diff in full. When the backend sends `removedRail` (hasRemovedRail) it is AUTHORITATIVE for
 * removals: a per-field "Will be removed" row is kept only for that rail's columns, so the rows
 * never contradict the value-free removed-rail notice. Returns undefined when nothing changed.
 */
function computeProposedChanges(
  partner: Record<string, unknown> | null | undefined,
  proposed: Record<string, unknown> | null | undefined,
  hasRemovedRail = false,
  removedRail: PayoutRail | null = null,
  substockistGstClear = false,
): ProposedChanges | undefined {
  if (!proposed) return undefined;
  const out: ProposedChanges = {};
  for (const k of PROPOSED_FIELD_KEYS) {
    const pv = proposed[k];
    const cv = partner?.[k];
    const cur = typeof cv === 'string' ? cv : '';
    // Sub-Stockist re-KYC that cleared the GSTIN (server stages `gstNumber: null`; approval sets it to null).
    if (substockistGstClear && k === 'gstNumber' && pv === null && k in proposed) {
      if (cur.length > 0) out[k] = { proposed: '', current: cur, removed: true };
      continue;
    }
    if (pv === null && k in proposed && REMOVABLE_PAYOUT_KEYS.has(k)) {
      if (cur.length > 0 && isRemovalConsistent(k, hasRemovedRail, removedRail)) {
        out[k] = { proposed: '', current: cur, removed: true };
      }
      continue;
    }
    if (typeof pv !== 'string' || pv.length === 0) continue;
    if (pv !== cur) out[k] = { proposed: pv, current: cur };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Render a field value. When `change` is present the PROPOSED (new) value the reviewer is
 * approving is shown as the primary value with a "Proposed change" badge and the old value
 * beneath ("was: …"). A REMOVAL shows the current value struck through with a "Will be removed
 * on approval" badge. When absent, the field renders exactly as before (no visual noise).
 */
function ProposedFieldValue({
  change, children,
}: { change?: ProposedFieldChange; children: ReactNode }): ReactNode {
  if (!change) return children;
  if (change.removed) {
    return (
      <span className="flex flex-col gap-0.5" data-testid="proposed-change">
        <span className="flex items-center gap-1.5 flex-wrap">
          <del data-testid="proposed-removal-value" className="text-gray-500 line-through">
            {change.current}
          </del>
          <span
            data-testid="proposed-removal-badge"
            className="text-[10px] font-semibold text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-full whitespace-nowrap font-sans"
          >
            Will be removed on approval
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className="flex flex-col gap-0.5" data-testid="proposed-change">
      <span className="flex items-center gap-1.5 flex-wrap">
        <span className="text-gray-900 font-semibold">{change.proposed || '—'}</span>
        <span className="text-[10px] font-semibold text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-full whitespace-nowrap">
          Proposed change
        </span>
      </span>
      <span className="text-[10px] text-gray-400 font-sans">was: {change.current || '—'}</span>
    </span>
  );
}

/**
 * Wave-3 grouped child: a subtle emerald badge shown next to an identity field whose CURRENT
 * value matches the outlet's APPROVED parent. Distinct from the amber "Proposed change" pill —
 * a field can be BOTH (both render side by side). Keys off the child's current value via
 * `parentVerified[field]` (server-computed pre-mask), so a masked sales reviewer still sees it.
 * Purely additive — renders nothing when not verified.
 */
function VerifiedOnParentBadge({ verified }: { verified?: boolean }): ReactNode {
  if (!verified) return null;
  return (
    <span
      data-testid="verified-on-parent-badge"
      className="ml-1.5 inline-flex items-center gap-0.5 text-[10px] font-sans font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full whitespace-nowrap align-middle"
    >
      <CheckCircle className="h-2.5 w-2.5" /> Verified on parent
    </span>
  );
}

function mapApiSalesKYC(s: ApiSalesKYC): KYCDetail {
  // Address lives on the OUTLET (captured at KYC), not ChannelPartner.
  const o = s.partner.outlets?.[0];
  return {
    id: s.id,
    partnerName: s.user.name,
    ownerName: s.partner.ownerName ?? '',
    firmName: s.partner.businessName,
    outletName:  o?.name  ?? s.partner.businessName ?? '',
    outletPhone: o?.phone ?? s.partner.phone        ?? '',
    mobile: s.user.phone,
    address: [o?.addressLine1, o?.addressLine2].filter(Boolean).join(', '),
    city: o?.city ?? '',
    state: o?.state ?? '',
    pincode: o?.pincode ?? '',
    partnerClass: '',
    status: (s.status as KYCStatus) ?? KYCStatus.SUBMITTED,
    submittedAt: s.submittedAt,
    submittedByRole: (s.user.role as KYCSubmitterRole) ?? 'SO',
    submittedByName: s.user.name,
    rejectionReason: s.rejectionReason ?? undefined,
    reKycFlags: s.reKycFlags ?? undefined,
    gstNumber: s.partner.gstNumber,
    panNumber: s.partner.panNumber,
    bankName: s.partner.bankName,
    accountNumber: s.partner.bankAccountNumber,
    ifscCode: s.partner.ifscCode,
    upiId: s.partner.upiId,
    upiCaptureMethod: effectiveUpiCaptureMethod(s.partner, s.proposedPartner as Record<string, unknown> | null | undefined),
    proposedChanges: buildProposedChanges(
      s.partner as unknown as Record<string, unknown>,
      s.partner.outlets?.[0] as Record<string, unknown> | null | undefined,
      s.proposedPartner as Record<string, unknown> | null | undefined,
      'removedRail' in s,
      asPayoutRail(s.removedRail),
    ),
    parentVerified: s.parentVerified ?? undefined,
    willLeaveGroup: s.willLeaveGroup === true,
    removedRail: asPayoutRail(s.removedRail),
    documents: (s.documents ?? []).map(mapDoc),
    photos: (s.documents ?? [])
      .filter(d => PHOTO_DOC_TYPES.has(d.documentType) && d.viewUrl)
      .map(d => ({ label: docLabel(d.documentType), url: d.viewUrl as string, documentType: d.documentType })),
    approvalHistory: [],
    fastTrack: parseFastTrack(s.fastTrack),
    noActiveApproverMessage: s.noActiveApprover === true ? (s.awaitingMessage || NO_ACTIVE_APPROVER_TEXT) : null,
    canAct: asCanAct(s.canAct),
  };
}

/** Map the backend KycStatusHistory rows (returned by GET /v1/kyc/:id) into the
 *  ApprovalEvent shape the timeline reads. No fabricated names — `by`/`role` come
 *  from the persisted approver role (history.metadata.approverRole) when present. */
interface ApiStatusHistory {
  toStatus: string;
  createdAt: string;
  notes?: string | null;
  metadata?: { stage?: string; approverRole?: string } | null;
}
// A rejection-like transition (a bounce back to the rep). RE_KYC_REQUIRED is the
// admin re-KYC of an already-APPROVED outlet — it is NOT a fresh-cycle first-approver
// rejection, so it is classified separately below (stage GIFSY, action REJECTED) and
// must never mark the FIRST_APPROVER step as rejected.
const REJECT_TO_STATUSES = new Set([
  'REJECTED', 'RESUBMISSION_REQUIRED', 'RE_UPLOAD_REQUIRED', 'RE_KYC_REQUIRED',
]);
const APPROVAL_TO_STATUSES = new Set([
  'REJECTED', 'RESUBMISSION_REQUIRED', 'RE_UPLOAD_REQUIRED', 'RE_KYC_REQUIRED',
  'PENDING_ASM_APPROVAL', 'PENDING_GIFSY', 'APPROVED',
]);
function mapStatusHistory(history: ApiStatusHistory[]): ApprovalEvent[] {
  return history
    .filter((h) => APPROVAL_TO_STATUSES.has(h.toStatus))
    .map((h) => {
      const rejected = REJECT_TO_STATUSES.has(h.toStatus);
      // Stage source of truth is the persisted metadata.stage; fall back to the
      // toStatus (an APPROVED / RE_KYC_REQUIRED transition is always a GIFSY-stage
      // event) when a legacy row has no metadata.
      const stage: ApprovalEvent['stage'] =
        h.metadata?.stage === 'GIFSY' || h.metadata?.stage === 'FIRST_APPROVER'
          ? (h.metadata.stage as ApprovalEvent['stage'])
          : h.toStatus === 'APPROVED' || h.toStatus === 'RE_KYC_REQUIRED'
            ? 'GIFSY'
            : 'FIRST_APPROVER';
      return {
        stage,
        action: (rejected ? 'REJECTED' : 'APPROVED') as ApprovalEvent['action'],
        by:    h.metadata?.approverRole ?? '',
        role:  h.metadata?.approverRole ?? '',
        timestamp: h.createdAt,
        remarks: h.notes ?? undefined,
      };
    })
    .reverse(); // backend returns newest-first; timeline reads chronologically
}

/* ─── Status config ──────────────────────────────────────────────────────────── */

const statusConfig: Partial<Record<KYCStatus, { variant: 'success' | 'warning' | 'danger' | 'info' | 'default'; label: string }>> = {
  [KYCStatus.APPROVED]:              { variant: 'success', label: 'Approved'           },
  [KYCStatus.PENDING]:               { variant: 'warning', label: 'Draft'              },
  [KYCStatus.DRAFT]:                 { variant: 'warning', label: 'Pending'            },
  [KYCStatus.SUBMITTED]:             { variant: 'info',    label: 'Submitted'          },
  [KYCStatus.UNDER_REVIEW]:          { variant: 'info',    label: 'Under Review'       },
  [KYCStatus.PENDING_SO_APPROVAL]:   { variant: 'warning', label: 'Awaiting SO'        },
  [KYCStatus.PENDING_ASM_APPROVAL]:  { variant: 'warning', label: 'Awaiting ASM'       },
  [KYCStatus.PENDING_GIFSY]:         { variant: 'info',    label: 'Awaiting Gifsy'     },
  [KYCStatus.REJECTED]:              { variant: 'danger',  label: 'Rejected'           },
  [KYCStatus.RE_UPLOAD_REQUIRED]:    { variant: 'danger',  label: 'Rejected'           },
  [KYCStatus.RESUBMISSION_REQUIRED]: { variant: 'danger',  label: 'Rejected'           },
  [KYCStatus.RE_KYC_REQUIRED]:       { variant: 'warning', label: 'Re-KYC Required'   },
};

/* ─── Helpers ────────────────────────────────────────────────────────────────── */

function relativeDate(dateStr: string): string {
  const diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 86_400_000);
  if (diff === 0)  return 'Today';
  if (diff === 1)  return 'Yesterday';
  if (diff < 30)   return `${diff} days ago`;
  const months = Math.floor(diff / 30);
  return `${months} month${months !== 1 ? 's' : ''} ago`;
}

/* ─── Approval Timeline ──────────────────────────────────────────────────────── */

// 'skipped' = the step was deliberately bypassed (GIFSY-reject fast-track skips manager approval).
type StepState = 'complete' | 'active' | 'rejected' | 'pending' | 'skipped';

interface TimelineStep {
  label:    string;
  sublabel: string;
  state:    StepState;
  testid:   string;
}

/** Return the LATEST (newest) event for a stage. approvalHistory is chronological
 *  (oldest → newest, see mapStatusHistory), so a stale prior-cycle event (e.g. an
 *  original FIRST_APPROVER APPROVED that was later re-KYC'd and rejected) can never
 *  win over the current cycle's outcome — `findLast` returns the most recent. */
function latestForStage(kyc: KYCDetail, stage: ApprovalEvent['stage']): ApprovalEvent | undefined {
  return kyc.approvalHistory.findLast((e) => e.stage === stage);
}

/** True for the Bajaj tenant slug (case/space-insensitive). */
const isBajajSlug = (slug: string | null | undefined): boolean =>
  (slug ?? '').trim().toLowerCase() === 'bajaj';

/** Map a backend UserRole string (or an already-short label) to the short reviewer
 *  label shown in the stepper. SALES_ISR (XSR) never approves, so it is not a first
 *  approver — the map covers the roles that CAN be the first approver. */
const APPROVER_ROLE_LABEL: Record<string, string> = {
  SALES_SO: 'SO', SO: 'SO',
  SALES_ASM: 'ASM', ASM: 'ASM',
  SALES_STATE_HEAD: 'RSM', RSM: 'RSM',
  SALES_HO: 'HO', HO: 'HO',
};
/** Bajaj nomenclature (docs/plans/BAJAJ-HIERARCHY-RENAME.md): the only first-approver level
 *  whose Bajaj display label differs is RSM → SM (ZNM collapses to SALES_STATE_HEAD→RSM; XSR
 *  never approves). SO/ASM/HO are identical to Deoleo. Internal codes unchanged. */
const APPROVER_ROLE_LABEL_BAJAJ: Record<string, string> = {
  SALES_SO: 'SO', SO: 'SO',
  SALES_ASM: 'ASM', ASM: 'ASM',
  SALES_STATE_HEAD: 'SM', RSM: 'SM',
  SALES_HO: 'HO', HO: 'HO',
};
/** Tenant-aware short reviewer label for a backend role / short code (Bajaj: RSM→SM). */
function approverRoleLabel(slug: string, key: string | null | undefined): string | undefined {
  return (isBajajSlug(slug) ? APPROVER_ROLE_LABEL_BAJAJ : APPROVER_ROLE_LABEL)[key ?? ''];
}

/** The SO-declaration approver designation printed on the PDF the ACTIVE approver generates, keyed by
 *  the FE role label. The authoritative designation on the stored record is the sales hierarchy level
 *  NAME (stamped by the backend into declarationData.asmDesignation and used by the read-only views);
 *  this map keeps the at-approval PDF accurate for an escalated approver without an extra fetch. */
const ASM_DESIGNATION_BY_ROLE: Record<string, string> = {
  SO:  'Sales Officer',
  ASM: 'Area Sales Manager',
  RSM: 'Regional Sales Manager',
  HO:  'Head Office',
};
/** Bajaj designations = the Bajaj hierarchy level NAMES the backend stamps for a bajaj tenant
 *  (ISR/SO/ASM/SM/ZH/NSM), so the at-approval PDF matches the authoritative DB value:
 *  SO→SO, ASM→ASM, RSM→SM, HO→NSM. Keep Deoleo's long designations unchanged. */
const ASM_DESIGNATION_BY_ROLE_BAJAJ: Record<string, string> = {
  SO:  'SO',
  ASM: 'ASM',
  RSM: 'SM',
  HO:  'NSM',
};
/** Tenant-aware at-approval approver designation for the FE short role (Bajaj: level names). */
function asmDesignationByRole(slug: string, role: string): string | undefined {
  return (isBajajSlug(slug) ? ASM_DESIGNATION_BY_ROLE_BAJAJ : ASM_DESIGNATION_BY_ROLE)[role];
}

/** Map a `PENDING_*_APPROVAL` first-approver status to the short reviewer label. */
const PENDING_STATUS_LABEL: Partial<Record<KYCStatus, string>> = {
  [KYCStatus.PENDING_SO_APPROVAL]:  'SO',
  [KYCStatus.PENDING_ASM_APPROVAL]: 'ASM',
  [KYCStatus.PENDING_RSM_APPROVAL]: 'RSM',
};
/** Bajaj: PENDING_RSM surfaces as "SM" (RSM→SM); SO/ASM unchanged. */
const PENDING_STATUS_LABEL_BAJAJ: Partial<Record<KYCStatus, string>> = {
  [KYCStatus.PENDING_SO_APPROVAL]:  'SO',
  [KYCStatus.PENDING_ASM_APPROVAL]: 'ASM',
  [KYCStatus.PENDING_RSM_APPROVAL]: 'SM',
};
/** Tenant-aware short reviewer label for a pending-approval status (Bajaj: RSM→SM). */
function pendingStatusLabel(slug: string, status: KYCStatus): string | undefined {
  return (isBajajSlug(slug) ? PENDING_STATUS_LABEL_BAJAJ : PENDING_STATUS_LABEL)[status];
}

/**
 * Resolve the first-approver step label from the ACTUAL reviewer level, not the
 * submitter (the submitter cast to KYCSubmitterRole never equals the literal 'XSR',
 * and a binary XSR→SO/else→ASM split can't express the 6-level hierarchy with
 * vacant-level skipping). Resolution order:
 *   1. Awaiting first approval → derive from the PENDING_*_APPROVAL status, which is
 *      authoritative for WHO reviews now (also makes vacant-level skipping correct — a
 *      vacant SO routes to ASM → PENDING_ASM_APPROVAL → "ASM Review", and it can't be
 *      thrown off by a stale prior-cycle event after a vacancy change).
 *   2. Acted (PENDING_GIFSY / APPROVED / REJECTED — not in PENDING_STATUS_LABEL) → map
 *      the acted FIRST_APPROVER event's persisted approverRole.
 *   3. Fallback → "SO Review" (never renders a blank label).
 */
function firstApproverLabel(kyc: KYCDetail, slug: string): string {
  const short =
    pendingStatusLabel(slug, kyc.status) ??
    approverRoleLabel(slug, latestForStage(kyc, 'FIRST_APPROVER')?.role) ??
    'SO';
  return `${short} Review`;
}

/**
 * Build the 3-step Approval Status stepper (Submitted → first-approver → Gifsy).
 *
 * The stepper must reflect the CURRENT submission's true state, not a stale prior
 * cycle. Two guards make that hold:
 *   1. Use the LATEST event per stage (findLast), never the first — a re-KYC'd
 *      outlet has an old FIRST_APPROVER APPROVED before the current REJECTED.
 *   2. Key the Gifsy step off `kyc.status`. A first-approver rejection means the
 *      current cycle never reached Gifsy, so Gifsy stays PENDING regardless of any
 *      prior-cycle Gifsy event; only a live PENDING_GIFSY status (active) or an
 *      actual Gifsy-stage rejection/approval on the current record advances it.
 *
 * Per-case outcome (step2 = first-approver, step3 = Gifsy):
 *   PENDING_SO/ASM_APPROVAL  → step2 active,   step3 pending
 *   PENDING_GIFSY            → step2 complete,  step3 active
 *   APPROVED                 → step2 complete,  step3 complete
 *   first-approver rejection → step2 rejected,  step3 pending  (the bug case)
 *     (REJECTED / RE_UPLOAD_REQUIRED / RESUBMISSION_REQUIRED / RE_KYC_REQUIRED
 *      with the latest event's stage = FIRST_APPROVER, or no first-approver
 *      approval yet on the current cycle)
 *   Gifsy rejection          → step2 complete,  step3 rejected
 */
function buildTimeline(kyc: KYCDetail, slug: string): TimelineStep[] {
  const stepFirstLabel     = firstApproverLabel(kyc, slug);
  const firstApproverEvent = latestForStage(kyc, 'FIRST_APPROVER');
  const gifsyEvent         = latestForStage(kyc, 'GIFSY');

  // Is the current record in a rejected/bounced-back state, and by which stage?
  // The LATEST recorded event's stage disambiguates who rejected (first approver vs
  // Gifsy) — a fresh first-approver rejection has firstApproverEvent.action REJECTED
  // as the newest event; a Gifsy rejection has a GIFSY-stage REJECTED newest.
  const isRejectedStatus =
    kyc.status === KYCStatus.REJECTED ||
    kyc.status === KYCStatus.RE_UPLOAD_REQUIRED ||
    kyc.status === KYCStatus.RESUBMISSION_REQUIRED ||
    kyc.status === KYCStatus.RE_KYC_REQUIRED;
  const latestEvent = kyc.approvalHistory.at(-1);
  // F4: a fast-tracked KYC went straight to Gifsy — no manager ever held it — so ANY rejection of it is
  // Gifsy's (checked BEFORE the first-approver branch; never "SO Review — Rejected" under a skipped step).
  const gifsyRejected =
    isRejectedStatus &&
    (!!kyc.fastTrack || (latestEvent?.stage === 'GIFSY' && latestEvent.action === 'REJECTED'));
  // A first-approver rejection: rejected status AND the current cycle did NOT clear
  // the first approver as its latest outcome (the newest event is a first-approver
  // rejection, or there is no first-approver approval standing for this cycle).
  const firstApproverRejected = isRejectedStatus && !gifsyRejected;

  const step1: TimelineStep = {
    label: 'Submitted',
    sublabel: `${kyc.submittedByName} · ${new Date(kyc.submittedAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' })}`,
    state: 'complete',
    testid: 'timeline-step-submitted',
  };

  // ── Step 2 — first approver (SO / ASM) ──────────────────────────────────────
  let step2State: StepState = 'pending';
  let step2Sub   = 'Pending review';
  if (kyc.fastTrack) {
    // GIFSY-reject fast-track: this resubmission went straight to Gifsy — no manager approved it.
    // Never show "Approved" / "Approved by SO" / "Rejected" here (the DRAFT→PENDING_GIFSY history row is
    // NOT an approval); say plainly that the step was not needed and why. Checked FIRST (F4).
    step2State = 'skipped';
    step2Sub   = FAST_TRACK_SKIPPED_SUBLABEL;
  } else if (firstApproverRejected) {
    step2State = 'rejected';
    step2Sub   = firstApproverEvent?.action === 'REJECTED' && firstApproverEvent.by
      ? `Rejected by ${firstApproverEvent.by}`
      : 'Rejected';
    // Prefer the current rejection remark (matches the page's rejection banner) over a
    // stale event note.
    const remark = kyc.rejectionReason ?? firstApproverEvent?.remarks;
    if (remark) step2Sub = `${step2Sub} — ${remark}`;
  } else if (gifsyRejected || kyc.status === KYCStatus.PENDING_GIFSY || kyc.status === KYCStatus.APPROVED) {
    // The current cycle cleared the first approver (it advanced to Gifsy / approved /
    // Gifsy-rejected), so the first-approver step is complete regardless of history gaps.
    step2State = 'complete';
    step2Sub   = firstApproverEvent?.action === 'APPROVED' && firstApproverEvent.by
      ? `Approved by ${firstApproverEvent.by}`
      : 'Approved';
  } else if (
    kyc.status === KYCStatus.PENDING_SO_APPROVAL ||
    kyc.status === KYCStatus.PENDING_ASM_APPROVAL ||
    kyc.status === KYCStatus.PENDING_RSM_APPROVAL
  ) {
    step2State = 'active';
    // Multi-stage (Bajaj ISR→SO→ASM): when an earlier sales level already approved and the
    // submission has CLIMBED to the next level, show both stages — "SO approved — awaiting ASM" —
    // rather than a bare "Awaiting review". Single-stage flows (and the first sales stage) have no
    // prior approval here, so they read "Awaiting review" unchanged (Deoleo byte-identical).
    const climbed =
      (kyc.status === KYCStatus.PENDING_ASM_APPROVAL || kyc.status === KYCStatus.PENDING_RSM_APPROVAL) &&
      firstApproverEvent?.action === 'APPROVED' &&
      !!firstApproverEvent.by;
    step2Sub = climbed
      ? `${approverRoleLabel(slug, firstApproverEvent.role) ?? 'SO'} approved — awaiting ${pendingStatusLabel(slug, kyc.status) ?? 'ASM'}`
      : 'Awaiting review';
  } else if (firstApproverEvent?.action === 'APPROVED') {
    // Defensive: an approved first-approver event with a non-standard status.
    step2State = 'complete';
    step2Sub   = firstApproverEvent.by ? `Approved by ${firstApproverEvent.by}` : 'Approved';
  }

  // ── Step 3 — Gifsy validation ───────────────────────────────────────────────
  // Keyed off kyc.status so a stale prior-cycle Gifsy event can never light this up
  // when the current cycle was bounced by the first approver.
  let step3State: StepState = 'pending';
  let step3Sub   = 'Pending first approval';
  if (firstApproverRejected) {
    // Current cycle never reached Gifsy — stays pending, never "Queued"/"Approved".
    step3State = 'pending';
    step3Sub   = 'Not yet reached';
  } else if (gifsyRejected) {
    step3State = 'rejected';
    const remark = kyc.rejectionReason ?? gifsyEvent?.remarks;
    step3Sub   = remark ? `Rejected — ${remark}` : 'Rejected';
  } else if (kyc.status === KYCStatus.APPROVED) {
    step3State = 'complete';
    step3Sub   = 'Approved';
  } else if (kyc.status === KYCStatus.PENDING_GIFSY) {
    step3State = 'active';
    step3Sub   = 'Under Gifsy review';
  } else if (step2State === 'complete' || step2State === 'skipped') {
    // First approver cleared (or skipped) but not yet at Gifsy (transient) — queued.
    step3Sub = 'Queued for Gifsy';
  }

  return [
    step1,
    {
      // Fast-track: no specific reviewer level applies (none acted) → a neutral label, not "SO Review".
      label: step2State === 'skipped' ? 'Manager Review' : stepFirstLabel,
      sublabel: step2Sub, state: step2State, testid: 'timeline-step-first-approver',
    },
    { label: 'Gifsy Validation',  sublabel: step3Sub, state: step3State, testid: 'timeline-step-gifsy' },
  ];
}

function StepDot({ state }: { state: StepState }) {
  if (state === 'complete') return (
    <div className="w-7 h-7 rounded-full bg-emerald-100 border-2 border-emerald-500 flex items-center justify-center shrink-0">
      <CheckCircle className="h-3.5 w-3.5 text-emerald-600" />
    </div>
  );
  if (state === 'rejected') return (
    <div className="w-7 h-7 rounded-full bg-red-100 border-2 border-red-500 flex items-center justify-center shrink-0">
      <XCircle className="h-3.5 w-3.5 text-red-600" />
    </div>
  );
  if (state === 'skipped') return (
    <div
      data-testid="step-dot-skipped"
      className="w-7 h-7 rounded-full bg-blue-50 border-2 border-dashed border-blue-400 flex items-center justify-center shrink-0"
    >
      <SkipForward className="h-3.5 w-3.5 text-blue-600" aria-hidden="true" />
    </div>
  );
  if (state === 'active') return (
    <div className="w-7 h-7 rounded-full bg-amber-100 border-2 border-amber-500 flex items-center justify-center shrink-0">
      <Clock className="h-3.5 w-3.5 text-amber-600" />
    </div>
  );
  return (
    <div className="w-7 h-7 rounded-full bg-gray-100 border-2 border-gray-300 flex items-center justify-center shrink-0">
      <div className="w-2 h-2 rounded-full bg-gray-300" />
    </div>
  );
}

function ApprovalTimeline({ kyc, slug }: { kyc: KYCDetail; slug: string }) {
  const steps = buildTimeline(kyc, slug);
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <ThumbsUp className="h-4 w-4 text-[#16a34a]" /> Approval Status
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0 pb-3">
        {steps.map((step, i) => (
          <div key={step.label} data-testid={step.testid} className="flex gap-3">
            {/* Left: dot + connector */}
            <div className="flex flex-col items-center">
              <StepDot state={step.state} />
              {i < steps.length - 1 && (
                <div className={`w-0.5 flex-1 my-1 rounded-full ${
                  step.state === 'complete' ? 'bg-emerald-300' :
                  step.state === 'rejected' ? 'bg-red-200' :
                  step.state === 'skipped'  ? 'bg-blue-200' : 'bg-gray-200'
                }`} style={{ minHeight: 20 }} />
              )}
            </div>
            {/* Right: text */}
            <div className={`pb-4 ${i === steps.length - 1 ? 'pb-0' : ''}`}>
              <p className={`text-sm font-semibold leading-tight ${
                step.state === 'complete' ? 'text-emerald-700' :
                step.state === 'rejected' ? 'text-red-700' :
                step.state === 'active'   ? 'text-amber-700' :
                step.state === 'skipped'  ? 'text-blue-700'  : 'text-gray-400'
              }`}>{step.label}</p>
              <p className="text-xs text-gray-400 mt-0.5 leading-snug">{step.sublabel}</p>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/* ─── Visibility — this period (POSM) card (D13) ──────────────────────────────── */

const VIS_STATE_LABEL: Record<CaptureUiState, { label: string; cls: string }> = {
  // Labels = the shared plain status words (CAPTURE_UI_STATE_LABELS).
  due:      { label: CAPTURE_UI_STATE_LABELS.due,      cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  awaiting: { label: CAPTURE_UI_STATE_LABELS.awaiting, cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  approved: { label: CAPTURE_UI_STATE_LABELS.approved, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  rejected: { label: CAPTURE_UI_STATE_LABELS.rejected, cls: 'bg-red-50 text-red-700 border-red-200' },
  changes_requested: { label: CAPTURE_UI_STATE_LABELS.changes_requested, cls: 'bg-orange-50 text-orange-700 border-orange-200' },
  late:     { label: CAPTURE_UI_STATE_LABELS.late,     cls: 'bg-orange-50 text-orange-700 border-orange-200' },
};

const VIS_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function visWindowLabel(w: OutletStatusWindow): string {
  const m = /^(\d{4})-(\d{2})-P\d+$/.exec(w.windowKey);
  const abbr = m ? (VIS_MONTHS[Number(m[2]) - 1] ?? '') : '';
  return `${w.startDay}–${w.endDay}${abbr ? ` ${abbr}` : ''}`;
}

/** A window still needs a capture when it is due / rejected / changes-requested / late (D7). */
function visNeedsCapture(state: CaptureUiState): boolean {
  return state === 'due' || state === 'rejected' || state === 'changes_requested' || state === 'late';
}

/**
 * "Visibility — this period" card (VISIBILITY-POSM-DESIGN.md D13): the outlet's windows
 * this month, each with its status, plus a Capture CTA (redirect preselected to this
 * outlet) when a current window is due / missing / rejected. In scope = the backend's single
 * rule (the one submit enforces), so the button never leads to a refused capture. An outlet
 * that is NOT in scope shows no button, only the plain reason (e.g. "not KYC-approved yet").
 * Self-hides when the feature/photo-mode is off, or before data loads.
 * Visibility campaigns tenants (TWO CAPTURE STREAMS, owner 2027-01-01): when the standing status lists live
 * `campaigns`, each is read too and the card shows one section per stream ("Standing" + each campaign's name), each with
 * its own windows / status / Capture button (`&campaignId=` for a campaign stream). A campaign-only outlet (standing
 * not in scope) shows only its campaign section(s). No `campaigns` key (Bajaj) → exactly the single card of before.
 */
function VisibilityPeriodCard({ outletId, enabled }: { outletId: string; enabled: boolean }) {
  const [streams, setStreams] = useState<VisStream[] | null>(null);

  useEffect(() => {
    if (!enabled || !outletId) { setStreams(null); return; }
    let cancelled = false;
    (async () => {
      try {
        // The STANDING stream — on every tenant exactly the request of before (no campaignId).
        const r = await visibilityApi.getOutletStatus(outletId);
        if (cancelled) return;
        if (!r.success) { setStreams(null); return; }
        const standing = toVisStream(r.data, 'standing', null);
        // Visibility campaigns tenants only: every live campaign of the outlet this month is a stream of its own.
        // No `campaigns` key (Bajaj, switch off) or none live → the single card of before.
        const campaigns = Array.isArray(r.data.campaigns) ? r.data.campaigns : [];
        if (campaigns.length === 0) { setStreams([standing]); return; }
        const results = await Promise.all(
          campaigns.map((c) => visibilityApi.getOutletStatus(outletId, c.id).catch(() => null)),
        );
        if (cancelled) return;
        const list: VisStream[] = [];
        // A campaign-only outlet's standing call is "not in scope" (its capture lives under the campaign) → no
        // standing section at all (never a scary refusal next to a capturable campaign).
        if (standing.inScope) list.push({ ...standing, label: 'Standing' });
        campaigns.forEach((c, i) => {
          const res = results[i];
          if (res && res.success) list.push(toVisStream(res.data, c.id, c.name, c.id));
          // A failed read is SAID in its section — never silently dropped.
          else list.push({ key: c.id, campaignId: c.id, label: c.name, inScope: false, notInScopeReason: null, canCapture: false, windows: [], loadFailed: true });
        });
        setStreams(list);
      } catch {
        if (!cancelled) setStreams(null);
      }
    })();
    return () => { cancelled = true; };
  }, [outletId, enabled]);

  if (!enabled || !streams) return null;

  // Single stream (Bajaj / every tenant without a live campaign for this outlet): exactly the card of before.
  if (streams.length === 1 && streams[0].label === null) {
    const s = streams[0];
    // Not in scope: no capture button — say why in plain words (never a button that leads to a refusal).
    if (!s.inScope) {
      if (!s.notInScopeReason) return null;
      return (
        <Card data-testid="visibility-period-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <Camera className="h-4 w-4 text-gray-400" /> Visibility — this period
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0 pb-3">
            <p className="text-xs text-gray-600" data-testid="visibility-not-in-scope">
              {s.notInScopeReason}
            </p>
          </CardContent>
        </Card>
      );
    }
    if (s.windows.length === 0) return null;
    return (
      <Card data-testid="visibility-period-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Camera className="h-4 w-4 text-[var(--brand-primary)]" /> Visibility — this period
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0 pb-3 space-y-2">
          <VisibilityStreamBody outletId={outletId} stream={s} />
        </CardContent>
      </Card>
    );
  }

  // Campaigns tenant, outlet in ≥ 1 live campaign: one section per stream ("Standing" / the campaign's name), each with
  // its own windows / status / capture button. A section with nothing to show (no windows, no reason) is left out.
  const shown = streams.filter((s) => s.loadFailed || (s.inScope ? s.windows.length > 0 : !!s.notInScopeReason));
  if (shown.length === 0) return null;
  return (
    <Card data-testid="visibility-period-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Camera className="h-4 w-4 text-[var(--brand-primary)]" /> Visibility — this period
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0 pb-3 space-y-3">
        {shown.map((s, i) => (
          <section
            key={s.key}
            data-testid={`visibility-stream-${s.key}`}
            aria-label={s.label ?? undefined}
            className={`space-y-2 ${i > 0 ? 'border-t border-gray-100 pt-3' : ''}`}
          >
            <p className="text-[11px] font-semibold text-gray-700" data-testid={`visibility-stream-label-${s.key}`}>{s.label}</p>
            {s.loadFailed ? (
              <p className="text-xs text-red-600" role="alert" data-testid={`visibility-stream-error-${s.key}`}>
                Couldn&apos;t load this campaign&apos;s visibility status. Reload the page to try again.
              </p>
            ) : !s.inScope ? (
              <p className="text-xs text-gray-600" data-testid={`visibility-not-in-scope-${s.key}`}>{s.notInScopeReason}</p>
            ) : (
              <VisibilityStreamBody outletId={outletId} stream={s} />
            )}
          </section>
        ))}
      </CardContent>
    </Card>
  );
}

/** One capture stream of the outlet's visibility card: the standing stream, or one live campaign's stream. */
interface VisStream {
  /** 'standing' | the campaign id. */
  key: string;
  /** Campaign streams only — the stream the status / capture link is for. Undefined = standing. */
  campaignId?: string;
  /** Section heading ("Standing" / the campaign name); null on a single-stream card (the card of before). */
  label: string | null;
  inScope: boolean;
  notInScopeReason: string | null;
  canCapture: boolean;
  windows: OutletStatusWindow[];
  /** This stream's status read failed (campaign streams only). */
  loadFailed?: boolean;
}

function toVisStream(d: OutletStatusResponse, key: string, label: string | null, campaignId?: string): VisStream {
  return {
    key,
    campaignId,
    label,
    inScope: d.inScope,
    // Not applicable at all (e.g. a wholesaler — type / programme never covered): hide entirely (owner 2026-11-21).
    // Temporary blocks (KYC pending, parked…) still show their reason.
    notInScopeReason: d.inScope || d.notApplicable ? null : d.notInScopeReason ?? null,
    canCapture: d.canCapture,
    windows: d.windows ?? [],
  };
}

/**
 * The windows / status / photos / Capture button of ONE in-scope stream. Standing-stream test ids are those of before;
 * a campaign stream's carry a `-<campaignId>` suffix (the same window key exists in both streams).
 */
function VisibilityStreamBody({ outletId, stream }: { outletId: string; stream: VisStream }) {
  const { windows, canCapture, campaignId } = stream;
  const sfx = campaignId ? `-${campaignId}` : '';
  // Sales photo view (tenant-scoped): the window whose photo is open full-screen, and which photo.
  const [viewer, setViewer] = useState<{ windowKey: string; index: number } | null>(null);

  // Effective display state: a per-photo CHANGES_REQUESTED capture maps to 'changes_requested'
  // (robust to either backend windowState mapping, via the capture status).
  const effState = (w: OutletStatusWindow): CaptureUiState =>
    isChangesRequested({ status: w.status, windowState: w.state }) ? 'changes_requested' : w.state;
  const needsCapture = canCapture && windows.some((w) => !w.closed && visNeedsCapture(effState(w)));

  // The photo strip's photos for a window: its capture photos minus the ones already shown beside their reason
  // (rejectionPhotos). null when nothing is left (the strip is then not shown at all — never "No photos").
  const stripPhotos = (w: OutletStatusWindow) => {
    if (!w.photos) return null;
    const beside = new Set((w.rejectionPhotos ?? []).map((p) => p.fieldId));
    if (beside.size === 0) return w.photos;
    const rest = w.photos.photos.filter((p) => !beside.has(p.fieldId));
    return rest.length > 0 ? { ...w.photos, photos: rest } : null;
  };

  return (
    <>
        {windows.map((w) => {
          const cfg = VIS_STATE_LABEL[effState(w)];
          const chip = (
            <div key={w.windowKey} className="flex items-center gap-2">
              <span className="text-xs text-gray-600 flex-1">{visWindowLabel(w)}</span>
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${cfg.cls}`}>
                {cfg.label}
              </span>
            </div>
          );
          // Rejected / needs re-take: why, under the chip. Any other status → exactly the row of before.
          // Each reason appears ONCE per card: with the photo strip on, the strip lists the per-photo reasons (so the
          // note gives only the headline) and the note gives the whole-capture reason (so the strip does not).
          const sentBack = w.status === 'REJECTED' || w.status === 'CHANGES_REQUESTED';
          const stripShown = !!w.photos && w.photos.photos.length > 0;
          // Photo beside the reason (owner 2026-12-22): when the backend sent the sent-back photos, the note shows each
          // reason NEXT TO its photo (+ previous attempts) — the strip then lists no reasons of its own.
          const besideReason = sentBack && (w.rejectionPhotos?.length ?? 0) > 0;
          const row = sentBack ? (
            <div key={w.windowKey} className="space-y-0.5">
              {chip}
              <VisibilityRejectionNote row={w} hidePhotoList={stripShown && !besideReason} testId={`visibility-reason-${w.windowKey}${sfx}`} />
            </div>
          ) : chip;
          // Sales photo view — only when the backend sent this window's photos (tenant + level allow it);
          // otherwise exactly the row of before.
          if (!w.photos) return row;
          // Each photo appears ONCE: the rejected ones sit beside their reason in the note, the strip shows the rest.
          const photos = stripPhotos(w);
          if (!photos) return row;
          return (
            <div key={w.windowKey} className="space-y-1.5">
              {row}
              <SalesPhotoThumbStrip
                data={photos}
                testId={`visibility-photos-${w.windowKey}${sfx}`}
                hideCaptureReason={w.status === 'REJECTED'}
                hidePhotoReasons={besideReason}
                onOpen={(index) => setViewer({ windowKey: w.windowKey, index })}
              />
            </div>
          );
        })}
        {viewer && (() => {
          const win = windows.find((x) => x.windowKey === viewer.windowKey);
          const data = win ? stripPhotos(win) : null;
          if (!data || data.photos.length === 0) return null;
          return (
            <SalesPhotoLightbox
              photos={data.photos}
              index={viewer.index}
              onIndexChange={(index) => setViewer({ windowKey: viewer.windowKey, index })}
              onClose={() => setViewer(null)}
              windowClosed={data.windowClosed}
              captureReason={data.captureReason}
            />
          );
        })()}
        {needsCapture && (
          // A campaign stream opens ITS row of the capture list (`&campaignId=`); standing / Bajaj → the link of before.
          <Link
            href={`/sales/visibility?outletId=${encodeURIComponent(outletId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ''}`}
            className="block pt-1"
          >
            <Button variant="primary" className="w-full justify-center gap-2 py-2.5 text-sm" data-testid={`visibility-capture-cta${sfx}`}>
              <Camera className="h-4 w-4" />
              Capture Visibility
            </Button>
          </Link>
        )}
    </>
  );
}

/* ─── Target vs Achievement (per-outlet) card ─────────────────────────────────── */

interface OutletKpiCol { code: string; name: string; unit: string; isPrimary: boolean; order?: number; rollup?: 'SUM' | 'OUTLET_COUNT'; }
interface OutletKpiVal { target: number | null; achieved: number | null; pace: number | null }
interface OutletTargetsResponse {
  kpiColumns: OutletKpiCol[];
  rows: { outletCode: string; kpis: Record<string, OutletKpiVal> }[];
}


/**
 * Per-outlet Target vs Achievement — the same primary-bar + KPI-grid the Outlets cards view
 * shows, scoped to THIS outlet (fetched from /api/sales/outlet-targets for the current IST
 * month, row picked by outletCode). Self-hides when the outlet has no code, the fetch fails,
 * or no KPI has a target/achieved this month. This is a per-OUTLET view, so an OUTLET_COUNT
 * roll-up KPI still shows the outlet's own raw achieved/target (the roll-up only changes the
 * team/dashboard aggregates, never a single outlet's value).
 */
function TargetAchievementCard({ outletCode }: { outletCode: string }) {
  const [cols, setCols] = useState<OutletKpiCol[] | null>(null);
  const [kpis, setKpis] = useState<Record<string, OutletKpiVal>>({});
  // The number rules (neutral "so far" for target-less KPIs, targeted headline) apply to EVERY tenant
  // (owner 2026-11-28) — no tenant-flag read here any more.

  useEffect(() => {
    if (!outletCode) { setCols(null); return; }
    let cancelled = false;
    // Shared + de-duplicated (lib/cached-reads.ts): the sibling card asks for the same month.
    getOutletTargets<OutletTargetsResponse>(istMonthKey(new Date()))
      .then((body) => {
        if (cancelled) return;
        if (!body?.success) { setCols(null); return; }
        const data = body.data as OutletTargetsResponse;
        const row = (data.rows ?? []).find((x) => x.outletCode === outletCode);
        setCols(data.kpiColumns ?? []);
        setKpis(row?.kpis ?? {});
      })
      .catch(() => { if (!cancelled) setCols(null); });
    return () => { cancelled = true; };
  }, [outletCode]);

  if (!cols) return null;
  // Hide entirely when this outlet has no target/achieved for any KPI this month.
  const hasAny = cols.some((c) => {
    const k = kpis[c.code];
    return k && (k.target != null || k.achieved != null);
  });
  if (!hasAny) return null;

  // Headline the first TARGETED KPI (flagged primary first) — same pick as the partner dashboard/Targets page.
  const targeted = (c: { code: string }) => { const k = kpis[c.code]; return k?.target != null && k.target > 0; };
  // Number rules for EVERY tenant (owner 2026-11-28): the headline is the first TARGETED KPI.
  const primary = cols.find((c) => c.isPrimary && targeted(c)) ?? cols.find(targeted) ?? getPrimaryParam(cols);
  // Exclude the ACTUAL headline KPI by code (not by isPrimary): getPrimaryParam falls back to
  // cols[0] when no KPI is flagged primary, so filtering on !isPrimary would render cols[0] twice.
  const others  = cols.filter((c) => c.code !== primary?.code);
  const pk      = primary ? kpis[primary.code] : undefined;
  // Display-only (lib/target-display): % floored from exact values — never 100 while short.
  const pPct    = primary && pk?.target ? displayPct(pk.achieved ?? 0, pk.target) : 0;
  // A KPI with NO target this month (null / ≤ 0 — e.g. Bajaj SAMT's NON ADHO eligibility-gate KPI) has
  // nothing to be behind on: it renders a neutral grey "₹2.8K so far" (or "—" with no sales data) — no
  // "/–", no % pill, no bar. A red "0%" read as "you have done nothing" (owner 2026-11-15).
  // Every tenant (owner 2026-11-28): a KPI with no target is the neutral "so far" figure, never a red 0%.
  const hasTgt  = (k: OutletKpiVal | undefined) => k?.target != null && k.target > 0;

  return (
    <Card data-testid="target-achievement-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Target className="h-4 w-4 text-[var(--brand-primary)]" /> Target Achievement
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0 pb-3">
        {primary && pk && !hasTgt(pk) && (
          <div className="pb-2.5 flex items-center justify-between" data-testid={`kpi-no-target-${primary.code}`}>
            <span className="text-[11px] font-semibold text-gray-600">{primary.name}</span>
            <span className="text-[13px] font-semibold text-gray-500">{fmtSoFar(pk.achieved, primary.unit)}</span>
          </div>
        )}
        {primary && pk && hasTgt(pk) && (
          <div className="pb-2.5">
            {/* flex-wrap: at 360 px the figures drop below the KPI name instead of squeezing it. */}
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1" data-testid="kpi-primary-row">
              <span className="text-[11px] font-semibold text-gray-600 min-w-0">{primary.name}</span>
              <div className="flex items-center gap-1.5 ml-auto">
                <span className="text-[14px] font-bold text-gray-800">
                  {(pk.achieved) === null || (pk.achieved) === undefined
                    ? <span className="text-[13px] font-semibold text-gray-400">{formatPairLine(null, pk.target, primary.unit)}</span>
                    : <>{fmtAchieved(pk.achieved, primary.unit, pk.target)}<span className="text-[12px] text-gray-400 font-normal"> /{fmtTargetWithUnit(pk.target, primary.unit, pk.achieved)}</span></>}
                </span>
                {/* No sales data → no red 0% pill / bar; the pair line says "No sales yet · target X" once (round-4 #3, round-9 #7). */}
                {pk.achieved !== null && pk.achieved !== undefined && (
                  <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${pctBg(pPct)}`}>{pPct}%</span>
                )}
              </div>
            </div>
            {pk.achieved !== null && pk.achieved !== undefined && (
              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                <div className={`h-full rounded-full ${pctBarColor(pPct)}`} style={{ width: `${Math.max(0, Math.min(pPct, 100))}%` }} />
              </div>
            )}
            <TargetStatusLine target={pk.target} achieved={pk.achieved} unit={primary.unit} variant="primary"
              className="mt-1.5" testId={`kpi-status-${primary.code}`} />
          </div>
        )}
        {others.length > 0 && (
          <div className={`grid grid-cols-2 gap-x-3 gap-y-3 ${primary && pk ? 'border-t border-gray-100 pt-2.5' : ''}`}>
            {others.map((c) => {
              const k  = kpis[c.code];
              if (!hasTgt(k)) {
                return (
                  <div key={c.code} className="border-l-[3px] border-gray-200 pl-2" data-testid={`kpi-no-target-${c.code}`}>
                    <p className="text-[11px] font-semibold text-gray-600 truncate leading-tight">{c.name}</p>
                    <p className="text-[13px] font-semibold text-gray-500 leading-tight mt-0.5">{fmtSoFar(k?.achieved ?? null, c.unit)}</p>
                  </div>
                );
              }
              const pp = k?.target ? displayPct(k.achieved ?? 0, k.target) : 0;
              return (
                <div key={c.code} className="border-l-[3px] border-gray-200 pl-2">
                  <p className="text-[11px] font-semibold text-gray-600 truncate leading-tight">{c.name}</p>
                  <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 mt-0.5" data-testid={`kpi-tile-figures-${c.code}`}>
                    <p className="text-[15px] font-bold text-gray-900 leading-tight min-w-0">
                      {/* No sales data → the shared pair line "No sales yet · target X" (round-8 #6), never "—/X". */}
                      {(k?.achieved) === null || (k?.achieved) === undefined
                        ? <span className="text-[13px] font-semibold text-gray-400">{formatPairLine(null, k?.target ?? null, c.unit)}</span>
                        : <>
                      {fmtAchieved(k?.achieved ?? null, c.unit, k?.target)}
                      <span className="text-[12px] font-semibold text-gray-500"> /{fmtTarget(k?.target ?? null, c.unit, k?.achieved)}</span>
                        </>}
                    </p>
                    {k?.achieved !== null && k?.achieved !== undefined && (
                      <span className={`text-[12px] font-bold px-1.5 py-0.5 rounded-full ${pctBg(pp)}`}>{pp}%</span>
                    )}
                  </div>
                  <TargetStatusLine target={k?.target} achieved={k?.achieved} unit={c.unit}
                    className="mt-0.5" testId={`kpi-status-${c.code}`} />
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ─── Target vs. Achievement trend (per-outlet, historical) ───────────────────── */

/**
 * 6-month Target-vs-Achievement trend for THIS outlet (raw SUM series) with a KPI filter —
 * the same chart the dashboard shows, scoped to one outlet via GET /sales/target-trend?outlet=.
 * The caller gates on outletCode; self-hides when the outlet has no targets this month.
 */
function OutletTrendCard({ outletCode }: { outletCode: string }) {
  const [kpiCols, setKpiCols] = useState<OutletKpiCol[] | null>(null);
  const [hasAny, setHasAny] = useState(false);
  const [kpi, setKpi] = useState('');
  const [trend, setTrend] = useState<TargetTrendResult | null>(null);

  // KPI list (dropdown) + whether this outlet has any target this month (drives the self-hide,
  // so this card appears/disappears together with the per-month Target Achievement card).
  useEffect(() => {
    if (!outletCode) { setKpiCols(null); return; }
    let cancelled = false;
    // Shared + de-duplicated (lib/cached-reads.ts): the sibling card asks for the same month.
    getOutletTargets<OutletTargetsResponse>(istMonthKey(new Date()))
      .then((body) => {
        if (cancelled) return;
        if (!body?.success) { setKpiCols(null); return; }
        const data = body.data as OutletTargetsResponse;
        const row = (data.rows ?? []).find((x) => x.outletCode === outletCode);
        setKpiCols(data.kpiColumns ?? []);
        setHasAny(!!row && Object.values(row.kpis ?? {}).some((k) => k.target != null || k.achieved != null));
      })
      .catch(() => { if (!cancelled) setKpiCols(null); });
    return () => { cancelled = true; };
  }, [outletCode]);

  // The selected KPI's 6-month series for THIS outlet (backend forces SUM for a single outlet).
  useEffect(() => {
    if (!outletCode) { setTrend(null); return; }
    let cancelled = false;
    fetchTargetTrend(kpi || undefined, undefined, outletCode)
      .then((r) => { if (!cancelled) setTrend(r); })
      .catch(() => { if (!cancelled) setTrend(null); });
    return () => { cancelled = true; };
  }, [outletCode, kpi]);

  if (!kpiCols || !hasAny) return null;

  return (
    <Card data-testid="outlet-trend-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <TrendingUp className="h-4 w-4 text-[var(--brand-primary)]" /> Target vs. Achievement
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2 mt-2">
          <div className="relative shrink-0">
            <select
              value={kpi}
              onChange={(e) => setKpi(e.target.value)}
              className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${kpi !== '' ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'}`}
            >
              <option value="">Primary KPI</option>
              {kpiCols.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${kpi !== '' ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </div>
        </div>
        <p className="text-xs text-gray-400 mt-1">
          Last 6 months · {trend?.kpiName ?? 'Primary KPI'}
        </p>
      </CardHeader>
      <CardContent className="px-2 pb-3">
        <TargetTrendChart trend={trend?.trend ?? []} unit={trend?.unit ?? ''} emptyText="No target history yet for this outlet." />
      </CardContent>
    </Card>
  );
}

/* ─── Immediate reportee (manager-only "whom to call") row ─────────────────────── */

/**
 * Manager-only contact line on the outlet-detail view: the viewer's IMMEDIATE REPORTEE for this
 * outlet — the direct report through whom the chain of command reaches the outlet's assigned rep —
 * so a reviewer knows whom to call to action it. Fetches GET /api/sales/outlet-reportee?outletId=
 * and renders a compact "{designation}: {name}" row (the reportee's sales designation, e.g.
 * "SO: …"/"ASM: …"; falls back to "Contact: {name}" when the backend returns no designation)
 * with a tap-to-call link when a phone is present.
 *
 * Renders NOTHING when the backend resolves no reportee (null) — a leaf/ISR view, an outlet
 * outside the viewer's chain, a missing phone-free name, or a failed fetch — so an ISR/leaf view
 * and every out-of-chain outlet stay byte-identical. The caller additionally gates on
 * hasTeamView(role) so a leaf role never even fetches; the backend is the authoritative guard.
 */
function ImmediateReporteeRow({ outletId }: { outletId: string }) {
  const [reportee, setReportee] = useState<{ name: string; phone: string; designation?: string | null } | null>(null);

  useEffect(() => {
    if (!outletId) { setReportee(null); return; }
    let cancelled = false;
    fetch(`/api/sales/outlet-reportee?outletId=${encodeURIComponent(outletId)}`)
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return;
        setReportee(body?.success ? (body.data?.immediateReportee ?? null) : null);
      })
      .catch(() => { if (!cancelled) setReportee(null); });
    return () => { cancelled = true; };
  }, [outletId]);

  // Null reportee (or a nameless one) → render nothing: no empty row.
  if (!reportee || !reportee.name) return null;

  return (
    <div
      data-testid="immediate-reportee-row"
      className="flex items-center gap-2 text-xs text-gray-600 pl-11 -mt-1"
    >
      <Users className="h-3.5 w-3.5 text-gray-400 shrink-0" />
      <span className="text-gray-500 shrink-0 whitespace-nowrap">{reportee.designation?.trim() ? `${reportee.designation}:` : 'Contact:'}</span>
      <span className="font-semibold text-gray-700 truncate min-w-0">{reportee.name}</span>
      {reportee.phone && (
        <a
          href={`tel:${reportee.phone}`}
          data-testid="immediate-reportee-call"
          className="flex items-center gap-1 text-[var(--brand-primary)] font-semibold shrink-0"
        >
          <Phone className="h-3 w-3" />
          {reportee.phone}
        </a>
      )}
    </div>
  );
}

/* ─── Rejection modal ────────────────────────────────────────────────────────── */

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function SalesKYCDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id }        = use(params);
  const slug          = useClientConfig().slug;
  const router        = useRouter();
  const [kyc,     setKyc]     = useState<KYCDetail | null>(null);
  const [loadingKyc, setLoadingKyc] = useState(true);

  const [approving,         setApproving]         = useState(false);
  const [showRejectModal,   setShowRejectModal]   = useState(false);
  const [actionError,       setActionError]       = useState<string | null>(null);
  // SO Declaration variant — the ASM signs the declaration at first-approve.
  const asmSigRef = useRef<SignaturePadHandle>(null);
  const [asmHasSigned, setAsmHasSigned] = useState(false);
  const [asmConfirmed, setAsmConfirmed] = useState(false);
  const [role,              setRoleState]         = useState<string>('SO');
  const [detailsOpen,       setDetailsOpen]       = useState(false);
  // SO Declaration collapse (approved outlets only — it becomes reference material, tucked
  // away as a collapsed last card; default closed).
  const [declOpen,          setDeclOpen]          = useState(false);
  const [photoLightboxIndex, setPhotoLightboxIndex] = useState<number | null>(null);
  // Inline document preview (PDF → iframe, image → img) via a blob URL — mirrors the
  // Gifsy reviewer so a rep can preview any doc in-page, not only in a new tab.
  const [docPreview, setDocPreview] = useState<{ blobUrl: string; label: string; isPdf: boolean } | null>(null);
  const closeDocPreview = () =>
    setDocPreview((p) => { if (p) URL.revokeObjectURL(p.blobUrl); return null; });
  const previewDoc = (doc: KYCDoc) => {
    if (!doc.viewUrl) return;
    const b = dataUrlToBlob(doc.viewUrl);
    if (b && (b.mime === 'application/pdf' || b.mime.startsWith('image/'))) {
      setDocPreview({ blobUrl: b.url, label: doc.label, isPdf: b.mime === 'application/pdf' });
      return;
    }
    if (b) URL.revokeObjectURL(b.url); // non-previewable → fall back to a new tab
    openDocument(doc.viewUrl);
  };
  // Settings are SERVER-sourced and reactive — reflects the tenant after /me hydrates.
  const settings = useGifsySettings();
  // Authoritative DB flag for the visibility workflow (TenantService.resolveVisibilityCaptureMode),
  // delivered via the server settings block (/me + /settings) so SALES roles can read it — the
  // /admin/settings/config endpoint is admin-only and would 403 for sales, defaulting wrongly.
  const captureMode = settings.visibilityCaptureMode ?? 'PHOTO_APPROVAL';

  useEffect(() => {
    setRoleState(getRole());
  }, []);

  /* ── Fetch KYC from API (reusable — re-run after approve/reject to reflect the
   *    authoritative persisted status + history, never an optimistic local guess) ── */
  const loadKyc = useCallback(async () => {
    setLoadingKyc(true);
    try {
      const r = await fetch(`/api/kyc/${id}`);
      const json = await r.json();
      if (json.success && json.data?.submission) {
        const s = json.data.submission;
        setKyc({
          id:              s.id,
          outletId:        s.partner?.outlets?.[0]?.id ?? '',
          outletCode:      s.partner?.outlets?.[0]?.outletCode ?? '',
          // outletType.code is DISPLAY-ONLY (reviewer context). The "Redeem for Outlet" gate no
          // longer keys off it — it reads the backend-computed salesRedeemEnabled below.
          outletType:      s.partner?.outlets?.[0]?.outletType?.code ?? undefined,
          // Per-outlet-type "Redeem for Outlet" eligibility, computed by the backend
          // (OutletTypeClientConfig.salesAssistedRedeemEnabled, preserve-today default). Drives the
          // redeem-button gate — settings-driven per outlet type, NOT hardcoded to a role.
          salesRedeemEnabled: s.salesRedeemEnabled ?? false,
          // Outlet-master mandated payout method (primary outlet), for reviewer verification.
          requiredPaymentType: s.partner?.outlets?.[0]?.requiredPaymentType ?? undefined,
          partnerName:     s.user?.name                       ?? '',
          // OWNER/contact-person name — captured in the KYC form, validated by the
          // Gifsy reviewer against the submitted PAN/Aadhaar. Distinct from the rep
          // (partnerName/submittedByName) and from the store/outlet name (title).
          ownerName:       s.partner?.ownerName               ?? '',
          firmName:        s.partner?.businessName            ?? '',
          // Identity = the OUTLET (name/phone), not the rep. submittedByName below stays the rep.
          outletName:      s.partner?.outlets?.[0]?.name      ?? s.partner?.businessName ?? '',
          outletPhone:     s.partner?.outlets?.[0]?.phone     ?? s.partner?.phone        ?? '',
          mobile:          s.user?.phone                      ?? '',
          // Address lives on the OUTLET (captured at KYC), not ChannelPartner.
          address:         [s.partner?.outlets?.[0]?.addressLine1, s.partner?.outlets?.[0]?.addressLine2].filter(Boolean).join(', '),
          city:            s.partner?.outlets?.[0]?.city       ?? '',
          state:           s.partner?.outlets?.[0]?.state      ?? '',
          pincode:         s.partner?.outlets?.[0]?.pincode    ?? '',
          // Geo captured during KYC (lives on the submission, not the outlet).
          boardGeo:        parseGeo(s.boardPhotoLat, s.boardPhotoLng),
          paymentGeo:      parseGeo(s.paymentLat, s.paymentLng),
          // Outlet-master geo-fence flag (Bajaj-only; null for non-gated tenants → not rendered).
          geoFenceStatus:  (s.geoFenceStatus as 'OK' | 'UNVERIFIABLE' | null | undefined) ?? null,
          geoFenceDistanceM: (s.geoFenceDistanceM as number | null | undefined) ?? null,
          partnerClass:    '',
          status:          (s.status as KYCStatus)            ?? KYCStatus.SUBMITTED,
          submittedAt:     s.submittedAt                      ?? new Date().toISOString(),
          submittedByRole: (s.user?.role as KYCSubmitterRole) ?? 'SO',
          submittedByName: s.user?.name                       ?? '',
          rejectionReason: s.rejectionReason                  ?? undefined,
          addressNameMismatch: s.addressNameMismatch === true,
          reKycFlags:      s.reKycFlags                        ?? undefined,
          reKycNotOnFile:  s.reKycNotOnFile                    ?? undefined,
          payoutMissingAfterApproval: s.payoutMissingAfterApproval === true,
          payoutNotOnFile: s.payoutNotOnFile === true,
          gstNumber:       s.partner?.gstNumber,
          panNumber:       s.partner?.panNumber,
          bankName:        s.partner?.bankName,
          accountNumber:   s.partner?.bankAccountNumber,
          ifscCode:        s.partner?.ifscCode,
          upiId:           s.partner?.upiId,
          upiCaptureMethod: effectiveUpiCaptureMethod(s.partner, s.proposedPartner),
          // Re-KYC (stage-at-approval): the live partner above still holds the OLD values;
          // diff the proposed patch so the reviewer sees WHAT they are approving (§ money path).
          // Address is diffed against the outlet (outlets[0]), not the partner scalars.
          // R10: when the backend sends `removedRail` it is authoritative for removals (per-field
          // "Will be removed" rows are filtered to that rail → never contradict the notice).
          proposedChanges: buildProposedChanges(
            s.partner, s.partner?.outlets?.[0], s.proposedPartner,
            'removedRail' in s, asPayoutRail(s.removedRail),
            // Sub-Stockist only: a staged `gstNumber: null` is a GSTIN clear the approval applies → a removal row.
            s.kycPolicy === 'SUBSTOCKIST',
          ),
          // Wave-3 grouped child: per-field match-with-approved-parent flags (drives the badge).
          parentVerified:  s.parentVerified ?? undefined,
          // Wave-4 group-leave: approving this re-KYC's differing PAN detaches the outlet
          // from its owner group (drives the group-leave warning banner).
          willLeaveGroup:  s.willLeaveGroup === true,
          // R10: the rail approval removes → value-free notice (shown even when values are hidden).
          removedRail:     asPayoutRail(s.removedRail),
          outletPendingKyc: asPendingKyc(s.outletPendingKyc),
          documents:       (s.documents ?? []).map(mapDoc),
          // Store/owner photos are rendered as images; everything else lists as a doc row.
          photos:          (s.documents ?? [])
            .filter((d: { documentType: string; viewUrl?: string | null }) =>
              PHOTO_DOC_TYPES.has(d.documentType) && d.viewUrl)
            .map((d: { documentType: string; viewUrl?: string | null }) => ({
              label: docLabel(d.documentType),
              url:   d.viewUrl as string,
              documentType: d.documentType,
            })),
          approvalHistory: mapStatusHistory(s.statusHistory ?? []),
          // SO Declaration variant — surfaced straight from the submission columns.
          kycVariant:      (s.kycVariant as 'STANDARD' | 'SO_DECLARATION' | undefined) ?? 'STANDARD',
          declarationData: (s.declarationData as SoDeclarationDataSnapshot | null) ?? null,
          soSignatureViewUrl: (s.soSignatureViewUrl as string | null | undefined) ?? null,
          asmSignatureViewUrl: (s.asmSignatureViewUrl as string | null | undefined) ?? null,
          // GIFSY-reject fast-track: manager approval was skipped (drives the timeline + note).
          fastTrack:       parseFastTrack(s.fastTrack),
          // Live hierarchy (2026-12-22): the server's verdict that THIS caller is the live approver + the loud
          // no-approver state (one text everywhere).
          canAct:          asCanAct(s.canAct),
          noActiveApproverMessage: s.noActiveApprover === true ? (s.awaitingMessage || NO_ACTIVE_APPROVER_TEXT) : null,
          // Government Registration Document (flag-ON tenants only; absent key → null → today's rendering).
          govRegistration: parseGovRegistration(s.govRegistration),
        });
      }
    } catch {
      /* leave kyc null → the not-found UI renders */
    } finally {
      setLoadingKyc(false);
    }
  }, [id]);

  useEffect(() => { void loadKyc(); }, [loadKyc]);

  // A re-KYC with staged identity/payout changes: auto-open the (default-closed) details
  // panel so the reviewer sees the proposed-vs-current values without hunting for them.
  useEffect(() => {
    if (kyc?.proposedChanges) setDetailsOpen(true);
  }, [kyc?.proposedChanges]);

  // Wave-4 group-leave: a re-KYC whose approval detaches the outlet from its owner group
  // (proposed PAN differs from the group PAN) — auto-open the details panel too so the
  // reviewer sees the PAN change driving the detach.
  useEffect(() => {
    if (kyc?.willLeaveGroup) setDetailsOpen(true);
  }, [kyc?.willLeaveGroup]);

  if (loadingKyc) {
    // Same skeleton as ./loading.tsx — one continuous loading state from tap to content.
    return <OutletDetailSkeleton />;
  }

  if (!kyc) {
    return (
      <div className="flex flex-col items-center justify-center py-20 gap-4">
        <AlertTriangle className="h-10 w-10 text-amber-400" />
        <p className="text-gray-500 text-sm">KYC record not found</p>
        <Link href="/sales/kyc"><Button variant="outline" size="sm">← Back to KYC List</Button></Link>
      </div>
    );
  }

  const statusCfg = statusConfig[kyc.status];
  const isApproved = kyc.status === KYCStatus.APPROVED;

  /* ── Who can act on this entry? ── */
  // The routed first-approver can act at ANY level the reporting chain escalated to (skip-vacant):
  // SO → ASM → RSM/State-Head. Mirrors the backend `canFirstApprove` (SALES_STATE_HEAD ↔
  // PENDING_RSM_APPROVAL) so an escalated approver (e.g. ASM vacant → RSM) can actually sign off,
  // not just see the queue. Applies to STANDARD and SO Declaration alike.
  // Live hierarchy (2026-12-22): the SERVER says whether this caller is the live approver (canAct) — the exact
  // check the approve / reject endpoints apply — so an escalated approver at ANY level (incl. an NSM / SALES_HO) gets
  // the buttons and a non-live manager never does. No role-vs-status guess on the client.
  const canApprove = kyc.canAct === true;
  /* Audit #2 (owner 2027-01-01): the "no payout method" warning — ONLY inside the approve/reject cards, which render
   * only for the live approver (canApprove). The server sends the key only for a KYC awaiting review and never to the
   * submitting rep. */
  const payoutMissingWarning = canApprove && kyc.payoutMissingAfterApproval ? (
    <p role="alert" data-testid="payout-missing-warning"
      className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-3">
      {PAYOUT_MISSING_REVIEW_WARNING}
    </p>
  ) : null;

  const handleApprove = async () => {
    setApproving(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/kyc/${id}/first-approve`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setActionError(json?.error ?? 'Approval failed. Please try again.');
        return;
      }
      await loadKyc(); // authoritative persisted status + history
    } catch {
      setActionError('Approval failed. Please check your connection and try again.');
    } finally {
      setApproving(false);
    }
  };

  /* SO Declaration variant: the ASM signs the declaration, the FE renders the FINAL
     dual-signed PDF (jsPDF), uploads the ASM signature + the PDF to GCS, then calls
     first-approve with both fileKeys. */
  const handleApproveSign = async (declData: SoDeclarationData) => {
    const asmSig = asmSigRef.current?.getDataUrl();
    if (!asmSig) { setActionError('Please sign the declaration before approving.'); return; }
    // The final PDF MUST carry BOTH inks. If getOne couldn't resolve the SO's signature, do NOT
    // proceed — a single-ink PDF would silently drop the SO signature from the audit evidence.
    if (!kyc?.soSignatureViewUrl) {
      setActionError("Couldn't load the SO's signature; please retry.");
      return;
    }
    setApproving(true);
    setActionError(null);
    try {
      // 1. Render the final dual-signed PDF — BOTH inks embedded (SO signature resolved by
      //    getOne as soSignatureViewUrl; ASM ink from the pad just signed) + both names + dates.
      const pdfBlob = await renderSoDeclarationPdf(
        { ...declData, asmName: getStoredUser()?.name ?? declData.asmName ?? '' },
        { asmSignatureDataUrl: asmSig, soSignatureDataUrl: kyc?.soSignatureViewUrl ?? undefined },
      );

      // 2. Upload the ASM signature + the PDF via POST /api/kyc/documents (GCS fileKeys).
      const uploadDoc = async (blob: Blob, name: string, documentType: string): Promise<string> => {
        const fd = new FormData();
        fd.append('file', blob, name);
        fd.append('documentType', documentType);
        const r = await fetch('/api/kyc/documents', { method: 'POST', body: fd });
        const b = await r.json().catch(() => ({}));
        if (!r.ok || !b.success || !b.data?.fileKey) {
          throw new Error(b.message ?? b.error ?? 'Upload failed');
        }
        return b.data.fileKey as string;
      };
      const asmBlob = await (await fetch(asmSig)).blob();
      const asmSignatureFileKey = await uploadDoc(asmBlob, 'asm-signature.png', 'SIGNATURE');
      const declarationPdfFileKey = await uploadDoc(pdfBlob, 'so-declaration.pdf', 'SO_DECLARATION');

      // 3. First-approve with the signature + PDF fileKeys.
      const res = await fetch(`/api/kyc/${id}/first-approve`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ asmSignatureFileKey, declarationPdfFileKey }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setActionError(json?.error ?? 'Approval failed. Please try again.');
        return;
      }
      await loadKyc();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Approval failed. Please try again.');
    } finally {
      setApproving(false);
    }
  };

  const handleReject = async (remarks: string) => {
    setShowRejectModal(false);
    setApproving(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/kyc/${id}/reject`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ reason: remarks }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setActionError(json?.error ?? 'Rejection failed. Please try again.');
        return;
      }
      await loadKyc(); // authoritative persisted status + history
    } catch {
      setActionError('Rejection failed. Please check your connection and try again.');
    } finally {
      setApproving(false);
    }
  };

  /* Re-entry: route the junior into the pre-filled new-KYC wizard (selects by outlet).
     Also fires on admin per-field re-KYC flags — a bulk-upload flag leaves the status
     APPROVED (so none of the status checks catch it), but the outlet still needs
     re-capture, so an APPROVED-but-flagged outlet must show "Edit & Resubmit".
     BUT once a fresh submission is under review (in-flight), the resubmit path is hidden —
     the flags persist for the approver highlight, so gate on isReKycActionable, not the raw
     flags. (The re-KYC banner below intentionally keeps showing during review.) */
  const isReEntry =
    kyc.status === KYCStatus.DRAFT ||
    kyc.status === KYCStatus.REJECTED ||
    kyc.status === KYCStatus.RE_UPLOAD_REQUIRED ||
    kyc.status === KYCStatus.RESUBMISSION_REQUIRED ||
    kyc.status === KYCStatus.RE_KYC_REQUIRED ||
    isReKycActionable(kyc.reKycFlags, kyc.status);

  /* Re-KYC document highlight (parity with the Gifsy reviewer): amber-badge the flagged
     documents + photos so the sales-senior approver sees exactly what was flagged for
     re-capture. Uses the RAW flags (hasReKycFlags) so the highlight stays visible while a
     resubmission is under review — mirroring the reviewer's flaggedDocTypes badge. */
  const flaggedDocSet = new Set(
    (hasReKycFlags(kyc.reKycFlags) ? flaggedDocTypes(kyc.reKycFlags) : []).map((t) => t.toLowerCase()),
  );
  const isDocFlagged = (documentType: string) => flaggedDocSet.has(documentType.toLowerCase());
  /* Re-KYC "nothing on file": documents / fields captured in slots that had NOTHING on file (server getOne
     reKycNotOnFile) — tagged "Newly captured — nothing was on file" so the approver checks them from scratch. */
  const newlyCapturedDocSet = new Set((kyc.reKycNotOnFile?.docTypes ?? []).map((t) => t.toLowerCase()));
  const isDocNewlyCaptured = (documentType: string) => newlyCapturedDocSet.has(documentType.toLowerCase());
  const newlyCapturedFieldLabels = (kyc.reKycNotOnFile?.fields ?? []).map((f) => NOT_ON_FILE_FIELD_LABELS[f] ?? f);

  /* ── "Redeem for Outlet" gate ──────────────────────────────────────────────
     Owner decision: the redeem-on-behalf action lives on the OUTLET DETAIL view
     (this page, reached by tapping an outlet), surfaced prominently — NOT on the
     outlet list and NOT as a bottom-nav tab.

     Redeem is offered ONLY for an APPROVED outlet — a submitted-but-unapproved outlet
     has no access yet (the backend also gates redemption on KYC-APPROVED, so this just
     stops the button looking active before approval / during a pending re-KYC).
     showRedeem then honours the PER-OUTLET-TYPE "Sales-Assisted Redemption" setting
     (OutletTypeClientConfig.salesAssistedRedeemEnabled), computed by the backend and
     delivered as `kyc.salesRedeemEnabled` — settings-driven per outlet type, NOT hardcoded
     to a role. The backend redeemForOutlet/confirmRedeemForOutlet enforce the same flag, so
     this is purely the UX gate. */
  const showRedeem = isApproved && (kyc.salesRedeemEnabled ?? false);

  /* ── SO Declaration variant (Bajaj) ── */
  const isSoDecl = kyc.kycVariant === 'SO_DECLARATION';
  const dd = kyc.declarationData;
  const soDeclSnapshotAddress = dd?.outletAddressSnapshot
    ? [dd.outletAddressSnapshot.address, dd.outletAddressSnapshot.city, dd.outletAddressSnapshot.state, dd.outletAddressSnapshot.pincode]
        .filter(Boolean).join(', ')
    : '';
  const declData: SoDeclarationData = {
    soName:          dd?.soName ?? kyc.submittedByName ?? '',
    ownerName:       kyc.ownerName,
    ownerFatherName: dd?.ownerFatherName ?? '',
    ownerResidence:  dd?.ownerResidence ?? '',
    outletName:      kyc.outletName,
    outletCode:      kyc.outletCode ?? '',
    outletAddress:   soDeclSnapshotAddress || [kyc.address, kyc.city, kyc.state, kyc.pincode].filter(Boolean).join(', '),
    distributorName: dd?.distributorName ?? null,
    distributorCode: dd?.distributorCode ?? null,
    verificationDate: dd?.verificationDate ?? kyc.submittedAt,
    programName:     dd?.programName ?? null,
    // asmName source: only the ASM ACTIVELY signing (pre-approval, canApprove) is the current
    // viewer, so use getStoredUser() then. For an already-approved / read-only declaration, use
    // the REAL approving ASM stamped in declarationData — never the current viewer's name.
    asmName:         canApprove && isSoDecl
      ? (getStoredUser()?.name ?? dd?.asmName ?? null)
      : (dd?.asmName ?? null),
    // Designation mirrors asmName: the ACTIVE approver signs with their own designation (role-mapped,
    // so an escalated RSM reads "Regional Sales Manager" on the PDF they generate); a read-only view
    // uses the REAL designation the backend stamped (sales hierarchy level name). Falls back to the
    // component default ("Area Sales Manager") when neither is available.
    asmDesignation:  canApprove && isSoDecl
      ? (asmDesignationByRole(slug, role) ?? dd?.asmDesignation ?? null)
      : (dd?.asmDesignation ?? null),
  };
  // The declaration is dual-signed once it clears the first approver (→ PENDING_GIFSY / APPROVED).
  const asmSigned = isSoDecl && (kyc.status === KYCStatus.PENDING_GIFSY || kyc.status === KYCStatus.APPROVED);

  return (
    <div className="space-y-4 fade-in">
      {/* Back + header */}
      <div className="flex items-center gap-3">
        {/* Context back: return to wherever the user came from (KYC list OR the team
            drill-down → the member's outlets). Falls back to the KYC list on a deep link
            with no in-app history (preserves today's default). */}
        <button
          type="button"
          data-testid="outlet-detail-back"
          onClick={() => {
            if (typeof window !== 'undefined' && window.history.length <= 1) {
              router.push('/sales/kyc');
            } else {
              router.back();
            }
          }}
          className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
          aria-label="Back"
        >
          <ArrowLeft className="h-4 w-4 text-gray-600" />
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="text-base font-bold text-gray-900 truncate">{kyc.outletName || kyc.firmName}</h1>
          <div className="flex items-center gap-2 flex-wrap mt-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs text-gray-500">+91 {kyc.outletPhone}</p>
              {kyc.outletCode && (
                <span data-testid="kyc-header-outlet-code" className="font-mono text-[10px] text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded">
                  {kyc.outletCode}
                </span>
              )}
            </div>
            {kyc.lastOrderDate && (
              <span className="flex items-center gap-1 text-[10px] font-semibold text-[#16a34a] bg-emerald-50 px-1.5 py-0.5 rounded-full">
                <ShoppingCart className="h-2.5 w-2.5" />
                Last order {relativeDate(kyc.lastOrderDate)}
              </span>
            )}
            {kyc.addressNameMismatch && (
              <span
                data-testid="address-name-mismatch-badge"
                className="flex items-center gap-1 text-[10px] font-semibold text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-full"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                Names differ — shop board vs address proof
              </span>
            )}
          </div>
        </div>
        {statusCfg && <Badge variant={statusCfg.variant} className="shrink-0">{statusCfg.label}</Badge>}
      </div>

      {/* Immediate reportee — manager-only "whom to call to action this outlet". Self-hides for a
          leaf/ISR viewer, an outlet outside the viewer's chain, or no reportee (byte-identical). */}
      {hasTeamView(role as SalesRole) && kyc.outletId && (
        <ImmediateReporteeRow outletId={kyc.outletId} />
      )}

      {/* Rejection banner */}
      {kyc.rejectionReason && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-start gap-2">
          <XCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
          <p className="text-sm text-red-700">{kyc.rejectionReason}</p>
        </div>
      )}

      {/* Re-KYC requested — the admin flagged specific fields for re-capture (bulk upload
          or reviewer). Distinct amber banner (vs the red rejection above); serves both the
          rep who must resubmit and the sales-senior approver reviewing this outlet. */}
      {hasReKycFlags(kyc.reKycFlags) && (
        <div
          data-testid="rekyc-banner"
          className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex items-start gap-2"
        >
          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-amber-800">Re-KYC requested</p>
            <p className="text-xs text-amber-700 mt-0.5">
              The following {flaggedLabels(kyc.reKycFlags, { govReg: !!kyc.govRegistration }).length === 1 ? 'field needs' : 'fields need'} re-capture:{' '}
              <span className="font-medium">{flaggedLabels(kyc.reKycFlags, { govReg: !!kyc.govRegistration }).join(', ')}</span>
              {/* Audit #6: payment opens because nothing (usable) is on file (server getOne payoutNotOnFile). */}
              {kyc.payoutNotOnFile && (
                <span data-testid="rekyc-payment-not-on-file-banner" className="font-medium"> + {PAYOUT_NOT_ON_FILE_BANNER}</span>
              )}
            </p>
            {reKycRemarks(kyc.reKycFlags) && (
              <p className="text-xs text-amber-700 mt-1 italic">{reKycRemarks(kyc.reKycFlags)}</p>
            )}
          </div>
        </div>
      )}

      {/* Re-KYC "nothing on file": what the rep captured in slots that had nothing on file — checked from scratch. */}
      {(newlyCapturedFieldLabels.length > 0 || newlyCapturedDocSet.size > 0) && (
        <div data-testid="newly-captured-banner" className="bg-sky-50 border border-sky-200 rounded-xl px-4 py-3 text-xs text-sky-800">
          <p className="font-semibold">{NEWLY_CAPTURED_TAG}</p>
          <p className="mt-0.5">
            {[...newlyCapturedFieldLabels, ...(kyc.reKycNotOnFile?.docTypes ?? []).map((t) => NOT_ON_FILE_DOC_LABELS[t] ?? t)].join(', ')}
          </p>
        </div>
      )}

      {/* Re-KYC staged changes: the live partner fields still hold the OLD values; the NEW
          (proposed) values are what approval applies. Surface up-front + auto-open details so
          the reviewer never approves stale identity/payout data. */}
      {kyc.proposedChanges && (
        <div
          data-testid="proposed-changes-banner"
          className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex items-start gap-2"
        >
          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-amber-800">Proposed identity / payout changes</p>
            <p className="text-xs text-amber-700 mt-0.5">
              This re-KYC proposes new values (shown in Store Information with the old value as
              &ldquo;was …&rdquo;)
              {Object.values(kyc.proposedChanges).some((c) => c?.removed) && (
                <>; values marked <span className="font-medium">Will be removed on approval</span> are cleared</>
              )}. Changed:{' '}
              <span className="font-medium">
                {(Object.keys(kyc.proposedChanges) as ProposedFieldKey[])
                  .map((k) => (kyc.proposedChanges?.[k]?.removed
                    ? `${PROPOSED_FIELD_LABELS[k]} (removed)`
                    : PROPOSED_FIELD_LABELS[k])).join(', ')}
              </span>
            </p>
          </div>
        </div>
      )}

      {/* R10: value-free removed-rail notice (same copy as the admin approvals queue). Top-level,
          not inside the collapsible Payment Details, so it shows even when the live values are
          hidden (no payment rows). Per-field "Will be removed" rows are filtered to this rail. */}
      {kyc.removedRail && (
        <div
          data-testid="kyc-detail-removed-rail"
          className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex items-start gap-2 text-xs text-amber-700"
        >
          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
          <span>{REMOVED_RAIL_NOTICE[kyc.removedRail]}</span>
        </div>
      )}

      {/* Wave-4 group-leave (Option A): the proposed PAN differs from the outlet's owner-group
          PAN, so approving this re-KYC DETACHES the shop from its group. Distinct red warning —
          clearly separate from the amber proposed-changes banner above. */}
      {kyc.willLeaveGroup && (
        <div
          data-testid="group-leave-banner"
          className="bg-red-50 border border-red-300 rounded-xl px-4 py-3 flex items-start gap-2"
        >
          <AlertTriangle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-red-800">Approving this re-KYC removes the shop from its owner group</p>
            <p className="text-xs text-red-700 mt-0.5">
              The proposed PAN differs from the group&rsquo;s PAN. Approving changes the shop&rsquo;s PAN
              and will <span className="font-semibold">remove it from its owner group</span>, re-establishing
              it as an independent shop.
            </p>
          </div>
        </div>
      )}

      {/* Approval Timeline — hidden for approved outlets (no longer actionable) */}
      {!isApproved && <ApprovalTimeline kyc={kyc} slug={slug} />}

      {/* ── SO Declaration — shown EXPANDED during review (pending stages). Once the outlet is
             APPROVED the deed is reference material, so it is rendered COLLAPSED as the LAST card
             (below Quick Actions) instead of here. ── */}
      {isSoDecl && !canApprove && !isApproved && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <CheckCircle className="h-4 w-4 text-[var(--brand-primary)]" />
              SO Declaration {asmSigned ? '(dual-signed)' : '(SO-signed)'}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0">
            <SoDeclarationView data={declData} signed={{ so: true, asm: asmSigned }} soSignatureUrl={kyc.soSignatureViewUrl} asmSignatureUrl={kyc.asmSignatureViewUrl} />
          </CardContent>
        </Card>
      )}

      {/* Approve / Reject actions for SO and ASM */}
      {canApprove && !isSoDecl && (
        <Card className="border-amber-200 bg-amber-50">
          <CardContent className="pt-4 pb-4">
            <p className="text-xs text-amber-700 font-medium mb-3">
              This KYC requires your review before it proceeds to Gifsy validation.
            </p>
            {payoutMissingWarning}
            {actionError && (
              <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-3">
                {actionError}
              </p>
            )}
            <div className="flex gap-3">
              <Button
                variant="outline"
                className="flex-1 border-red-300 text-red-600 hover:bg-red-50"
                onClick={() => setShowRejectModal(true)}
                loading={approving}
              >
                <XCircle className="h-4 w-4" /> Reject
              </Button>
              <Button
                variant="primary"
                className="flex-1"
                onClick={handleApprove}
                loading={approving}
              >
                <CheckCircle className="h-4 w-4" /> Approve
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── SO Declaration variant: "Approve & Sign" — ASM reviews the SO-signed
             declaration, then signs to approve (finalises the dual-signed PDF). ── */}
      {canApprove && isSoDecl && (
        <Card className="border-amber-200 bg-amber-50">
          <CardContent className="pt-4 pb-4 space-y-3">
            <p className="text-xs text-amber-700 font-medium">
              Review the SO-signed declaration, then sign to approve. Approving finalises the dual-signed PDF.
            </p>

            <div className="rounded-xl bg-white p-1">
              <SoDeclarationView data={declData} signed={{ so: true, asm: false }} soSignatureUrl={kyc.soSignatureViewUrl} />
            </div>

            {/* ASM signature pad */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-gray-700">Sign here (Area Sales Manager)</p>
                {asmHasSigned && <SignatureClearButton onClear={() => asmSigRef.current?.clear()} />}
              </div>
              <SignaturePad ref={asmSigRef} onInkedChange={setAsmHasSigned} ariaLabel="ASM signature pad" placeholder="ASM signs here" />
            </div>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" data-testid="asm-decl-confirm" className="mt-0.5 w-5 h-5 accent-[var(--brand-primary)] shrink-0"
                checked={asmConfirmed} onChange={(e) => setAsmConfirmed(e.target.checked)} />
              <span className="text-sm text-gray-700 leading-snug">
                I approve this enrollment and certify the declaration above.
              </span>
            </label>

            {payoutMissingWarning}
            {actionError && (
              <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {actionError}
              </p>
            )}

            <div className="flex gap-3">
              <Button
                variant="outline"
                className="flex-1 border-red-300 text-red-600 hover:bg-red-50"
                onClick={() => setShowRejectModal(true)}
                loading={approving}
              >
                <XCircle className="h-4 w-4" /> Reject
              </Button>
              <Button
                variant="primary"
                className="flex-1"
                data-testid="asm-approve-sign"
                onClick={() => handleApproveSign(declData)}
                loading={approving}
                disabled={!asmConfirmed || !asmHasSigned}
              >
                <CheckCircle className="h-4 w-4" /> Approve &amp; Sign
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Live hierarchy (2026-12-22): nobody live is left above the submitting rep — said LOUDLY (nobody in the field
          can approve this; Gifsy/admin action needed). */}
      {kyc.noActiveApproverMessage && (
        <div role="status" data-testid="kyc-no-active-approver" className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
          <p className="text-sm font-semibold text-red-800">{kyc.noActiveApproverMessage}</p>
        </div>
      )}

      {/* Pending Gifsy notice. GIFSY-reject fast-track: ONE extra line inside this same box (no second
          box); once Gifsy decides there is no note — the timeline's "Skipped" step keeps the record. */}
      {kyc.status === KYCStatus.PENDING_GIFSY && (
        <div data-testid="pending-gifsy-notice" className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 flex items-start gap-2">
          <Clock className="h-4 w-4 text-blue-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm text-blue-700">Awaiting final validation by Gifsy. No action required from your side.</p>
            {kyc.fastTrack && (
              <p data-testid="fast-track-note" className="text-sm text-blue-700 mt-1">{FAST_TRACK_SALES_NOTE}</p>
            )}
          </div>
        </div>
      )}

      {/* Redeem for Outlet — PRIMARY action, surfaced prominently on the outlet detail
          view (owner decision: only after a rep navigates INTO an outlet). Gated by the
          tenant's wholesaler-only redemption setting; the same gate also drives the
          Quick-Actions entry below (kept in sync, no duplicate card). */}
      {showRedeem && (
        <Link href={`/sales/catalogue?outletId=${id}`} className="block" data-testid="redeem-for-outlet">
          <Button variant="primary" className="w-full justify-center gap-2 py-3 text-sm">
            <Gift className="h-4 w-4" />
            Redeem for Outlet
          </Button>
        </Link>
      )}

      {/* Visibility — this period (POSM). Photo-capture tenants only (D13); self-hides
          when the outlet is out of visibility scope. Uses the authoritative captureMode
          + master switch (same gates as the quick action below). */}
      {kyc.outletId && (
        <VisibilityPeriodCard
          outletId={kyc.outletId}
          enabled={settings.visibilityEnabled === true && captureMode === 'PHOTO_APPROVAL'}
        />
      )}

      {/* Per-outlet Target vs Achievement — same primary-bar + KPI-grid as the Outlets cards
          view, for this outlet + current month. Self-hides when there are no targets. */}
      {kyc.outletCode && <TargetAchievementCard outletCode={kyc.outletCode} />}

      {/* Historical Target-vs-Achievement trend for this outlet. Bajaj gets a text "Trend
          Comparison" card (single-outlet, 3-bucket); every other tenant keeps the 6-month graph.
          Both self-hide together with the per-month Target Achievement card (no targets → null). */}
      {kyc.outletCode && (isBajajSlug(slug)
        ? <OutletTrendComparisonCard outletCode={kyc.outletCode} />
        : <OutletTrendCard outletCode={kyc.outletCode} />)}

      {/* ─── Partner + Document + Bank details (collapsible for all, default closed) ── */}
      <div className="rounded-xl border border-gray-200 overflow-hidden">
        <button
          onClick={() => setDetailsOpen(!detailsOpen)}
          className="w-full flex items-center justify-between px-4 py-3.5 bg-gray-50 hover:bg-gray-100 transition-colors"
        >
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-gray-400" />
            <span className="text-sm font-semibold text-gray-600">Store Information</span>
            <span className="text-[10px] text-gray-400 bg-gray-200 px-1.5 py-0.5 rounded-full">
              KYC · {kyc.documents.length} docs{(kyc.bankName || kyc.upiId) ? ' · Payment' : ''}
            </span>
          </div>
          <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform duration-200 ${detailsOpen ? 'rotate-180' : ''}`} />
        </button>

        {detailsOpen && (
          <div className="p-4 space-y-4 bg-white">
            {/* Partner Details */}
            <div>
              <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-2">Partner Details</p>
              <div className="space-y-2.5">
                {[
                  { icon: <User className="h-3.5 w-3.5" />,   label: 'Owner Name', value: <><ProposedFieldValue change={kyc.proposedChanges?.ownerName}>{kyc.ownerName}</ProposedFieldValue><VerifiedOnParentBadge verified={kyc.parentVerified?.ownerName} /></> },
                  { icon: <Phone className="h-3.5 w-3.5" />,  label: 'Mobile',  value: <><ProposedFieldValue change={kyc.proposedChanges?.phone}>{`+91 ${kyc.outletPhone}`}</ProposedFieldValue><VerifiedOnParentBadge verified={kyc.parentVerified?.phone} /></> },
                  { icon: <MapPin className="h-3.5 w-3.5" />, label: 'Address', value: <ProposedFieldValue change={kyc.proposedChanges?.address}>{[kyc.address, kyc.city, kyc.state, kyc.pincode].filter(Boolean).join(', ') || '—'}</ProposedFieldValue> },
                ].map(row => (
                  <div key={row.label} className="flex items-start gap-2">
                    <span className="text-gray-400 mt-0.5 shrink-0">{row.icon}</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-gray-400">{row.label}</p>
                      <p className="text-sm text-gray-800">{row.value}</p>
                    </div>
                  </div>
                ))}
                {(() => {
                  // KYC-captured geo: prefer the store-board location (the outlet's
                  // physical spot), fall back to the payment-capture location.
                  const geo = kyc.boardGeo ?? kyc.paymentGeo;
                  return geo ? (
                    <div className="flex items-start gap-2" data-testid="kyc-store-location">
                      <span className="text-gray-400 mt-0.5 shrink-0"><MapPin className="h-3.5 w-3.5" /></span>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs text-gray-400">Location (lat, long)</p>
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${geo.lat},${geo.lng}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-sm font-mono text-emerald-700 underline decoration-dotted underline-offset-2 hover:text-emerald-800"
                        >
                          {geo.lat.toFixed(6)}, {geo.lng.toFixed(6)}
                        </a>
                      </div>
                    </div>
                  ) : null;
                })()}
                {/* Outlet-master geo-fence (Bajaj-only). Renders ONLY when the backend set a
                    status — null for every non-gated tenant (Deoleo), so nothing shows there. */}
                {kyc.geoFenceStatus === 'OK' && (
                  <div className="flex items-start gap-2" data-testid="kyc-geofence-status">
                    <span className="text-emerald-500 mt-0.5 shrink-0"><MapPin className="h-3.5 w-3.5" /></span>
                    <p className="text-sm text-emerald-700">
                      📍 Location verified{kyc.geoFenceDistanceM != null ? ` (${kyc.geoFenceDistanceM} m from outlet)` : ''}
                    </p>
                  </div>
                )}
                {kyc.geoFenceStatus === 'UNVERIFIABLE' && (
                  <div className="flex items-start gap-2" data-testid="kyc-geofence-status">
                    <span className="text-amber-500 mt-0.5 shrink-0"><MapPin className="h-3.5 w-3.5" /></span>
                    <p className="text-sm text-amber-700">⚠ Location unverifiable</p>
                  </div>
                )}
                {kyc.outletCode && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-gray-400">Outlet Code</span>
                    <span data-testid="kyc-store-outlet-code" className="text-sm font-mono text-gray-800">{kyc.outletCode}</span>
                  </div>
                )}
                {(kyc.gstNumber || kyc.proposedChanges?.gstNumber) && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-gray-400">GST</span>
                    <span data-testid="kyc-store-gst" className="text-sm font-mono text-gray-800">
                      <ProposedFieldValue change={kyc.proposedChanges?.gstNumber}>{kyc.gstNumber}</ProposedFieldValue>
                      <VerifiedOnParentBadge verified={kyc.parentVerified?.gstNumber} />
                    </span>
                  </div>
                )}
                {kyc.govRegistration && (
                  <div className="flex items-center gap-2" data-testid="kyc-store-govreg">
                    <span className="text-xs text-gray-400">{GOV_REG_HEADING}</span>
                    <span className="text-sm text-gray-800">
                      {govRegSubline(kyc.govRegistration) ?? '—'}
                      {kyc.govRegistration.inherited && (
                        <span className="ml-1.5 text-[10px] font-semibold text-emerald-700">Inherited from group</span>
                      )}
                    </span>
                  </div>
                )}
                {(kyc.panNumber || kyc.proposedChanges?.panNumber) && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-gray-400">PAN</span>
                    <span data-testid="kyc-store-pan" className="text-sm font-mono text-gray-800">
                      <ProposedFieldValue change={kyc.proposedChanges?.panNumber}>{kyc.panNumber}</ProposedFieldValue>
                      <VerifiedOnParentBadge verified={kyc.parentVerified?.panNumber} />
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-gray-100" />

            {/* Outlet Photos — real store-board + owner photos (signed GCS URLs). */}
            <div>
              <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-2">Outlet Photos</p>
              {kyc.photos.length > 0 ? (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    {kyc.photos.map((photo, i) => {
                      const flagged = isDocFlagged(photo.documentType);
                      return (
                      <button
                        key={photo.url}
                        data-testid={flagged ? 'rekyc-flagged-photo-thumb' : 'outlet-photo-thumb'}
                        onClick={() => setPhotoLightboxIndex(i)}
                        className={`relative aspect-video rounded-lg overflow-hidden bg-gray-50 group ${
                          flagged ? 'border-2 border-amber-300' : 'border border-gray-200'
                        }`}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={photo.url} alt={photo.label} className="w-full h-full object-cover group-hover:opacity-90 transition-opacity" />
                        {flagged && (
                          <span className="absolute top-1 right-1 text-[9px] font-semibold text-amber-800 bg-amber-100 border border-amber-200 rounded px-1 py-0.5">
                            Re-capture
                          </span>
                        )}
                        {!flagged && isDocNewlyCaptured(photo.documentType) && (
                          <span data-testid="newly-captured-tag" className="absolute top-1 right-1 text-[9px] font-semibold text-sky-800 bg-sky-100 border border-sky-200 rounded px-1 py-0.5">
                            {NEWLY_CAPTURED_TAG}
                          </span>
                        )}
                        <span className="absolute bottom-0 inset-x-0 bg-black/55 text-white text-[10px] font-medium px-1.5 py-0.5 text-left truncate">{photo.label}</span>
                      </button>
                      );
                    })}
                  </div>
                  {photoLightboxIndex !== null && kyc.photos[photoLightboxIndex] && (
                    <div data-testid="outlet-photo-lightbox" className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center p-4" onClick={() => setPhotoLightboxIndex(null)}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={kyc.photos[photoLightboxIndex].url} alt={kyc.photos[photoLightboxIndex].label} className="max-w-full max-h-[80vh] rounded-lg object-contain" />
                      <p className="text-white text-sm mt-3">{kyc.photos[photoLightboxIndex].label}</p>
                      <button className="mt-2 text-xs text-gray-300 underline" onClick={() => setPhotoLightboxIndex(null)}>Close</button>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-400">
                  <Camera className="h-4 w-4 text-gray-300" />
                  No photos uploaded
                </div>
              )}
            </div>

            <div className="border-t border-gray-100" />

            {/* Document Checklist */}
            <div>
              <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-2">Documents</p>
              <div className="space-y-1.5">
                {(() => {
                  // Photos are rendered above as images; the checklist lists the rest.
                  const docRows = kyc.documents.filter(d => !PHOTO_DOC_TYPES.has(d.documentType));
                  if (docRows.length === 0) return <p className="text-xs text-gray-400">No documents uploaded</p>;
                  return docRows.map(doc => {
                    const flagged = isDocFlagged(doc.documentType);
                    return (
                    <div
                      key={doc.id}
                      data-testid={flagged ? 'rekyc-flagged-doc-row' : undefined}
                      className={`flex items-center justify-between gap-2 ${
                        flagged ? 'rounded-md border border-amber-200 bg-amber-50 px-2 py-1' : 'py-0.5'
                      }`}
                    >
                      <span className={`text-sm truncate ${flagged ? 'text-amber-800 font-medium' : 'text-gray-700'}`}>{doc.label}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        {flagged && (
                          <span className="text-[10px] font-semibold text-amber-700 bg-amber-100 rounded px-1.5 py-0.5 whitespace-nowrap">
                            Needs re-capture
                          </span>
                        )}
                        {!flagged && isDocNewlyCaptured(doc.documentType) && (
                          <span data-testid="newly-captured-tag" className="text-[10px] font-semibold text-sky-700 bg-sky-100 rounded px-1.5 py-0.5 whitespace-nowrap">
                            {NEWLY_CAPTURED_TAG}
                          </span>
                        )}
                        {doc.viewUrl ? (
                          <button
                            type="button"
                            onClick={() => previewDoc(doc)}
                            data-testid="kyc-doc-view-link"
                            className="text-xs text-blue-600 hover:underline"
                          >
                            View
                          </button>
                        ) : (
                          <span className="text-xs text-gray-400">Not uploaded</span>
                        )}
                      </div>
                    </div>
                    );
                  });
                })()}
              </div>
            </div>

            {/* Inline document preview (PDF → iframe, image → img; both via a blob URL). */}
            {docPreview && (
              <div
                data-testid="kyc-doc-preview"
                className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center p-4"
                onClick={closeDocPreview}
              >
                <div
                  className="bg-white rounded-lg w-full max-w-3xl max-h-[88vh] overflow-hidden flex flex-col"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
                    <span className="text-sm font-medium text-gray-800 truncate">{docPreview.label}</span>
                    <div className="flex items-center gap-3 shrink-0">
                      <a href={docPreview.blobUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 hover:underline">Open in new tab</a>
                      <button type="button" className="text-xs text-gray-500 underline" onClick={closeDocPreview}>Close</button>
                    </div>
                  </div>
                  {docPreview.isPdf ? (
                    <iframe src={docPreview.blobUrl} title={docPreview.label} className="w-full h-[78vh] bg-white" />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={docPreview.blobUrl} alt={docPreview.label} className="w-full max-h-[78vh] object-contain bg-gray-50" />
                  )}
                </div>
              </div>
            )}

            {/* Payment Details — the KYC form captures bank OR UPI; show whichever was given.
                Also shows when a re-KYC stages a payment change even if the live value is empty. */}
            {(() => {
              const c = kyc.proposedChanges;
              const pv = kyc.parentVerified;
              const paymentRows = [
                { label: 'Bank',           value: kyc.bankName as ReactNode, change: c?.bankName,          verified: pv?.bankName          },
                { label: 'Account',        value: kyc.accountNumber as ReactNode, change: c?.bankAccountNumber, verified: pv?.bankAccountNumber },
                { label: 'Account Holder', value: undefined as ReactNode, change: c?.bankAccountHolder,   verified: pv?.bankAccountHolder  },
                { label: 'IFSC',           value: kyc.ifscCode as ReactNode, change: c?.ifscCode,          verified: pv?.ifscCode          },
                { label: 'UPI ID',         value: kyc.upiId as ReactNode, change: c?.upiId,             verified: pv?.upiId             },
                { label: 'Payment Mode',   value: undefined as ReactNode, change: c?.paymentMode,       verified: undefined            },
              ].filter(row => row.value || row.change);
              if (paymentRows.length === 0) return null;
              return (
                <>
                  <div className="border-t border-gray-100" />
                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Payment Details</p>
                      {kyc.requiredPaymentType && REQUIRED_PAYMENT_LABELS[kyc.requiredPaymentType] && (
                        <span
                          data-testid="required-payout-pill"
                          className="text-[10px] font-semibold text-gray-500 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded-full"
                        >
                          Required payout: {REQUIRED_PAYMENT_LABELS[kyc.requiredPaymentType]}
                        </span>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      {paymentRows.map(row => (
                        <div key={row.label} className="flex items-center justify-between">
                          <span className="text-xs text-gray-400">{row.label}</span>
                          <span className="text-sm font-medium text-gray-800 font-mono">
                            <ProposedFieldValue change={row.change}>{row.value}</ProposedFieldValue>
                            {/* No capture-method badge on a UPI that approval will remove. */}
                            {row.label === 'UPI ID' && !row.change?.removed && <UpiCaptureMethodBadge method={kyc.upiCaptureMethod} />}
                            <VerifiedOnParentBadge verified={row.verified} />
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        )}
      </div>

      {/* Edit & Resubmit — opens the pre-filled new-KYC wizard for the outlet.
          Shown for rejected / resubmission / re-KYC. The rejection remark banner
          above shows the reason first; the wizard pre-fills the prior entry. */}
      {isReEntry && kyc.outletPendingKyc && (
        <Card className="border-amber-200" data-testid="kyc-detail-pending-newer">
          <CardContent className="pt-4 pb-4 space-y-3">
            <p className="text-sm text-gray-700">
              {pendingKycSentence(kyc.outletPendingKyc)} It can&apos;t be resubmitted until that&apos;s decided.
            </p>
            {kyc.outletPendingKyc.kycId && (
              <Link href={`/sales/kyc/${kyc.outletPendingKyc.kycId}`} className="block" data-testid="kyc-detail-pending-open">
                {kyc.outletPendingKyc.awaitingYou
                  ? <Button variant="primary" className="w-full">Review &amp; approve</Button>
                  : <Button variant="outline" className="w-full">View the pending submission</Button>}
              </Link>
            )}
          </CardContent>
        </Card>
      )}
      {isReEntry && !kyc.outletPendingKyc && (
        <Card className="border-red-200">
          <CardContent className="pt-4 pb-4 space-y-3">
            <p className="text-xs text-gray-500">
              Review the remark above, then re-open the KYC form pre-filled with the previous entry. Edit what&apos;s needed and resubmit.
            </p>
            <Link
              href={`/sales/kyc/new?outletId=${kyc.outletId ?? ''}`}
              className="block"
            >
              <Button variant="primary" className="w-full" disabled={!kyc.outletId}>
                Edit &amp; Resubmit KYC
              </Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {/* Quick actions */}
      <div className="space-y-2">
        <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide px-0.5">Quick Actions</p>
        {(() => {
          const ledgerLabel = settings.salesApp?.ledgerLabel ?? 'View Points Ledger';
          // "Redeem for Outlet" is surfaced as the PROMINENT primary button above
          // (same showRedeem gate), so it is intentionally NOT repeated in this list.
          // Visibility capture is reached from the PROMINENT "Visibility — this period" card
          // above (gated by visibilityEnabled + PHOTO_APPROVAL), so it is not duplicated here.
          const actions = [
            { href: `/sales/kyc/${id}/ledger`,         icon: <BookOpen       className="h-4 w-4 text-blue-500" />,    bg: 'bg-blue-50',       title: ledgerLabel,              sub: 'Transaction history & balance',             show: true      },
            { href: '/sales/support',                  icon: <HeadphonesIcon className="h-4 w-4 text-rose-500" />,    bg: 'bg-rose-50',       title: 'Raise Support Ticket',  sub: 'Report an issue on behalf of this outlet',  show: true      },
          ];
          return actions.filter(a => a.show).map(action => (
            <Link key={action.href} href={action.href} className="flex items-center gap-3 p-4 bg-white rounded-xl border border-gray-200 hover:bg-gray-50 transition-colors">
              <div className={`p-2 ${action.bg} rounded-lg`}>{action.icon}</div>
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-900">{action.title}</p>
                <p className="text-xs text-gray-500">{action.sub}</p>
              </div>
              <ChevronRight className="h-4 w-4 text-gray-300" />
            </Link>
          ));
        })()}
      </div>

      {/* ── SO Declaration (APPROVED outlet) — reference material, tucked away as a collapsed
             LAST card (mirrors the Store Information collapsible). Default closed. ── */}
      {isSoDecl && !canApprove && isApproved && (
        <div className="rounded-xl border border-gray-200 overflow-hidden" data-testid="so-declaration-collapsed">
          <button
            type="button"
            onClick={() => setDeclOpen(!declOpen)}
            className="w-full flex items-center justify-between px-4 py-3.5 bg-gray-50 hover:bg-gray-100 transition-colors"
          >
            <div className="flex items-center gap-2">
              <CheckCircle className="h-4 w-4 text-gray-400" />
              <span className="text-sm font-semibold text-gray-600">
                SO Declaration {asmSigned ? '(dual-signed)' : '(SO-signed)'}
              </span>
            </div>
            <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform duration-200 ${declOpen ? 'rotate-180' : ''}`} />
          </button>
          {declOpen && (
            <div className="p-4 bg-white">
              <SoDeclarationView data={declData} signed={{ so: true, asm: asmSigned }} soSignatureUrl={kyc.soSignatureViewUrl} asmSignatureUrl={kyc.asmSignatureViewUrl} />
            </div>
          )}
        </div>
      )}

      {/* Rejection modal */}
      {showRejectModal && (
        <RejectionModal onConfirm={handleReject} onCancel={() => setShowRejectModal(false)} />
      )}
    </div>
  );
}
