'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
import Link from '@/components/navigation/no-prefetch-link';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft, User, MapPin, CreditCard, Check,
  FileText, Upload, X, AlertCircle, ImageIcon,
  Search, Building2, ChevronDown, Phone,
  Camera, Navigation, Loader2, RefreshCw,
  PenLine, ShieldCheck, FileDown, Lock,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { BankOrUpiSection, type PaymentMode, type UpiCaptureMethod, type PayoutNoteField } from '@/components/bank-or-upi-section';
import { CameraErrorPanel } from '@/components/camera/CameraErrorPanel';
import { classifyCameraError, hasCameraApi, markCameraUserAction, type CameraErrorKind } from '@/lib/camera-guide';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { allowedPaymentModes, type OutletPaymentType } from '@/lib/payment-type';
import { useOpenProgramTerms, useProgramTerms } from '@/lib/program-terms';
import { decidePayoutRail, isPayoutFieldEditable, isRailReachable, type PayoutRailContext } from '@/lib/payout-rail';
import { getGifsySettings } from '@/lib/gifsy-settings';
import { isValidUpiId } from '@/lib/upi-utils';
import { INDIAN_STATES } from '@/lib/indian-states';
import { isValidGstin, panFromGstin, GSTIN_LENGTH } from '@/lib/gstin';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';
import {
  hasReKycFlags, isReKycActionable, reKycRemarks, flaggedLabels,
  isWizardFieldFlagged, isWizardFieldEditable, isWizardFieldMissingOnFile, isDocOnFile, wizardTextIssue, REKYC_FIELDS,
  isWizardFieldFlaggedItself, isPayoutGroupOpen, PAYOUT_GROUP_LABEL,
  withPayoutNotOnFile, payoutNotOnFileNotice, PAYOUT_NOT_ON_FILE_BANNER, PAYOUT_HIDDEN_ON_FILE_NOTE,
  REKYC_PAYMENT_OPENED_FIELD,
  type ReKycFlags, type ReKycOnFile, type TextIssue,
} from '@/lib/rekyc-fields';
import { useTenantFeatures, normalizeFeatures } from '@/lib/tenant-features';
import { authHeader } from '@/lib/api-client';
import type { FeatureFlags } from '@/lib/platform/client-config';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { loyaltyProgrammeLabel, tradeLoyaltyProgrammeTitle } from '@/lib/programme-name';
import { isAddressProofRequired, isSelfDeclarationRequired } from '@/lib/kyc-document-gating';
import { SignaturePad, SignatureClearButton, type SignaturePadHandle } from '@/components/signature-pad';
import { useSignatureCanvas } from '@/lib/use-signature-canvas';
import { SoDeclarationView } from '@/components/so-declaration-view';
import { getStoredUser } from '@/lib/auth-client';
import { acquirePreciseFix } from '@/lib/geo-acquire';
import { usePreciseGpsPreWarm } from '@/lib/use-precise-gps';
import { useLocationGate } from '@/lib/use-location-gate';
import { LocationGatePanel } from '@/components/location/LocationGatePanel';
import { compositeSignatureOnWhite, isSignatureCanvasBlank } from '@/lib/signature-canvas';
import { BOARD_FIX_MESSAGES, fixTimeProblem, isFixStale } from '@/lib/location-gate';
import { SETTINGS_FAILED_LOCATION_NOTE, useLocationSetting } from '@/lib/use-location-setting';
import {
  GOV_REG_DOC_TYPES, GOV_REG_HEADING, govRegDisplayLabel, isGovRegType, isGovRegistrationEnabled,
  type GovRegistrationDocType,
} from '@/lib/gov-registration';
import {
  GovRegistrationPicker, govRegistrationChecklist, govRegistrationFirstError, govRegistrationPayload,
} from '@/components/kyc/gov-registration-picker';
import { PendingKycPanel, PendingKycUnavailableWarning, asPendingKyc, type PendingKyc } from '@/components/kyc/pending-kyc-panel';
import {
  isSubstockistPolicy, substockistDocRequirement, substockistPanCardOpen, SS_PAN_REGEX, SS_PAN_FORMAT_MESSAGE,
  substockistEffectiveGstin, substockistNoGstin,
} from '@/lib/substockist-kyc';

import type { GeoCapture } from '@/types';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

/* 'choose' (flow-select) + 'declare' (SO declaration) are SO-Declaration-variant-only
 * steps (Bajaj, feature-gated). STANDARD KYC never renders them, keeping it byte-identical. */
type Step = 'choose' | 'outlet' | 'basic' | 'address' | 'bank' | 'declare' | 'otp' | 'done';

/** The KYC flow the rep picked on the chooser (SO-Declaration variant only). */
type FlowVariant = 'STANDARD' | 'SO_DECLARATION';

/** G1 — the server's reasons "Not interested" is refused (same wording as the API's 409). */
type NotInterestedBlock = 'APPROVED' | 'IN_REVIEW';
const NOT_INTERESTED_BLOCK_REASON: Record<NotInterestedBlock, string> = {
  // R4: "was … before" — also true for an outlet approved once whose latest re-KYC was rejected.
  APPROVED:  "This outlet was KYC-approved before — it can't be marked Not interested.",
  IN_REVIEW: "This outlet's KYC is under review — it can't be marked Not interested now.",
};

interface AssignedOutlet {
  /** Internal identity (Prisma CUID) — used as the select key + the Not-Interested POST id. NOT shown to users. */
  outletId: string;
  /** Human-readable outlet code (e.g. OUT-2026-003) — the value shown in the UI. */
  outletCode: string;
  /** Owner-group key (Outlet.parentId) — null when ungrouped. Used to make the phone-conflict
   *  check GROUP-AWARE: a phone shared with a SAME-GROUP sibling is NOT a conflict (a group shares
   *  one owner phone / one login), mirroring the backend assertPhoneAvailable. */
  parentId?: string | null;
  /** The outlet's enrolled ChannelPartner id (null before first KYC). The phone-conflict check
   *  EXEMPTS a number already held by this same partner — mirroring the backend
   *  assertPhoneAvailable `exceptPartnerId` — so re-entering an outlet's OWN number never self-collides. */
  partnerId?: string | null;
  name: string;
  beat: string;
  type: 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST';
  programName?: string;
  programCategory?: string;
  /** Distributor (from the outlet master) — surfaced so the SO-Declaration on-screen
   *  declaration preview matches the saved PDF (both fill distributor from the master). */
  distributorName?: string;
  distributorCode?: string;
  /** Per-outlet payout MANDATE — pins the KYC paymentMode (see pinnedPaymentMode).
   *  Absent (legacy data) → treated as 'ANY' (rep chooses). */
  requiredPaymentType?: OutletPaymentType;
  /** Sub-Stockist KYC (SUBSTOCKIST-KYC.md §3): present ONLY on a Sub-Stockist-policy row of /sales/outlets.
   *  Absent (every STANDARD row, or an older API) → STANDARD; the server still enforces every rule at submit. */
  kycPolicy?: 'SUBSTOCKIST';
  kycCanSubmit?: boolean;
  kycCannotSubmitReason?: string | null;
  /** Present for re-entry outlets (rejected/resubmission/re-KYC) and approved */
  kycStatus?:    'APPROVED' | 'RE_KYC_REQUIRED' | 'REJECTED' | 'RE_UPLOAD_REQUIRED' | 'RESUBMISSION_REQUIRED' | 'DRAFT';
  /** The REAL latest KYC status from the API (NOT_STARTED / SUBMITTED / PENDING_GIFSY /
   *  APPROVED / …). Drives the picker filter: only never-submitted outlets are
   *  manually selectable for a NEW KYC. (Re-entry of rejected/re-KYC outlets comes via
   *  the KYC list's "Edit & Resubmit" deep-link, which bypasses this filter.) */
  rawStatus?:    string;
  /** G1 — why "Not interested" is NOT available (server-computed, mirrors the POST /kyc/not-interested refusal):
   *  APPROVED = the outlet's KYC was approved (ever); IN_REVIEW = a KYC is in flight. null/absent = allowed. */
  notInterestedBlock?: NotInterestedBlock | null;
  /** A KYC of this outlet's owner is WAITING FOR APPROVAL (server: same predicate as POST /kyc's duplicate refusal) →
   *  the wizard shows the "Awaiting approval" panel instead of the steps. null = none. */
  pendingKyc?: PendingKyc | null;
  /** The server could not read pending KYCs → a visible amber warning; the rep may continue (I1 — fail open: POST /kyc's
   *  duplicate guard refuses before anything is sent). Never silent. */
  pendingKycUnavailable?: boolean;
  /** Latest KYC submission id (for deep-link / reference) */
  kycId?:        string;
  /** Fields that must be re-captured — the EFFECTIVE flags every lock decision reads: the admin's flags, with the
   *  payment group OPENED when the server reports no payout method on file (existingKyc.payoutNotOnFile —
   *  lib/rekyc-fields withPayoutNotOnFile). */
  reKycFlags?:   Partial<Record<string, boolean>>;
  /** The admin's OWN flags (Outlet.reKycFlags as sent) — wording only ("Re-KYC requested for …", "Re-enter required"). */
  reKycFlagsRaw?: Partial<Record<string, boolean>>;
  /** Existing KYC data — pre-fills the form for Re-KYC outlets */
  existingKyc?:  {
    partnerName: string; mobile: string; gstNumber: string; panNumber: string;
    address: string; city: string; state: string; pincode: string;
    bankName: string; accountHolderName: string; accountNumber: string; ifscCode: string; upiId: string;
    /** How the prior UPI ID was captured (absent/null → unknown, e.g. legacy data). */
    upiCaptureMethod?: UpiCaptureMethod | null;
    /** The partner's CURRENT (live) payout rail — null/absent when none is on file.
     *  Drives the re-KYC default payment mode + rail lock (see railDecision / lib/payout-rail). */
    paymentMode?: PaymentMode | null;
    /** Government Registration Document of the latest submission — sent ONLY for a `kycGovRegistrationDoc` tenant
     *  (absent for flag-OFF tenants). null = legacy (no registration doc, no GSTIN). Full values (re-entry pre-fill). */
    govRegistration?: {
      /** null = legacy (no registration document + no GSTIN on the last accepted submission). */
      type: string | null; number: string | null; name: string | null;
      priorGstness?: GovRegPriorGstness;
    } | null;
    /** GST-ness the server's GST ↔ non-GST switch rule compares against (Lane B); null = no prior GST-ness (legacy
     *  without a GSTIN) → every type may be chosen. Absent (older server) → derived from govRegistration.type. */
    priorGstness?: GovRegPriorGstness;
    /** The server could not read the tenant settings for this outlet's registration summary → treated exactly like a
     *  failed settings read (blocking notice + Retry). */
    govRegistrationUnavailable?: boolean;
    /** FIELD-FLAGGED re-KYC only: the document types on the previous submission (the one the server carries
     *  documents forward from). An unflagged document slot with none of its types here is EDITABLE (lib/rekyc-fields
     *  isWizardFieldMissingOnFile). Absent (older server / failed read) → the strict flag-only lock. */
    onFileDocTypes?: string[];
    /** FIELD-FLAGGED re-KYC only, server-judged: unflagged REQUIRED text fields MISSING / INVALID on file. */
    onFileTextIssues?: Partial<Record<string, TextIssue>>;
    /** The server could not read what is on file → blocking notice + Retry (like govRegistrationUnavailable). */
    onFileUnavailable?: boolean;
    /** FIELD-FLAGGED re-KYC only, server-judged: the partner has NO payout method on file (no UPI ID and no account
     *  number + IFSC) → the payment group opens and is required (owner 2027-01-01). Absent otherwise. */
    payoutNotOnFile?: boolean;
    /** FIELD-FLAGGED re-KYC only: a payout captured at redemption and NOT yet verified is on file (hidden from the rep,
     *  so payment stays locked) → the wizard shows a lock note instead of empty greyed fields with no reason. */
    payoutHiddenOnFile?: boolean;
    /** Server-judged: a COMPLETE bank account (account + IFSC) is on file, hidden / unverified included — drives the
     *  cheque wording ("new cheque for the changed account" vs "a cheque for this bank account"). */
    bankOnFile?: boolean;
  };
  reKycRemarks?: string;
  /** Wave-3 grouped-before-KYC child: present ONLY when this outlet has an APPROVED
   *  parent. Owner identity/payout values to PRE-FILL a FRESH KYC from (all EDITABLE
   *  except PAN). `groupPan` is the group's canonical PAN the child PAN is LOCKED to
   *  (null → parent has no PAN yet, nothing to lock). Absent parentPrefill = no approved
   *  parent → the form behaves exactly as before. Backend `checkPanMatchesGroup` remains
   *  the authoritative guard; this is UX assistance only. */
  parentPrefill?: {
    businessName?: string; ownerName?: string;
    gstNumber?: string; panNumber?: string;
    bankName?: string; bankAccountNumber?: string; bankAccountHolder?: string;
    ifscCode?: string; upiId?: string;
    upiCaptureMethod?: UpiCaptureMethod | null;
    groupPan?: string | null;
    /** The APPROVED group source has a GST certificate the backend can attach
     *  authoritatively → the child rep may keep the unchanged group GST without
     *  re-uploading the cert (UX relaxation only; backend attaches the real doc). */
    gstCertInheritable?: boolean;
    /** The APPROVED group source has a cancelled cheque the backend can attach
     *  authoritatively → the child rep may keep the unchanged group bank details
     *  without re-uploading the cheque (UX relaxation only). */
    chequeInheritable?: boolean;
  };
}

type GovRegPriorGstness = 'GST' | 'NON_GST' | null;

/** Upload state for a single KYC document slot */
type DocUploadState = 'idle' | 'uploading' | 'uploaded' | 'error';

interface UploadedFile {
  name: string;
  size: number;
  type: string;
  /** Local preview only — dataUrl from canvas/compression; NOT sent on submit */
  dataUrl: string;
  /** GCS-backed fields — set after POST /api/kyc/documents succeeds */
  fileKey?: string;
  fileUrl?: string;
  /** Server-returned canonical filename (may differ from local name after compression) */
  fileName?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  uploadState: DocUploadState;
  uploadError?: string;
  /** True when this slot was pre-filled from the previous (rejected/re-KYC)
   *  submission rather than freshly uploaded this session. */
  carriedOver?: boolean;
}

/* ─── Constants ──────────────────────────────────────────────────────────────── */

const MAX_FILE_BYTES    = 5 * 1024 * 1024;
const COMPRESS_QUALITY  = 0.82;
const COMPRESS_MAX_DIM  = 1920;


const TYPE_LABEL: Record<AssignedOutlet['type'], string> = {
  SSS: 'SSS', WHOLESALER: 'Wholesaler', SUB_STOCKIST: 'Sub-Stockist',
};

/* ─── Field-format validation (mirrors isValidGstin — blank is NOT valid here; the
 *     caller decides whether blank is "optional/no-error" or "required/missing") ── */
/** Indian PIN code — exactly 6 digits. */
const PINCODE_REGEX = /^\d{6}$/;
/** IFSC — 4 bank letters, a fixed 0, then 6 alphanumerics (e.g. HDFC0001234). */
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
/** PAN — 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F). */
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const isValidPincode = (s: string | null | undefined) => !!s && PINCODE_REGEX.test(s.trim());
const isValidIfsc = (s: string | null | undefined) => !!s && IFSC_REGEX.test(s.trim().toUpperCase());
const isValidPan = (s: string | null | undefined) => !!s && PAN_REGEX.test(s.trim().toUpperCase());


type MobileCheckState = 'idle' | 'checking' | 'ok' | 'outlet_conflict' | 'employee_conflict';

/* ─── Step config ────────────────────────────────────────────────────────────── */

/** Steps shown in the step bar — otp and done are post-submission */
const STEPS: Step[] = ['outlet', 'basic', 'address', 'bank'];
/** SO-Declaration variant adds a Declaration step before OTP (Bajaj only). */
const SO_STEPS: Step[] = ['outlet', 'basic', 'address', 'bank', 'declare'];
const STEP_LABELS: Record<Step, string> = {
  choose: 'Flow', outlet: 'Outlet', basic: 'Details', address: 'Address', bank: 'Bank',
  declare: 'Declaration', otp: 'OTP', done: 'Done',
};

/* ─── Image compression ──────────────────────────────────────────────────────── */

async function compressFile(file: File): Promise<{ dataUrl: string; size: number; type: string } | null> {
  if (file.size > MAX_FILE_BYTES) return null;
  if (!file.type.startsWith('image/')) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ dataUrl: reader.result as string, size: file.size, type: file.type });
      reader.readAsDataURL(file);
    });
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > COMPRESS_MAX_DIM || height > COMPRESS_MAX_DIM) {
          const scale = COMPRESS_MAX_DIM / Math.max(width, height);
          width  = Math.round(width  * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d')!.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', COMPRESS_QUALITY);
        const size    = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
        resolve({ dataUrl, size, type: 'image/jpeg' });
      };
      img.src = ev.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
}

/* ─── KYC document type mapping ──────────────────────────────────────────────── */

// `panCard` = the Sub-Stockist KYC PAN card upload (SUBSTOCKIST-KYC.md §4 S8). Rendered + sent ONLY for an outlet whose
// type uses SUBSTOCKIST; every other outlet never shows or sends it (request unchanged).
type DocKey = 'businessDoc' | 'ownerPhoto' | 'shopAddressDoc' | 'storeBoardPhoto' | 'cheque' | 'selfDeclaration' | 'panCard';

const DOC_TYPE_MAP: Record<DocKey, string> = {
  businessDoc:     'GST_CERTIFICATE',
  ownerPhoto:      'SELFIE',
  shopAddressDoc:  'SHOP_ESTABLISHMENT',
  storeBoardPhoto: 'STORE_BOARD_PHOTO',
  cheque:          'CANCELLED_CHEQUE',
  selfDeclaration: 'SELF_DECLARATION',
  panCard:         'PAN_CARD',
};

/** documentType → form slot key — reverse of DOC_TYPE_MAP, used to re-fill the
 *  document/photo slots from a previous submission on re-entry (resubmit / re-KYC). */
const DOC_TYPE_TO_KEY: Record<string, DocKey> = Object.fromEntries(
  Object.entries(DOC_TYPE_MAP).map(([k, v]) => [v, k as DocKey]),
) as Record<string, DocKey>;

/** Tenant-settings read FAILED (network / 5xx): true = the "Couldn't load settings" notice also HOLDS the Details step,
 *  the submit and the re-entry pre-fill until Retry succeeds; false = WARN ONLY (notice shown, the form carries on with
 *  the conservative defaults and the server stays the backstop). Applies to every tenant — the flag is unknown on a
 *  failed read. Owner DECIDED 2026-11-28: block with Retry, for all tenants. */
const SETTINGS_FAILURE_BLOCKS = true;

/** One rep-visible outlet that carries a given phone. */
type RegisteredPhoneEntry = {
  outletId: string;
  partnerId: string | null;
  name: string;
  outletCode: string;
  parentId: string | null;
  /** Every owner group ANY of this row's partner's outlets is in (server `outlets.some.parentId`). */
  partnerGroupIds: string[];
};
/** normalized 10-digit phone → EVERY rep-visible outlet carrying it (an array, so a number shared by
 *  the outlet under KYC AND another outlet still blocks, regardless of list order). */
type RegisteredPhones = Map<string, RegisteredPhoneEntry[]>;

/** /api/sales/outlets body → the wizard's outlets + the registered-phones map (initial load AND the settings Retry
 *  re-read share this — moved verbatim out of the load effect). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseOutletsBody(body: any): { outlets: AssignedOutlet[]; phones: RegisteredPhones; phoneUniqueness: boolean | null } {
  const RE_ENTRY = ['RE_KYC_REQUIRED', 'REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED', 'DRAFT'];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const outlets: AssignedOutlet[] = (body.data.outlets ?? []).map((o: any) => ({
    outletId:   o.id,
    parentId:   o.parentId ?? null, // owner-group key → group-aware phone-conflict check
    partnerId:  o.partnerId ?? null, // enrolled partner → own-number exemption in the phone-conflict check
    outletCode: o.outletCode ?? o.id, // human code for display; fall back to id if ever absent
    name:       o.name,
    beat:       o.beat || o.district || '',
    type:       (o.type ?? 'SSS') as AssignedOutlet['type'],
    // Pass through the real status for any re-entry status so the wizard
    // pre-fills; otherwise leave undefined (NOT_STARTED outlets etc.).
    kycStatus:    RE_ENTRY.includes(o.kycStatus) ? o.kycStatus : undefined,
    // The REAL status (unfiltered) — drives the "startable" picker filter below.
    rawStatus:    o.kycStatus ?? 'NOT_STARTED',
    // G1: server-computed "Not interested" block (APPROVED / IN_REVIEW / null).
    notInterestedBlock: o.notInterestedBlock === 'APPROVED' || o.notInterestedBlock === 'IN_REVIEW'
      ? o.notInterestedBlock : null,
    pendingKyc:   asPendingKyc(o.pendingKyc),
    pendingKycUnavailable: o.pendingKycUnavailable === true,
    kycId:        o.kycId,
    existingKyc:  o.existingKyc ?? undefined,
    // "Nothing on file ⇒ payment opens": the EFFECTIVE flags (payment group opened when the server says no payout
    // method is on file); the raw admin flags are kept for wording.
    reKycFlags:   (withPayoutNotOnFile(
      (o.reKycFlags ?? undefined) as ReKycFlags,
      o.existingKyc?.payoutNotOnFile === true,
    ) ?? undefined) as Partial<Record<string, boolean>> | undefined,
    reKycFlagsRaw: o.reKycFlags ?? undefined,
    reKycRemarks: o.kycRejectionReason ?? o.reKycFlags?.remarks ?? undefined,
    programName:     o.programName ?? '',
    programCategory: o.programCategory ?? '',
    // Distributor from the outlet master (now in the payload) — feeds the SO-declaration preview.
    distributorName: o.distributorName || undefined,
    distributorCode: o.distributorCode || undefined,
    requiredPaymentType: o.requiredPaymentType ?? undefined,
    // Sub-Stockist policy — copied only when the server sent it (STANDARD rows stay exactly as before).
    ...(o.kycPolicy === 'SUBSTOCKIST'
      ? { kycPolicy: 'SUBSTOCKIST' as const, kycCanSubmit: o.kycCanSubmit !== false, kycCannotSubmitReason: o.kycCannotSubmitReason ?? null }
      : {}),
    // Approved-parent pre-fill (grouped-before-KYC child) — present only when set.
    parentPrefill:   o.parentPrefill ?? undefined,
  }));
  // Build the registered-phones map for the client conflict pre-check — mirroring what the backend
  // assertPhoneAvailable compares: ONLY an ENROLLED partner's phone counts (an outlet with no partner, i.e.
  // never KYC'd, reserves nothing — its master phone is ignored by the server). `partnerPhone` is that live
  // partner's own phone; an older API without it falls back to the row's mobile for an enrolled outlet. Carry
  // each outlet's owner-group key (parentId) so the check can EXEMPT a same-group sibling (one owner phone).
  const phones: RegisteredPhones = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (body.data.outlets ?? []).forEach((o: any) => {
    if (!o.partnerId) return; // not enrolled → reserves no number (server parity)
    const raw = o.partnerPhone !== undefined ? o.partnerPhone : o.mobile;
    const normalized = normalizePhone10(raw);
    if (normalized.length === 10) {
      const entry: RegisteredPhoneEntry = {
        outletId: o.id,
        partnerId: o.partnerId ?? null,
        name: o.name,
        outletCode: o.outletCode ?? o.id,
        parentId: o.parentId ?? null,
        // The partner's groups (all its outlets) ∪ this row's own group — the row's outlet is one of the partner's
        // outlets, so the union equals the server's set; an older API without the field falls back to the row's group.
        partnerGroupIds: [
          ...new Set<string>([
            ...(Array.isArray(o.partnerGroupIds) ? o.partnerGroupIds.filter((g: unknown): g is string => typeof g === 'string' && !!g) : []),
            ...(o.parentId ? [String(o.parentId)] : []),
          ]),
        ],
      };
      const list = phones.get(normalized);
      if (list) list.push(entry); else phones.set(normalized, [entry]);
    }
  });
  // The tenant's outlet phone-uniqueness flag (server `uniquenessPolicy.phone`): true → block like the server,
  // false → the server allows shared numbers so never block, null/absent → unknown → warn only (server decides).
  const pu = body.data.phoneUniqueness;
  const phoneUniqueness: boolean | null = pu === true ? true : pu === false ? false : null;
  return { outlets, phones, phoneUniqueness };
}

/** The backend's canonical phone form (KycService.phoneLast10): digits only, then the LAST 10 digits — so
 *  "+91 98765 43210", "919876543210" and "9876543210" all compare equal. '' when there are no digits. */
function normalizePhone10(raw: unknown): string {
  return String(raw ?? '').replace(/\D/g, '').slice(-10);
}

/** Statuses for which the SAME outlet's KYC is re-opened pre-filled. */
const RE_ENTRY_STATUSES = new Set(['REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED', 'RE_KYC_REQUIRED', 'DRAFT']);

/* ─── Geolocation failure messaging ──────────────────────────────────────────────
 * KYC-H2: geo capture stays a HARD block (owner decision). Turn a raw
 * GeolocationPositionError into plain, recovery-oriented guidance and DISTINGUISH the
 * cause so the rep knows what to change before tapping Retry. */
function geoErrorMessage(err: GeolocationPositionError): string {
  switch (err.code) {
    case err.PERMISSION_DENIED:
      return 'Location permission is blocked. Allow location access for this site in your browser settings, then tap Retry location.';
    case err.POSITION_UNAVAILABLE:
      return "Couldn't get a location fix. Turn on device location (GPS), go near a window or step outside, then tap Retry location.";
    case err.TIMEOUT:
      return 'Getting your location took too long. Make sure device location is on and you have signal, then tap Retry location.';
    default:
      return "Couldn't capture your location. Turn on location and tap Retry location.";
  }
}

/* ─── GCS upload helper ───────────────────────────────────────────────────────── */

interface GcsUploadResult {
  fileKey: string;
  fileUrl: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
}

async function uploadDocToGCS(
  blob: Blob,
  fileName: string,
  docKey: DocKey,
  /** Government Registration Document tenants only: the selected registration type for the businessDoc slot. */
  documentType?: string,
): Promise<GcsUploadResult> {
  const formData = new FormData();
  formData.append('file', blob, fileName);
  formData.append('documentType', documentType ?? DOC_TYPE_MAP[docKey]);

  const res = await fetch('/api/kyc/documents', {
    method: 'POST',
    body: formData,
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) {
    throw new Error(body.message ?? body.error ?? `Upload failed (${res.status})`);
  }
  return body.data as GcsUploadResult;
}

/** Advisory checklist rendered above a disabled Continue/Submit so the rep always sees
 *  WHY they can't proceed (KYC-H1) and whether something is still uploading (KYC-up).
 *  Hoisted to module scope (LOW-4) so its `role="status"`/`aria-live` region keeps a
 *  stable identity across renders and isn't remounted (and re-announced) on every keystroke. */
function StepGate({ missing, busy }: { missing: string[]; busy: string | null }) {
  if (missing.length === 0 && !busy) return null;
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 space-y-1.5" role="status" aria-live="polite" data-testid="step-gate">
      {busy && (
        <p className="flex items-center gap-1.5 text-xs font-medium text-blue-700">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" /> {busy}
        </p>
      )}
      {missing.length > 0 && (
        <>
          <p className="text-xs font-semibold text-amber-800">To continue, complete:</p>
          <ul className="space-y-0.5">
            {missing.map((m) => (
              <li key={m} className="flex items-start gap-1.5 text-[11px] text-amber-700">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-amber-400 shrink-0" />
                <span>{m}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function NewKYCPage() {
  const router = useRouter();
  // Per-tenant outlet-type display labels; falls back to TYPE_LABEL until resolved (Deoleo identical).
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const [step,       setStep]       = useState<Step>('outlet');
  const [submitting, setSubmitting] = useState(false);

  /* Outlet */
  const [selectedOutlet, setSelectedOutlet] = useState<AssignedOutlet | null>(null);
  const [outletSearch,   setOutletSearch]   = useState('');
  const [dropOpen,       setDropOpen]       = useState(false);
  const dropRef = useRef<HTMLDivElement>(null);

  /* Assigned outlets (from API) */
  const [assignedOutlets, setAssignedOutlets] = useState<AssignedOutlet[]>([]);
  /* KYC-M4: track the initial /api/sales/outlets fetch so the picker shows a spinner
   * while loading and only shows the "no outlets" empty state AFTER it resolves empty
   * (avoids the false "no outlets" flash on first paint). */
  const [outletsLoading, setOutletsLoading] = useState(true);
  const [registeredPhones, setRegisteredPhones] = useState<RegisteredPhones>(new Map());
  /** Tenant outlet phone-uniqueness (server policy): true block · false never block · null unknown → warn only. */
  const [phoneUniqueness, setPhoneUniqueness] = useState<boolean | null>(null);
  /** Non-blocking "this number is on another outlet" note when the policy is unknown (the server decides at submit). */
  const [mobileOutletWarning, setMobileOutletWarning] = useState('');

  /* Not Interested flow */
  const [confirmNotInterestedId, setConfirmNotInterestedId] = useState<string | null>(null);
  const [notInterestedLoading,   setNotInterestedLoading]   = useState(false);
  const [dismissedOutlets,       setDismissedOutlets]       = useState<Set<string>>(new Set());
  const [notInterestedToast,     setNotInterestedToast]     = useState<string | null>(null); // name of last dismissed
  /** G1: the server refused the mark (e.g. KYC approved / under review / parked) — shown, never swallowed. */
  const [notInterestedError,     setNotInterestedError]     = useState<string | null>(null);

  /* Phone conflict check (no inline OTP — OTP happens post-submit) */
  const [mobileCheck,    setMobileCheck]    = useState<MobileCheckState>('idle');
  const [mobileCheckMsg, setMobileCheckMsg] = useState('');
  /* KYC-L1: monotonic sequence stamp for the availability check. Fast typing can fire
   * overlapping checks whose async fetches resolve OUT OF ORDER; each run claims the next
   * number and an async result is applied ONLY while it is still the latest, so a stale
   * verdict can never overwrite a newer one. */
  const mobileCheckSeqRef = useRef(0);

  /* Geo capture #1 — board photo (taken when store board photo is captured) */
  const [boardPhotoGeo,        setBoardPhotoGeo]        = useState<GeoCapture | null>(null);
  const [boardPhotoGeoLoading, setBoardPhotoGeoLoading] = useState(false);
  const [boardPhotoGeoError,   setBoardPhotoGeoError]   = useState('');
  /* Geo-fence tenants (Bajaj) only: ms the timed high-accuracy acquire spent, sent for UAT
   * benchmarking; and a flag to show a "precise location" state while acquiring. Never set on
   * the non-gated path → Deoleo / everyone else is byte-identical. */
  const [boardPhotoLockMs,     setBoardPhotoLockMs]     = useState<number | null>(null);
  const [boardPhotoGeoPrecise, setBoardPhotoGeoPrecise] = useState(false);

  /* Geo capture #2 — payment (taken when cheque uploaded or QR scanned) */
  const [paymentGeo,        setPaymentGeo]        = useState<GeoCapture | null>(null);
  const [paymentGeoLoading, setPaymentGeoLoading] = useState(false);
  const [paymentGeoError,   setPaymentGeoError]   = useState('');

  /* Form fields */
  const [form, setForm] = useState({
    partnerName: '', mobile: '', partnerClass: 'SSS' as AssignedOutlet['type'],
    gstNumber: '', panNumber: '', address: '', city: '', state: '', pincode: '',
    bankName: '', accountHolderName: '', accountNumber: '', ifscCode: '', upiId: '',
  });

  /* KYC submission ID (stored after successful POST /api/kyc) */
  const [submissionId, setSubmissionId] = useState<string | null>(null);

  /* Bank vs UPI toggle */
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('bank');

  /* How the current form.upiId was captured (QR scan vs typed). Sent as `upiCaptureMethod`
   * in UPI mode only; null = unknown (e.g. a pre-filled value with no recorded provenance). */
  const [upiCaptureMethod, setUpiCaptureMethod] = useState<UpiCaptureMethod | null>(null);

  /* Docs */
  type DocsState = {
    businessDoc:      UploadedFile | null;
    ownerPhoto:       UploadedFile | null;
    shopAddressDoc:   UploadedFile | null;
    storeBoardPhoto:  UploadedFile | null;
    cheque:           UploadedFile | null;
    selfDeclaration:  UploadedFile | null;
    panCard:          UploadedFile | null;
  };
  const [docs, setDocs] = useState<DocsState>({ businessDoc: null, ownerPhoto: null, shopAddressDoc: null, storeBoardPhoto: null, cheque: null, selfDeclaration: null, panCard: null });

  /* File refs */
  const businessDocRef       = useRef<HTMLInputElement>(null);
  const shopAddressDocRef    = useRef<HTMLInputElement>(null);
  const chequeRef            = useRef<HTMLInputElement>(null);
  const selfDeclarationRef   = useRef<HTMLInputElement>(null);
  const panCardRef           = useRef<HTMLInputElement>(null);

  /* Camera */
  const [cameraDocKey, setCameraDocKey] = useState<'ownerPhoto' | 'storeBoardPhoto' | null>(null);
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('environment');
  const [cameraErr,    setCameraErr]    = useState<CameraErrorKind | null>(null);
  // Bumped by the camera error panel's Retry to re-run the open effect (same doc + facing).
  const [cameraRetry,  setCameraRetry]  = useState(0);
  const [capturing,    setCapturing]    = useState(false);
  const videoRef  = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  /* Address name mismatch flag */
  const [nameMismatch, setNameMismatch] = useState(false);

  /* Per-tenant feature: when ON, declaring the name-mismatch drops the extra signed
   * self-declaration document — the Address Proof upload itself stays REQUIRED either
   * way. While features load, DEFAULT_FEATURES has the flag OFF → the SAFE default of
   * requiring the self-declaration on a declared mismatch. */
  const { features: hookFeatures, loading: featuresLoading, error: hookFeaturesError, failure: hookFeaturesFailure, retry: retryFeatures, serverSkewMs, refetchClock } = useTenantFeatures('/api/sales/me', { clock: true });
  /* Settings-failure Retry: the features its OWN read returned (null until a Retry succeeds). Once set they are the
   * page's features, so the Retry settles exactly on that read (never on a later hook state change). Untouched on a
   * normal load → every tenant whose first read succeeds uses the hook's features exactly as before. */
  const [retriedFeatures, setRetriedFeatures] = useState<FeatureFlags | null>(null);
  const features = retriedFeatures ?? hookFeatures;
  const featuresError = retriedFeatures ? false : hookFeaturesError;
  const featuresFailure = retriedFeatures ? undefined : hookFeaturesFailure;
  /* Tenant name for programme copy (was hard-coded "Deoleo" — showed on Bajaj; owner 2026-11-14). */
  const tenantDisplayName = useClientConfig().branding.displayName;
  const waiverEnabled = features.kycAddressProofWaiver;

  /* ── Government Registration Document (per-tenant `kycGovRegistrationDoc`; KYC-GOV-REGISTRATION-DESIGN.md §8.1) ──
   * OFF (Deoleo + every tenant by default, and while features load): nothing below changes the form — no dropdown,
   * GST Certificate only, today's GST/PAN rules, identical request. ON: the rep picks the outlet's registration
   * document (GST Certificate by default); the server (KycService.create) is authoritative for every rule. */
  const govRegOn = !featuresLoading && isGovRegistrationEnabled(features);
  const [govRegType,   setGovRegType]   = useState<GovRegistrationDocType>('GST_CERTIFICATE');
  const [govRegNumber, setGovRegNumber] = useState('');
  const [govRegName,   setGovRegName]   = useState('');
  /** ON + a non-GST document picked → the GST number is hidden, cleared and never sent. */
  const govRegNonGst = govRegOn && govRegType !== 'GST_CERTIFICATE';
  /** The CURRENT selection, readable from late async callbacks (the re-entry document pre-fill). */
  const govRegTypeRef = useRef<GovRegistrationDocType>(govRegType);
  useEffect(() => { govRegTypeRef.current = govRegType; }, [govRegType]);
  /** The tenant settings could NOT be read (network / 5xx — not while loading, not a 403): whether this tenant uses
   *  the Government Registration Document is UNKNOWN, so the form must not silently fall back to the OFF form (the
   *  server would then refuse it). A blocking notice with Retry is shown and the Details step / submit are held. */
  const featuresReadFailed = !featuresLoading && featuresFailure === 'unavailable';
  /** Same state, reported by the outlet list: the server could not read the tenant settings for this outlet's
   *  registration summary (`existingKyc.govRegistrationUnavailable`) — the pre-fill source is unknown. */
  //  Re-KYC "nothing on file": the server could not read what is ON FILE for this outlet (existingKyc.onFileUnavailable)
  //  → which slots are open is unknown, so the SAME blocking notice + Retry applies (never a silent strict fallback).
  const outletGovRegUnavailable =
    selectedOutlet?.existingKyc?.govRegistrationUnavailable === true || selectedOutlet?.existingKyc?.onFileUnavailable === true;
  const featuresUnavailable = featuresReadFailed || outletGovRegUnavailable;
  /** The notice always shows on a failed read; it also HOLDS the flow (SETTINGS_FAILURE_BLOCKS — owner decision). */
  const featuresUnavailableBlocks = featuresUnavailable && SETTINGS_FAILURE_BLOCKS;
  /* Retry state for the notice: 'busy' while a retry is in flight (button disabled), 'failed' when it failed again.
   * "Retrying…" lasts exactly as long as the retry's OWN reads: the settings are re-read (no-store, same endpoint and
   * auth as the hook) and, when that read succeeds, ITS features become the page's features (`retriedFeatures`) —
   * nothing waits on a later hook state change, so it can neither stick nor settle early. An outlet-list failure
   * re-reads the outlet list and swaps in the fresh outlet. Any failed read → "Still couldn't load". */
  const [settingsRetry, setSettingsRetry] = useState<'idle' | 'busy' | 'failed'>('idle');
  const retrySettings = async () => {
    if (settingsRetry === 'busy') return;
    setSettingsRetry('busy');
    let ok = true;
    if (featuresReadFailed) {
      ok = false;
      try {
        const r = await fetch('/api/sales/me', { headers: { ...authHeader() }, cache: 'no-store' });
        const body = r?.ok ? await r.json().catch(() => null) : null;
        if (body?.data) {
          setRetriedFeatures(normalizeFeatures(body.data.features));
          ok = true;
          retryFeatures?.(); // keep the shared hook in step (its result no longer gates this page)
        }
      } catch {
        ok = false;
      }
    }
    if (ok && outletGovRegUnavailable && selectedOutlet) {
      ok = false;
      try {
        const r = await fetch('/api/sales/outlets', { cache: 'no-store' });
        const body = await r.json().catch(() => null);
        if (r.ok && body?.success) {
          const fresh = parseOutletsBody(body);
          setAssignedOutlets(fresh.outlets);
          setRegisteredPhones(fresh.phones);
          setPhoneUniqueness(fresh.phoneUniqueness);
          const match = fresh.outlets.find((o) => o.outletId === selectedOutlet.outletId);
          if (match) setSelectedOutlet(match);
          ok = !!match && match.existingKyc?.govRegistrationUnavailable !== true && match.existingKyc?.onFileUnavailable !== true;
        }
      } catch {
        ok = false;
      }
    }
    setSettingsRetry(ok ? 'idle' : 'failed');
  };
  useEffect(() => {
    if (!featuresUnavailable) setSettingsRetry('idle');
  }, [featuresUnavailable]);
  /* U6: say WHAT could not be loaded — the outlet's documents on file (re-KYC "nothing on file" read) vs the settings. */
  const onFileReadFailed =
    selectedOutlet?.existingKyc?.onFileUnavailable === true && !featuresReadFailed
    && selectedOutlet?.existingKyc?.govRegistrationUnavailable !== true;
  const SETTINGS_UNAVAILABLE_MSG = onFileReadFailed
    ? "Couldn't load this outlet's documents on file — check your connection and tap Retry."
    : "Couldn't load settings — check your connection and tap Retry.";
  const SETTINGS_RETRY_FAILED_MSG = "Still couldn't load — check your connection and try again.";
  const addressProofRequired = isAddressProofRequired();
  const selfDeclarationRequired = isSelfDeclarationRequired(waiverEnabled, nameMismatch);

  /* ── SO Declaration variant (Bajaj, feature-gated) ──
   * When `soDeclarationKyc` is on, the rep first picks a flow (document submission = today's
   * STANDARD flow, unchanged; SO Declaration = the variant). The variant keeps EVERY enrollment
   * step and signature, but makes PAN/GST/GST-cert/address-proof optional and adds a Declaration
   * step (SO signs). STANDARD + every flag-off tenant never see any of this. */
  // Only a Sales Officer may file an SO Declaration (owner rule 2026-10-15); an ISR always uses the
  // normal document flow and never sees the chooser. Mirrors the server-side gate in KycService.create.
  /* ── Sub-Stockist KYC policy (SUBSTOCKIST-KYC.md §3) ──
   * Read from the outlet row the wizard ALREADY loads (/sales/outlets carries `kycPolicy` only on a Sub-Stockist row) —
   * no extra request, nothing to wait for, nothing new that can fail. Absent → STANDARD (every tenant/outlet type
   * unless Gifsy turned the switch on, incl. Deoleo) → nothing below changes the form. SUBSTOCKIST → no SO Declaration,
   * PAN required, GSTIN optional, GST certificate when a GSTIN is given else a PAN card; XSR/SO only. The SERVER
   * enforces every rule at submit. */
  /** The selected outlet's type uses the Sub-Stockist KYC policy. */
  const isSS = isSubstockistPolicy(selectedOutlet?.kycPolicy);
  /** Server-told "you can't submit this one" (S1: not an XSR / SO) — the start button is replaced by this reason. */
  const ssCannotSubmitReason: string | null =
    isSS && selectedOutlet?.kycCanSubmit === false
      ? (selectedOutlet.kycCannotSubmitReason || 'Only an XSR or SO can submit a Sub-Stockist KYC.')
      : null;

  // Sub-Stockist KYC: the SO Declaration flow is not available (S2) → no chooser, never the variant.
  const soFlag = features.soDeclarationKyc && getStoredUser()?.role === 'SALES_SO' && !isSS;

  /* ── Location gate ("no location, no use" — features.requireLocation; docs/plans/LOCATION-GATE.md) ──
   * DEFAULT ON for every tenant (owner 2026-11-21; `features.requireLocation` is normalised by `isLocationRequired`).
   * Explicit false (console emergency off): the hook does nothing. ON: the rep
   * cannot START the KYC (the wizard is replaced by a "location needed" guide) until location is allowed AND a
   * real fix arrives, and cannot SUBMIT without passing a fresh check (the API refuses a fix-less KYC too).
   * The gate is OFF only when the setting LOADED as an explicit false: a settings-load FAILURE turns it ON (the guide
   * shows up front — never a full wizard that the server then refuses), and while loading it is ON unless the
   * last-known (freshly loaded, v2 cache) value is false. See useLocationSetting. */
  const locationSetting = useLocationSetting(features.requireLocation, featuresLoading, featuresError);
  const locationGate = useLocationGate(locationSetting.gateEnabled, { serverSkewMs, recheckClock: refetchClock });
  // Round-3 #2/#6: a ticking clock so a board-photo fix that ages past 55 minutes shows "Retry location" + its line on
  // its own (no network; only on gate tenants with a board fix in hand).
  const [geoClockMs, setGeoClockMs] = useState(() => Date.now());
  // The board-photo location must be FRESH under the gate: a fix pre-filled from an earlier submission (re-KYC) is
  // cleared so the rep re-acquires it at the outlet (the server refuses one older than an hour too).
  const boardGeoPrefilledRef = useRef(false);
  useEffect(() => {
    if (!locationGate.enabled || !boardPhotoGeo) return;
    const t = setInterval(() => setGeoClockMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [locationGate.enabled, boardPhotoGeo]);
  const boardFixStale = !!boardPhotoGeo && isFixStale(boardPhotoGeo.ts, geoClockMs);
  useEffect(() => {
    if (locationGate.enabled && boardGeoPrefilledRef.current && boardPhotoGeo) {
      boardGeoPrefilledRef.current = false;
      setBoardPhotoGeo(null);
    }
  }, [locationGate.enabled, boardPhotoGeo]);
  // While the guide covers the flow, close the camera overlay (its stream must not keep running hidden).
  useEffect(() => {
    if (locationGate.blocking) setCameraDocKey(null);
  }, [locationGate.blocking]);
  const [flowVariant, setFlowVariant] = useState<FlowVariant | null>(null);
  const isSoVariant = soFlag && flowVariant === 'SO_DECLARATION';

  /* New SO-declaration fields */
  const [soFatherName, setSoFatherName]   = useState('');
  const [ownerResidence, setOwnerResidence] = useState('');
  const [residenceSameAsOutlet, setResidenceSameAsOutlet] = useState(false);

  /* Declaration step: SO signature + confirmation */
  const soSigRef = useRef<SignaturePadHandle>(null);
  const [soHasSigned, setSoHasSigned] = useState(false);
  const [soConfirmed, setSoConfirmed] = useState(false);

  /* Composed outlet address (used for the "same as outlet" residence toggle + the declaration). */
  const composedOutletAddress = [form.address, form.city, form.state, form.pincode]
    .map((s) => s.trim()).filter(Boolean).join(', ');

  /* When "same as outlet" is ticked, keep the residence synced to the outlet address. */
  useEffect(() => {
    if (residenceSameAsOutlet) setOwnerResidence(composedOutletAddress);
  }, [residenceSameAsOutlet, composedOutletAddress]);

  /* SO-variant relaxations: PAN/GST number, GST certificate + address proof become OPTIONAL
   * (no asterisk, no blocking gate). Everything else (bank, photos, owner signature, OTP,
   * consent) stays required. STANDARD keeps its existing gating untouched. */
  const addressProofRequiredEff     = addressProofRequired && !isSoVariant;
  const selfDeclarationRequiredEff  = selfDeclarationRequired && !isSoVariant;

  /* B — Consent checkboxes */
  // The tenant's programme T&C PDF (null = none uploaded → the consent block renders exactly as before).
  const { terms: programTerms, loaded: programTermsLoaded, reload: reloadProgramTerms } = useProgramTerms();
  // Opening mints a fresh signed URL for the CURRENT document; if that moved on since this page loaded, re-read so the
  // consent sends (and the label reflects) the document the owner actually opened.
  const openTerms = useOpenProgramTerms(useCallback((openedId: string) => {
    if (openedId && openedId !== programTerms?.id) reloadProgramTerms();
  }, [programTerms?.id, reloadProgramTerms]), programTerms?.id ?? null);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  // Set when the OFFERED terms document changed after the rep may have agreed (a re-read found a newer upload, or the
  // server refused the consent with 409): the box is unticked and the owner must open + agree again — the consent then
  // sends the new document id. Cleared by re-ticking. Never set for a tenant without a document unless a 409 says so.
  const [termsNotice, setTermsNotice] = useState<string | null>(null);
  const offeredTermsIdRef = useRef<string | null | undefined>(undefined);
  const agreedToTermsRef = useRef(agreedToTerms);
  agreedToTermsRef.current = agreedToTerms;
  const termsNoticeRef = useRef(termsNotice);
  termsNoticeRef.current = termsNotice;
  useEffect(() => {
    if (!programTermsLoaded) return;
    const id = programTerms?.id ?? null;
    const previous = offeredTermsIdRef.current;
    if (previous === id) return;
    offeredTermsIdRef.current = id;
    // "Agree AGAIN" only makes sense if the rep HAD agreed: the box is ticked now, or a change notice is already
    // showing (they agreed, then a change / 409 unticked them). A rep who never ticked just sees the new link — no
    // notice (e.g. the page was open before the first document existed, or the document changed before they agreed).
    const hadAgreed = agreedToTermsRef.current || termsNoticeRef.current !== null;
    if (!hadAgreed) return;
    if (previous === undefined || previous === null) {
      // First read, or the first document ever offered on this page, found the rep already ticked (before any Read
      // button existed) → untick + "now available". No document → nothing, so doc-less tenants never flash.
      if (!programTerms) return;
      setAgreedToTerms(false);
      setTermsNotice(`The programme terms ${programTerms.versionLabel} are now available — please open and agree again.`);
      return;
    }
    setAgreedToTerms(false);
    setTermsNotice(programTerms
      ? `The programme terms were updated to ${programTerms.versionLabel} — please open and agree again.`
      : 'The programme terms were updated — please agree again.');
  }, [programTermsLoaded, programTerms]);
  useEffect(() => { if (agreedToTerms) setTermsNotice(null); }, [agreedToTerms]);
  const [agreedToComms, setAgreedToComms] = useState(false);

  /* C — Signature pad */
  const signatureCanvasRef = useRef<HTMLCanvasElement>(null);
  /* SIG-2 (2026-11-14): drawing state lives in REFS, not React state. (a) A state flag only flips on
   * the next render, so the first moves of a fast stroke were dropped. (b) Flipping `hasSigned` on
   * the FIRST segment re-rendered mid-stroke and removed the "Signature required" / "To continue"
   * hints below the pad; with the page scrolled to the bottom that shrank the page and the pad jumped
   * ~85 px under the finger, breaking the stroke. `hasSigned` now flips when the stroke ENDS. */
  const [hasSigned,  setHasSigned]  = useState(false);
  /* The owner's signature, white-composited, as of the last completed stroke / carried-over paint. The pad's canvas
   * UNMOUNTS with the Bank step (Back to Address, the SO Declaration step, Back from OTP), so the live canvas is not a
   * durable store: this snapshot repaints a remounted pad and is what the SO Declaration flow (which submits from the
   * Declaration step, pad unmounted) sends. `paintedCanvasRef` = the canvas element that currently shows it. */
  const signatureSnapshotRef = useRef<string | null>(null);
  const paintedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotSignature = (canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    signatureSnapshotRef.current = compositeSignatureOnWhite(canvas);
    paintedCanvasRef.current = canvas;
  };
  /* Input engine (2026-12-12, Android/TWA "pad stays blank" fix): Pointer Events attached natively + non-passive
   * touch blocking — shared with every pad (lib/use-signature-canvas.ts). It owns drawingRef / strokeDrewRef and
   * keeps SIG-1 scaling, SIG-2 stroke-end reporting and the second-finger/palm ignore. */
  const { ref: signatureCanvasCallbackRef, drawingRef, strokeDrewRef } = useSignatureCanvas({
    canvasRef: signatureCanvasRef,
    style: { color: '#1A1A2E', width: 2, cap: 'round' },
    onStrokeStart: () => lockPageHeight(), // SIG-2: nothing below the pad may shrink the page from here on
    // (carried-over flag clears on stroke END — the note sits ABOVE the pad; removing it at start moved the pad)
    onStrokeEnd: (drew) => {
      if (!drew) return;
      snapshotSignature(signatureCanvasRef.current);
      setHasSigned(true);
      setSignatureCarriedOver(false); // drawing over it makes it the rep's own signature
    },
  });
  /* Signature carried over from the previous submission — drawn onto the canvas
   *  once the Bank step (where the pad mounts) renders. */
  const [pendingSignature, setPendingSignature] = useState<string | null>(null);
  /* Once a signature was carried over, its note keeps its slot above the pad (SIG-2 audit). */
  const [sigNoteSlot, setSigNoteSlot] = useState(false);
  /* True once a previous signature has been carried over (drives the "reused" hint;
   *  cleared when the rep clears the pad to re-sign). */
  const [signatureCarriedOver, setSignatureCarriedOver] = useState(false);
  /* Guards the re-entry prefill so it fetches+fills a given submission only once
   *  (re-running would clobber the rep's edits). */
  const prefilledKycRef = useRef<string | null>(null);

  /* D — Post-submit OTP */
  const [submitOtp,          setSubmitOtp]          = useState('');
  const [submitOtpError,     setSubmitOtpError]     = useState('');
  const [submitOtpVerifying, setSubmitOtpVerifying] = useState(false);
  const [submitOtpCountdown, setSubmitOtpCountdown] = useState(0);
  /** Submit/OTP-send failure shown on the form (e.g. duplicate/employee phone) */
  const [submitError,        setSubmitError]        = useState('');

  /* File error */
  const [fileError, setFileError] = useState('');

  /* ── Load assigned outlets from API ── */
  useEffect(() => {
    fetch('/api/sales/outlets')
      .then((r) => r.json())
      .then((body) => {
        if (body.success) {
          const { outlets, phones, phoneUniqueness: pu } = parseOutletsBody(body);
          setAssignedOutlets(outlets);
          setRegisteredPhones(phones);
          setPhoneUniqueness(pu);
        }
      })
      .catch(() => {})
      .finally(() => setOutletsLoading(false));
  }, []);

  /* The server couldn't read pending KYCs (pendingKycUnavailable) → "Check again" re-reads the outlets list and
   * re-selects (a now-pending outlet then shows the Awaiting panel). N2: gone from the list → 'unassigned'. */
  const [pendingRetry, setPendingRetry] = useState<'idle' | 'busy' | 'failed' | 'unassigned'>('idle');
  const retryPendingCheck = async () => {
    if (!selectedOutlet) return;
    setPendingRetry('busy');
    let next: 'idle' | 'failed' | 'unassigned' = 'failed';
    try {
      const r = await fetch('/api/sales/outlets', { cache: 'no-store' });
      const body = await r.json().catch(() => null);
      if (r.ok && body?.success) {
        const fresh = parseOutletsBody(body);
        setAssignedOutlets(fresh.outlets);
        setRegisteredPhones(fresh.phones);
        setPhoneUniqueness(fresh.phoneUniqueness);
        const match = fresh.outlets.find((o) => o.outletId === selectedOutlet.outletId);
        if (match) setSelectedOutlet(match);
        next = !match ? 'unassigned' : match.pendingKycUnavailable ? 'failed' : 'idle';
      }
    } catch {
      next = 'failed';
    }
    setPendingRetry(next);
  };

  /* ── Deep-link: ?outletId=<id> auto-selects that assigned outlet once loaded ── */
  useEffect(() => {
    if (typeof window === 'undefined' || selectedOutlet) return;
    const outletId = new URLSearchParams(window.location.search).get('outletId');
    if (!outletId) return;
    const match = assignedOutlets.find((o) => o.outletId === outletId);
    if (!match) return;
    setSelectedOutlet(match);
  }, [assignedOutlets, selectedOutlet]);

  /* Re-KYC deep-link step jump — done in a SEPARATE effect gated on featuresLoading so soFlag is
   * reliable. A RE_KYC_REQUIRED outlet has no Step-1 decision left ('Not Interested' is hidden),
   * so skip Step 1 → the flow chooser for a Bajaj SO, else straight to Details. Gating on
   * !featuresLoading closes the race where jumping before features load would force STANDARD
   * (soFlag false) and never offer the SO Declaration on re-KYC. Runs once (ref-guarded).
   * Rejected / resubmission deep-links KEEP Step 1 (the rep can still mark them Not Interested). */
  const reKycDeepLinkJumped = useRef(false);
  useEffect(() => {
    if (reKycDeepLinkJumped.current || featuresLoading || !selectedOutlet || step !== 'outlet') return;
    if (typeof window === 'undefined') return;
    const deepLinked = new URLSearchParams(window.location.search).get('outletId') === selectedOutlet.outletId;
    if (deepLinked && selectedOutlet.kycStatus === 'RE_KYC_REQUIRED') {
      reKycDeepLinkJumped.current = true;
      setStep(soFlag && flowVariant === null ? 'choose' : 'basic');
    }
  }, [selectedOutlet, featuresLoading, step, soFlag, flowVariant]);

  /* ── Outside-click: outlet dropdown ── */
  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (dropRef.current && !dropRef.current.contains(e.target as Node)) setDropOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  /* ── OTP resend countdown ── */
  useEffect(() => {
    if (submitOtpCountdown <= 0) return;
    const t = setInterval(() => setSubmitOtpCountdown((c) => c - 1), 1000);
    return () => clearInterval(t);
  }, [submitOtpCountdown]);

  /* Derived: is this a re-entry (re-KYC / rejected / resubmission) flow?
   * Also fires when the outlet carries admin re-KYC FIELD FLAGS even if its
   * submission status is APPROVED (a bulk / field-level re-KYC request on a live
   * outlet) — so such an outlet enters the locked-edit mode below. */
  const isReKYC = !!selectedOutlet && (
    ['RE_KYC_REQUIRED', 'REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED', 'DRAFT'].includes(selectedOutlet.kycStatus as string) ||
    // Flags persist through review, so gate on "actionable" (not under review) — else a
    // resubmitted outlet would re-enter locked-edit mode while its submission is in flight.
    isReKycActionable(selectedOutlet.reKycFlags, selectedOutlet.rawStatus)
  );

  /** True when a wizard field/doc slot (by its wizard key) is flagged for re-capture.
   *  Delegates to the canonical map so the amber highlight uses the RIGHT reKycFlags
   *  keys (fixes the old mobile/GST-cert/shop-doc mismatches). */
  const isReKYCFlagged = (wizardKey: string) => isWizardFieldFlagged(selectedOutlet?.reKycFlags, wizardKey);

  /** True once the KYC has been submitted (a submissionId exists). After this point the
   *  form fields must NOT be edited: handleSubmit short-circuits to the OTP step and never
   *  re-POSTs, so any edit the rep makes after hitting Back from OTP would be silently
   *  dropped (KYC-M5). We LOCK every editable field in this state instead. */
  const isSubmitted = submissionId != null;

  /** On re-entry with specific field flags, every NON-flagged mapped field/doc is
   *  LOCKED (disabled but pre-filled). A blanket re-KYC (no field flags) or a
   *  first-time KYC keeps everything editable — UNTIL the KYC is submitted, after which
   *  everything locks (KYC-M5: post-submit edits would be silently discarded). */
  /* "Nothing on file" (owner-approved platform-wide 2026-12-07): on a field-flagged re-KYC an UNFLAGGED slot with
   * nothing on file — no document of its type on the previous submission (server: existingKyc.onFileDocTypes), or an
   * empty / invalid required text value — is EDITABLE (and required wherever the normal rules require it) instead of
   * locked-and-empty, which deadlocked imported outlets (no owner photo / address proof / cheque / GST certificate).
   * The server applies the SAME rule (api/src/common/rekyc-fields allowedDocTypes / applyReKycTextLock). */
  const reKycOnFile: ReKycOnFile | null = selectedOutlet?.existingKyc
    ? {
        docTypes: selectedOutlet.existingKyc.onFileDocTypes ?? null,
        // Server-judged from exactly the columns it pins (never re-judged from the prefill here).
        textIssues: selectedOutlet.existingKyc.onFileTextIssues ?? null,
      }
    : null;
  /** The slot is editable ONLY because nothing is on file (drives the "Not on file" note). Cheque: under Option A the
   *  cheque is in scope only when the payment group is open, and then it is already group-flagged — so this branch
   *  never fires today (the group-only cheque note is handled by docFrameState). It is kept for the 'ALWAYS' scope,
   *  where an empty cheque slot also needs a reachable bank rail (mirrors the server's notOnFileDocTypes). */
  const isMissingOnFile = (wizardKey: string): boolean => {
    if (!isWizardFieldMissingOnFile(selectedOutlet?.reKycFlags, wizardKey, reKycOnFile)) return false;
    if (wizardKey === 'cheque') return isRailReachable('bank', railCtx);
    return true;
  };
  /** The field-level re-KYC lock applies ONLY when something is ON FILE for this outlet — i.e. the server sent
   *  `existingKyc` (it does whenever the outlet has a partner and re-entry is actionable). Mirrors the server, which
   *  pins / waives unflagged fields only when `outlet.partnerId` is set (KycService.create reKycActive /
   *  applyReKycTextLock). An outlet flagged BEFORE it was ever KYC'd (e.g. a bulk Re-KYC flag upload on a
   *  never-KYC'd outlet) has nothing to pin: locking its unflagged fields left them BLANK + LOCKED + REQUIRED
   *  (owner name / mobile) and the rep could not continue (staging 2026-12-16, ZZDEMO05). Such an outlet is a
   *  first KYC: every field is editable. */
  const reKycFieldLockApplies = !!selectedOutlet?.existingKyc;
  /** Review F2 — the GSTIN exactly as the SERVER judges it (a locked GST number = the stored one; an editable one = what
   *  is sent, blank with a non-GST document) and THE Sub-Stockist "no GSTIN" predicate built on it (server ssNoGstin). */
  const ssEffectiveGstin = (): string => substockistEffectiveGstin({
    gstLocked: !isSlotEditable('gstNumber'),
    storedGstin: selectedOutlet?.existingKyc?.gstNumber,
    typedGstin: form.gstNumber,
    nonGstDocPicked: govRegNonGst,
  });
  const ssNoGstinNow = (): boolean => substockistNoGstin(ssEffectiveGstin());
  /** THE editability rule for a mapped field / document slot (flagged, blanket / first-time, or nothing on file). */
  const isSlotEditable = (wizardKey: string): boolean =>
    !reKycFieldLockApplies
    // Sub-Stockist PAN card: open when its document rule could require it (mirror of the server's allowed set).
    || (wizardKey === 'panCard'
      ? substockistPanCardOpen(selectedOutlet?.reKycFlags, reKycOnFile?.docTypes ?? null)
      : isWizardFieldEditable(selectedOutlet?.reKycFlags, wizardKey) || isMissingOnFile(wizardKey))
    // Sub-Stockist (audit F2, mirror of the server): a flagged GSTIN opens the GST certificate upload (a changed GSTIN
    // needs its own certificate). Registration-document tenants: the registration slot opens once the GSTIN actually
    // CHANGED (server planGovRegistration ssGstChanged) — an unchanged one keeps carrying the document on file.
    || (isSS && wizardKey === 'businessDoc' && isWizardFieldFlagged(selectedOutlet?.reKycFlags, 'gstNumber')
      && (!govRegOn
        || form.gstNumber.trim().toUpperCase() !== (selectedOutlet?.existingKyc?.gstNumber ?? '').trim().toUpperCase()))
    // Sub-Stockist (audit F4): an unflagged PAN EMPTY / INVALID on file is opened (and demanded). The server reports it in
    // onFileTextIssues (isMissingOnFile above); this also covers an older server that doesn't.
    || (isSS && wizardKey === 'panNumber' && !SS_PAN_REGEX.test((selectedOutlet?.existingKyc?.panNumber ?? '').trim().toUpperCase()))
    // Sub-Stockist (audit round 2, F5 — mirror of the server): the PAN was opened by the rule above (not flagged) and the
    // typed PAN differs from the stored one with no GSTIN → a PAN card for the NEW PAN is needed, so its slot opens.
    || (isSS && wizardKey === 'panCard' && hasReKycFlags(selectedOutlet?.reKycFlags)
      && !isWizardFieldEditable(selectedOutlet?.reKycFlags, 'panNumber') && isSlotEditable('panNumber')
      && ssNoGstinNow()
      && form.panNumber.trim().toUpperCase() !== (selectedOutlet?.existingKyc?.panNumber ?? '').trim().toUpperCase());
  const isFieldLocked = (wizardKey: string) => isSubmitted || !isSlotEditable(wizardKey);
  /** A LOCKED document slot whose document IS on file (server list): the server carries it forward, so the step
   *  gates never demand it here — even when its preview could not be loaded (pending:// / foreign / too large /
   *  storage error / a failed prefill fetch) — and an empty slot reads "On file (kept)" instead of a dead dropzone. */
  const isKeptOnFile = (docKey: DocKey): boolean => !isSlotEditable(docKey) && isDocOnFile(docKey, reKycOnFile);
  /** A document requirement is met by a file in the slot, OR the slot is LOCKED on this re-KYC: a locked slot is
   *  never demanded by the step gates — with a document on file the server carries it forward ("On file (kept)");
   *  with none (Option A: an unflagged cheque / registration doc when payment / GST-PAN aren't being changed) it is
   *  simply not part of this re-KYC ("Not on file — not needed in this re-KYC"). First-time / blanket → editable. */
  const docSatisfied = (docKey: DocKey): boolean => !!docs[docKey] || !isSlotEditable(docKey);

  /* ── Pre-fill partner class from outlet ── */
  useEffect(() => {
    if (selectedOutlet) setForm((f) => ({ ...f, partnerClass: selectedOutlet.type }));
  }, [selectedOutlet]);

  /* ── Per-outlet payout MANDATE → pinned paymentMode ──
   *   The selected outlet's requiredPaymentType (BANK/UPI/ANY), honoring the tenant UPI
   *   gate, decides the ONE mode the form must PIN (or null when the rep may choose).
   *   The tenant gate wins inside the helper (a UPI outlet on upiEnabled=false → 'bank').
   *   `pinnedMode` also feeds <BankOrUpiSection lockedMode> below to lock/hide the toggle. */
  const upiEnabled = getGifsySettings().salesApp?.upiEnabled === true;
  // Per-tenant manual UPI entry (default OFF → QR scan only). Only changes user-facing copy here
  // ("scan or enter"); BankOrUpiSection owns the input itself.
  const upiManualEntry = getGifsySettings().salesApp?.upiManualEntry === true;
  // Per-tenant GSTIN-compulsory switch (default ON). Drives the entry-form required marker +
  // a pre-submit guard; the BACKEND (kyc.service create) is the authoritative enforcer.
  // SO-variant makes GSTIN optional (plain field on the Declaration step); STANDARD unchanged.
  // Government Registration Document tenants: the flag REPLACES kycGstinRequired — GST is compulsory exactly when a
  // GST Certificate is picked (STANDARD). Flag OFF → today's expression, untouched.
  // Sub-Stockist (S6, both branches): GSTIN optional — mirrors the server, which never demands a GSTIN for a
  // Sub-Stockist (planGovRegistration: ssNoGstin → no registration type → no "GSTIN required"; the flag-OFF
  // kycGstinRequired guard skips isSubstockist). No GSTIN → the PAN card is demanded instead (S8).
  const gstinRequired = govRegOn
    ? govRegType === 'GST_CERTIFICATE' && !isSoVariant && !isSS
    : getGifsySettings().kycGstinRequired !== false && !isSoVariant && !isSS; // Sub-Stockist: GSTIN optional (S6)
  /* ── Payout rail: allowed rails, lock + default (lib/payout-rail — mirrors the backend) ──
   *   permitted = the rails the tenant UPI gate + the outlet MANDATE allow (allowedPaymentModes;
   *               the tenant gate wins — a UPI outlet on upiEnabled=false → bank only).
   *   reachable = a rail whose routing fields (upi: upiId · bank: accountNumber + ifscCode) are each
   *               EDITABLE (brand-new KYC / blanket re-KYC / flagged) or already STORED (existingKyc).
   *   allowed   = permitted ∩ reachable. One → toggle LOCKED to it ("can't be changed in this
   *               re-KYC" only when the re-KYC is the reason); two → free; zero → locked to the
   *               live rail (or bank) and its locked payout fields raise no validation errors.
   *   Default   = the one rail with a FLAGGED routing field (if allowed), else the live rail
   *               (existingKyc.paymentMode) if allowed, else the first allowed rail.
   *   The SAME editable() definition drives the payout inputs' lock + the Bank-step gate below, so
   *   the form never blocks on a field the rep can't change and never offers a rail the server
   *   would reject. `lockedPaymentMode` feeds <BankOrUpiSection lockedMode> to hide the toggle. */
  const railCtx: PayoutRailContext = {
    isNewKyc:       !selectedOutlet?.existingKyc,
    flags:          selectedOutlet?.reKycFlags,
    stored:         selectedOutlet?.existingKyc
      ? {
          upiId:         selectedOutlet.existingKyc.upiId,
          accountNumber: selectedOutlet.existingKyc.accountNumber,
          ifscCode:      selectedOutlet.existingKyc.ifscCode,
        }
      : null,
    liveRail:       selectedOutlet?.existingKyc?.paymentMode ?? null,
    permittedRails: allowedPaymentModes(selectedOutlet?.requiredPaymentType ?? 'ANY', upiEnabled),
  };
  const railDecision = selectedOutlet ? decidePayoutRail(railCtx) : null;
  /* The mode the toggle is pinned to (mandate / tenant gate / re-KYC reachability), or null. */
  const lockedPaymentMode: PaymentMode | null = railDecision?.lockedRail ?? null;
  /* Show the "can't be changed in this re-KYC" note only when the re-KYC itself caused the lock. */
  const reKycRailLock: PaymentMode | null =
    isReKYC && railDecision?.lockedByReKyc ? lockedPaymentMode : null;
  const railDefault: PaymentMode | null = railDecision?.defaultRail ?? null;
  /** Payout field editability (form keys + the 'cheque' slot) — the backend's editable(f). */
  const isPayoutEditable = (f: Parameters<typeof isPayoutFieldEditable>[0]) => isPayoutFieldEditable(f, railCtx);

  /* Force paymentMode to the locked rail whenever the selected outlet changes AND on the
   * ?outletId= re-entry prefill (keyed on outletId so re-derivation fires on outlet switch).
   * This also fixes the latent re-entry bug where a UPI outlet re-opened in bank mode
   * (paymentMode defaults to 'bank' and was never re-derived). An unlocked FIRST-TIME KYC keeps
   * the rep's current choice; an unlocked re-KYC opens on the derived default rail. */
  useEffect(() => {
    if (lockedPaymentMode) setPaymentMode(lockedPaymentMode);
    else if (isReKYC && railDefault) setPaymentMode(railDefault);
  }, [selectedOutlet?.outletId, lockedPaymentMode, isReKYC, railDefault]);

  /* ── Group-PAN lock (grouped-before-KYC child of an APPROVED parent) ──
   *   When the outlet's approved parent has a canonical PAN, the child PAN is PINNED to
   *   it: the field is forced to `groupPan`, read-only + disabled, and badged. When the
   *   parent has no PAN yet (`groupPan` null) there is nothing to lock to → PAN stays
   *   editable. Composes with the GSTIN-derived read-only below (both → consistently
   *   locked). Backend `checkPanMatchesGroup` is the authoritative guard. */
  const groupPan = selectedOutlet?.parentPrefill?.groupPan ?? null;
  const groupPanLocked = !!groupPan;

  /* ── Government Registration Document: editability, offered types, PAN rule (flag ON only) ──
   *   The `gstCertificate` re-KYC flag governs the type + number + name + upload (wizard key `businessDoc`).
   *   When the GST number is LOCKED on a re-KYC, only types of the SAME GST-ness as the previous submission are
   *   offered (switching GST ↔ non-GST needs the GST details reopened — the server refuses it otherwise). The previous
   *   GST-ness is the SERVER's `priorGstness` (mirrors its switch rule exactly); null = none (legacy outlet without a
   *   registration document or GSTIN) → the server allows any type, so every type is offered. An older server without
   *   the field → derived from existingKyc.govRegistration.type (null type → no prior GST-ness). */
  const govRegEditable = isSlotEditable('businessDoc');
  /** Sub-Stockist on a registration-document tenant (owner decision 2026-12-24): "no GSTIN → PAN card only" — with no
   *  GSTIN the registration document is NOT demanded; one the rep provides is still validated (optional-but-valid, like
   *  the SO variant). "No GSTIN" = ssNoGstinNow(), EXACTLY the server's planGovRegistration ssNoGstin (review F2: a
   *  LOCKED stored GSTIN counts as a GSTIN even when a non-GST document is picked).
   *  STANDARD (isSS false) → false → every registration-document rule below is unchanged. */
  const ssGovRegOptional = isSS && govRegOn && ssNoGstinNow();
  /** …and with a GST Certificate selected and no GSTIN there is nothing to upload: the slot is hidden (never sent). */
  const ssGovRegGstSlotHidden = ssGovRegOptional && !govRegNonGst && !isFieldLocked('gstNumber');
  const govRegRequired = !isSoVariant && !ssGovRegOptional;
  const priorGstness: GovRegPriorGstness = (() => {
    const k = selectedOutlet?.existingKyc;
    if (!k) return null;
    const explicit = k.priorGstness !== undefined ? k.priorGstness : k.govRegistration?.priorGstness;
    if (explicit !== undefined) return explicit === 'GST' || explicit === 'NON_GST' ? explicit : null;
    const t = k.govRegistration?.type;
    return isGovRegType(t) ? (t === 'GST_CERTIFICATE' ? 'GST' : 'NON_GST') : null;
  })();
  /** "Nothing on file" opened the registration slot while the GST number is LOCKED and BLANK on file: a GST
   *  Certificate could never carry a GSTIN in this re-KYC → only the non-GST types (the server refuses GST too). */
  const govRegNonGstOnly =
    govRegOn && !!selectedOutlet?.existingKyc && isMissingOnFile('businessDoc')
    && !isWizardFieldEditable(selectedOutlet?.reKycFlags, 'gstNumber')
    && (selectedOutlet.existingKyc.gstNumber ?? '').trim() === '';
  const govRegOptions: readonly GovRegistrationDocType[] =
    govRegNonGstOnly
      ? GOV_REG_DOC_TYPES.filter((t) => t !== 'GST_CERTIFICATE')
      : !!selectedOutlet?.existingKyc && priorGstness !== null
        && !isWizardFieldEditable(selectedOutlet?.reKycFlags, 'gstNumber')
        ? GOV_REG_DOC_TYPES.filter((t) => (t === 'GST_CERTIFICATE') === (priorGstness === 'GST'))
        : GOV_REG_DOC_TYPES;
  /** PAN is TYPED (no GSTIN this submission to derive it from): a non-GST document, OR a GST Certificate whose GST
   *  number is locked on this re-KYC with no GSTIN stored (legacy) — the server then demands the PAN itself. */
  const govRegLegacyGstPan =
    govRegOn && govRegType === 'GST_CERTIFICATE' && isFieldLocked('gstNumber') && form.gstNumber.trim() === '';
  const panTypedGovReg = govRegNonGst || govRegLegacyGstPan;
  /** STANDARD: a typed PAN is compulsory — unless locked on this re-KYC (never demanded, even when stored blank) or
   *  pinned to the group PAN. SO variant: optional (its existing optional-but-valid check). */
  const panRequiredNonGst = panTypedGovReg && !isSoVariant && !isFieldLocked('panNumber') && !groupPanLocked;
  /** A typed PAN must be valid (STANDARD and SO alike), unless the PAN is locked. */
  const panInvalidNonGst =
    panTypedGovReg && !isFieldLocked('panNumber') && form.panNumber.trim() !== '' && !isValidPan(form.panNumber);
  const PAN_FORMAT_MSG = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';
  /** GST Certificate (flag ON, STANDARD + SO): a typed PAN must equal the PAN inside a valid GSTIN (server rule 3).
   *  STANDARD derives it (read-only) so this only fires on the SO variant's editable PAN or a group-pinned PAN. */
  const gstDerivedPan = govRegOn && !govRegNonGst && isValidGstin(form.gstNumber) ? panFromGstin(form.gstNumber.trim().toUpperCase()) : null;
  const panGstMismatchMsg =
    gstDerivedPan && !isFieldLocked('panNumber') && isValidPan(form.panNumber)
      && form.panNumber.trim().toUpperCase() !== gstDerivedPan
      ? `PAN must match the PAN inside the GSTIN (${gstDerivedPan}).`
      : null;
  /** PAN-only re-KYC on a GST outlet: the GSTIN is LOCKED (and valid) but the PAN is reopened. The server demands the
   *  PAN inside that GSTIN, which the rep could not otherwise produce (the stored PAN may differ, the GSTIN can't be
   *  edited) → the PAN is filled from the locked GSTIN and kept read-only. Group PAN lock wins (unchanged). */
  const panPinnedToLockedGstin =
    govRegOn && govRegType === 'GST_CERTIFICATE' && !!selectedOutlet?.existingKyc && !isSubmitted && !groupPanLocked
    && !isWizardFieldEditable(selectedOutlet?.reKycFlags, 'gstNumber')
    && isWizardFieldEditable(selectedOutlet?.reKycFlags, 'panNumber')
    && isValidGstin(form.gstNumber);
  const lockedGstinPan = panPinnedToLockedGstin ? panFromGstin(form.gstNumber.trim().toUpperCase()) : null;
  useEffect(() => {
    if (!lockedGstinPan) return;
    setForm((f) => (f.panNumber === lockedGstinPan ? f : { ...f, panNumber: lockedGstinPan }));
    // form.panNumber too: the re-entry pre-fill (declared later) restores the stored PAN after this runs.
  }, [lockedGstinPan, form.panNumber]);
  /** SO variant + non-GST: a typed Registration No. / Others name needs its document uploaded (server §5.4). */
  const soGovRegUploadMsg =
    govRegOn && (isSoVariant || ssGovRegOptional) && govRegNonGst && govRegEditable && !docs.businessDoc
      && (govRegNumber.trim() !== '' || (govRegType === 'GOVREG_OTHER' && govRegName.trim() !== ''))
      ? `Upload the ${GOV_REG_HEADING} (${govRegDisplayLabel(govRegType, govRegName)}).`
      : null;
  /** First server-worded Government Registration Document problem (submit guard), or null. Flag OFF → always null. */
  const govRegSubmitError: string | null = !govRegOn
    ? null
    : govRegistrationFirstError({
        type: govRegType, number: govRegNumber, name: govRegName, required: govRegRequired, editable: govRegEditable,
      })
      ?? soGovRegUploadMsg
      ?? (panRequiredNonGst && form.panNumber.trim() === '' ? 'PAN is required.' : null)
      ?? (panInvalidNonGst ? PAN_FORMAT_MSG : null)
      ?? panGstMismatchMsg;

  /* ── Inherited-document relaxation (grouped child keeping the group's UNCHANGED
   *   identity/payout) ──
   *   When the approved group source has a GST certificate / cancelled cheque on file
   *   (backend flags `gstCertInheritable` / `chequeInheritable`), the child rep does NOT
   *   need to re-upload that doc *provided* the corresponding fields still match the group
   *   source AND the rep hasn't uploaded a fresh doc. The backend attaches the inherited
   *   doc authoritatively — this only relaxes the FE required-gate + shows an inherited
   *   badge. Comparisons are normalised (GST/IFSC upper-cased + trimmed; account trimmed)
   *   so a case/space variant never wrongly forces a re-upload nor wrongly waives it. If
   *   the rep edits GST/bank away from the group value, or uploads a fresh doc, these
   *   flags become false automatically and the gate reverts to required. */
  const pf = selectedOutlet?.parentPrefill;
  const normUpper = (s?: string | null) => (s ?? '').trim().toUpperCase();
  const normTrim = (s?: string | null) => (s ?? '').trim();

  /* FIRST-KYC only. The backend group carry-forward is scoped to a brand-new grouped child
   * (`!outlet.partnerId`); a re-KYC / re-entry (existingKyc set) is handled by the per-outlet
   * carry-forward and its flagged docs must be re-uploaded. The FE waiver MUST share that scope —
   * otherwise a re-KYC child could be waived here while the backend attaches nothing, leaving it
   * approved with a required (admin-flagged) document missing. Mirrors the group-prefill guard below. */
  const isFreshKyc = !selectedOutlet?.existingKyc;

  const gstCertInherited =
    isFreshKyc &&
    !!pf?.gstCertInheritable &&
    normUpper(form.gstNumber) !== '' &&
    normUpper(form.gstNumber) === normUpper(pf?.gstNumber) &&
    !docs.businessDoc;

  const chequeInherited =
    isFreshKyc &&
    !!pf?.chequeInheritable &&
    paymentMode === 'bank' &&
    normTrim(form.accountNumber) !== '' &&
    normTrim(form.accountNumber) === normTrim(pf?.bankAccountNumber) &&
    normUpper(form.ifscCode) !== '' &&
    normUpper(form.ifscCode) === normUpper(pf?.ifscCode) &&
    !docs.cheque;

  /* ── Sub-Stockist KYC: PAN + document rule (SUBSTOCKIST-KYC.md §4 S3–S8; the server is authoritative) ──
   *   PAN required when editable (a locked PAN is never demanded) + format; GSTIN optional but valid when given;
   *   GSTIN given → GST certificate required (PAN card optional); no GSTIN → PAN card required. A carried-forward
   *   document counts: the group GST certificate (gstCertInherited) / a LOCKED slot whose document is on file (re-KYC).
   *   isSS false (STANDARD, incl. Deoleo) → every value below is inert. */
  const ssGstin = ssEffectiveGstin(); // review F2: the server's effective GSTIN (locked → stored)
  const ssDocReq = substockistDocRequirement(ssGstin);
  const ssPanValue = (groupPan ?? form.panNumber).trim().toUpperCase();
  const ssPanMissing = isSS && !isFieldLocked('panNumber') && !groupPanLocked && ssPanValue === '';
  const ssPanInvalid = isSS && !isFieldLocked('panNumber') && ssPanValue !== '' && !SS_PAN_REGEX.test(ssPanValue);
  const ssGstinInvalid =
    isSS && !govRegNonGst && !isFieldLocked('gstNumber') && form.gstNumber.trim() !== '' && !isValidGstin(form.gstNumber);
  const ssPanCardOnFile = (reKycOnFile?.docTypes ?? []).includes('PAN_CARD');
  // A field-flagged re-KYC locks the PAN card slot only when the policy can't need a new one (nothing GST/PAN-side
  // flagged AND one is on file — see isSlotEditable); the server then carries the one on file.
  const ssPanCardLocked = isFieldLocked('panCard');
  /** The GST certificate slot shows (and travels) — always, except a Sub-Stockist KYC with no GSTIN (non-registration
   *  tenants; with the registration-document flag ON the picker's own rules govern the slot, unchanged). */
  const ssShowGstCertSlot = !isSS || (govRegOn ? !ssGovRegGstSlotHidden : ssDocReq.gstCertificate === 'required');
  /* Audit F2 (mirror of the server): on a re-KYC a CHANGED GSTIN / PAN needs a fresh document — the pre-filled prior
   * file (carriedOver) no longer proves the new number, so it doesn't satisfy the rule and is not sent. */
  const sameId = (a?: string | null, b?: string | null) => (a ?? '').trim().toUpperCase() === (b ?? '').trim().toUpperCase();
  const ssStored = selectedOutlet?.existingKyc;
  const ssGstChanged = isSS && !!ssStored && isWizardFieldFlagged(selectedOutlet?.reKycFlags, 'gstNumber')
    && !sameId(ssGstin, ssStored.gstNumber);
  // Field-flagged re-KYC only, like the server (flagged or opened PAN = editable here); a blanket re-KYC carries as before.
  const ssPanChanged = isSS && !!ssStored && hasReKycFlags(selectedOutlet?.reKycFlags) && !isFieldLocked('panNumber')
    && !sameId(ssPanValue, ssStored.panNumber);
  /** Sub-Stockist (audit F4): the PAN is editable on this field-flagged re-KYC ONLY because nothing valid is on file
   *  (not flagged itself) — reported to the server as an opened field (stale-list refusal, audit round 2 F4). */
  const ssPanOpenedByRule = isSS && reKycFieldLockApplies && hasReKycFlags(selectedOutlet?.reKycFlags)
    && !isWizardFieldEditable(selectedOutlet?.reKycFlags, 'panNumber') && isSlotEditable('panNumber');
  const ssGstCertStale = ssGstChanged && !!docs.businessDoc?.carriedOver;
  const ssPanCardStale = ssPanChanged && !!docs.panCard?.carriedOver;
  /* Audit F5: the PAN must equal the PAN inside a valid GSTIN — checked for a Sub-Stockist whatever the registration
   * flag (the PAN may be locked / pinned to the group PAN and so not derived from the GSTIN). */
  const ssPanGstMismatchMsg =
    isSS && !panGstMismatchMsg && !govRegNonGst && isValidGstin(form.gstNumber) && SS_PAN_REGEX.test(ssPanValue)
      && ssPanValue !== panFromGstin(form.gstNumber.trim().toUpperCase())
      ? `PAN must match the PAN inside the GSTIN (${panFromGstin(form.gstNumber.trim().toUpperCase())}).`
      : null;
  const ssPanCardSatisfied = (!!docs.panCard && !ssPanCardStale)
    || (ssPanCardLocked && !ssPanChanged && (ssPanCardOnFile || !reKycOnFile?.docTypes));

  /* Keep the PAN FORM value pinned to the group PAN whenever locked, so submit always
   * sends the group's canonical PAN — even on a re-entry whose existingKyc PAN differs,
   * or after the parent PAN resolves. The input also forces the display value below.
   * `if (!groupPan) return` narrows groupPan to a string for the setForm below. */
  useEffect(() => {
    if (!groupPan) return;
    setForm((f) => (f.panNumber === groupPan ? f : { ...f, panNumber: groupPan }));
  }, [groupPan]);

  /* ── Pre-fill existing KYC data when a Re-KYC outlet is selected ── */
  useEffect(() => {
    if (!selectedOutlet?.existingKyc) {
      // FRESH outlet (no prior KYC): clear any payment text fields carried over from a
      // previously-selected re-entry outlet — else one outlet's bank/UPI details bleed into
      // this outlet's submission (the per-outlet pinned-mode mandate makes this easier to hit).
      setForm((f) => ({ ...f, bankName: '', accountHolderName: '', accountNumber: '', ifscCode: '', upiId: '' }));
      setUpiCaptureMethod(null);
      // Government Registration Document: a fresh KYC always starts on the default (GST Certificate).
      govRegTypeRef.current = 'GST_CERTIFICATE';
      setGovRegType('GST_CERTIFICATE'); setGovRegNumber(''); setGovRegName('');
      return;
    }
    const k = selectedOutlet.existingKyc;
    setUpiCaptureMethod(k.upiId ? (k.upiCaptureMethod ?? null) : null);
    // Government Registration Document (re-entry / resubmit / re-KYC): pre-select the previously submitted type and
    // pre-fill its number + (Others) name. Legacy / absent (incl. every flag-OFF tenant) → GST Certificate.
    const g = k.govRegistration;
    const prefillGovRegType: GovRegistrationDocType = g && isGovRegType(g.type) ? g.type : 'GST_CERTIFICATE';
    // A pre-fill that CHANGES the selection never leaves a file of the old type in the slot (the re-entry document
    // pre-fill then carries the matching document, if any).
    if (govRegTypeRef.current !== prefillGovRegType) setDocs((d) => (d.businessDoc ? { ...d, businessDoc: null } : d));
    govRegTypeRef.current = prefillGovRegType;
    setGovRegType(prefillGovRegType);
    setGovRegNumber(prefillGovRegType !== 'GST_CERTIFICATE' ? (g?.number ?? '') : '');
    setGovRegName(prefillGovRegType === 'GOVREG_OTHER' ? (g?.name ?? '') : '');
    setForm((f) => ({
      ...f,
      partnerName:   k.partnerName,
      mobile:        k.mobile,
      // A non-GST previous document (only ever reported for a flag-ON tenant) never restores the stored GSTIN — e.g.
      // a GST → FSSAI switch still pending approval: the GST field is hidden, never sent, and the PAN stays typed.
      gstNumber:     prefillGovRegType !== 'GST_CERTIFICATE' ? '' : k.gstNumber,
      // Group-PAN lock wins over the existing-KYC PAN: when this grouped child's PAN is
      // pinned to the group's canonical `groupPan`, the re-entry prefill must NOT restore
      // the stale existingKyc PAN — otherwise the locked input DISPLAYS groupPan while
      // form.panNumber holds the old value, and submit would send the wrong (uneditable)
      // PAN → backend checkPanMatchesGroup hard-blocks. Keeps the code comment's claim
      // ("submit always sends the group's canonical PAN even on re-entry") true.
      panNumber:     groupPan ?? k.panNumber,
      address:       k.address,
      city:          k.city,
      state:         k.state,
      pincode:       k.pincode,
      bankName:      k.bankName,
      accountHolderName: k.accountHolderName,
      accountNumber: k.accountNumber,
      ifscCode:      k.ifscCode,
      upiId:         k.upiId,
    }));
    // Trigger mobile-conflict check for the pre-filled number
    if (k.mobile.length === 10) setMobileCheck('ok');
    setMobileOutletWarning(''); // a warning typed against another outlet never carries over
  }, [selectedOutlet]);

  /* ── Pre-fill owner identity from an APPROVED parent (grouped-before-KYC child) ──
   *   When the selected outlet carries `parentPrefill` (present only when it has an
   *   approved parent) AND this is a FRESH KYC (no `existingKyc` re-entry), seed the
   *   owner identity/payout fields from the parent so the rep CONFIRMS rather than
   *   re-types. Everything stays EDITABLE; PAN is separately pinned to the group PAN
   *   below. Declared AFTER the existingKyc effect so, for a fresh outlet, it wins the
   *   shared setForm ordering (existingKyc clears the bank fields → this re-seeds them).
   *   Mobile is intentionally NOT pre-filled — each outlet needs its own unique number. */
  useEffect(() => {
    const pf = selectedOutlet?.parentPrefill;
    if (!pf || selectedOutlet?.existingKyc) return; // no parent, or a re-entry → skip
    if (pf.upiId) setUpiCaptureMethod(pf.upiCaptureMethod ?? null);
    setForm((f) => ({
      ...f,
      partnerName:       pf.ownerName          ?? f.partnerName,
      gstNumber:         pf.gstNumber           ?? f.gstNumber,
      // PAN: the group's canonical PAN wins (it's the locked value); else the parent PAN.
      panNumber:         pf.groupPan ?? pf.panNumber ?? f.panNumber,
      bankName:          pf.bankName            ?? f.bankName,
      accountHolderName: pf.bankAccountHolder   ?? f.accountHolderName,
      accountNumber:     pf.bankAccountNumber   ?? f.accountNumber,
      ifscCode:          pf.ifscCode            ?? f.ifscCode,
      upiId:             pf.upiId               ?? f.upiId,
    }));
  }, [selectedOutlet]);

  /* ── Reset all captured/carried-over evidence whenever the SELECTED OUTLET changes,
   *     so one outlet's documents/photos/geo/signature can NEVER bleed into another
   *     outlet's submission (the rep can switch outlets on the picker mid-flow).
   *     Keyed on outletId so re-selecting the SAME outlet preserves the rep's edits.
   *     Declared BEFORE the prefill effect so it runs first on an outlet change. ── */
  const lastOutletIdRef = useRef<string | null>(null);
  useEffect(() => {
    const oid = selectedOutlet?.outletId ?? null;
    if (lastOutletIdRef.current === oid) return; // same outlet → keep the rep's edits
    lastOutletIdRef.current = oid;
    setDocs({ businessDoc: null, ownerPhoto: null, shopAddressDoc: null, storeBoardPhoto: null, cheque: null, selfDeclaration: null, panCard: null });
    setBoardPhotoGeo(null); setBoardPhotoGeoError(''); setBoardPhotoGeoLoading(false); boardPhotoGeoLoadingRef.current = false; setBoardPhotoLockMs(null); setBoardPhotoGeoPrecise(false);
    setPaymentGeo(null); setPaymentGeoError(''); setPaymentGeoLoading(false); paymentGeoLoadingRef.current = false;
    setPendingSignature(null); setSignatureCarriedOver(false); setSigNoteSlot(false); setHasSigned(false);
    signatureSnapshotRef.current = null; paintedCanvasRef.current = null;
    const canvas = signatureCanvasRef.current;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    // SO-declaration fields/signature never bleed across outlets either. The flow CHOICE also
    // resets on every outlet switch (owner, 2026-10-16) → the rep re-picks Document vs SO
    // Declaration for the new outlet (guarded by lastOutletIdRef, so re-selecting the SAME
    // outlet keeps the choice).
    setFlowVariant(null);
    setSoFatherName(''); setOwnerResidence(''); setResidenceSameAsOutlet(false);
    setSoConfirmed(false); setSoHasSigned(false); soSigRef.current?.clear();
    prefilledKycRef.current = null; // re-arm the prefill for the new outlet
  }, [selectedOutlet?.outletId]);

  /* ── Re-entry: pre-fill the DOCUMENTS, PHOTOS, geo + signature from the previous
   *     (rejected / re-KYC) submission so the rep edits only what's needed, instead
   *     of re-uploading everything. Fetches the one submission (GET /api/kyc/:id —
   *     which already inlines each doc as a data URL) on outlet selection, once. ── */
  useEffect(() => {
    const kycId  = selectedOutlet?.kycId;
    const status = selectedOutlet?.kycStatus ?? '';
    if (!kycId || !RE_ENTRY_STATUSES.has(status)) return;
    if (prefilledKycRef.current === kycId) return; // fill a given submission only once
    // Wait for the tenant features: whether a Government Registration Document (GOVREG_*) is carried into the
    // registration slot depends on the tenant flag (OFF → skipped, exactly as before).
    // An UNREADABLE settings response also waits (the Retry notice is shown) — it fills once a retry succeeds.
    if (featuresLoading || featuresUnavailableBlocks) return;
    prefilledKycRef.current = kycId;
    const priorGovReg = selectedOutlet?.existingKyc?.govRegistration;

    (async () => {
      try {
        const res = await fetch(`/api/kyc/${kycId}`);
        const body = await res.json().catch(() => ({ success: false }));
        if (!body?.success || !body.data?.submission) return;
        const sub = body.data.submission as {
          documents?: Array<{
            documentType: string; fileKey?: string; fileUrl?: string; viewUrl?: string | null;
            fileName?: string | null; mimeType?: string | null; fileSizeBytes?: number | null;
          }>;
          boardPhotoLat?: string | number | null; boardPhotoLng?: string | number | null;
          boardPhotoGeoAccuracy?: string | number | null; boardPhotoGeoAt?: string | null;
          paymentLat?: string | number | null; paymentLng?: string | number | null;
          paymentGeoAccuracy?: string | number | null; paymentGeoAt?: string | null;
          addressNameMismatch?: boolean;
        };

        // Carry over the shop-board/address-proof name-mismatch declaration so a re-KYC
        // resubmit doesn't silently drop the waiver (which would re-require an address proof
        // the outlet legitimately doesn't have) or lose the reviewer's mismatch badge.
        setNameMismatch(sub.addressNameMismatch === true);

        // Documents + photos → form slots. SIGNATURE is handled via the pad below.
        const nextDocs: Partial<Record<DocKey, UploadedFile>> = {};
        let carriedGovRegType: GovRegistrationDocType | null = null;
        for (const d of sub.documents ?? []) {
          if (d.documentType === 'SIGNATURE') {
            if (d.viewUrl) { setPendingSignature(d.viewUrl); setSignatureCarriedOver(true); setSigNoteSlot(true); }
            continue;
          }
          let key: DocKey | undefined = DOC_TYPE_TO_KEY[d.documentType];
          // Government Registration Document tenants: EVERY registration type (GST + GOVREG_*) fills the registration
          // slot. The SELECTION always comes from the server's existingKyc (the last accepted submission — legacy /
          // none → GST Certificate), never from this latest attempt; a doc of any other type is not carried (the rep
          // re-uploads — the payload type must match the file).
          if (govRegOn && isGovRegType(d.documentType)) {
            const selectedType: GovRegistrationDocType =
              priorGovReg && isGovRegType(priorGovReg.type) ? priorGovReg.type : 'GST_CERTIFICATE';
            if (selectedType !== d.documentType) continue;
            key = 'businessDoc';
            carriedGovRegType = d.documentType;
          }
          // Only carry over real GCS-backed docs we can both preview (viewUrl) and
          // re-reference on resubmit (fileKey + fileUrl). pending:// / unmapped → skip.
          if (!key || !d.viewUrl || !d.fileKey || !d.fileUrl) continue;
          nextDocs[key] = {
            name:          d.fileName ?? d.documentType,
            size:          d.fileSizeBytes ?? 0,
            type:          d.mimeType ?? 'image/jpeg',
            dataUrl:       d.viewUrl,            // inlined preview
            fileKey:       d.fileKey,            // resubmit reuses the same GCS object
            fileUrl:       d.fileUrl,
            fileName:      d.fileName ?? undefined,
            mimeType:      d.mimeType ?? undefined,
            fileSizeBytes: d.fileSizeBytes ?? undefined,
            uploadState:   'uploaded',
            carriedOver:   true,
          };
        }
        // Government Registration Document tenants: this fetch can land AFTER the rep has already changed the dropdown or
        // uploaded a document — never drop the previous document into the slot then (it would be saved under the wrong
        // type, or overwrite the rep's file). Flag OFF → merged exactly as before.
        if (govRegOn && nextDocs.businessDoc) {
          const carriedType = carriedGovRegType;
          setDocs((cur) => {
            const skip = !!cur.businessDoc || carriedType !== govRegTypeRef.current;
            const { businessDoc: carried, ...rest } = nextDocs;
            return { ...cur, ...rest, ...(skip ? {} : { businessDoc: carried }) };
          });
        } else if (Object.keys(nextDocs).length) setDocs((cur) => ({ ...cur, ...nextDocs }));

        // Carry over the geo proofs so the rep isn't forced back on-site to re-shoot
        // a photo that was fine (the store hasn't moved). A fresh re-take re-captures.
        // Prisma Decimal columns arrive as strings → coerce; reject NaN so a bad value
        // can't poison the geo (Number.isFinite, not `?? 0`, which lets NaN through).
        const fin = (v: unknown): number | null => {
          if (v == null) return null;
          const n = Number(v);
          return Number.isFinite(n) ? n : null;
        };
        const lat1 = fin(sub.boardPhotoLat), lng1 = fin(sub.boardPhotoLng);
        if (lat1 != null && lng1 != null) {
          boardGeoPrefilledRef.current = true;
          setBoardPhotoGeo({
            lat: lat1, lng: lng1,
            accuracy: Math.round(fin(sub.boardPhotoGeoAccuracy) ?? 0),
            ts: sub.boardPhotoGeoAt ?? new Date().toISOString(),
          });
        }
        const lat2 = fin(sub.paymentLat), lng2 = fin(sub.paymentLng);
        if (lat2 != null && lng2 != null) {
          setPaymentGeo({
            lat: lat2, lng: lng2,
            accuracy: Math.round(fin(sub.paymentGeoAccuracy) ?? 0),
            ts: sub.paymentGeoAt ?? new Date().toISOString(),
          });
        }
      } catch {
        // Best-effort prefill. A failure leaves the slots empty: an EDITABLE slot (flagged / nothing on file) is then
        // simply captured again, while a LOCKED slot whose document is on file reads "On file (kept)" and is never
        // demanded by the step gates (isKeptOnFile — the server carries it forward). Text fields + the remark still
        // pre-fill from the outlets list payload.
        prefilledKycRef.current = null; // allow a retry on re-selection
      }
    })();
  }, [selectedOutlet, featuresLoading, featuresUnavailableBlocks, govRegOn]);

  /* Draw a carried-over signature onto the pad once the Bank step mounts it. */
  useEffect(() => {
    if (step !== 'bank' || !pendingSignature || hasSigned) return;
    const canvas = signatureCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const img = new Image();
    img.onload = () => {
      // SIG-2 audit: never paint the carried-over signature over a stroke the rep has started.
      if (drawingRef.current || strokeDrewRef.current) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      snapshotSignature(canvas);
      setHasSigned(true);
      setPendingSignature(null);
    };
    img.src = pendingSignature;
    return () => { img.onload = null; };
  }, [step, pendingSignature, hasSigned, drawingRef, strokeDrewRef]); // the two refs are stable (useSignatureCanvas)

  /* The pad remounted blank while the owner had signed (Bank → Back → Bank, Declaration/OTP → Back): repaint the
   * snapshot so what the rep sees — and what the blank-signature guard reads — is the signature they will submit. */
  useEffect(() => {
    if (step !== 'bank' || !hasSigned) return;
    const canvas = signatureCanvasRef.current;
    const snap = signatureSnapshotRef.current;
    if (!canvas || !snap || paintedCanvasRef.current === canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const img = new Image();
    img.onload = () => {
      if (drawingRef.current || strokeDrewRef.current) return; // never paint over a stroke the rep has started
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      paintedCanvasRef.current = canvas;
    };
    img.src = snap;
    return () => { img.onload = null; };
  }, [step, hasSigned, drawingRef, strokeDrewRef]);

  /* SIG-2 (audit): from the first touch on a signature pad until the step changes, the page may only GROW.
   * Rows below the pad ("Signature required", the "To continue" gate, the carried-over note) unmount once
   * the rep signs; with the page scrolled to the bottom that shrank the page, the scroll clamped and the pad
   * moved under the finger (mid-stroke, or between a first and second stroke). Pinning the current height as
   * a min-height keeps the pad still whichever rows disappear; released on every step change. */
  const pageRootRef = useRef<HTMLDivElement>(null);
  const [lockedMinHeight, setLockedMinHeight] = useState<number | null>(null);
  const lockPageHeight = () => {
    const h = pageRootRef.current?.offsetHeight ?? 0;
    if (h > 0) setLockedMinHeight((prev) => (prev != null && prev >= h ? prev : h));
  };
  useEffect(() => { setLockedMinHeight(null); }, [step]);

  /* ── Geo capture helpers ──
   *  KYC-H2: each fires an async getCurrentPosition; the caller (auto-trigger on capture +
   *  the Retry button) is disabled for the WHOLE duration via the *GeoLoading flag, and we
   *  also guard here so an in-flight request can't be double-fired. On failure we set a
   *  cause-specific, recovery-oriented message and clear the busy flag on BOTH paths. */
  const boardPhotoGeoLoadingRef = useRef(false);
  // Geo-fence tenants (Bajaj) run a timed high-accuracy acquire for the board photo; every
  // other tenant (Deoleo) keeps the EXACT single getCurrentPosition call below (byte-identical).
  const geoFenceTenant = features.outletMasterGeo;
  // PRE-WARM: on a geo-fence tenant, start the high-accuracy GPS watch as soon as the rep
  // reaches the ADDRESS step (where the board photo is captured) so a precise fix is usually
  // already in hand at capture. Non-gated tenants never start a watch (enabled=false).
  const boardPhotoWatch = usePreciseGpsPreWarm(geoFenceTenant && step === 'address');
  /* A FRESH board fix: stamp it AND move the page clock to the same instant in one batched update. The clock only
   * ticks (every 30 s) while a fix exists, so after a long-open wizard it could lag the new fix by > 10 minutes and
   * the fix read as "wrong time" (future) until the next tick. A fresh fix is never "wrong time" now. */
  const setFreshBoardFix = useCallback((fix: { lat: number; lng: number; accuracy: number }) => {
    const now = Date.now();
    setGeoClockMs(now);
    setBoardPhotoGeo({ ...fix, ts: new Date(now).toISOString() });
  }, []);
  const captureBoardPhotoGeo = useCallback(() => {
    if (boardPhotoGeoLoadingRef.current) return; // already getting a fix — don't double-fire
    if (!navigator.geolocation) { setBoardPhotoGeoError('Location isn’t supported on this device.'); return; }
    boardPhotoGeoLoadingRef.current = true;
    setBoardPhotoGeoLoading(true); setBoardPhotoGeoError('');

    // ── GEO-FENCE TENANTS (Bajaj) — timed high-accuracy acquire ──────────────────────────
    // watchPosition, keep the best fix, early-accept a good one, cap at GEO_ACQUIRE_MAX_MS.
    // Send the fix WITH its accuracy + lock time (boardPhotoLockMs) to the backend.
    if (geoFenceTenant) {
      setBoardPhotoGeoPrecise(true);
      // Consume the pre-warmed watch if present (instant when a good fix is already in hand);
      // otherwise fall back to a fresh one-shot acquire. lockMs reflects time since watch start.
      const fixPromise = boardPhotoWatch ? boardPhotoWatch.acquire() : acquirePreciseFix();
      fixPromise.then((fix) => {
        boardPhotoGeoLoadingRef.current = false;
        setBoardPhotoGeoLoading(false);
        setBoardPhotoGeoPrecise(false);
        if (fix) {
          boardGeoPrefilledRef.current = false;
          setFreshBoardFix({ lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy });
          setBoardPhotoLockMs(fix.lockMs);
        } else {
          setBoardPhotoGeoError('Couldn’t get a location fix. Move to open sky and tap Retry.');
        }
      });
      return;
    }

    // ── NON-GATED TENANTS (Deoleo / every other tenant) — unchanged single-shot call ─────
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        boardGeoPrefilledRef.current = false;
        setFreshBoardFix({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy) });
        boardPhotoGeoLoadingRef.current = false;
        setBoardPhotoGeoLoading(false);
      },
      (err) => {
        setBoardPhotoGeoError(geoErrorMessage(err));
        boardPhotoGeoLoadingRef.current = false;
        setBoardPhotoGeoLoading(false);
      },
      { timeout: 12000, maximumAge: 0 },
    );
  }, [geoFenceTenant, boardPhotoWatch, setFreshBoardFix]);

  const paymentGeoLoadingRef = useRef(false);
  const capturePaymentGeo = useCallback(() => {
    if (paymentGeoLoadingRef.current) return; // already getting a fix — don't double-fire
    if (!navigator.geolocation) { setPaymentGeoError('Location isn’t supported on this device.'); return; }
    paymentGeoLoadingRef.current = true;
    setPaymentGeoLoading(true); setPaymentGeoError('');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setPaymentGeo({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy), ts: new Date().toISOString() });
        paymentGeoLoadingRef.current = false;
        setPaymentGeoLoading(false);
      },
      (err) => {
        setPaymentGeoError(geoErrorMessage(err));
        paymentGeoLoadingRef.current = false;
        setPaymentGeoLoading(false);
      },
      { timeout: 12000, maximumAge: 0 },
    );
  }, []);

  /* UPI value change from <BankOrUpiSection> (QR scan or manual entry). MEMOIZED (stable
   * identity): it is a dependency of the section's camera/QR-poll effect, so an inline arrow
   * would restart the camera on every parent render. Only touches setters + a ref. */
  const handleUpiChange = useCallback((val: string) => {
    setForm((f) => ({ ...f, upiId: val }));
    // Clearing a scanned UPI resets the payment geo (user must re-scan)
    if (!val) {
      setPaymentGeo(null); setPaymentGeoLoading(false); setPaymentGeoError(''); paymentGeoLoadingRef.current = false;
    }
  }, []);

  /* ── Camera stream ── */
  useEffect(() => {
    // ONE live stream at a time: stop whatever the previous run opened before opening another (a Flip / Retry /
    // doc change re-runs this effect — leaving the old stream live kept the camera light on and made the next
    // getUserMedia fail as "busy").
    const stopLive = () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
    stopLive();
    if (!cameraDocKey) return;
    setCameraErr(null);
    let active = true;
    (async () => {
      try {
        if (!hasCameraApi()) throw new Error('no camera API');
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: cameraFacing, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        if (!active) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) { videoRef.current.srcObject = stream; videoRef.current.play().catch(() => {}); }
      } catch (err) {
        // Shared classification: denied → the step-by-step camera guide; busy / no camera → short messages.
        if (active) setCameraErr(classifyCameraError(err));
      }
    })();
    return () => { active = false; stopLive(); };
  }, [cameraDocKey, cameraFacing, cameraRetry]);

  /* ── Helpers ── */
  const set = (key: keyof typeof form) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setForm((f) => ({ ...f, [key]: e.target.value }));

  const handleGSTChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // A real GSTIN is 15 chars; the embedded PAN is chars [2..11], available once
    // 12+ chars are entered. Below 12 we leave the existing PAN untouched.
    const gst = e.target.value.toUpperCase().slice(0, GSTIN_LENGTH);
    setForm((f) => ({
      ...f,
      gstNumber: gst,
      // Group-PAN lock wins: never let a GST-derived PAN override the pinned group PAN.
      panNumber: groupPanLocked ? f.panNumber : (gst.length >= 12 ? panFromGstin(gst) : f.panNumber),
    }));
  };

  /** Government Registration Document dropdown change (flag ON only). Decision 11: a change clears the uploaded
   *  document (it was uploaded as the old type) and the per-type number/name; a non-GST type also clears the GST
   *  number (hidden + never sent). The PAN stays as typed / derived — the rep can edit it. */
  const changeGovRegType = (next: GovRegistrationDocType) => {
    if (next === govRegType) return;
    govRegTypeRef.current = next;
    setGovRegType(next);
    setGovRegNumber('');
    setGovRegName('');
    setDocs((d) => (d.businessDoc ? { ...d, businessDoc: null } : d));
    setFileError('');
    if (next !== 'GST_CERTIFICATE') setForm((f) => (f.gstNumber ? { ...f, gstNumber: '' } : f));
  };

  /* The pre-filled selection is not offered (S3: non-GST only) → move to the first offered type so the picker never
   * shows (or submits) a type the server would refuse. Only while the slot is editable and nothing is submitted. */
  useEffect(() => {
    if (!govRegOn || isSubmitted || !govRegNonGstOnly) return;
    if (!govRegOptions.includes(govRegType) && govRegOptions.length > 0) changeGovRegType(govRegOptions[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [govRegOn, isSubmitted, govRegNonGstOnly, govRegType, govRegOptions.join('|')]);

  /** Auto-run conflict check when 10 digits entered. No OTP here. */
  const handleMobileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value.replace(/\D/g, '').slice(0, 10);
    setForm((f) => ({ ...f, mobile: val }));
    // KYC-L1: claim the next sequence number so any older in-flight check becomes stale.
    // The trigger below is already gated to a complete 10-digit number, so no debounce is
    // needed — the only cosmetic delay (a fake 400ms setTimeout) is removed for snappiness.
    const seq = ++mobileCheckSeqRef.current;
    setMobileCheck('idle'); setMobileCheckMsg(''); setMobileOutletWarning('');

    if (val.length === 10) {
      setMobileCheck('checking');
      // MIRRORS the backend assertPhoneAvailable (the authority at submit):
      //  • only an ENROLLED partner's number counts (parseOutletsBody keys the map on enrolled outlets'
      //    partner phones — an un-KYC'd outlet's master phone reserves nothing);
      //  • only when the tenant's phone-uniqueness policy is ON (`phoneUniqueness`, from /sales/outlets):
      //    ON → block; OFF → never flag; unknown (older API / failed read) → a NON-blocking warning only.
      // SELF exemption (mirrors the backend `exceptPartnerId`): an entry that IS the outlet under KYC
      // (same outletId) or belongs to the SAME enrolled partner (same non-null partnerId) is not a
      // conflict — re-entering an outlet's OWN registered number must never self-collide. Every
      // OTHER outlet carrying the number is still considered, so a number shared with another
      // outlet keeps blocking regardless of list order.
      // GROUP-AWARE exemption (the same same-group rule the backend assertPhoneAvailable applies):
      // a phone shared with a SAME-GROUP sibling is NOT a conflict — an owner group legitimately
      // shares one owner phone (one login; sibling shops reached via the picker). Exempt when the outlet
      // under KYC has a non-null owner-group key (parentId) and the matched number's PARTNER has ANY outlet
      // in that group (`partnerGroupIds`) — the server's partner-level rule. A partner with NO outlet in the
      // group still blocks. Without this the 2nd+ outlet
      // of every group was hard-blocked at the mobile field (Continue stayed disabled regardless of docs).
      // NOTE: this is a client-side UX pre-check over the rep's OWN outlet list; the backend
      // (assertPhoneAvailable, tenant-wide + tenant-phone-policy-gated) remains the authority at submit.
      const existingOutlet = phoneUniqueness === false ? undefined : (registeredPhones.get(val) ?? []).find((e) => {
        const isSelf =
          (!!selectedOutlet && e.outletId === selectedOutlet.outletId) ||
          (!!selectedOutlet?.partnerId && e.partnerId === selectedOutlet.partnerId);
        // Same-group exemption at PARTNER level, exactly like the server (`NOT outlets.some.parentId == ourParentId`):
        // skip the partner when ANY of its outlets is in the KYC'd outlet's group — not only the matched row's outlet.
        const sameGroupSibling = !!selectedOutlet?.parentId && e.partnerGroupIds.includes(selectedOutlet.parentId);
        return !isSelf && !sameGroupSibling;
      });
      if (existingOutlet && phoneUniqueness === true) {
        setMobileCheck('outlet_conflict');
        setMobileCheckMsg(`Already registered to ${existingOutlet.name} (${existingOutlet.outletCode}). Each outlet must have a unique contact number.`);
        return;
      }
      if (existingOutlet) {
        // Policy unknown → say so LOUDLY but don't lock the field; the server decides at submit.
        setMobileOutletWarning(`This number is already registered to ${existingOutlet.name} (${existingOutlet.outletCode}). If your program needs a unique number per outlet, the KYC will be refused when you submit.`);
      }
      // Real tenant-scoped employee uniqueness check (PII-free: backend returns
      // only { available, conflictType }). Fail OPEN on any network/parse error so
      // a transient failure never hard-blocks submit nor shows a false conflict.
      try {
        const res = await fetch(`/api/kyc/phone-available?phone=${val}`);
        const body = await res.json().catch(() => ({}));
        if (seq !== mobileCheckSeqRef.current) return; // superseded by a newer keystroke → drop this verdict
        if (res.ok && body.success && body.data?.available === false && body.data?.conflictType === 'EMPLOYEE') {
          setMobileCheck('employee_conflict');
          setMobileCheckMsg("This number is registered to a team member and can't be used for an outlet.");
          return;
        }
      } catch {
        // Fail open — ignore; do not block submit or assert an employee conflict.
      }
      if (seq !== mobileCheckSeqRef.current) return; // superseded while the fetch was in flight
      setMobileCheck('ok');
    }
  };

  /* ── Camera helpers ── */
  const openCamera  = (docKey: 'ownerPhoto' | 'storeBoardPhoto', facing: 'user' | 'environment') => { markCameraUserAction('kyc-camera'); setCameraFacing(facing); setCameraDocKey(docKey); };
  const closeCamera = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; setCameraDocKey(null); setCameraErr(null); };
  const retryCamera = () => { markCameraUserAction('kyc-camera'); setCameraErr(null); setCameraRetry((n) => n + 1); };
  const flipCamera  = () => { markCameraUserAction('kyc-camera'); setCameraFacing((f) => (f === 'user' ? 'environment' : 'user')); };

  const capturePhoto = () => {
    if (!videoRef.current || !cameraDocKey) return;
    setCapturing(true);
    const video = videoRef.current;
    let { videoWidth: w, videoHeight: h } = video;
    if (w > COMPRESS_MAX_DIM || h > COMPRESS_MAX_DIM) {
      const scale = COMPRESS_MAX_DIM / Math.max(w, h);
      w = Math.round(w * scale); h = Math.round(h * scale);
    }
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d')!.drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', COMPRESS_QUALITY);
    const size    = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
    const key     = cameraDocKey;
    const fileName = `${key}_${Date.now()}.jpg`;
    // Set preview immediately with uploading state
    setDocs((d) => ({ ...d, [key]: { name: fileName, size, type: 'image/jpeg', dataUrl, uploadState: 'uploading' } }));
    setCapturing(false);
    closeCamera();
    // Trigger geo capture #1 immediately after the board photo is taken
    if (key === 'storeBoardPhoto') {
      captureBoardPhotoGeo();
    }
    // Upload to GCS
    // Convert dataUrl to Blob for upload
    fetch(dataUrl)
      .then((r) => r.blob())
      .then((blob) => uploadDocToGCS(blob, fileName, key))
      .then((result) => {
        setDocs((d) => {
          const existing = d[key];
          if (!existing) return d;
          return {
            ...d,
            [key]: {
              ...existing,
              fileKey:       result.fileKey,
              fileUrl:       result.fileUrl,
              fileName:      result.fileName,
              mimeType:      result.mimeType,
              fileSizeBytes: result.fileSizeBytes,
              uploadState:   'uploaded' as DocUploadState,
              uploadError:   undefined,
            },
          };
        });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Upload failed';
        setDocs((d) => {
          const existing = d[key];
          if (!existing) return d;
          return { ...d, [key]: { ...existing, uploadState: 'error' as DocUploadState, uploadError: msg } };
        });
      });
  };

  /* ── File select ── */
  const handleFileSelect = useCallback(async (docKey: keyof DocsState, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setFileError('');
    if (file.size > MAX_FILE_BYTES) { setFileError(`"${file.name}" is ${formatBytes(file.size)} — max 5 MB.`); return; }
    const result = await compressFile(file);
    if (!result) return;
    // Government Registration Document tenants: the registration slot uploads under the SELECTED type, and a late
    // upload result only lands on the very file it belongs to (a dropdown change clears the slot mid-upload, and the
    // next file must never inherit the previous type's GCS object). Flag OFF → neither applies (unchanged).
    const govRegSlot = docKey === 'businessDoc' && govRegOn;
    const uploadDocType = govRegSlot ? govRegType : undefined;
    const placeholder: UploadedFile = { name: file.name, size: result.size, type: result.type, dataUrl: result.dataUrl, uploadState: 'uploading' };
    const isStale = (existing: UploadedFile) => govRegSlot && existing !== placeholder;
    // Set preview immediately with uploading state
    setDocs((d) => ({ ...d, [docKey]: placeholder }));
    // Trigger geo capture #2 when the cancelled cheque is uploaded
    if (docKey === 'cheque') {
      capturePaymentGeo();
    }
    // Upload to GCS
    // Build a Blob from the compressed result to send (use original file for non-images, compressed jpeg for images)
    let uploadBlob: Blob;
    let uploadName: string;
    if (result.type === 'image/jpeg' && result.dataUrl.startsWith('data:')) {
      // Compressed image — convert dataUrl back to Blob
      uploadBlob = await fetch(result.dataUrl).then((r) => r.blob());
      uploadName = file.name.replace(/\.[^.]+$/, '.jpg');
    } else {
      // PDF or other non-image — upload original file
      uploadBlob = file;
      uploadName = file.name;
    }
    uploadDocToGCS(uploadBlob, uploadName, docKey as DocKey, uploadDocType)
      .then((gcsResult) => {
        setDocs((d) => {
          const existing = d[docKey];
          if (!existing || isStale(existing)) return d;
          return {
            ...d,
            [docKey]: {
              ...existing,
              fileKey:       gcsResult.fileKey,
              fileUrl:       gcsResult.fileUrl,
              fileName:      gcsResult.fileName,
              mimeType:      gcsResult.mimeType,
              fileSizeBytes: gcsResult.fileSizeBytes,
              uploadState:   'uploaded' as DocUploadState,
              uploadError:   undefined,
            },
          };
        });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Upload failed';
        setDocs((d) => {
          const existing = d[docKey];
          if (!existing || isStale(existing)) return d;
          return { ...d, [docKey]: { ...existing, uploadState: 'error' as DocUploadState, uploadError: msg } };
        });
      });
  }, [capturePaymentGeo, govRegOn, govRegType]);

  const removeDoc = (docKey: keyof typeof docs) => {
    setDocs((d) => ({ ...d, [docKey]: null }));
    setFileError('');
    // Reset the associated geo capture when the triggering document is removed
    if (docKey === 'storeBoardPhoto') {
      setBoardPhotoGeo(null); setBoardPhotoGeoLoading(false); setBoardPhotoGeoError(''); boardPhotoGeoLoadingRef.current = false; setBoardPhotoLockMs(null); setBoardPhotoGeoPrecise(false);
    }
    if (docKey === 'cheque') {
      setPaymentGeo(null); setPaymentGeoLoading(false); setPaymentGeoError(''); paymentGeoLoadingRef.current = false;
    }
  };

  const formatBytes = (b: number) =>
    b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
  const isImage = (f: UploadedFile) => f.type.startsWith('image/');

  /** Generates a pre-filled A4 PDF self-declaration template and triggers download. */
  const downloadSelfDeclarationTemplate = async () => {
    const { jsPDF } = await import('jspdf');

    const outletCode = selectedOutlet?.outletCode ?? '___________';
    const outletName = selectedOutlet?.name       ?? '___________';

    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const PW  = 210;          // page width mm
    const M   = 20;           // left/right margin
    const CW  = PW - M * 2;  // 170 mm content width
    let y = 22;

    // ── Title ──────────────────────────────────────────────────────────────────
    doc.setFontSize(15);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(26, 26, 46);
    doc.text('SELF DECLARATION', PW / 2, y, { align: 'center' });
    y += 7;

    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(120, 120, 120);
    doc.text(
      `Address Proof Name Mismatch  ·  ${tradeLoyaltyProgrammeTitle(tenantDisplayName)}`,
      PW / 2, y, { align: 'center' },
    );
    y += 5;

    doc.setDrawColor(210, 210, 210);
    doc.line(M, y, PW - M, y);
    y += 10;

    // ── Field helper: label + optional pre-filled value + underline ────────────
    const drawField = (label: string, value: string, fx: number, fy: number, fw: number) => {
      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(130, 130, 130);
      doc.text(label.toUpperCase(), fx, fy);

      if (value) {
        doc.setFontSize(11);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(26, 26, 80);
        doc.text(value, fx, fy + 7.5);
      }

      doc.setDrawColor(80, 80, 80);
      doc.setTextColor(0, 0, 0);
      doc.line(fx, fy + 9, fx + fw, fy + 9);
    };

    // ── Row 1: Name | Date ─────────────────────────────────────────────────────
    const half = (CW - 10) / 2;
    drawField('Name', '',  M,             y, half);
    drawField('Date', '',  M + half + 10, y, half);
    y += 18;

    // ── Row 2: Employee ID | Outlet ID (pre-filled) ────────────────────────────
    drawField('Employee ID', '',       M,             y, half);
    drawField('Outlet ID',   outletCode, M + half + 10, y, half);
    y += 18;

    // ── Outlet Name (full width, pre-filled) ───────────────────────────────────
    drawField('Outlet Name', outletName, M, y, CW);
    y += 20;

    // ── Declaration box ────────────────────────────────────────────────────────
    const declText =
      'I hereby declare that the address proof submitted for the enrollment of outlet ' +
      outletCode + ' — ' + outletName + ' is the correct and valid address proof of the said ' +
      'outlet. The name appearing on the address proof may differ from the shop board name ' +
      'due to ownership, registration, or operational reasons. I confirm that both refer to ' +
      'the same physical premises and I take full responsibility for the accuracy and ' +
      'authenticity of the submitted document.';

    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(30, 30, 30);
    const wrappedLines = doc.splitTextToSize(declText, CW - 12);
    const boxH = (wrappedLines as string[]).length * 5.5 + 10;

    doc.setFillColor(255, 252, 240);
    doc.setDrawColor(190, 170, 110);
    doc.roundedRect(M, y, CW, boxH, 3, 3, 'FD');
    doc.text(wrappedLines, M + 6, y + 7);
    y += boxH + 12;

    // ── Signature box ──────────────────────────────────────────────────────────
    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(130, 130, 130);
    doc.text('SIGNATURE OF SALES REPRESENTATIVE', M, y);
    y += 4;
    doc.setDrawColor(80, 80, 80);
    doc.rect(M, y, CW, 25, 'S');

    // ── Footer ─────────────────────────────────────────────────────────────────
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(180, 180, 180);
    doc.text(
      'Fill all fields · Sign the declaration · Scan or photograph · Upload during KYC enrollment',
      PW / 2, 285, { align: 'center' },
    );

    doc.save('self-declaration-' + (selectedOutlet?.outletCode ?? 'template') + '.pdf');
  };

  /* ── C: Signature pad handlers ──
   * Drawing (SIG-1 CSS-px → 600×120 bitmap scaling, SIG-2 stroke-end "inked", palm/second-finger ignore) lives in
   * useSignatureCanvas (lib/use-signature-canvas.ts), wired above. */
  const clearSignature = () => {
    const canvas = signatureCanvasRef.current;
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    signatureSnapshotRef.current = null;
    paintedCanvasRef.current = null;
    setHasSigned(false);
    setSignatureCarriedOver(false); // clearing it means the rep will re-sign fresh
  };

  /** Send the outlet-owner consent OTP (real MSG91 in prod; FIXED_OTP on staging). */
  const sendConsentOtp = async (subId: string | null): Promise<{ ok: boolean; error?: string }> => {
    if (!subId) return { ok: false, error: 'Could not start OTP — please retry the submission.' };
    try {
      const res = await fetch('/api/kyc/consent-otp', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ submissionId: subId, mobile: form.mobile }),
      });
      if (res.ok) return { ok: true };
      const err = await res.json().catch(() => ({}));
      return { ok: false, error: err.error ?? 'Could not send the OTP. Please try again.' };
    } catch {
      return { ok: false, error: 'Network error while sending the OTP. Please try again.' };
    }
  };

  /* ── D: Submit → OTP step ── */
  const handleSubmit = async () => {
    // KYC-M5: never POST /api/kyc twice for the same completed submission. Once the first
    // POST has succeeded a submissionId exists; pressing Back from the OTP screen and hitting
    // submit again must NOT create a second submission — just return to the OTP step (which
    // has its own Resend). Guards the duplicate-submit path.
    if (submissionId) { setStep('otp'); return; }
    // GSTIN-compulsory (per-tenant): catch a blank GSTIN before the network round-trip so the rep
    // gets instant feedback (the backend enforces this authoritatively too). Message stays on the
    // current step; the required asterisk on the Basic-details GST field cues where to fix it.
    if (gstinRequired && !isFieldLocked('gstNumber') && form.gstNumber.trim() === '') {
      setSubmitError('A GSTIN is required for this outlet — add it in the Basic details step before submitting.');
      return;
    }
    // Government Registration Document (flag ON): the same rules the Details-step checklist gates on, worded like the
    // server, caught before the round-trip (belt-and-braces — the Details step already blocks on them).
    if (featuresUnavailableBlocks) {
      setSubmitError(SETTINGS_UNAVAILABLE_MSG);
      return;
    }
    // Sub-Stockist KYC: the server already told us this caller can't submit it (S1) — say so, send nothing.
    if (ssCannotSubmitReason) {
      setSubmitError(ssCannotSubmitReason);
      return;
    }
    if (govRegOn && govRegSubmitError) {
      setSubmitError(`${govRegSubmitError} Fix it in the Basic details step before submitting.`);
      return;
    }
    // Never send a blank consent signature (EVERY tenant): a pad marked signed whose mounted canvas is empty — or, with
    // the pad unmounted (SO Declaration step), no signature snapshot — is reset to "Signature required".
    {
      const liveCanvas = signatureCanvasRef.current;
      const signatureBlank = liveCanvas ? isSignatureCanvasBlank(liveCanvas) : !signatureSnapshotRef.current;
      if (hasSigned && signatureBlank) {
        setHasSigned(false);
        signatureSnapshotRef.current = null;
        paintedCanvasRef.current = null;
        setSubmitError('Signature required — the signature pad is empty. Ask the outlet owner to sign again.');
        return;
      }
    }
    // Location gate (requireLocation tenants only): a fresh check right before submitting. On failure the wizard is
    // replaced by the location guide (its state is kept) and nothing is sent.
    if (locationGate.enabled) {
      // Round-3 #2: the board-photo fix stays the PHOTO's own location — never swapped for the submit-time fix. A
      // stale one is refreshed only by the rep's explicit "Retry location" (same timed acquire as the photo).
      if (!boardPhotoGeo) {
        setSubmitError(BOARD_FIX_MESSAGES.none);
        return;
      }
      const boardTimeProblem = fixTimeProblem(boardPhotoGeo.ts);
      if (boardTimeProblem) {
        setSubmitError(boardTimeProblem === 'old' ? BOARD_FIX_MESSAGES.old : BOARD_FIX_MESSAGES.wrongTime);
        return;
      }
      setSubmitting(true);
      const locationOk = await locationGate.recheck({ quiet: true });
      if (!locationOk) {
        setSubmitting(false);
        return;
      }
    }
    setSubmitting(true);
    setSubmitError('');
    try {
      // Build documents payload using GCS references (fileKey/fileUrl) — never send base64
      interface DocPayload {
        type: string;
        fileKey?: string;
        fileUrl?: string;
        fileName?: string;
        mimeType?: string;
        fileSizeBytes?: number;
        // Legacy fallback only if GCS upload did not complete
        dataUrl?: string;
      }
      // Government Registration Document tenants: the registration slot travels as the SELECTED type (§4.4).
      const docTypeOf = (docKey: DocKey) => (docKey === 'businessDoc' && govRegOn ? govRegType : DOC_TYPE_MAP[docKey]);
      const buildDocPayload = (docKey: DocKey, doc: UploadedFile): DocPayload => {
        if (doc.fileKey && doc.fileUrl) {
          return {
            type:          docTypeOf(docKey),
            fileKey:       doc.fileKey,
            fileUrl:       doc.fileUrl,
            fileName:      doc.fileName ?? doc.name,
            mimeType:      doc.mimeType,
            fileSizeBytes: doc.fileSizeBytes,
          };
        }
        // Fallback to legacy dataUrl if upload failed/incomplete (backend still accepts it)
        return { type: docTypeOf(docKey), dataUrl: doc.dataUrl, fileName: doc.name };
      };

      const reKycOpenedPayload = (): { reKycOpenedFields?: string[]; reKycOpenedDocTypes?: string[] } => {
        // `mobile` too: opened when the partner has NO phone on file. If one is stored meanwhile, the server must
        // REFUSE (stale page) rather than silently pin the stored number — else the consent OTP goes to the stored
        // phone while the OTP screen shows the typed one.
        const fields: string[] = (['partnerName', 'mobile', 'address', 'city', 'state', 'pincode'] as const).filter((k) => isMissingOnFile(k));
        // Sub-Stockist only (audit round 2, F4): the PAN opened because the stored one is empty / invalid (server
        // onFileTextIssues, or the fallback in isSlotEditable). If a valid PAN is on file by submit time the server must
        // REFUSE (stale page) rather than silently pin it over what the rep typed. STANDARD never opens the PAN.
        if (isSS && ssPanOpenedByRule) fields.push('panNumber');
        // "Nothing on file ⇒ payment opens" (2027-01-01): the payment group is open ONLY because no payout method was on
        // file. If one is saved meanwhile the server locks payment again — it must REFUSE (stale page), never silently
        // drop the bank / UPI the rep typed. Declared with the same stale-page mechanism as the text fields above.
        if (
          isPayoutGroupOpen(selectedOutlet?.reKycFlags)
          && !isPayoutGroupOpen(selectedOutlet?.reKycFlagsRaw ?? selectedOutlet?.reKycFlags)
        ) fields.push(REKYC_PAYMENT_OPENED_FIELD);
        const docTypes = (Object.keys(DOC_TYPE_MAP) as DocKey[])
          .filter((k) => isMissingOnFile(k) && !!docs[k])
          .map((k) => docTypeOf(k));
        return {
          ...(fields.length ? { reKycOpenedFields: [...fields] } : {}),
          ...(docTypes.length ? { reKycOpenedDocTypes: docTypes } : {}),
        };
      };
      const documents: DocPayload[] = [];
      // Sub-Stockist KYC with no GSTIN: the (hidden) GST certificate slot never travels.
      // …and a carried GST certificate whose GSTIN changed (audit F2) is the OLD document — never re-sent.
      if (docs.businessDoc && ssShowGstCertSlot && !ssGstCertStale) documents.push(buildDocPayload('businessDoc', docs.businessDoc));
      if (docs.ownerPhoto)     documents.push(buildDocPayload('ownerPhoto',     docs.ownerPhoto));
      if (docs.shopAddressDoc) documents.push(buildDocPayload('shopAddressDoc', docs.shopAddressDoc));
      if (docs.storeBoardPhoto)documents.push(buildDocPayload('storeBoardPhoto',docs.storeBoardPhoto));
      // A cancelled cheque verifies a BANK account — never sent with a UPI submission (the server drops it too).
      if (docs.cheque && paymentMode === 'bank') documents.push(buildDocPayload('cheque', docs.cheque));
      if (docs.selfDeclaration)documents.push(buildDocPayload('selfDeclaration',docs.selfDeclaration));
      // Sub-Stockist KYC only: the PAN card (required without a GSTIN, optional with one). Never sent otherwise.
      if (isSS && docs.panCard && !ssPanCardStale) documents.push(buildDocPayload('panCard', docs.panCard));

      // Capture the owner signature: the live pad when it is mounted (Bank step), composited over opaque white so the PNG
      // is self-visible on any background (lib/signature-canvas.ts); otherwise — the SO Declaration flow submits from
      // the Declaration step, where the pad is unmounted — the snapshot taken when the stroke ended.
      let signatureDataUrl: string | undefined;
      if (hasSigned) {
        const src = signatureCanvasRef.current;
        signatureDataUrl = src ? compositeSignatureOnWhite(src) : (signatureSnapshotRef.current ?? undefined);
      }

      // ── SO Declaration variant: upload the SO signature + build the declaration payload ──
      // (Everything else in the enrollment is identical; only these extra fields travel.)
      let soDeclarationPayload:
        | { kycVariant: 'SO_DECLARATION'; declaration: { ownerFatherName: string; ownerResidence: string; soSignatureFileKey: string } }
        | undefined;
      if (isSoVariant) {
        // Optional PAN/GSTIN must be well-formed when present (empty is allowed). Belt-and-braces
        // with the Declaration step's disabled gate — never let a malformed optional id through.
        if (form.panNumber.trim() !== '' && !isValidPan(form.panNumber)) {
          setSubmitting(false);
          setSubmitError('The PAN entered is not a valid format. Clear it or enter a valid PAN (e.g. ABCDE1234F).');
          return;
        }
        if (form.gstNumber.trim() !== '' && !isValidGstin(form.gstNumber)) {
          setSubmitting(false);
          setSubmitError('The GSTIN entered is not a valid format. Clear it or enter a valid 15-character GSTIN.');
          return;
        }
        const soSigData = soSigRef.current?.getDataUrl();
        if (!soSigData) {
          setSubmitting(false);
          setSubmitError('The Sales Officer signature is required on the declaration before submitting.');
          return;
        }
        let soSignatureFileKey: string;
        try {
          const blob = await fetch(soSigData).then((r) => r.blob());
          const fd = new FormData();
          fd.append('file', blob, 'so-signature.png');
          fd.append('documentType', 'SIGNATURE');
          const sigRes = await fetch('/api/kyc/documents', { method: 'POST', body: fd });
          const sigBody = await sigRes.json().catch(() => ({}));
          if (!sigRes.ok || !sigBody.success || !sigBody.data?.fileKey) {
            throw new Error(sigBody.message ?? sigBody.error ?? 'Could not upload the declaration signature.');
          }
          soSignatureFileKey = sigBody.data.fileKey as string;
        } catch (err) {
          setSubmitting(false);
          setSubmitError(err instanceof Error ? err.message : 'Could not upload the declaration signature.');
          return;
        }
        soDeclarationPayload = {
          kycVariant: 'SO_DECLARATION',
          declaration: {
            ownerFatherName: soFatherName.trim(),
            ownerResidence: ownerResidence.trim(),
            soSignatureFileKey,
          },
        };
      }

      const res = await fetch('/api/kyc', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({
          outletId:         selectedOutlet?.outletId,
          partnerName:      form.partnerName,
          mobile:           form.mobile,
          partnerClass:     form.partnerClass,
          // Non-GST registration document (flag ON): no GSTIN is ever sent (the server refuses one).
          gstNumber:        govRegNonGst ? '' : form.gstNumber,
          panNumber:        form.panNumber,
          address:          form.address,
          city:             form.city,
          state:            form.state,
          pincode:          form.pincode,
          paymentMode,
          // Send ONLY the selected payout method's fields — never the other method's (stale
          // values typed before a mode switch, or empty strings). The cancelled cheque rides in
          // `documents` (unchanged) and the inherited-cheque waiver is bank-mode-only already.
          ...(paymentMode === 'bank'
            ? {
                bankName:          form.bankName,
                accountHolderName: form.accountHolderName,
                accountNumber:     form.accountNumber,
                ifscCode:          form.ifscCode,
              }
            : {
                upiId: form.upiId.trim(),
                // Provenance of the VPA (QR vs typed) — UPI mode only; omitted when unknown.
                ...(upiCaptureMethod ? { upiCaptureMethod } : {}),
              }),
          boardPhotoGeo:    boardPhotoGeo ?? undefined,
          // Location gate only: the phone's clock at submit — the server judges the board fix's age on it (bounded).
          ...(locationGate.enabled ? { clientNow: new Date().toISOString() } : {}),
          // Instrumentation (geo-fence tenants only; undefined otherwise → Deoleo byte-identical).
          boardPhotoLockMs: boardPhotoLockMs ?? undefined,
          paymentGeo:       paymentGeo   ?? undefined,
          addressNameMismatch: nameMismatch,
          documents,
          signatureDataUrl,
          agreedToTerms,
          agreedToComms,
          // Government Registration Document (flag ON only — absent for OFF tenants → identical request).
          ...(govRegOn ? { govRegistration: govRegistrationPayload(govRegType, govRegNumber, govRegName) } : {}),
          // Re-KYC "nothing on file": what THIS form opened by that rule — lets the server refuse loudly (never drop
          // silently) when the outlet list was stale. Absent when nothing was opened (request unchanged).
          ...reKycOpenedPayload(),
          ...(soDeclarationPayload ?? {}),
        }),
      });

      // A failed submission must NOT silently advance to the OTP step — surface
      // the real error (e.g. duplicate / employee phone) and stay on the form.
      if (!res.ok) {
        // The server's message is shown VERBATIM (e.g. a 400 "Payment method can't be changed in
        // this re-KYC" / "Enter both account number and IFSC" / "Enter a UPI ID" / "Flagged payout
        // details not provided"). The backend envelope is { success:false, error }; a raw Nest
        // { message } (string or validator array) is accepted as a fallback.
        const errorData = await res.json().catch(() => ({}));
        const serverMsg =
          typeof errorData.error === 'string' && errorData.error.trim()
            ? errorData.error
            : Array.isArray(errorData.message)
              ? errorData.message.join(', ')
              : typeof errorData.message === 'string' && errorData.message.trim()
                ? errorData.message
                : null;
        setSubmitting(false);
        setSubmitError(serverMsg ?? 'Could not submit the KYC. Please review and try again.');
        return;
      }

      const responseData = await res.json();
      const newSubmissionId = responseData.data?.submissionId ?? null;
      setSubmissionId(newSubmissionId);

      // Send the consent OTP; only advance to the OTP screen once it's actually sent.
      const sent = await sendConsentOtp(newSubmissionId);
      setSubmitting(false);
      if (!sent.ok) {
        setSubmitError(sent.error ?? 'Could not send the OTP. Please check the number and try again.');
        return;
      }
      setSubmitOtpCountdown(30);
      setStep('otp');
    } catch (e) {
      console.error('[KYC submit error]', e);
      setSubmitting(false);
      setSubmitError('Something went wrong while submitting. Please try again.');
    }
  };

  const handleVerifySubmitOtp = async () => {
    // Guard: OTP must be exactly 6 digits (submitOtp.length === 6)
    if (submitOtp.length !== 6) {
      setSubmitOtpError('Please enter a valid 6-digit OTP');
      return;
    }
    setSubmitOtpVerifying(true);
    try {
      const res = await fetch('/api/kyc/consent', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({
          submissionId: submissionId ?? 'unknown',
          mobile:       form.mobile,
          otp:          submitOtp,
          // Programme T&C: the document offered with the consent (omitted when none was offered → unchanged request).
          ...(programTerms ? { programTermsId: programTerms.id } : {}),
        }),
      });

      if (res.ok) {
        setSubmitOtpError('');
        setStep('done');
      } else {
        const errorData = await res.json().catch(() => ({}));
        // 409 = the programme terms changed since this page offered them: untick, re-read so the new link appears; the OTP
        // was NOT used, so the rep can reopen the terms and verify the same code again.
        if (res.status === 409) {
          setAgreedToTerms(false);
          setTermsNotice('The programme terms were updated — please open and agree again.');
          reloadProgramTerms();
        }
        setSubmitOtpError(errorData.error ?? 'Incorrect OTP. Please enter the correct code.');
      }
    } catch {
      setSubmitOtpError('Network error. Please try again.');
    } finally {
      setSubmitOtpVerifying(false);
    }
  };

  const handleResendOtp = async () => {
    setSubmitOtp(''); setSubmitOtpError('');
    const sent = await sendConsentOtp(submissionId);
    if (!sent.ok) {
      setSubmitOtpError(sent.error ?? 'Could not resend the OTP. Please try again.');
      return;
    }
    setSubmitOtpCountdown(30);
  };

  /* Outlets a rep may START a NEW KYC on = those NOT yet submitted. Everything that
   * has gone into the pipeline — submitted / under review / approval-pending / Gifsy
   * review / approved / rejected / re-upload / re-KYC — is excluded from the manual
   * picker (owner 2026-06-24). Re-entry of rejected/re-KYC outlets is driven by the
   * KYC list's "Edit & Resubmit" deep-link (?outletId=), which pre-selects from the
   * full roster and bypasses this filter. */
  const STARTABLE_KYC = new Set(['NOT_STARTED', 'PENDING', 'DRAFT']);
  // A KYC waiting for approval (pendingKyc — the server's duplicate predicate) is never startable, even when the
  // latest row is an older DRAFT (the server would refuse the submit at "Send OTP").
  const isStartable = (o: AssignedOutlet) =>
    !o.pendingKyc && (
    !o.rawStatus || STARTABLE_KYC.has(o.rawStatus) ||
    // A bulk / field-level re-KYC request makes even an APPROVED outlet selectable
    // (it enters locked-edit mode) — otherwise the rep couldn't correct it here. But NOT
    // while a fresh resubmission is under review (the backend blocks a duplicate submit).
    isReKycActionable(o.reKycFlags, o.rawStatus));
  const startableOutlets = assignedOutlets.filter(
    (o) => isStartable(o) && !dismissedOutlets.has(o.outletId),
  );

  /* Filtered outlets — startable, minus dismissed, matching the search text */
  const filteredOutlets = startableOutlets.filter(
    (o) =>
      o.name.toLowerCase().includes(outletSearch.toLowerCase()) ||
      o.outletCode.toLowerCase().includes(outletSearch.toLowerCase()) ||
      o.beat.toLowerCase().includes(outletSearch.toLowerCase()),
  );

  /* ── Not Interested handler ── */
  const handleConfirmNotInterested = useCallback(async () => {
    if (!confirmNotInterestedId) return;
    const outletName = assignedOutlets.find((o) => o.outletId === confirmNotInterestedId)?.name ?? confirmNotInterestedId;
    setNotInterestedLoading(true);
    setNotInterestedError(null);
    try {
      let res: Response;
      try {
        res = await fetch('/api/kyc/not-interested', {
          method:  'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body:    JSON.stringify({ outletId: confirmNotInterestedId }),
        });
      } catch {
        setNotInterestedError('Network error — the outlet was NOT marked Not interested. Please try again.');
        return;
      }
      // G1: a refused mark (approved / under review / parked / not assigned) must say so — never show the success
      // toast or drop the outlet from the list when the server did not mark it.
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as Record<string, unknown>));
        const msg = typeof err.message === 'string' ? err.message : typeof err.error === 'string' ? err.error : null;
        setNotInterestedError(msg ?? `The outlet was NOT marked Not interested (error ${res.status}). Please try again.`);
        return;
      }
      setDismissedOutlets((prev) => new Set([...prev, confirmNotInterestedId]));
      setNotInterestedToast(outletName);
      // If the dismissed outlet was selected, clear the selection
      if (selectedOutlet?.outletId === confirmNotInterestedId) setSelectedOutlet(null);
      setTimeout(() => setNotInterestedToast(null), 3500);
    } finally {
      setNotInterestedLoading(false);
      setConfirmNotInterestedId(null);
    }
  }, [confirmNotInterestedId, selectedOutlet]);

  /** Returns true when a doc slot is present but still uploading to GCS */
  const isDocUploading = (doc: UploadedFile | null) => doc?.uploadState === 'uploading';

  /* ── Shared styles ── */
  const inputCls = 'w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)] bg-white';
  const labelCls = 'text-xs font-medium text-gray-600 block mb-1';

  /** Extra classes for a mapped field, by its wizard key: amber when flagged for
   *  re-entry; a muted/greyed look when LOCKED (non-flagged on a field-level re-KYC). */
  const flagCls = (wizardKey: string) =>
    isReKYCFlagged(wizardKey) || (!isSubmitted && isMissingOnFile(wizardKey))
      ? 'border-amber-400 bg-amber-50 focus:border-amber-500 focus:ring-amber-200/40'
      : isFieldLocked(wizardKey)
        ? 'bg-gray-50 text-gray-500 cursor-not-allowed'
        : '';

  /** Whether a document slot is REQUIRED by the normal rules right now (drives "Not on file — optional"). */
  const isDocSlotRequired = (docKey: string): boolean => {
    if (docKey === 'businessDoc') return !isSoVariant;
    if (docKey === 'shopAddressDoc') return addressProofRequiredEff;
    if (docKey === 'selfDeclaration') return selfDeclarationRequiredEff;
    return true; // owner photo, board photo, cheque (bank mode — the only place it is shown)
  };

  /** The "nothing on file" note for a slot: photos are captured, documents uploaded, text entered; an OPTIONAL
   *  slot says so; a text value that is there but INVALID asks for a correction. */
  const notOnFileText = (wizardKey: string): string => {
    if (wizardTextIssue(selectedOutlet?.reKycFlags, wizardKey, reKycOnFile) === 'INVALID') return 'Invalid on file — please correct';
    if (!(wizardKey in DOC_TYPE_MAP)) return 'Not on file — please enter';
    if (!isDocSlotRequired(wizardKey)) return 'Not on file — optional';
    return wizardKey === 'ownerPhoto' || wizardKey === 'storeBoardPhoto'
      ? 'Not on file — please capture'
      : 'Not on file — please upload';
  };
  /** DOM id of a slot's amber note (the control references it via aria-describedby), or undefined when none shows. */
  /** The amber frame a DOCUMENT slot shows: 'flagged' (the admin flagged it itself), 'missing' (nothing on file —
   *  opened by the rule, or a cheque opened by the payment group with none on file), or null. Payment group: a cheque
   *  opened only because ANOTHER payment field was flagged, with a cheque on file, shows no frame (kept / replaceable). */
  const docFrameState = (docKey: DocKey): 'flagged' | 'missing' | null => {
    const groupOnly = isReKYCFlagged(docKey) && !isWizardFieldFlaggedItself(selectedOutlet?.reKycFlags, docKey);
    if (isReKYCFlagged(docKey) && !groupOnly) return 'flagged';
    if (isSubmitted) return null;
    if (isMissingOnFile(docKey) || (groupOnly && !isDocOnFile(docKey, reKycOnFile))) return 'missing';
    return null;
  };
  const reKycNoteId = (wizardKey: string): string | undefined => {
    if (wizardKey in DOC_TYPE_MAP) return docFrameState(wizardKey as DocKey) ? `rekyc-note-${wizardKey}` : undefined;
    return isReKYCFlagged(wizardKey) || (!isSubmitted && isMissingOnFile(wizardKey)) ? `rekyc-note-${wizardKey}` : undefined;
  };

  /** Amber frame + one-line reason around a document slot that the rep must (re)supply on this re-KYC: flagged by
   *  the admin ("Re-upload / Re-capture required"), or unflagged with nothing on file ("Not on file — …"). */
  // A plain render helper (not a component) so it adds no remount boundary around the upload / camera cards.
  const docSlotFrame = (docKey: DocKey, children: React.ReactNode): React.ReactNode => {
    const photo = docKey === 'ownerPhoto' || docKey === 'storeBoardPhoto';
    const state = docFrameState(docKey);
    const flagged = state === 'flagged';
    const missing = state === 'missing';
    if (!state) return <>{children}</>;
    return (
      <div className="rounded-xl border border-amber-300 p-2 bg-amber-50/40">
        <p id={`rekyc-note-${docKey}`} data-testid={missing ? `not-on-file-${docKey}` : undefined}
          className="text-[10px] font-semibold text-amber-700 mb-1.5 flex items-center gap-1">
          <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />{' '}
          {missing ? notOnFileText(docKey) : photo ? 'Re-capture required' : 'Re-upload required'}
        </p>
        {children}
      </div>
    );
  };

  /** Small badge shown next to a flagged field's label */
  const FlagBadge = ({ field }: { field: string }) =>
    isReKYCFlagged(field) ? (
      <span id={field === 'businessDoc' ? undefined : `rekyc-note-${field}`} className="ml-1.5 text-[10px] font-semibold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full border border-amber-200 align-middle">
        {isWizardFieldFlaggedItself(selectedOutlet?.reKycFlagsRaw ?? selectedOutlet?.reKycFlags, field) ? 'Re-enter required' : 'Open in this re-KYC'}
      </span>
    ) : !isSubmitted && isMissingOnFile(field) ? (
      // Unflagged, but nothing valid on file → editable; tell the rep why (same amber style as a flag). The
      // registration document's note is shown ONCE, on its upload frame (docSlotFrame) — not repeated on the picker.
      field === 'businessDoc' ? null : (
        // Own line (block, w-fit) so a long note never breaks mid-label in the half-width City / Pincode columns.
        <span id={`rekyc-note-${field}`} data-testid={`not-on-file-badge-${field}`}
          className="block w-fit mt-1 text-[10px] font-semibold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full border border-amber-200 leading-tight">
          {notOnFileText(field)}
        </span>
      )
    ) : isFieldLocked(field) ? (
      // KYC-M6: unified locked pill (matches the group-PAN lock) + a one-line reason.
      // Post-submit (KYC-M5) the reason is "Submitted", not re-KYC.
      <span className="ml-1.5 text-[10px] font-semibold text-gray-600 bg-gray-100 px-1.5 py-0.5 rounded-full border border-gray-200 align-middle">
        {isSubmitted ? 'Locked — submitted' : 'Locked during re-KYC'}
      </span>
    ) : null;

  /** A LOCKED, empty re-KYC slot (server on-file list known): "On file (kept)" when its document is on file but
   *  could not be previewed (the server carries it), else "Not on file — not needed in this re-KYC". */
  const keptOnFilePanel = (docKey: DocKey): React.ReactNode => {
    const kept = isKeptOnFile(docKey);
    return (
      <div data-testid={kept ? `kept-on-file-${docKey}` : `not-needed-${docKey}`}
        className="w-full border border-gray-200 bg-gray-50 rounded-xl p-4 flex items-center gap-3 text-left">
        <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center shrink-0">
          <Lock className="h-5 w-5 text-gray-500" aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-gray-700">{kept ? 'On file (kept)' : 'Not on file — not needed in this re-KYC'}</p>
          <p className="text-[11px] text-gray-500">
            {kept ? 'The document already on file is used for this re-KYC.' : 'This document is not part of the fields reopened for this re-KYC.'}
          </p>
        </div>
      </div>
    );
  };
  /** Show the locked-empty panel: a locked slot with no file, when the server's on-file list is known. */
  const showLockedPanel = (docKey: DocKey): boolean =>
    !docs[docKey] && isFieldLocked(docKey) && !!reKycOnFile?.docTypes && !isSubmitted;

  /* ── FileUploadCard ── */
  const FileUploadCard = ({
    docKey, label, required, hint, inputRef, inherited = false, inheritedTestId,
    accept = 'image/*,application/pdf',
  }: {
    docKey: keyof typeof docs; label: string; required?: boolean;
    hint: string; inputRef: React.RefObject<HTMLInputElement | null>; accept?: string;
    /** KYC-M3: the group's approved document will be attached authoritatively by the
     *  backend, so this slot isn't required. Soften the `*` and, when nothing has been
     *  uploaded, show the inherited state instead of an empty required dropzone. */
    inherited?: boolean;
    /** KYC-M2: testid stamped on the single inherited-state panel (was on a now-removed
     *  external note) so the inherited-doc-gate tests still anchor on it. */
    inheritedTestId?: string;
  }) => {
    const file = docs[docKey];
    // On a field-level re-KYC, a non-flagged doc slot is LOCKED: it stays visible /
    // pre-filled but the upload + remove/replace controls are disabled.
    const locked = isFieldLocked(docKey);
    return (
      <div>
        <label className={labelCls}>
          {label}{' '}
          {required && !inherited && <span className="text-[var(--brand-primary)]">*</span>}
          {/* KYC-M2: once a file exists (an override upload) this optional marker + the
              inherited panel below both drop, so the card reads as a normal upload. The
              inherited fact is stated ONCE, on the panel — not restated here. */}
          {inherited && !file && <span className="text-[10px] font-medium text-emerald-600">Optional</span>}
        </label>
        <input ref={inputRef} type="file" accept={accept} className="hidden" disabled={locked} onChange={(e) => handleFileSelect(docKey, e)} />
        {file ? (
          <FilePreview file={file} locked={locked} onRemove={() => removeDoc(docKey)} onReplace={() => inputRef.current?.click()} />
        ) : showLockedPanel(docKey) ? (
          keptOnFilePanel(docKey)
        ) : inherited ? (
          <button type="button" data-testid={inheritedTestId} disabled={locked} onClick={() => inputRef.current?.click()}
            className="w-full border-2 border-emerald-200 bg-emerald-50/50 rounded-xl p-4 flex items-center gap-3 text-left hover:bg-emerald-50 transition-colors active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100">
            <div className="w-10 h-10 bg-emerald-100 rounded-full flex items-center justify-center shrink-0">
              <Check className="h-5 w-5 text-emerald-600" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-emerald-700">Using the group&apos;s approved document</p>
              <p className="text-[11px] text-emerald-600">Tap to upload a different one</p>
            </div>
          </button>
        ) : (
          <button type="button" disabled={locked} onClick={() => inputRef.current?.click()} aria-describedby={reKycNoteId(docKey)}
            className="w-full border-2 border-dashed border-gray-200 rounded-xl p-4 flex flex-col items-center gap-2 hover:border-[var(--brand-primary)]/40 hover:bg-green-50/30 transition-colors active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-gray-200 disabled:hover:bg-transparent disabled:active:scale-100">
            <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center">
              <Upload className="h-5 w-5 text-gray-400" />
            </div>
            <p className="text-xs font-medium text-gray-700">Tap to upload</p>
            <p className="text-[11px] text-gray-400">{hint}</p>
          </button>
        )}
      </div>
    );
  };

  /* ── CameraCard ── */
  const CameraCard = ({
    docKey, label, required, hint, facing = 'environment',
  }: {
    docKey: 'ownerPhoto' | 'storeBoardPhoto'; label: string;
    required?: boolean; hint: string; facing?: 'user' | 'environment';
  }) => {
    const file = docs[docKey];
    // Non-flagged photo slot on a field-level re-KYC → locked (visible, no re-capture).
    const locked = isFieldLocked(docKey);
    return (
      <div>
        <label className={labelCls}>{label} {required && <span className="text-[var(--brand-primary)]">*</span>}</label>
        {showLockedPanel(docKey) ? (
          keptOnFilePanel(docKey)
        ) : !file ? (
          <button type="button" disabled={locked} onClick={() => openCamera(docKey, facing)} aria-describedby={reKycNoteId(docKey)}
            className="w-full border-2 border-dashed border-[var(--brand-primary)]/30 rounded-xl p-4 flex flex-col items-center gap-2 hover:border-[var(--brand-primary)]/60 hover:bg-green-50/30 transition-colors active:scale-[0.98] bg-green-50/10 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-[var(--brand-primary)]/30 disabled:hover:bg-green-50/10 disabled:active:scale-100">
            <div className="w-10 h-10 bg-[var(--brand-primary)]/10 rounded-full flex items-center justify-center">
              <Camera className="h-5 w-5 text-[var(--brand-primary)]" />
            </div>
            <p className="text-xs font-medium text-gray-700">Tap to open camera</p>
            <p className="text-[11px] text-gray-400">{hint}</p>
          </button>
        ) : (
          <FilePreview file={file} locked={locked} onRemove={() => removeDoc(docKey)} onReplace={() => openCamera(docKey, facing)} replaceLabel="Retake" />
        )}
      </div>
    );
  };

  /* ── FilePreview ── */
  const FilePreview = ({
    file, onRemove, onReplace, replaceLabel = 'Change', locked = false,
  }: {
    file: UploadedFile; onRemove: () => void; onReplace: () => void; replaceLabel?: string; locked?: boolean;
  }) => (
    <div className={`border rounded-xl overflow-hidden ${
      file.uploadState === 'error' ? 'border-red-300' : 'border-gray-200'
    }`}>
      {isImage(file) && (
        <div className="h-32 bg-gray-50 relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={file.dataUrl} alt={file.name} className="w-full h-full object-contain" />
          {/* Uploading overlay */}
          {file.uploadState === 'uploading' && (
            <div className="absolute inset-0 bg-white/70 flex items-center justify-center">
              <Loader2 className="h-6 w-6 text-[var(--brand-primary)] animate-spin" />
            </div>
          )}
        </div>
      )}
      {!isImage(file) && (
        <div className={`h-16 flex items-center justify-center gap-2 ${
          file.uploadState === 'error' ? 'bg-red-50' : 'bg-green-50'
        }`}>
          {file.uploadState === 'uploading' ? (
            <Loader2 className="h-6 w-6 text-[var(--brand-primary)] animate-spin" />
          ) : (
            <FileText className={`h-6 w-6 ${file.uploadState === 'error' ? 'text-red-500' : 'text-[var(--brand-primary)]'}`} />
          )}
          <span className={`text-xs font-medium ${file.uploadState === 'error' ? 'text-red-600' : 'text-[var(--brand-primary)]'}`}>
            {file.uploadState === 'uploading' ? 'Uploading…' : 'PDF Document'}
          </span>
        </div>
      )}
      <div className="flex items-center gap-2 px-3 py-2 bg-white">
        {isImage(file) ? <ImageIcon className="h-4 w-4 text-gray-400 shrink-0" /> : <FileText className="h-4 w-4 text-gray-400 shrink-0" />}
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-gray-800 truncate">{file.name}</p>
          {file.uploadState === 'uploading' && (
            <p className="text-[11px] text-blue-600 flex items-center gap-1">
              <Loader2 className="h-2.5 w-2.5 animate-spin" /> Uploading to server…
            </p>
          )}
          {file.uploadState === 'uploaded' && file.carriedOver && (
            <p className="text-[11px] text-amber-600 flex items-center gap-1">
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />{' '}
              {/* A LOCKED slot can't be replaced (Change / Retake disabled) — say it is kept, never "replace". */}
              {!locked
                ? 'From previous submission · replace if it needs changing'
                : isSubmitted
                  ? 'From previous submission'
                  : 'From previous submission · kept (not part of this re-KYC)'}
            </p>
          )}
          {file.uploadState === 'uploaded' && !file.carriedOver && (
            <p className="text-[11px] text-emerald-600 flex items-center gap-1">
              <Check className="h-2.5 w-2.5" /> Uploaded · {formatBytes(file.size)}
            </p>
          )}
          {file.uploadState === 'error' && (
            <p className="text-[11px] text-red-600 flex items-center gap-1">
              <AlertCircle className="h-2.5 w-2.5 shrink-0" /> {file.uploadError ?? 'Upload failed — will use local fallback'}
            </p>
          )}
          {file.uploadState === 'idle' && (
            <p className="text-[11px] text-gray-400">{formatBytes(file.size)}</p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button type="button" onClick={onReplace} disabled={locked || file.uploadState === 'uploading'}
            className="text-[11px] text-[var(--brand-primary)] font-medium hover:underline disabled:opacity-40 disabled:cursor-not-allowed">{replaceLabel}</button>
          <button type="button" onClick={onRemove} disabled={locked || file.uploadState === 'uploading'}
            className="p-0.5 rounded-full hover:bg-gray-100 text-gray-400 disabled:opacity-40 disabled:cursor-not-allowed"><X className="h-3.5 w-3.5" /></button>
        </div>
      </div>
    </div>
  );

  /* ── Step indicator ── */
  // SO-Declaration variant shows the extra Declaration step; STANDARD bar is unchanged.
  const stepBarSteps = isSoVariant ? SO_STEPS : STEPS;
  const StepBar = () => (
    <div className="flex items-center gap-1">
      {stepBarSteps.map((s, i) => {
        const currentIdx = stepBarSteps.indexOf(step);
        const isDone = currentIdx > i, isActive = step === s;
        return (
          <React.Fragment key={s}>
            <div className={`flex items-center gap-1 text-[11px] font-medium ${isActive ? 'text-[var(--brand-primary)]' : isDone ? 'text-emerald-600' : 'text-gray-400'}`}>
              <div className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${isActive ? 'bg-[var(--brand-primary)] text-white' : isDone ? 'bg-emerald-500 text-white' : 'bg-gray-200 text-gray-500'}`}>
                {isDone ? '✓' : i + 1}
              </div>
              {/* KYC-L3: desktop shows every step name; on mobile the icons are name-less,
                  so at least the ACTIVE step's name is shown so the rep knows where they are. */}
              <span className={isActive ? 'inline' : 'hidden sm:inline'}>{STEP_LABELS[s]}</span>
            </div>
            {i < stepBarSteps.length - 1 && <div className="flex-1 h-px bg-gray-200" />}
          </React.Fragment>
        );
      })}
    </div>
  );

  /* ── Done screen ── */
  if (step === 'done') {
    return (
      <div className="flex flex-col items-center justify-center py-16 gap-5 text-center fade-in">
        <div className="w-16 h-16 bg-emerald-100 rounded-full flex items-center justify-center">
          <Check className="h-8 w-8 text-emerald-600" />
        </div>
        <div>
          <h2 className="text-lg font-bold text-gray-900">
            {isReKYC ? 'Re-KYC Submitted!' : 'KYC Submitted!'}
          </h2>
          <p className="text-sm text-gray-500 mt-1">
            {selectedOutlet?.name ?? 'The outlet'} {isReKYC ? 'has been re-submitted' : 'has been submitted'} for admin review.
            <br />You will be notified once it is approved.
            {isReKYC && <><br /><span className="text-xs text-amber-600">The outlet remains active while under review.</span></>}
          </p>
          {boardPhotoGeo && (
            <p className="text-xs text-gray-400 mt-1 flex items-center justify-center gap-1">
              <Navigation className="h-3 w-3" />
              Board photo · {boardPhotoGeo.lat.toFixed(5)}, {boardPhotoGeo.lng.toFixed(5)}
            </p>
          )}
          {paymentGeo && (
            <p className="text-xs text-gray-400 mt-0.5 flex items-center justify-center gap-1">
              <Navigation className="h-3 w-3" />
              Payment · {paymentGeo.lat.toFixed(5)}, {paymentGeo.lng.toFixed(5)}
            </p>
          )}
          {selectedOutlet && <p className="text-xs text-gray-400 mt-1">{selectedOutlet.outletCode}</p>}
        </div>
        <Button variant="primary" onClick={() => router.push('/sales/kyc')}>Back to KYC List</Button>
      </div>
    );
  }

  /* ── D: OTP verification screen (post-submit) ── */
  /* Programme T&C: "Read the Terms & Conditions <label> (PDF)" + fallback link + error (only when a document exists). */
  const renderTermsRead = () => programTerms && (
    <div className="pl-8 -mt-1 space-y-1">
      <button
        type="button"
        data-testid="consent-terms-open"
        onClick={() => void openTerms.open()}
        disabled={openTerms.opening}
        className="text-sm text-[var(--brand-primary)] font-semibold underline underline-offset-2 disabled:opacity-60"
      >
        {openTerms.opening ? 'Opening the Terms & Conditions…' : `Read the Terms & Conditions ${programTerms.versionLabel} (PDF)`}
      </button>
      {openTerms.fallbackUrl && (
        <p className="text-xs text-gray-600">
          Your browser did not open a new tab.{' '}
          <a data-testid="consent-terms-fallback" href={openTerms.fallbackUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--brand-primary)] font-semibold underline">
            Open the PDF
          </a>
        </p>
      )}
      {openTerms.error && (
        <p role="alert" data-testid="consent-terms-error" className="text-xs text-red-600">{openTerms.error}</p>
      )}
    </div>
  );

  if (step === 'otp') {
    return (
      <div className="space-y-5 fade-in">
        <div className="flex items-center gap-3">
          <button onClick={() => setStep('bank')} className="p-2 rounded-lg hover:bg-gray-100 transition-colors">
            <ArrowLeft className="h-4 w-4 text-gray-600" />
          </button>
          <div>
            <h1 className="text-lg font-bold text-gray-900">Verify Mobile Number</h1>
            <p className="text-xs text-gray-500">One last step — verify the outlet owner's number</p>
          </div>
        </div>

        <Card>
          <CardContent className="pt-6 space-y-5">
            {/* Illustration */}
            <div className="flex flex-col items-center gap-3 py-2">
              <div className="w-14 h-14 bg-blue-50 rounded-full flex items-center justify-center">
                <Phone className="h-7 w-7 text-blue-500" />
              </div>
              <div className="text-center">
                <p className="text-sm font-semibold text-gray-800">OTP sent to outlet owner</p>
                <p className="text-xs text-gray-500 mt-1">
                  A 6-digit code has been sent to{' '}
                  <span className="font-semibold text-gray-700">+91 {form.mobile}</span>
                </p>
              </div>
            </div>

            {/* Programme T&C changed after the owner agreed (re-read / 409): open + agree again before Verify. */}
            {termsNotice && (
              <div data-testid="otp-terms-reagree" className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3">
                <p role="status" className="text-xs font-medium text-amber-800">{termsNotice}</p>
                {renderTermsRead()}
                <label className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="otp-terms-agree"
                    className="mt-0.5 h-4 w-4"
                    checked={agreedToTerms}
                    onChange={(e) => setAgreedToTerms(e.target.checked)}
                  />
                  <span>I agree to the Terms and Conditions of the Programme</span>
                </label>
              </div>
            )}

            {/* OTP input */}
            <div className="space-y-3">
              <label className={labelCls}>Enter 6-digit OTP *</label>
              {/* 375 px: an <input> flex item has min-width:auto = its intrinsic ~20-char size (wider still with the
                  0.5em tracking), so it refused to shrink and pushed Verify past the card's right edge. min-w-0 + w-0
                  let it take only the space left beside Verify; the tracking tightens on narrow screens. */}
              <div className="flex gap-2 min-w-0" data-testid="otp-verify-row">
                <input
                  autoFocus
                  data-testid="otp-input"
                  className="flex-1 min-w-0 w-0 border border-gray-200 rounded-xl px-3 py-3 text-lg text-center font-mono tracking-[0.3em] sm:tracking-[0.5em] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)] bg-white"
                  placeholder="· · · · · ·"
                  maxLength={6}
                  value={submitOtp}
                  onChange={(e) => { setSubmitOtp(e.target.value.replace(/\D/g, '').slice(0, 6)); setSubmitOtpError(''); }}
                  inputMode="numeric"
                />
                <Button
                  variant="primary"
                  className="shrink-0 px-5"
                  loading={submitOtpVerifying}
                  disabled={submitOtp.length !== 6 || termsNotice !== null}
                  onClick={handleVerifySubmitOtp}
                >
                  Verify
                </Button>
              </div>

              {submitOtpError && (
                <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                  <AlertCircle className="h-4 w-4 text-red-500 shrink-0" />
                  <p className="text-xs font-semibold text-red-700">{submitOtpError}</p>
                </div>
              )}

              <div className="flex items-center justify-between">
                <p className="text-xs text-gray-400">
                  {submitOtpCountdown > 0
                    ? `Resend OTP in ${submitOtpCountdown}s`
                    : 'Didn\'t receive the OTP?'}
                </p>
                <button
                  onClick={handleResendOtp}
                  disabled={submitOtpCountdown > 0}
                  className="text-xs font-semibold text-[var(--brand-primary)] hover:underline disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Resend OTP
                </button>
              </div>
            </div>

            <p className="text-[11px] text-gray-400 text-center">
              The OTP confirms the outlet owner's consent to enroll in {loyaltyProgrammeLabel(tenantDisplayName)}.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  /* ── KYC-H1 / KYC-up: per-step "why is Continue disabled?" derivation ──
   *  Instead of a silently-disabled button, each step surfaces (a) the specific required
   *  fields still missing and (b) any async work in flight (upload / location). The button's
   *  `disabled` is driven by THESE SAME values (`missing.length > 0 || busy !== null`), so the
   *  checklist can never disagree with the gate. `busy` covers KYC-up (upload mid-flight) and
   *  the geo capture, so tapping Continue/Submit while a photo is still uploading shows
   *  "Waiting for upload…" rather than proceeding without the file or wrongly reporting it
   *  missing. Only the CURRENT step's uploads are considered — an unrelated other-step upload
   *  never blocks. Kept equivalent to the previous inline `disabled` expressions. */

  // Step 2 — Basic details
  const basicBusy: string | null =
    (mobileCheck === 'checking' || (form.mobile.length === 10 && mobileCheck === 'idle'))
      ? 'Checking mobile number…'
      : (isDocUploading(docs.businessDoc) || isDocUploading(docs.ownerPhoto) || (isSS && isDocUploading(docs.panCard)))
        ? 'Waiting for upload to finish…'
        : null;
  const basicMissing: string[] = [];
  if (!form.partnerName) basicMissing.push('Owner / contact name');
  if (form.mobile.length !== 10) basicMissing.push('10-digit mobile number');
  else if (mobileCheck === 'outlet_conflict' || mobileCheck === 'employee_conflict')
    basicMissing.push('A different, available mobile number');
  // GST Certificate is OPTIONAL in the SO-Declaration variant (owner won't share documents).
  if (!govRegOn) {
    if ((!docSatisfied('businessDoc') || ssGstCertStale) && !gstCertInherited && !isSoVariant && ssShowGstCertSlot) basicMissing.push('GST Certificate');
  } else {
    // Government Registration Document (flag ON): the upload is compulsory in STANDARD unless the slot is locked on
    // this re-KYC (the server carries the previous one forward) or the group's GST certificate is inherited.
    // Sub-Stockist with no GSTIN (owner 2026-12-24): not demanded — the PAN card is (below).
    if (!docs.businessDoc && !gstCertInherited && !isSoVariant && govRegEditable && !ssGovRegOptional) basicMissing.push(GOV_REG_HEADING);
    basicMissing.push(...govRegistrationChecklist({
      type: govRegType, number: govRegNumber, name: govRegName, required: govRegRequired, editable: govRegEditable,
    }));
    // SO variant: a typed Registration No. / Others name needs the document (the server refuses it otherwise).
    if (soGovRegUploadMsg) basicMissing.push(GOV_REG_HEADING);
    if (panRequiredNonGst && form.panNumber.trim() === '') basicMissing.push('PAN');
    // SO variant: its own "A valid PAN (or leave it blank)" item below already covers a typed, invalid PAN.
    else if (panInvalidNonGst && !isSoVariant) basicMissing.push('A valid PAN');
    if (panGstMismatchMsg && gstDerivedPan) basicMissing.push(`PAN matching the GSTIN (${gstDerivedPan})`);
  }
  // Sub-Stockist KYC (S3–S8): PAN required + valid, GSTIN valid when given, PAN card when there is no GSTIN.
  if (isSS) {
    if (ssPanMissing) { if (!basicMissing.includes('PAN')) basicMissing.push('PAN'); }
    else if (ssPanInvalid && !basicMissing.includes('A valid PAN')) basicMissing.push('A valid PAN');
    if (ssGstinInvalid) basicMissing.push('A valid 15-character GSTIN (or leave it blank)');
    if (ssPanGstMismatchMsg) basicMissing.push(`PAN matching the GSTIN (${panFromGstin(form.gstNumber.trim().toUpperCase())})`);
    if (govRegOn && ssGstCertStale) basicMissing.push('A new GST certificate (the GSTIN changed)');
    if (ssDocReq.panCard === 'required' && !ssPanCardSatisfied) basicMissing.push('PAN card');
  }
  // Settings unreadable: hold the Details step (never a silent fallback to the flag-OFF form).
  if (featuresUnavailableBlocks) basicMissing.push(onFileReadFailed ? 'Documents on file (tap Retry above)' : 'KYC settings (tap Retry above)');
  // SO-Declaration variant: the S/o (father's name) field is collected on this step. The owner's
  // residence moved to the Address step (gated there) so the "same as outlet" toggle has a value.
  if (isSoVariant && !soFatherName.trim()) basicMissing.push("Owner's father's name");
  // SO-Declaration: PAN/GSTIN are OPTIONAL and now live on this (Details) step — but if the rep
  // types one, it must be valid before Continue (so the error is caught here, not late at signing).
  if (isSoVariant && form.panNumber.trim() !== '' && !isValidPan(form.panNumber)) basicMissing.push('A valid PAN (or leave it blank)');
  if (isSoVariant && form.gstNumber.trim() !== '' && !isValidGstin(form.gstNumber)) basicMissing.push('A valid GSTIN (or leave it blank)');
  // GSTIN compulsory (per-tenant, default ON) — gate it at the Basic step (checklist↔gate parity)
  // so a blank/invalid GSTIN blocks here, not only at final submit. Only when the field is
  // EDITABLE this submission (a re-KYC that locks gstNumber must not demand it — see the backend
  // canProvide guard); the backend enforces authoritatively regardless.
  if (gstinRequired && !isFieldLocked('gstNumber')) {
    if (form.gstNumber.trim() === '') basicMissing.push('GST Number');
    else if (!isValidGstin(form.gstNumber)) basicMissing.push('A valid 15-character GSTIN');
  }
  if (!docSatisfied('ownerPhoto')) basicMissing.push('Owner photo');
  const basicBlocked = basicMissing.length > 0 || basicBusy !== null;

  // Step 3 — Address
  const addressBusy: string | null =
    boardPhotoGeoLoading
      ? 'Getting location…'
      : (isDocUploading(docs.shopAddressDoc) || isDocUploading(docs.storeBoardPhoto) || isDocUploading(docs.selfDeclaration))
        ? 'Waiting for upload to finish…'
        : null;
  const addressMissing: string[] = [];
  /** A store board photo is in hand: in the slot, or kept on file (locked, carried forward by the server). */
  const boardPhotoPresent = docSatisfied('storeBoardPhoto');
  if (!form.address) addressMissing.push('Street address');
  if (!form.city) addressMissing.push('City');
  // KYC-M2: pincode must be a valid 6-digit code (mirrors the GST format gate) —
  // empty blocks as "Pincode", a malformed value blocks as "A valid 6-digit pincode".
  if (!form.pincode) addressMissing.push('Pincode');
  else if (!isValidPincode(form.pincode)) addressMissing.push('A valid 6-digit pincode');
  // KYC-M1: State is a required `*` field but was never in the gate.
  if (!form.state) addressMissing.push('State');
  // SO-Declaration variant: owner's residence (moved here from Details, below the outlet address).
  if (isSoVariant && !ownerResidence.trim()) addressMissing.push("Owner's residence address");
  if (addressProofRequiredEff && !docSatisfied('shopAddressDoc')) addressMissing.push('Address proof');
  if (!boardPhotoPresent) addressMissing.push('Store board photo');
  if (selfDeclarationRequiredEff && !docSatisfied('selfDeclaration')) addressMissing.push('Signed self-declaration');
  // Board location: only actionable once a photo exists (no photo → already blocked above) — a board photo KEPT on
  // file counts (the server still demands a fresh fix for it under the location gate).
  // Gate tenants: a board fix older than 55 minutes must be refreshed (Retry location) before continuing.
  if (locationGate.enabled && boardPhotoPresent && boardFixStale && !boardPhotoGeoLoading)
    addressMissing.push('A fresh store board location (tap Retry location)');
  if (boardPhotoPresent && !boardPhotoGeo && !boardPhotoGeoLoading)
    addressMissing.push('Store board location (retake photo or tap Retry location)');
  const addressBlocked = addressMissing.length > 0 || addressBusy !== null;

  // Step 4 — Bank + consent + signature
  const bankBusy: string | null =
    paymentGeoLoading
      ? 'Getting location…'
      : isDocUploading(docs.cheque)
        ? 'Waiting for upload to finish…'
        : null;
  const bankMissing: string[] = [];
  // Only EDITABLE payout fields are required (isPayoutEditable — the backend's editable(f)): a
  // field the rep can't change on this re-KYC never blocks the step (the server keeps its stored
  // value). Brand-new / blanket KYCs → every field editable → unchanged gate. The cheque slot
  // follows the same lock the upload card renders (isFieldLocked('cheque'), minus post-submit).
  const chequeEditable = isSlotEditable('cheque');
  /** Payment group: the cheque is open only because ANOTHER payment field was flagged, and a cheque IS on file → the
   *  server keeps that cheque when none is sent (KycService.create keepGroupCheque) → not demanded here. */
  const chequeFlaggedItself = isWizardFieldFlaggedItself(selectedOutlet?.reKycFlags, 'cheque');
  /* M1 money path (mirrors KycService.create): on a re-KYC in bank mode, a bank account / IFSC DIFFERENT from the one
   * on file (normalised like chequeInherited) needs a NEW cheque — the cheque on file verifies the OLD account. */
  const bankRoutingChanged =
    isReKYC && !!selectedOutlet?.existingKyc && paymentMode === 'bank' && (
      normTrim(form.accountNumber) !== normTrim(selectedOutlet.existingKyc.accountNumber)
      || normUpper(form.ifscCode) !== normUpper(selectedOutlet.existingKyc.ifscCode)
    );
  /** The cheque in the slot is the one carried over from the previous submission (not a fresh upload). */
  const chequeIsCarried = !!docs.cheque?.carriedOver;
  const newChequeNeeded = bankRoutingChanged && chequeEditable && (!docs.cheque || chequeIsCarried);
  const chequeKeptByGroup =
    chequeEditable && !chequeFlaggedItself && isDocOnFile('cheque', reKycOnFile) && !bankRoutingChanged;
  /* Re-KYC payment notice — the payment details are ONE group (owner 2026-12-07): any payout flag opens the whole
   * section. States ONLY what the rep can actually do (the cheque line follows the real slot + rail state). */
  const paymentGroupOpen = isPayoutGroupOpen(selectedOutlet?.reKycFlags);
  /** The payment group is open ONLY because no payout method is on file (server existingKyc.payoutNotOnFile). */
  const payoutOpenedNotOnFile =
    paymentGroupOpen && !isPayoutGroupOpen(selectedOutlet?.reKycFlagsRaw ?? selectedOutlet?.reKycFlags);
  const payoutFieldNotes: Partial<Record<PayoutNoteField, { flagged: boolean }>> | undefined =
    paymentGroupOpen && !isSubmitted
      ? Object.fromEntries(
          (['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'upiId'] as const).map((f) => [
            // Wording reads the ADMIN's own flags: a field opened by "nothing on file" is not "Re-enter required".
            f, { flagged: isWizardFieldFlaggedItself(selectedOutlet?.reKycFlagsRaw ?? selectedOutlet?.reKycFlags, f) },
          ]),
        )
      : undefined;
  /** A complete bank account (account number + IFSC) was on file — else a bank entered now is the FIRST one (audit #7:
   *  "new cheque for the changed account" wording would be wrong). Mirrors the server's hadAccount. */
  // Server-judged (existingKyc.bankOnFile — RAW columns, so a hidden / unverified bank counts), the SAME rule as the
  // server's hadAccount. An older server without the key → the visible prefill (previous behaviour).
  const hadBankOnFile = selectedOutlet?.existingKyc?.bankOnFile !== undefined
    ? selectedOutlet.existingKyc.bankOnFile === true
    : !!selectedOutlet?.existingKyc
      && normTrim(selectedOutlet.existingKyc.accountNumber) !== ''
      && normTrim(selectedOutlet.existingKyc.ifscCode) !== '';
  /** The bank step's checklist item for a cheque the (new / first) bank account needs. */
  const newChequeItem = hadBankOnFile
    ? 'A new cancelled cheque for the changed bank account'
    : 'A cancelled cheque for this bank account';
  /** Rails the rep can pick here (mandate ∩ tenant UPI gate ∩ reachable) — the notice names only those (audit #5). */
  const pickableRails = railDecision?.allowed ?? [];
  const bankFlagNotice: string | null = (() => {
    if (!paymentGroupOpen) return null;
    const bankMode = paymentMode === 'bank';
    let cheque = '';
    if (bankMode && chequeEditable && !isSubmitted) {
      cheque = chequeFlaggedItself
        ? ' Please upload a new cancelled cheque.'
        : bankRoutingChanged && !hadBankOnFile
          ? (newChequeNeeded
            ? ' Please upload a cancelled cheque for this bank account.'
            : ' Cancelled cheque added for this bank account.')
        : bankRoutingChanged
          ? (newChequeNeeded
            ? ' The bank account has changed — please upload a new cancelled cheque for it.'
            : ' New cancelled cheque added for the changed bank account.')
          : chequeKeptByGroup
            ? ' The cancelled cheque on file is kept — replace it if the bank account changes.'
            : isDocOnFile('cheque', reKycOnFile)
              ? ' Please check the cancelled cheque.'
              : ' Please upload a cancelled cheque (none is on file).';
    } else if (!bankMode) {
      cheque = ' No cancelled cheque is needed for UPI.';
    }
    if (payoutOpenedNotOnFile) return `${payoutNotOnFileNotice(pickableRails)}${cheque}`;
    return `${PAYOUT_GROUP_LABEL} can be changed in this re-KYC — check or update the highlighted payment fields.${cheque}`;
  })();
  if (paymentMode === 'bank') {
    if (isPayoutEditable('bankName') && !form.bankName) bankMissing.push('Bank name');
    // KYC-M1: Account Holder Name is a required `*` field but was never in the gate.
    if (isPayoutEditable('accountHolderName') && !form.accountHolderName) bankMissing.push('Account holder name');
    if (isPayoutEditable('accountNumber') && !form.accountNumber) bankMissing.push('Account number');
    // KYC-M2: IFSC must match the standard format (mirrors the GST format gate) —
    // empty blocks as "IFSC code", a malformed value blocks as "A valid IFSC code".
    if (isPayoutEditable('ifscCode')) {
      if (!form.ifscCode) bankMissing.push('IFSC code');
      else if (!isValidIfsc(form.ifscCode)) bankMissing.push('A valid IFSC code');
    }
    if (newChequeNeeded) bankMissing.push(newChequeItem);
    else if (chequeEditable && !docs.cheque && !chequeInherited && !chequeKeptByGroup) bankMissing.push('Cancelled cheque');
  } else if (isPayoutEditable('upiId')) {
    // Trim first: a whitespace-only manual entry blocks as the REQUIRED item, not "valid".
    const upiTrimmed = form.upiId.trim();
    if (!upiTrimmed) bankMissing.push('UPI ID');
    else if (!isValidUpiId(upiTrimmed)) bankMissing.push('A valid UPI ID');
  }
  if (!agreedToTerms) bankMissing.push('Agree to the Terms & Conditions');
  if (!agreedToComms) bankMissing.push('Agree to SMS / WhatsApp communications');
  if (!hasSigned) bankMissing.push('Digital signature');
  // Payment location is required in BOTH modes; only actionable once a cheque/UPI (or an
  // inherited cheque) exists — otherwise the cheque/UPI item above already blocks. Keeping it
  // unconditional-when-actionable preserves the old `!paymentGeo` gate exactly.
  if ((docs.cheque || form.upiId.trim() || chequeInherited) && !paymentGeo && !paymentGeoLoading)
    bankMissing.push(
      upiManualEntry
        ? 'Payment location (upload cheque / scan or enter UPI, then tap Retry location if needed)'
        : 'Payment location (upload cheque / scan UPI, then tap Retry location if needed)',
    );
  const bankBlocked = bankMissing.length > 0 || bankBusy !== null;

  // Step 5 (SO-Declaration variant) — PAN/GSTIN are OPTIONAL, but a non-empty value must be
  // well-formed (reuse isValidGstin; PAN via isValidPan). Empty = allowed. These block the
  // Declaration step's submit so a malformed optional id can't reach the backend.
  const declPanInvalid = isSoVariant && form.panNumber.trim() !== '' && !isValidPan(form.panNumber);
  const declGstInvalid = isSoVariant && form.gstNumber.trim() !== '' && !isValidGstin(form.gstNumber);

  /* ── SO Declaration flow-select (Bajaj, feature-gated) ──
   * Shown AFTER outlet selection (owner UX, 2026-10-16): the rep picks the outlet first, then
   * chooses how to complete ITS KYC. Reached from the outlet step's Continue (and the re-KYC
   * deep-link) only when soFlag && no flow picked yet; STANDARD = today's document flow, SO
   * Declaration = the variant. ISR / non-bajaj never route here (Deoleo unaffected). */
  /* Location gate (requireLocation tenants only): while location is not usable, the location guide is shown and the
   * KYC flow behind it stays MOUNTED but hidden (release-gate review CRITICAL: unmounting destroyed the signature
   * canvas while hasSigned stayed true → a blank consent signature). The OTP / done steps return earlier and are never
   * gated. Tenants without the switch get the flow exactly as before (no wrapper). */
  const withLocationGate = (flow: React.ReactNode): React.ReactNode => {
    if (!locationGate.enabled) return flow;
    return (
      <>
        {locationGate.blocking && (
          <div className="space-y-5 fade-in" data-testid="kyc-location-gate">
            <div className="flex items-center gap-3">
              <Link href="/sales/kyc" aria-label="Back to KYC list" className="p-2 rounded-lg hover:bg-gray-100 transition-colors">
                <ArrowLeft className="h-4 w-4 text-gray-600" />
              </Link>
              <div className="flex-1 min-w-0">
                <h1 className="text-lg font-bold text-gray-900">{isReKYC ? 'Re-KYC' : 'New KYC'}</h1>
                <p className="text-xs text-gray-500 truncate">{selectedOutlet ? selectedOutlet.name : 'Location check'}</p>
              </div>
            </div>
            <LocationGatePanel gate={locationGate} purpose="start or submit a KYC" />
          </div>
        )}
        <div hidden={locationGate.blocking} data-testid="kyc-flow">{flow}</div>
      </>
    );
  };
  /* ── KYC already WAITING FOR APPROVAL (owner 2026-12-17) ──
   * Reached via a deep-link (?outletId=, e.g. an old submission's "Edit & Resubmit") or a picker row: the server would
   * refuse the submit at "Send OTP" (POST /kyc duplicate guard), so never open the wizard — say who it waits on. A failed
   * server read does NOT block (I1): the amber `pendingWarning` below. Re-entry outlets (rejected / re-upload / re-KYC /
   * approved) have no pendingKyc. */
  if (selectedOutlet?.pendingKyc) {
    return (
      <div className="space-y-5 fade-in" data-testid="kyc-new-root">
        <div className="flex items-center gap-3">
          <Link href="/sales/kyc" aria-label="Back to KYC list" className="p-2 rounded-lg hover:bg-gray-100 transition-colors">
            <ArrowLeft className="h-4 w-4 text-gray-600" />
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-bold text-gray-900">KYC</h1>
            <p className="text-xs text-gray-500 truncate">{selectedOutlet.name}</p>
          </div>
        </div>
        <PendingKycPanel outletName={selectedOutlet.name} outletCode={selectedOutlet.outletCode} pending={selectedOutlet.pendingKyc} />
      </div>
    );
  }
  /* I1 — fail OPEN: the pending check failed server-side → visible amber warning, the rep may continue. */
  const pendingWarning = selectedOutlet?.pendingKycUnavailable || pendingRetry === 'unassigned' ? (
    <PendingKycUnavailableWarning onRetry={() => { void retryPendingCheck(); }} state={pendingRetry} />
  ) : null;

  if (step === 'choose') {
    return withLocationGate(
      <div className="space-y-5 fade-in">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setStep('outlet')}
            aria-label="Back to outlet selection"
            className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
          >
            <ArrowLeft className="h-4 w-4 text-gray-600" />
          </button>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-bold text-gray-900">{isReKYC ? 'Re-KYC' : 'New KYC'}</h1>
            <p className="text-xs text-gray-500 truncate">{selectedOutlet ? `${selectedOutlet.name} · ${selectedOutlet.outletCode}` : 'Choose how you’ll complete this enrollment'}</p>
          </div>
        </div>

        {pendingWarning}
        <Card>
          <CardContent className="pt-5 space-y-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--brand-primary)]">Choose flow</p>
            <h2 className="text-base font-semibold text-gray-900">How will you complete KYC?</h2>
            <p className="text-xs text-gray-500 -mt-1">Both options are available for this outlet.</p>

            <button
              type="button"
              data-testid="flow-choice-standard"
              onClick={() => { setFlowVariant('STANDARD'); setStep('basic'); }}
              className="w-full text-left border-2 border-[var(--brand-primary)]/40 bg-green-50/20 rounded-xl p-4 hover:bg-green-50/50 transition-colors active:scale-[0.99]"
            >
              <div className="w-10 h-10 rounded-full bg-[var(--brand-primary)]/10 flex items-center justify-center mb-2.5"><FileText className="h-5 w-5 text-[var(--brand-primary)]" /></div>
              <h3 className="text-sm font-semibold text-gray-900">Via Document submission</h3>
              <p className="text-xs text-gray-500 mt-0.5">Owner shares PAN, GST &amp; address proof. The standard full KYC.</p>
            </button>

            <button
              type="button"
              data-testid="flow-choice-so-declaration"
              onClick={() => { setFlowVariant('SO_DECLARATION'); setStep('basic'); }}
              className="w-full text-left border-2 border-gray-200 rounded-xl p-4 hover:bg-green-50/30 transition-colors active:scale-[0.99]"
            >
              <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center mb-2.5"><PenLine className="h-5 w-5 text-gray-500" /></div>
              <h3 className="text-sm font-semibold text-gray-900">Via SO Declaration</h3>
              <p className="text-xs text-gray-500 mt-0.5">Owner won&apos;t share documents. Full enrollment still done; you certify &amp; sign. PAN/GST optional.</p>
              <span className="inline-block mt-2.5 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">Owner + SO + ASM sign</span>
            </button>
          </CardContent>
        </Card>
      </div>
    );
  }

  /* ── Page shell ── */
  return withLocationGate(
    <div
      ref={pageRootRef}
      data-testid="kyc-new-root"
      className="space-y-5 fade-in"
      style={lockedMinHeight != null ? { minHeight: lockedMinHeight } : undefined}
    >
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link href="/sales/kyc" className="p-2 rounded-lg hover:bg-gray-100 transition-colors">
          <ArrowLeft className="h-4 w-4 text-gray-600" />
        </Link>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-lg font-bold text-gray-900">{isReKYC ? 'Re-KYC' : 'New KYC'}</h1>
            {isReKYC && (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 border border-amber-200">
                <RefreshCw className="h-2.5 w-2.5" /> Re-KYC Required
              </span>
            )}
          </div>
          <p className="text-xs text-gray-500 truncate">
            {selectedOutlet ? selectedOutlet.name : 'Select an assigned outlet to begin'}
          </p>
        </div>
      </div>

      {/* Re-KYC banner — shown on steps 2-4 once outlet is selected */}
      {isReKYC && step !== 'outlet' && (
        <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
          <RefreshCw className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            {hasReKycFlags(selectedOutlet?.reKycFlags) ? (
              <>
                <p className="text-xs font-semibold text-amber-800" data-testid="rekyc-summary-banner">
                  Re-KYC requested for: {flaggedLabels(selectedOutlet?.reKycFlagsRaw ?? selectedOutlet?.reKycFlags, { govReg: govRegOn })
                    // A non-GST registration document hides the GST field → don't list what the rep can't act on.
                    .filter((l) => !(govRegNonGst && l === REKYC_FIELDS.gstNumber.label))
                    .join(', ')}.
                  {/* Audit #6: payment opened because nothing is on file — say so up front. */}
                  {payoutOpenedNotOnFile && (
                    <span data-testid="rekyc-payment-not-on-file-banner"> + {PAYOUT_NOT_ON_FILE_BANNER}.</span>
                  )}
                </p>
                {!paymentGroupOpen && selectedOutlet?.existingKyc?.payoutHiddenOnFile && (
                  <p className="text-xs text-amber-700 mt-0.5" data-testid="rekyc-payment-hidden-note">{PAYOUT_HIDDEN_ON_FILE_NOTE}</p>
                )}
                {reKycFieldLockApplies ? (
                  <p className="text-xs text-amber-700 mt-0.5">
                    Every other field is pre-filled and locked for reference —{' '}
                    <span className="font-semibold">only the fields highlighted in amber are editable.</span>
                  </p>
                ) : (
                  <p className="text-xs text-amber-700 mt-0.5" data-testid="rekyc-nothing-on-file-banner">
                    No KYC is on file for this outlet yet —{' '}
                    <span className="font-semibold">fill in every field.</span>
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="text-xs font-semibold text-amber-800">This KYC was rejected — please review and resubmit</p>
                <p className="text-xs text-amber-700 mt-0.5">
                  All details, documents and photos are pre-filled from the previous entry —{' '}
                  <span className="font-semibold">edit what&apos;s needed and resubmit.</span>
                </p>
              </>
            )}
            {(() => {
              const remark = reKycRemarks(selectedOutlet?.reKycFlags) || selectedOutlet?.reKycRemarks || '';
              return remark ? (
                <div className="mt-2 rounded-lg bg-amber-100/70 border border-amber-300 px-2.5 py-1.5">
                  <p className="text-[11px] font-semibold text-amber-800">Reviewer remark — fix this:</p>
                  <p className="text-xs text-amber-900 mt-0.5">{remark}</p>
                </div>
              ) : null;
            })()}
          </div>
        </div>
      )}

      <StepBar />
      {pendingWarning}
      {/* Tenant settings unreadable (not while loading): say so and hold the flow — never a silent OFF-form fallback. */}
      {featuresUnavailable && (
        <div role="alert" data-testid="kyc-settings-unavailable"
          className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5">
          <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
          <p className="flex-1 text-xs font-semibold text-red-700">
            {settingsRetry === 'failed' ? SETTINGS_RETRY_FAILED_MSG : SETTINGS_UNAVAILABLE_MSG}
          </p>
          <Button variant="outline" size="sm" className="shrink-0 text-xs" onClick={() => { void retrySettings(); }}
            disabled={settingsRetry === 'busy'} aria-busy={settingsRetry === 'busy'}>
            {settingsRetry === 'busy' ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}
      {locationSetting.settingsNote && (
        <p data-testid="location-settings-note" className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          {SETTINGS_FAILED_LOCATION_NOTE}
        </p>
      )}

      {/* Global file-size error */}
      {fileError && (
        <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
          <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-red-700">File too large</p>
            <p className="text-xs text-red-600 mt-0.5">{fileError}</p>
          </div>
          <button onClick={() => setFileError('')} className="shrink-0 text-red-400 hover:text-red-600"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      {/* ══ Step 1 — Outlet selection ══════════════════════════════════════════ */}
      {step === 'outlet' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><Building2 className="h-4 w-4" /> Select Outlet</CardTitle>
            <p className="text-xs text-gray-400 mt-1">Showing your assigned outlets — including those requiring Re-KYC.</p>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* dropRef wraps trigger + popup + confirm dialog + toast so the
                click-outside listener doesn't close the dropdown when the
                user interacts with those overlay elements               */}
            <div ref={dropRef} className="space-y-3">
            <div className="relative">
              <label className={labelCls}>Outlet Name / ID *</label>
              <button type="button" data-testid="outlet-dropdown-trigger" onClick={() => setDropOpen((o) => !o)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-sm transition-all bg-white ${dropOpen ? 'border-[var(--brand-primary)] ring-2 ring-[var(--brand-primary)]/20' : 'border-gray-200 hover:border-gray-300'}`}>
                {selectedOutlet ? (
                  <div className="flex items-center gap-2 text-left flex-1 min-w-0">
                    <div className="w-7 h-7 bg-[var(--brand-primary)]/10 rounded-full flex items-center justify-center shrink-0">
                      <Building2 className="h-3.5 w-3.5 text-[var(--brand-primary)]" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-900 truncate">{selectedOutlet.name}</p>
                      <p className="text-[11px] text-gray-400">{selectedOutlet.outletCode} · {outletTypeLabel(selectedOutlet.type, TYPE_LABEL[selectedOutlet.type])}</p>
                    </div>
                  </div>
                ) : (
                  <span className="text-gray-400 flex-1 text-left">Search outlet name or ID…</span>
                )}
                <ChevronDown className={`h-4 w-4 text-gray-400 shrink-0 transition-transform duration-200 ${dropOpen ? 'rotate-180' : ''}`} />
              </button>

              {dropOpen && (
                <div className="absolute z-20 top-full left-0 right-0 mt-1 bg-white rounded-xl border border-gray-200 shadow-lg overflow-hidden">
                  <div className="p-2 border-b border-gray-100">
                    <div className="relative">
                      <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400" />
                      <input autoFocus type="text" value={outletSearch} onChange={(e) => setOutletSearch(e.target.value)}
                        placeholder="Type to search…"
                        className="w-full pl-8 pr-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]" />
                    </div>
                  </div>
                  <div className="max-h-60 overflow-y-auto divide-y divide-gray-50">
                    {outletsLoading ? (
                      <div className="px-4 py-8 flex items-center justify-center gap-2 text-xs text-gray-400">
                        <Loader2 className="h-4 w-4 animate-spin shrink-0" /> Loading your outlets…
                      </div>
                    ) : filteredOutlets.length === 0 ? (
                      <div className="px-4 py-8 text-center text-xs text-gray-400">
                        {startableOutlets.length === 0
                          ? 'No outlets pending KYC — all your assigned outlets are already enrolled or in progress.'
                          : 'No outlets match your search'}
                      </div>
                    ) : filteredOutlets.map((o) => (
                      <div key={o.outletId} className={`flex items-center gap-2 px-3 py-2.5 transition-colors ${
                        selectedOutlet?.outletId === o.outletId
                          ? 'bg-[var(--brand-primary)]/5'
                          : o.kycStatus === 'RE_KYC_REQUIRED'
                            ? 'hover:bg-amber-50/60'
                            : 'hover:bg-gray-50'
                      }`}>
                        {/* Outlet select area */}
                        <button type="button"
                          data-testid={`outlet-option-${o.outletId}`}
                          onClick={() => { setSelectedOutlet(o); setDropOpen(false); setOutletSearch(''); setNotInterestedError(null); }}
                          className="flex items-center gap-3 flex-1 min-w-0 text-left">
                          <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${o.kycStatus === 'RE_KYC_REQUIRED' ? 'bg-amber-100' : 'bg-gray-100'}`}>
                            {o.kycStatus === 'RE_KYC_REQUIRED'
                              ? <RefreshCw className="h-4 w-4 text-amber-600" />
                              : <Building2 className="h-4 w-4 text-gray-400" />
                            }
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="text-sm font-medium text-gray-900 truncate">{o.name}</p>
                              {o.kycStatus === 'RE_KYC_REQUIRED' && (
                                <span className="text-[10px] font-semibold px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded-full shrink-0">Re-KYC</span>
                              )}
                            </div>
                            <p className="text-xs text-gray-400">{o.outletCode} · {o.beat}</p>
                          </div>
                          <span className="text-[11px] text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded-full shrink-0">{outletTypeLabel(o.type, TYPE_LABEL[o.type])}</span>
                          {selectedOutlet?.outletId === o.outletId && <Check className="h-4 w-4 text-[var(--brand-primary)] shrink-0" />}
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="px-4 py-2 border-t border-gray-100 bg-gray-50">
                    <p className="text-[11px] text-gray-400">{outletsLoading ? 'Loading outlets…' : `${filteredOutlets.length} of ${startableOutlets.length} outlets shown`}</p>
                  </div>
                </div>
              )}
            </div>
            </div>{/* /dropRef wrapper — only covers the dropdown trigger + popup */}

            {ssCannotSubmitReason ? (
              <div data-testid="ss-cannot-submit" role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5">
                <p className="text-xs font-medium text-red-700">{ssCannotSubmitReason}</p>
              </div>
            ) : (
            <Button
              variant="primary"
              className="w-full font-bold"
              disabled={!selectedOutlet}
              onClick={() => setStep(soFlag && flowVariant === null ? 'choose' : 'basic')}
            >
              {selectedOutlet?.kycStatus === 'RE_KYC_REQUIRED' ? 'Begin Re-KYC →' : 'Continue →'}
            </Button>
            )}

            {/* ── Not Interested button — hidden for Re-KYC outlets; DISABLED with the reason when the
                 outlet's KYC is approved / under review (G1 — the server refuses those too) ── */}
            {selectedOutlet?.kycStatus !== 'RE_KYC_REQUIRED' && (() => {
              const block = selectedOutlet?.notInterestedBlock ?? null;
              const blockReason = block ? NOT_INTERESTED_BLOCK_REASON[block] : null;
              return (
                <>
                  <button
                    type="button"
                    data-testid="ni-btn"
                    disabled={!selectedOutlet || !!blockReason}
                    aria-describedby={blockReason ? 'ni-blocked-reason' : undefined}
                    onClick={() => { setNotInterestedError(null); setConfirmNotInterestedId(selectedOutlet!.outletId); }}
                    className="w-full text-sm font-normal py-2 px-4 rounded-lg bg-gray-600 text-white hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    Not Interested
                  </button>
                  {blockReason && (
                    <p id="ni-blocked-reason" data-testid="ni-blocked-reason" className="text-xs text-gray-500 text-center">
                      {blockReason}
                    </p>
                  )}
                </>
              );
            })()}

            {/* ── Not Interested refused by the server (G1) — shown, never swallowed ── */}
            {notInterestedError && (
              <div data-testid="not-interested-error" role="alert"
                className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5">
                <p className="text-xs font-medium text-red-700">{notInterestedError}</p>
              </div>
            )}

            {/* ── Not Interested success toast ── */}
            {notInterestedToast && (
              <div data-testid="not-interested-toast"
                className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 flex items-center gap-2">
                <Check className="h-4 w-4 text-emerald-600 shrink-0" />
                <p className="text-xs font-medium text-emerald-700">
                  <span className="font-semibold">{notInterestedToast}</span> marked as Not Interested.
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Not Interested confirmation modal — rendered outside the card ── */}
      {confirmNotInterestedId && (() => {
        const outlet = assignedOutlets.find((o) => o.outletId === confirmNotInterestedId);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            {/* Backdrop */}
            <div className="absolute inset-0 bg-black/40" onClick={() => setConfirmNotInterestedId(null)} />
            {/* Dialog */}
            <div data-testid="not-interested-confirm-dialog"
              className="relative w-full max-w-sm bg-white rounded-2xl shadow-xl p-5 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center shrink-0">
                  <AlertCircle className="h-5 w-5 text-gray-600" />
                </div>
                <div>
                  <p className="text-sm font-bold text-gray-900">Mark as Not Interested?</p>
                  <p className="text-xs text-gray-500 mt-1">
                    <span className="font-semibold text-gray-700">{outlet?.name}</span> will be removed from your pending KYC list.
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmNotInterestedId(null)}
                  className="flex-1 text-sm font-semibold py-2 px-4 rounded-xl border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 transition-colors">
                  Cancel
                </button>
                <button type="button" onClick={handleConfirmNotInterested} disabled={notInterestedLoading}
                  className="flex-1 text-sm font-semibold py-2 px-4 rounded-xl bg-gray-700 text-white hover:bg-gray-800 disabled:opacity-60 transition-colors">
                  {notInterestedLoading ? 'Saving…' : 'Yes, Not Interested'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══ Step 2 — Basic details (phone collected, NO inline OTP) ════════════ */}
      {/* Settings unreadable: the Details step is HELD (not rendered) until Retry succeeds, so nothing can be typed or
          uploaded against an unknown form — a later successful Retry then pre-fills from the right source. */}
      {step === 'basic' && featuresUnavailableBlocks && (
        <Card>
          <CardContent className="pt-6 space-y-4" data-testid="kyc-details-held">
            <p className="text-sm text-gray-700">
              The outlet details can&apos;t be entered until the KYC settings load. Tap <span className="font-semibold">Retry</span> above.
            </p>
            <Button variant="outline" className="w-full" onClick={() => setStep(soFlag ? 'choose' : 'outlet')}>← Back</Button>
          </CardContent>
        </Card>
      )}
      {step === 'basic' && !featuresUnavailableBlocks && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><User className="h-4 w-4" /> Partner Information</CardTitle>
            {/* Outlet + Programme info — 2 chips side by side to reduce form length */}
            <div className="mt-2 grid grid-cols-2 gap-2">
              <div className="flex items-center gap-2 px-3 py-1.5 bg-gray-50 rounded-lg border border-gray-200 min-w-0">
                <Building2 className="h-3.5 w-3.5 text-gray-400 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-gray-700 truncate">{selectedOutlet?.name}</p>
                  <p className="text-[11px] text-gray-400 truncate">{selectedOutlet?.outletCode} · {outletTypeLabel(selectedOutlet?.type ?? 'SSS', TYPE_LABEL[selectedOutlet?.type ?? 'SSS'])}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 px-3 py-1.5 bg-[var(--brand-primary)]/5 rounded-lg border border-[var(--brand-primary)]/20 min-w-0">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--brand-primary)] shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[var(--brand-primary)] truncate">{selectedOutlet?.programName || 'Programme'}</p>
                  <p className="text-[11px] text-[var(--brand-primary)]/70 truncate">{selectedOutlet?.programCategory || '—'}</p>
                </div>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">

            {/* Owner name */}
            <div>
              <label className={labelCls}>Owner / Contact Name *<FlagBadge field="partnerName" /></label>
              <input className={`${inputCls} ${flagCls('partnerName')}`} placeholder="Full name" value={form.partnerName} onChange={set('partnerName')}
                disabled={isFieldLocked('partnerName')} readOnly={isFieldLocked('partnerName')} aria-describedby={reKycNoteId('partnerName')} />
            </div>

            {/* Mobile — conflict check only, OTP happens after final submit */}
            <div>
              <label className={labelCls}>Mobile Number *<FlagBadge field="mobile" /></label>
              <div className="flex gap-2">
                <span className="px-3 py-2.5 bg-gray-50 border border-r-0 border-gray-200 rounded-l-xl text-sm text-gray-500 shrink-0">+91</span>
                <input
                  className={`${inputCls} rounded-l-none flex-1 ${flagCls('mobile')} ${
                    mobileCheck === 'ok' ? 'bg-emerald-50 border-emerald-200' :
                    mobileCheck === 'outlet_conflict' || mobileCheck === 'employee_conflict' ? 'border-red-400 bg-red-50 focus:border-red-400 focus:ring-red-200/40' : ''
                  }`}
                  placeholder="9876543210" maxLength={10} value={form.mobile}
                  onChange={handleMobileChange} inputMode="numeric"
                  disabled={isFieldLocked('mobile')}
                  readOnly={isFieldLocked('mobile') || mobileCheck === 'outlet_conflict' || mobileCheck === 'employee_conflict'}
                />
                {mobileCheck === 'checking' && (
                  <div className="flex items-center px-3 shrink-0 text-gray-400">
                    <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
                    </svg>
                  </div>
                )}
                {mobileCheck === 'ok' && (
                  <div className="flex items-center px-2 shrink-0" title="Number available">
                    <Check className="h-5 w-5 text-emerald-500" />
                  </div>
                )}
                {(mobileCheck === 'outlet_conflict' || mobileCheck === 'employee_conflict') && (
                  <Button variant="outline" size="sm" className="shrink-0 text-xs text-gray-500"
                    onClick={() => { setMobileCheck('idle'); setMobileCheckMsg(''); setMobileOutletWarning(''); setForm(f => ({ ...f, mobile: '' })); }}>
                    Clear
                  </Button>
                )}
              </div>

              {mobileOutletWarning && mobileCheck !== 'outlet_conflict' && mobileCheck !== 'employee_conflict' && (
                <div role="status" data-testid="mobile-outlet-warning" className="mt-2 flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                  <AlertCircle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-amber-700">Number may already be in use</p>
                    <p className="text-xs text-amber-600 mt-0.5">{mobileOutletWarning}</p>
                  </div>
                </div>
              )}
              {mobileCheck === 'outlet_conflict' && (
                <div className="mt-2 flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                  <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-red-700">Number already in use</p>
                    <p className="text-xs text-red-600 mt-0.5">{mobileCheckMsg}</p>
                  </div>
                </div>
              )}
              {mobileCheck === 'employee_conflict' && (
                <div className="mt-2 flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                  <AlertCircle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs font-semibold text-amber-700">Employee number not allowed</p>
                    <p className="text-xs text-amber-600 mt-0.5">{mobileCheckMsg}</p>
                  </div>
                </div>
              )}
              {mobileCheck === 'ok' && (
                <p className="mt-1 text-[11px] text-emerald-600 flex items-center gap-1">
                  <ShieldCheck className="h-3 w-3" /> Number available — OTP will be sent for verification after final submit.
                </p>
              )}
            </div>

            {/* ── SO Declaration variant: the S/o (father's name) field. The owner's residence +
                   "Same as outlet address" toggle live on the ADDRESS step, AFTER the outlet
                   address is captured, so the toggle has a value to copy from. ── */}
            {isSoVariant && (
              <div>
                <label className={labelCls}>S/o (Father&apos;s Name) *</label>
                <input data-testid="so-father-name" className={inputCls} placeholder="Father's full name"
                  value={soFatherName} onChange={(e) => setSoFatherName(e.target.value)} />
              </div>
            )}

            {/* GST — required when the tenant's kycGstinRequired is ON (default); otherwise optional.
                A non-empty value is always validated against the 15-char GSTIN format.
                SO-Declaration variant: PAN/GST move to the Declaration step → hidden here. */}
            {/* Government Registration Document (flag ON only; STANDARD + SO variant). The dropdown sits where the GST
                number starts; GST Certificate keeps today's GST + PAN fields below exactly as they are. */}
            {govRegOn && (
              <GovRegistrationPicker
                type={govRegType}
                options={govRegOptions}
                onTypeChange={changeGovRegType}
                number={govRegNumber}
                onNumberChange={setGovRegNumber}
                name={govRegName}
                onNameChange={setGovRegName}
                required={govRegRequired}
                locked={isFieldLocked('businessDoc')}
                badge={<FlagBadge field="businessDoc" />}
                inputClassName={inputCls}
                labelClassName={labelCls}
                stateClassName={flagCls('businessDoc')}
              />
            )}

            {!isSoVariant && (<>
            {!govRegNonGst && (
            <div>
              <label className={labelCls}>GST Number{gstinRequired && !isFieldLocked('gstNumber') && <span className="text-red-500"> *</span>}{isSS && <span className="text-[10px] text-gray-400 font-normal"> (optional)</span>}<FlagBadge field="gstNumber" /></label>
              <input
                className={`${inputCls} ${flagCls('gstNumber')} ${
                  form.gstNumber.length === 0
                    ? ''
                    : isValidGstin(form.gstNumber)
                      ? 'border-emerald-300 bg-emerald-50/40 focus:border-emerald-400 focus:ring-emerald-200/40'
                      : form.gstNumber.length === GSTIN_LENGTH
                        ? 'border-red-300 bg-red-50/40 focus:border-red-400 focus:ring-red-200/40'
                        : ''
                }`}
                placeholder="27AAPFU0939F1Z5"
                maxLength={GSTIN_LENGTH}
                value={form.gstNumber}
                onChange={handleGSTChange}
                disabled={isFieldLocked('gstNumber')}
                readOnly={isFieldLocked('gstNumber')}
              />
              {form.gstNumber.length > 0 && form.gstNumber.length < GSTIN_LENGTH && (
                <p className="text-[11px] text-amber-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3" /> {GSTIN_LENGTH - form.gstNumber.length} more characters needed</p>
              )}
              {form.gstNumber.length === GSTIN_LENGTH && !isValidGstin(form.gstNumber) && (
                <p className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3" /> Invalid GST number format</p>
              )}
              {isValidGstin(form.gstNumber) && (
                <p className="text-[11px] text-emerald-600 mt-1 flex items-center gap-1"><Check className="h-3 w-3" /> Valid GST number</p>
              )}
            </div>
            )}

            {/* PAN */}
            <div>
              <label className={labelCls}>
                PAN Number{(panRequiredNonGst || (isSS && !isFieldLocked('panNumber') && !groupPanLocked)) && <span className="text-red-500" aria-hidden="true"> *</span>}
                {/* Group-PAN lock wins the hint: when pinned to the parent group PAN we don't
                    claim it was auto-filled from GST (the group PAN is authoritative). */}
                {!govRegNonGst && form.gstNumber.length >= 12 && !groupPanLocked && <span className="ml-1.5 text-[11px] text-emerald-600 font-normal">● Auto-filled from GST</span>}
                {groupPanLocked && (
                  // KYC-M6: unified locked pill (same grey style as the re-KYC lock) + reason.
                  <span
                    data-testid="group-pan-locked-badge"
                    className="ml-1.5 text-[10px] font-semibold text-gray-600 bg-gray-100 px-1.5 py-0.5 rounded-full border border-gray-200 align-middle"
                  >
                    Locked to the group PAN
                  </span>
                )}
                <FlagBadge field="panNumber" />
              </label>
              {/* KYC-M6: a locked PAN uses the SAME muted grey look as every other locked
                  field (re-KYC / bank locks); the emerald tint is reserved for the
                  non-locked "auto-filled from GST" affordance. */}
              <input className={`${inputCls} ${
                groupPanLocked
                  ? 'bg-gray-50 text-gray-500 cursor-not-allowed'
                  : !govRegNonGst && form.gstNumber.length >= 12
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : ''
              } ${flagCls('panNumber')}`}
                placeholder="AAPFU0939F" value={groupPan ?? form.panNumber}
                onChange={panTypedGovReg || isSS
                  // Typed PAN (non-GST document / legacy GST with a locked, blank GSTIN / Sub-Stockist): upper-cased, 10 characters.
                  ? (e) => setForm((f) => ({ ...f, panNumber: e.target.value.toUpperCase().slice(0, 10) }))
                  : set('panNumber')}
                {...(panTypedGovReg ? { 'aria-required': panRequiredNonGst, 'aria-invalid': panInvalidNonGst && form.panNumber.length >= 10 } : {})}
                {...(isSS && !panTypedGovReg ? { 'aria-required': !isFieldLocked('panNumber') && !groupPanLocked, 'aria-invalid': ssPanInvalid && ssPanValue.length >= 10, 'data-testid': 'ss-pan' } : {})}
                disabled={isFieldLocked('panNumber') || groupPanLocked}
                readOnly={isFieldLocked('panNumber') || (!govRegNonGst && form.gstNumber.length >= 12) || groupPanLocked} />
              {panTypedGovReg && panInvalidNonGst && form.panNumber.length >= 10 && (
                <p role="alert" className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> {PAN_FORMAT_MSG}</p>
              )}
              {isSS && !panTypedGovReg && ssPanInvalid && ssPanValue.length >= 10 && (
                <p role="alert" data-testid="ss-pan-format-error" className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> {SS_PAN_FORMAT_MESSAGE}</p>
              )}
              {isSS && ssPanMissing && (
                <p className="text-[11px] text-gray-500 mt-1">PAN is required for a Sub-Stockist KYC.</p>
              )}
              {panGstMismatchMsg && (
                <p role="alert" className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> {panGstMismatchMsg}</p>
              )}
              {ssPanGstMismatchMsg && (
                <p role="alert" data-testid="ss-pan-gst-mismatch" className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> {ssPanGstMismatchMsg}</p>
              )}
            </div>
            </>)}

            {/* SO-Declaration variant: PAN + GSTIN as PLAIN OPTIONAL fields, on the first (Details)
                page like the standard flow (owner, 2026-10-16). Validated only when non-empty. */}
            {isSoVariant && (
              /* Same field ORDER as the standard flow: GST first, then PAN (so typing GST
                 auto-fills PAN below it, not above). Both plain-optional, validated when non-empty. */
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Non-GST registration document (flag ON): no GSTIN field (cleared + never sent). */}
                {!govRegNonGst && (
                <div>
                  <label className={labelCls}>GSTIN <span className="text-[10px] text-gray-400 font-normal">(optional)</span></label>
                  <input data-testid="decl-gstin" className={`${inputCls} ${declGstInvalid ? 'border-red-300 bg-red-50/40 focus:border-red-400 focus:ring-red-200/40' : ''}`} placeholder="24ABCDE1234F1Z5"
                    maxLength={GSTIN_LENGTH} value={form.gstNumber} onChange={handleGSTChange} />
                  {declGstInvalid && (
                    <p className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3" /> Invalid GST number format</p>
                  )}
                </div>
                )}
                <div>
                  <label className={labelCls}>PAN <span className="text-[10px] text-gray-400 font-normal">(optional)</span></label>
                  <input data-testid="decl-pan" className={`${inputCls} ${declPanInvalid ? 'border-red-300 bg-red-50/40 focus:border-red-400 focus:ring-red-200/40' : ''}`} placeholder="ABCDE1234F"
                    value={form.panNumber}
                    {...(panPinnedToLockedGstin ? { readOnly: true } : {})}
                    onChange={(e) => setForm((f) => ({ ...f, panNumber: e.target.value.toUpperCase() }))} />
                  {declPanInvalid && (
                    <p className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3" /> Invalid PAN format (e.g. ABCDE1234F)</p>
                  )}
                  {!declPanInvalid && panGstMismatchMsg && (
                    <p role="alert" data-testid="decl-pan-gst-mismatch" className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> {panGstMismatchMsg}</p>
                  )}
                </div>
              </div>
            )}

            {/* KYC Documents */}
            <div className="pt-1 space-y-4">
              <p className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 text-[var(--brand-primary)]" /> KYC Documents
              </p>
              {/* Wrap flagged / nothing-on-file docs in an amber outline (docSlotFrame) */}
              {ssShowGstCertSlot && (
              <div>
                {ssGstCertStale && (
                  <p role="alert" data-testid="ss-gst-cert-stale" className="text-[11px] text-amber-700 mb-1">
                    The GSTIN changed — upload the GST certificate for the new GSTIN (the one on file is not used).
                  </p>
                )}
                {docSlotFrame('businessDoc', <>
                <FileUploadCard docKey="businessDoc"
                  label={govRegOn ? `${GOV_REG_HEADING} (${govRegDisplayLabel(govRegType, govRegName)})` : 'GST Certificate'}
                  required={!isSoVariant && !ssGovRegOptional} inherited={gstCertInherited}
                  inheritedTestId="gst-cert-inherited-note"
                  hint={isSoVariant ? 'Optional · PDF or image · Max 5 MB' : 'PDF or image · Max 5 MB · Auto-compressed'} inputRef={businessDocRef} />
                {/* KYC-M2: the standalone "Inherited from group" note was removed — the
                    inherited state is now shown ONCE, on the FileUploadCard panel. */}
                </>)}
              </div>
              )}
              {/* Sub-Stockist KYC: PAN card — required without a GSTIN, optional with one (updates live as the GSTIN
                  is typed / cleared). Locked on a field-flagged re-KYC → the one on file is kept (server carry-forward). */}
              {isSS && (
                <div data-testid="ss-pan-card-slot" data-required={ssDocReq.panCard === 'required' ? 'true' : 'false'}>
                  {ssPanCardStale && ssDocReq.panCard === 'required' && (
                    <p role="alert" data-testid="ss-pan-card-stale" className="text-[11px] text-amber-700 mb-1">
                      The PAN changed — upload the PAN card for the new PAN (the one on file is not used).
                    </p>
                  )}
                  {ssPanCardLocked && !docs.panCard && ssPanCardOnFile ? (
                    <div>
                      <label className={labelCls}>PAN Card</label>
                      <div data-testid="kept-on-file-panCard" className="w-full border border-gray-200 bg-gray-50 rounded-xl p-4 flex items-center gap-3 text-left">
                        <Lock className="h-5 w-5 text-gray-500" aria-hidden="true" />
                        <p className="text-xs font-semibold text-gray-700">On file (kept)</p>
                      </div>
                    </div>
                  ) : (
                    <FileUploadCard docKey="panCard"
                      label={ssDocReq.panCard === 'required' ? 'PAN Card' : 'PAN Card (optional)'}
                      required={ssDocReq.panCard === 'required'}
                      hint={ssDocReq.panCard === 'required'
                        ? 'Required when there is no GSTIN · PDF or image · Max 5 MB'
                        : 'Optional · PDF or image · Max 5 MB'}
                      inputRef={panCardRef} />
                  )}
                </div>
              )}
              <div>
                {docSlotFrame('ownerPhoto',
                  <CameraCard docKey="ownerPhoto" label="Owner Photo" required
                    hint="Front-facing camera · Auto-compressed to JPEG" facing="user" />)}
              </div>
            </div>

            <StepGate missing={basicMissing} busy={basicBusy} />
            <div className="flex gap-3">
              <Button variant="outline" className="flex-1" onClick={() => setStep(soFlag ? 'choose' : 'outlet')}>← Back</Button>
              <Button variant="primary" className="flex-1" onClick={() => setStep('address')}
                disabled={basicBlocked}>
                Continue →
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ══ Step 3 — Address ════════════════════════════════════════════════════ */}
      {step === 'address' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><MapPin className="h-4 w-4" /> Shop Address</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">

            <div>
              <label className={labelCls}>Street Address *<FlagBadge field="address" /></label>
              <input className={`${inputCls} ${flagCls('address')}`} placeholder="Shop no., street name" value={form.address} onChange={set('address')}
                disabled={isFieldLocked('address')} readOnly={isFieldLocked('address')} aria-describedby={reKycNoteId('address')} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>City *<FlagBadge field="city" /></label>
                <input className={`${inputCls} ${flagCls('city')}`} placeholder="City" value={form.city} onChange={set('city')}
                  disabled={isFieldLocked('city')} readOnly={isFieldLocked('city')} aria-describedby={reKycNoteId('city')} />
              </div>
              <div>
                <label className={labelCls}>Pincode *<FlagBadge field="pincode" /></label>
                <input className={`${inputCls} ${flagCls('pincode')} ${
                  form.pincode.length > 0 && !isValidPincode(form.pincode)
                    ? 'border-red-300 bg-red-50/40 focus:border-red-400 focus:ring-red-200/40'
                    : ''
                }`} placeholder="400001" maxLength={6} value={form.pincode} onChange={set('pincode')} inputMode="numeric"
                  disabled={isFieldLocked('pincode')} readOnly={isFieldLocked('pincode')} aria-describedby={reKycNoteId('pincode')} />
                {form.pincode.length > 0 && !isValidPincode(form.pincode) && (
                  <p className="text-[11px] text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="h-3 w-3" /> Enter a valid 6-digit pincode</p>
                )}
              </div>
            </div>
            <div>
              <label className={labelCls}>State *<FlagBadge field="state" /></label>
              <SearchableSelect
                options={INDIAN_STATES}
                value={form.state}
                onChange={(v) => setForm((f) => ({ ...f, state: v }))}
                placeholder="Maharashtra"
                className={`${inputCls} ${flagCls('state')}`}
                disabled={isFieldLocked('state')}
                aria-describedby={reKycNoteId('state')}
                testIdPrefix="state-select"
                aria-label="State"
              />
            </div>

            {/* ── SO Declaration variant: owner's residence + "Same as outlet address" toggle.
                   Placed AFTER the outlet address above so the toggle copies a populated value
                   (it used to sit on the Details step, before the address existed → it emptied
                   + locked the field and blocked the step). ── */}
            {isSoVariant && (
              <div>
                <label className={labelCls}>Owner&apos;s Residence Address *</label>
                <input data-testid="owner-residence" className={`${inputCls} ${residenceSameAsOutlet ? 'bg-gray-50 text-gray-500' : ''}`}
                  placeholder="House no., street, city, state"
                  value={ownerResidence} onChange={(e) => setOwnerResidence(e.target.value)}
                  disabled={residenceSameAsOutlet} readOnly={residenceSameAsOutlet} />
                <label className="flex items-center gap-2 mt-2 text-xs text-gray-600 cursor-pointer">
                  <input type="checkbox" data-testid="residence-same-as-outlet" className="w-4 h-4 accent-[var(--brand-primary)]"
                    checked={residenceSameAsOutlet} onChange={(e) => setResidenceSameAsOutlet(e.target.checked)} />
                  Same as outlet address
                </label>
              </div>
            )}

            <div className="pt-1 space-y-4">
              <p className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 text-[var(--brand-primary)]" /> Store Address &amp; Store Documents
              </p>

              {/* Address Proof upload — OPTIONAL in the SO-Declaration variant. */}
              {docSlotFrame('shopAddressDoc',
                <FileUploadCard docKey="shopAddressDoc" label="Address Proof" required={addressProofRequiredEff}
                  hint="Accepted: GST certificate, trade license, food license, drug license, GST purchase bill, electricity bill, telephone bill, rent agreement, Aadhaar card (if sole proprietor) · PDF or image · Max 5 MB"
                  inputRef={shopAddressDocRef} />)}

              {/* ── Name mismatch checkbox ── */}
              <label className="flex items-start gap-3 cursor-pointer group">
                <div
                  className={`mt-0.5 w-5 h-5 rounded-md border-2 flex items-center justify-center shrink-0 transition-colors ${
                    nameMismatch
                      ? 'bg-amber-500 border-amber-500'
                      : 'border-gray-300 group-hover:border-amber-400'
                  }`}
                  onClick={() => {
                    const next = !nameMismatch;
                    setNameMismatch(next);
                    if (!next) removeDoc('selfDeclaration');
                  }}
                >
                  {nameMismatch && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                </div>
                <span className="text-sm text-gray-700 leading-snug">
                  Shop board name and address proof name do not match
                </span>
              </label>

              {/* ── Self Declaration — shown only when mismatch is flagged AND the
                     waiver is OFF for this tenant (the Address Proof above stays
                     required regardless) ── */}
              {selfDeclarationRequiredEff && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-3">
                  {/* Info banner */}
                  <div className="flex items-start gap-2">
                    <AlertCircle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-amber-700">Self Declaration Required</p>
                      <p className="text-[11px] text-amber-600 mt-0.5 leading-relaxed">
                        Download the template, fill in your details, sign it, and upload the completed document below.
                      </p>
                    </div>
                  </div>

                  {/* Template download link */}
                  <button
                    type="button"
                    onClick={downloadSelfDeclarationTemplate}
                    className="flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-primary)] hover:underline active:opacity-70 transition-opacity"
                  >
                    <FileDown className="h-3.5 w-3.5" />
                    Download Self Declaration Template
                  </button>

                  {/* Upload for signed declaration */}
                  <input
                    ref={selfDeclarationRef}
                    type="file"
                    accept="image/*,application/pdf"
                    className="hidden"
                    onChange={(e) => handleFileSelect('selfDeclaration', e)}
                  />
                  {docSlotFrame('selfDeclaration',
                    <FileUploadCard
                      docKey="selfDeclaration"
                      label="Self Declaration (signed)"
                      required
                      hint="Upload the completed &amp; signed declaration · PDF or image · Max 5 MB"
                      inputRef={selfDeclarationRef}
                    />)}
                </div>
              )}

              {/* Store Board Photo */}
              {docSlotFrame('storeBoardPhoto',
                <CameraCard docKey="storeBoardPhoto" label="Store Board Photo" required
                  hint="Rear camera · Capture the shop signboard clearly · Location is captured automatically"
                  facing="environment" />)}

              {/* Board photo geo status — shown after photo is taken */}
              {boardPhotoPresent && (
                <div className="space-y-2">
                  <div className={`flex items-center gap-2 px-3 py-2.5 rounded-xl border text-xs ${
                    boardPhotoGeo && !(locationGate.enabled && boardFixStale)
                      ? 'bg-emerald-50 border-emerald-200'
                      : boardPhotoGeoError
                      ? 'bg-red-50 border-red-200'
                      : boardPhotoGeo
                      ? 'bg-amber-50 border-amber-200'
                      : boardPhotoGeoError
                      ? 'bg-red-50 border-red-200'
                      : 'bg-blue-50 border-blue-200'
                  }`}>
                    {boardPhotoGeoLoading && <Loader2 className="h-4 w-4 text-blue-500 animate-spin shrink-0" />}
                    {boardPhotoGeo && !(locationGate.enabled && boardFixStale) && <Navigation className="h-4 w-4 text-emerald-600 shrink-0" />}
                    {boardPhotoGeoError   && <AlertCircle data-testid="board-photo-geo-error" className="h-4 w-4 text-red-500 shrink-0" />}
                    {!boardPhotoGeoLoading && !boardPhotoGeo && !boardPhotoGeoError && <Navigation className="h-4 w-4 text-blue-500 shrink-0" />}
                    <div className="flex-1 min-w-0">
                      {boardPhotoGeoLoading && <p className="text-blue-700 font-medium">{boardPhotoGeoPrecise ? 'Getting a precise location…' : 'Getting location…'}</p>}
                      {boardPhotoGeo && !(locationGate.enabled && boardFixStale) && <p className="text-emerald-700 font-medium">Location captured · {boardPhotoGeo.lat.toFixed(5)}, {boardPhotoGeo.lng.toFixed(5)}</p>}
                      {boardPhotoGeoError   && (
                        <div>
                          <p data-testid="board-photo-geo-error" className="text-red-700 font-medium">Location required</p>
                          <p className="text-red-600 mt-0.5">{boardPhotoGeoError}</p>
                        </div>
                      )}
                      {!boardPhotoGeoLoading && !boardPhotoGeo && !boardPhotoGeoError && (
                        <p className="text-blue-700 font-medium">Location needed — tap Retry location below.</p>
                      )}
                    </div>
                  </div>
                  {/* KYC-H2: recovery — hard block stays, but the rep can re-attempt the fix.
                      Disabled for the whole in-flight duration so it can't be double-fired. */}
                  {locationGate.enabled && boardFixStale && !boardPhotoGeoLoading && (
                    <p data-testid="board-photo-geo-stale" role="status" className="text-[11px] font-medium text-amber-700">
                      {boardPhotoGeo && fixTimeProblem(boardPhotoGeo.ts, geoClockMs) === 'old'
                        ? 'This location is older than 55 minutes — tap Retry location.'
                        : 'This location has a wrong time — tap Retry location.'}
                    </p>
                  )}
                  {(!boardPhotoGeo || (locationGate.enabled && boardFixStale)) && (
                    <button
                      type="button"
                      data-testid="board-photo-geo-retry"
                      onClick={captureBoardPhotoGeo}
                      disabled={boardPhotoGeoLoading}
                      className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-[var(--brand-primary)]/40 bg-white px-3 py-2 text-xs font-semibold text-[var(--brand-primary)] hover:bg-green-50/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {boardPhotoGeoLoading
                        ? (<><Loader2 className="h-3.5 w-3.5 animate-spin" /> {boardPhotoGeoPrecise ? 'Getting a precise location…' : 'Getting location…'}</>)
                        : (<><Navigation className="h-3.5 w-3.5" /> Retry location</>)}
                    </button>
                  )}
                </div>
              )}
            </div>

            <StepGate missing={addressMissing} busy={addressBusy} />
            <div className="flex gap-3">
              <Button variant="outline" className="flex-1" onClick={() => setStep('basic')}>← Back</Button>
              <Button variant="primary" className="flex-1" onClick={() => setStep('bank')}
                disabled={addressBlocked}>
                Continue →
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ══ Camera capture modal ══════════════════════════════════════════════ */}
      {cameraDocKey && (
        <div className="fixed inset-0 z-50 bg-black flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 bg-black/60 shrink-0">
            <button onClick={closeCamera} aria-label="Close camera" className="p-2 rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors"><X className="h-5 w-5" /></button>
            <p className="text-sm font-semibold text-white">{cameraDocKey === 'ownerPhoto' ? 'Owner Photo' : 'Store Board Photo'}</p>
            <button onClick={flipCamera} aria-label="Flip camera" className="p-2 rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors"><RefreshCw className="h-5 w-5" /></button>
          </div>
          <div className="flex-1 relative overflow-hidden bg-black flex items-center justify-center">
            {cameraErr ? (
              // Scrolls inside the full-screen overlay so the whole guide fits a 375px phone.
              <div className="absolute inset-0 overflow-y-auto px-4 py-4" data-testid="kyc-camera-error-wrap">
                <div className="mx-auto max-w-md space-y-3">
                  <CameraErrorPanel kind={cameraErr} onRetry={retryCamera} testIdPrefix="kyc-camera" actionLabel="Tap to open camera" />
                  <button onClick={closeCamera} className="w-full px-4 py-2.5 bg-white/10 text-white text-sm rounded-xl hover:bg-white/20 transition-colors">Close</button>
                </div>
              </div>
            ) : (
              <video ref={videoRef} autoPlay playsInline muted aria-label="Camera preview" className="w-full h-full object-cover"
                style={cameraFacing === 'user' ? { transform: 'scaleX(-1)' } : undefined} />
            )}
            {!cameraErr && (
              <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                <div className="w-3/4 aspect-[4/3] relative">
                  {(['tl','tr','bl','br'] as const).map((c) => (
                    <div key={c} className={`absolute w-8 h-8 border-white border-[3px] rounded-sm ${
                      c === 'tl' ? 'top-0 left-0 border-r-0 border-b-0' :
                      c === 'tr' ? 'top-0 right-0 border-l-0 border-b-0' :
                      c === 'bl' ? 'bottom-0 left-0 border-r-0 border-t-0' :
                                   'bottom-0 right-0 border-l-0 border-t-0'
                    }`} />
                  ))}
                </div>
              </div>
            )}
          </div>
          {!cameraErr && (
            <div className="shrink-0 flex items-center justify-center px-4 py-6 bg-black/60">
              <button onClick={capturePhoto} disabled={capturing} aria-label="Capture photo"
                className="w-16 h-16 rounded-full bg-white flex items-center justify-center shadow-lg active:scale-95 transition-transform disabled:opacity-50">
                <div className="w-12 h-12 rounded-full border-2 border-gray-300 bg-white flex items-center justify-center">
                  {capturing ? <Loader2 className="h-5 w-5 text-gray-500 animate-spin" /> : <Camera className="h-6 w-6 text-gray-700" />}
                </div>
              </button>
            </div>
          )}
        </div>
      )}

      {/* ══ Step 4 — Bank + Checkboxes + Signature ════════════════════════════ */}
      {step === 'bank' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><CreditCard className="h-4 w-4" /> Bank Details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">

            {/* KYC-M5: the rep hit Back from the OTP screen after submitting. Fields are locked
                because a re-submit would be silently discarded — tell them why + the recourse. */}
            {isSubmitted && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-gray-50 border border-gray-200 text-xs text-gray-600">
                <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>Submitted — details are locked. To change anything, ask an admin to request re-KYC.</span>
              </div>
            )}

            {/* Re-KYC bank flag notice */}
            {bankFlagNotice && (
              <div data-testid="rekyc-bank-notice" className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-700">
                <RefreshCw className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{bankFlagNotice}</span>
              </div>
            )}

            {/* Re-KYC rail lock: the re-KYC's field flags leave only ONE reachable rail (or none),
                so the payout method can't be switched (lib/payout-rail decidePayoutRail). */}
            {reKycRailLock && (
              <div
                data-testid="rekyc-rail-lock-note"
                className="flex items-start gap-2 p-3 rounded-xl bg-gray-50 border border-gray-200 text-xs text-gray-600"
              >
                <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>Payment method can&apos;t be changed in this re-KYC</span>
              </div>
            )}

            {/* Bank / UPI toggle section */}
            <BankOrUpiSection
              paymentMode={paymentMode}
              onPaymentModeChange={setPaymentMode}
              lockedMode={lockedPaymentMode ?? undefined}
              bankName={form.bankName}
              accountHolderName={form.accountHolderName}
              accountNumber={form.accountNumber}
              ifscCode={form.ifscCode}
              // KYC-M2: uppercase-normalize IFSC as it's typed (mirrors the GST field) so
              // the inline error, the gate, and the submitted value all agree on case.
              onFieldChange={(field) => (e) =>
                setForm((f) => ({
                  ...f,
                  [field]: field === 'ifscCode' ? e.target.value.toUpperCase() : e.target.value,
                }))
              }
              // Same editable() the Bank-step gate + rail reachability use (lib/payout-rail), so an
              // input is never required while locked; post-submit everything locks (KYC-M5).
              disabledFields={{
                bankName:          isSubmitted || !isPayoutEditable('bankName'),
                accountHolderName: isSubmitted || !isPayoutEditable('accountHolderName'),
                accountNumber:     isSubmitted || !isPayoutEditable('accountNumber'),
                ifscCode:          isSubmitted || !isPayoutEditable('ifscCode'),
                upiId:             isSubmitted || !isPayoutEditable('upiId'),
              }}
              upiId={form.upiId}
              // U5: re-KYC notes — the admin-FLAGGED payout field(s) are amber "Re-enter required"; the rest of an
              // opened payment group reads "Open in this re-KYC". Absent outside a field-flagged re-KYC.
              fieldNotes={payoutFieldNotes}
              // Stable identities (useCallback / state setter) — they feed the section's
              // camera/QR-poll effect deps, so an inline arrow would restart the camera per render.
              onUpiChange={handleUpiChange}
              onUpiCaptureMethodChange={setUpiCaptureMethod}
              onPaymentGeoTrigger={capturePaymentGeo}
              // Seeds the manual-entry fire-once geo guard from whether a payment geo ALREADY
              // exists (e.g. carried over on a re-KYC), not from whether a UPI is pre-filled —
              // a parent-prefilled child with no payment geo must still fire on first keystroke.
              paymentGeoCaptured={!!paymentGeo}
            >
              {/* Cheque upload — shown inside bank mode */}
              <div>
                {docSlotFrame('cheque', <>
                <FileUploadCard docKey="cheque" label="Cancelled Cheque" required inherited={chequeInherited}
                  inheritedTestId="cheque-inherited-note"
                  hint="Upload a cancelled cheque leaf · PDF or image · Max 5 MB · Auto-compressed"
                  inputRef={chequeRef} />
                {/* KYC-M2: standalone inherited note removed — stated once on the panel. */}
                </>)}
              </div>
              <p className="text-xs text-gray-400 -mt-1">Used to verify bank account details before payout.</p>
            </BankOrUpiSection>

            {/* KYC-M2: IFSC format hint. The IFSC input lives inside BankOrUpiSection, so the
                inline error renders here (same style as the GST field); the Continue gate
                also blocks on a malformed IFSC via bankMissing above. */}
            {paymentMode === 'bank' && isPayoutEditable('ifscCode') && form.ifscCode.length > 0 && !isValidIfsc(form.ifscCode) && (
              <p className="text-[11px] text-red-600 -mt-2 flex items-center gap-1"><AlertCircle className="h-3 w-3 shrink-0" /> Enter a valid IFSC code (e.g. HDFC0001234)</p>
            )}

            {/* Payment geo status — shown after cheque upload or QR scan */}
            {(docs.cheque || form.upiId) && (
              <div className="space-y-2">
                <div className={`flex items-center gap-2 px-3 py-2.5 rounded-xl border text-xs ${
                  paymentGeo
                    ? 'bg-emerald-50 border-emerald-200'
                    : paymentGeoError
                    ? 'bg-red-50 border-red-200'
                    : 'bg-blue-50 border-blue-200'
                }`}>
                  {paymentGeoLoading && <Loader2 className="h-4 w-4 text-blue-500 animate-spin shrink-0" />}
                  {paymentGeo        && <Navigation className="h-4 w-4 text-emerald-600 shrink-0" />}
                  {paymentGeoError   && <AlertCircle className="h-4 w-4 text-red-500 shrink-0" />}
                  {!paymentGeoLoading && !paymentGeo && !paymentGeoError && <Navigation className="h-4 w-4 text-blue-500 shrink-0" />}
                  <div data-testid="payment-geo-tag" className="flex-1 min-w-0">
                    {paymentGeoLoading && <p className="text-blue-700 font-medium">Getting location…</p>}
                    {paymentGeo        && <p className="text-emerald-700 font-medium">Location captured · {paymentGeo.lat.toFixed(5)}, {paymentGeo.lng.toFixed(5)}</p>}
                    {paymentGeoError   && (
                      <div>
                        <p data-testid="payment-geo-error" className="text-red-700 font-medium">Location required</p>
                        <p className="text-red-600 mt-0.5">{paymentGeoError}</p>
                      </div>
                    )}
                    {!paymentGeoLoading && !paymentGeo && !paymentGeoError && (
                      <p className="text-blue-700 font-medium">Location needed — tap Retry location below.</p>
                    )}
                  </div>
                </div>
                {/* KYC-H2: recovery — hard block stays, but the rep can re-attempt the fix.
                    Disabled for the whole in-flight duration so it can't be double-fired. */}
                {!paymentGeo && (
                  <button
                    type="button"
                    data-testid="payment-geo-retry"
                    onClick={capturePaymentGeo}
                    disabled={paymentGeoLoading}
                    className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-[var(--brand-primary)]/40 bg-white px-3 py-2 text-xs font-semibold text-[var(--brand-primary)] hover:bg-green-50/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    {paymentGeoLoading
                      ? (<><Loader2 className="h-3.5 w-3.5 animate-spin" /> Getting location…</>)
                      : (<><Navigation className="h-3.5 w-3.5" /> Retry location</>)}
                  </button>
                )}
              </div>
            )}

            {/* ── B: Consent checkboxes ── */}
            <div className="border-t border-gray-100 pt-4 space-y-3">
              <p className="text-xs font-semibold text-gray-700">Programme Consent</p>

              {/* VPA safeguard: show the payout UPI ID in full, readably, right where the owner
                  consents — a typed ID gets an explicit double-check prompt. */}
              {paymentMode === 'upi' && form.upiId.trim() && (
                <div
                  data-testid="consent-upi-summary"
                  className={`rounded-xl border px-3 py-2.5 text-sm ${
                    upiCaptureMethod === 'MANUAL' ? 'bg-amber-50 border-amber-200' : 'bg-gray-50 border-gray-200'
                  }`}
                >
                  <p className="text-gray-700">
                    Payouts will be sent to UPI ID:{' '}
                    <span className="font-mono font-semibold text-gray-900 break-all">{form.upiId.trim()}</span>
                  </p>
                  {upiCaptureMethod === 'MANUAL' && (
                    <p data-testid="consent-upi-manual-note" className="text-xs text-amber-700 mt-0.5">
                      (typed manually — please double-check)
                    </p>
                  )}
                </div>
              )}

              {/* KYC-H4: real, accessible checkbox controls. The WHOLE row is the tap target
                  and toggles via click / Space / Enter; screen readers announce role + state.
                  A nested "Terms and Conditions" button stops propagation so it doesn't toggle.
                  Programme T&C (2026-12-14): a tenant WITHOUT an uploaded document renders exactly as before. WITH one,
                  the label text is unchanged (no nested control) and a separate "Read the Terms & Conditions (PDF)"
                  button sits right below the row (a11y: no interactive element inside role="checkbox"). */}
              <div
                role="checkbox"
                aria-checked={agreedToTerms}
                aria-labelledby="consent-terms-label"
                tabIndex={0}
                onClick={() => setAgreedToTerms((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setAgreedToTerms((v) => !v); }
                }}
                className="flex items-start gap-3 cursor-pointer group rounded-lg -mx-1 px-1 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]/40"
              >
                <div className={`mt-0.5 w-5 h-5 rounded-md border-2 flex items-center justify-center shrink-0 transition-colors ${
                  agreedToTerms ? 'bg-[var(--brand-primary)] border-[var(--brand-primary)]' : 'border-gray-300 group-hover:border-[var(--brand-primary)]/60'
                }`}>
                  {agreedToTerms && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                </div>
                <span id="consent-terms-label" className="text-sm text-gray-700 leading-snug">
                  I agree to the{' '}
                  {programTerms ? (
                    <span className="text-[var(--brand-primary)] font-semibold">Terms and Conditions of the Programme</span>
                  ) : (
                    <button type="button" className="text-[var(--brand-primary)] font-semibold hover:underline" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      Terms and Conditions of the Programme
                    </button>
                  )}
                </span>
              </div>
              {termsNotice && (
                <p role="status" data-testid="consent-terms-notice" className="text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  {termsNotice}
                </p>
              )}
              {programTerms && renderTermsRead()}

              <div
                role="checkbox"
                aria-checked={agreedToComms}
                aria-labelledby="consent-comms-label"
                tabIndex={0}
                onClick={() => setAgreedToComms((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setAgreedToComms((v) => !v); }
                }}
                className="flex items-start gap-3 cursor-pointer group rounded-lg -mx-1 px-1 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]/40"
              >
                <div className={`mt-0.5 w-5 h-5 rounded-md border-2 flex items-center justify-center shrink-0 transition-colors ${
                  agreedToComms ? 'bg-[var(--brand-primary)] border-[var(--brand-primary)]' : 'border-gray-300 group-hover:border-[var(--brand-primary)]/60'
                }`}>
                  {agreedToComms && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                </div>
                <span id="consent-comms-label" className="text-sm text-gray-700 leading-snug">
                  I agree to receive programme communications over{' '}
                  <span className="font-semibold">SMS and WhatsApp</span>
                </span>
              </div>
            </div>

            {/* ── C: Digital Signature ── */}
            <div className="border-t border-gray-100 pt-4 space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
                  <PenLine className="h-3.5 w-3.5 text-[var(--brand-primary)]" /> Add Digital Signature
                </p>
                {hasSigned && (
                  <button type="button" onClick={clearSignature}
                    className="text-[11px] font-semibold text-red-500 hover:text-red-700 flex items-center gap-1 transition-colors">
                    <X className="h-3 w-3" /> Clear
                  </button>
                )}
              </div>
              <p className="text-[11px] text-gray-400">Owner signs below to confirm KYC consent</p>
              {/* SIG-2 (audit): this note sits ABOVE the pad, so once shown it keeps its slot (fixed min-height) and
                  only its wording changes — unmounting it moved the pad under the rep's finger. */}
              {sigNoteSlot && (
                <p data-testid="signature-carry-note" className="text-[11px] text-amber-600 flex items-start gap-1 min-h-[2rem]">
                  <RefreshCw className="h-3 w-3 shrink-0 mt-0.5" />
                  {signatureCarriedOver
                    ? 'Signature carried over from the previous submission — Clear to re-sign.'
                    : hasSigned
                      ? 'New signature drawn — it replaces the previous one.'
                      : 'Previous signature cleared — the owner signs below.'}
                </p>
              )}

              <div className={`relative rounded-xl border-2 overflow-hidden transition-colors ${
                hasSigned ? 'border-[var(--brand-primary)]/40' : 'border-dashed border-gray-300'
              }`}>
                {!hasSigned && (
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <p className="text-sm text-gray-300 font-medium select-none">Sign here</p>
                  </div>
                )}
                <canvas
                  ref={signatureCanvasCallbackRef}
                  width={600}
                  height={120}
                  role="img"
                  aria-label="Signature pad — draw your signature here"
                  className="w-full touch-none bg-white cursor-crosshair"
                  style={{ height: '120px' }}
                />
              </div>
              {!hasSigned && (
                <p className="text-[11px] text-amber-600 flex items-center gap-1">
                  <AlertCircle className="h-3 w-3 shrink-0" /> Signature required to proceed.
                </p>
              )}
            </div>

            {/* Submit/OTP-send error (e.g. duplicate or employee phone) */}
            {submitError && (
              <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold text-red-700">Could not submit</p>
                  <p className="text-xs text-red-600 mt-0.5">{submitError}</p>
                </div>
                <button onClick={() => setSubmitError('')} className="shrink-0 text-red-400 hover:text-red-600"><X className="h-3.5 w-3.5" /></button>
              </div>
            )}

            {/* Submit — this does NOT finalise the KYC. It saves the details and sends
                a consent OTP to the outlet owner; the KYC is only submitted for review
                AFTER that OTP is verified. Label reflects that so reps/owners don't think
                it's already enrolled at this step. */}
            <StepGate missing={bankMissing} busy={bankBusy} />
            <div className="flex gap-3 pt-1">
              <Button variant="outline" className="flex-1" onClick={() => setStep('address')}>← Back</Button>
              {isSoVariant ? (
                /* SO-Declaration variant: Bank → Declaration step (SO signs there, then OTP). */
                <Button variant="primary" className="flex-1" onClick={() => setStep(isSubmitted ? 'otp' : 'declare')}
                  disabled={!isSubmitted && bankBlocked}>
                  {isSubmitted ? 'Continue to verification →' : 'Continue →'}
                </Button>
              ) : (
                <Button variant="primary" className="flex-1" loading={submitting} onClick={handleSubmit}
                  disabled={!isSubmitted && bankBlocked}>
                  {/* KYC-M5: once submitted the handler only navigates to the OTP step (it never
                      re-POSTs), so the label reads as navigation, not a re-submit. */}
                  {locationGate.submitChecking ? 'Checking location…' : isSubmitted ? 'Continue to verification →' : 'Send OTP to Outlet Owner'}
                </Button>
              )}
            </div>
            <p className="text-[11px] text-gray-400 text-center pt-1">
              {isSoVariant
                ? 'Next, review & sign the SO declaration, then the outlet owner verifies the OTP.'
                : 'The KYC is submitted for review only after the outlet owner verifies the OTP.'}
            </p>
          </CardContent>
        </Card>
      )}

      {/* ══ Step 5 (SO-Declaration variant only) — Declaration + SO signature ══════ */}
      {step === 'declare' && isSoVariant && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><PenLine className="h-4 w-4" /> SO Declaration &amp; Signature</CardTitle>
            <p className="text-xs text-gray-400 mt-1">
              Review the declaration — it&apos;s exactly what gets saved as the PDF — then sign. (PAN &amp; GSTIN, if available, were entered on the Details step.)
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Declaration WYSIWYG — the saved artifact */}
            <SoDeclarationView
              data={{
                soName:          getStoredUser()?.name ?? '',
                ownerName:       form.partnerName,
                ownerFatherName: soFatherName,
                ownerResidence:  ownerResidence,
                outletName:      selectedOutlet?.name ?? '',
                outletCode:      selectedOutlet?.outletCode ?? '',
                outletAddress:   composedOutletAddress,
                distributorName: selectedOutlet?.distributorName ?? null,
                distributorCode: selectedOutlet?.distributorCode ?? null,
                verificationDate: new Date().toISOString(),
                programName:     selectedOutlet?.programName ?? null,
                asmName:         null,
              }}
              signed={{ so: false, asm: false }}
            />

            {/* Confirmation */}
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" data-testid="so-decl-confirm" className="mt-0.5 w-5 h-5 accent-[var(--brand-primary)] shrink-0"
                checked={soConfirmed} onChange={(e) => setSoConfirmed(e.target.checked)} />
              <span className="text-sm text-gray-700 leading-snug">
                I confirm I have personally verified this outlet and the above details are true and correct.
              </span>
            </label>

            {/* SO signature pad */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
                  <PenLine className="h-3.5 w-3.5 text-[var(--brand-primary)]" /> Sales Officer signature
                </p>
                {soHasSigned && <SignatureClearButton onClear={() => soSigRef.current?.clear()} />}
              </div>
              <SignaturePad ref={soSigRef} onInkedChange={setSoHasSigned} onStrokeStart={lockPageHeight} ariaLabel="Sales Officer signature pad" placeholder="SO signs here" />
              {!soHasSigned && (
                <p className="text-[11px] text-amber-600 flex items-center gap-1">
                  <AlertCircle className="h-3 w-3 shrink-0" /> Signature required to proceed.
                </p>
              )}
            </div>

            {/* Submit error */}
            {submitError && (
              <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
                <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold text-red-700">Could not submit</p>
                  <p className="text-xs text-red-600 mt-0.5">{submitError}</p>
                </div>
                <button onClick={() => setSubmitError('')} className="shrink-0 text-red-400 hover:text-red-600"><X className="h-3.5 w-3.5" /></button>
              </div>
            )}

            <div className="flex gap-3 pt-1">
              <Button variant="outline" className="flex-1" onClick={() => setStep('bank')}>← Back</Button>
              <Button variant="primary" className="flex-1" loading={submitting} onClick={handleSubmit}
                disabled={!soConfirmed || !soHasSigned || declPanInvalid || declGstInvalid}>
                {locationGate.submitChecking ? 'Checking location…' : 'Continue to verification →'}
              </Button>
            </div>
            <p className="text-[11px] text-gray-400 text-center pt-1">
              The KYC is submitted for review only after the outlet owner verifies the OTP.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
