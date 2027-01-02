import type { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { runHeldForPartner } from '../wallet/held-opening-balances/held-balance-apply';
import { negativeBalanceSignals } from '../wallet/negative-balance.helper';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  NOT_INTERESTED_BLOCKING_KYC_STATUSES,
  NOT_INTERESTED_IN_FLIGHT_KYC_STATUSES,
  NOT_INTERESTED_REFUSAL,
} from './kyc-not-interested.constants';
import { loadSalesHierarchy, type SalesHierarchyNode } from '../sales/sales-hierarchy.loader';
import { Prisma, KycFieldKey, KycDocumentType, KycFieldSource, KycStatus, EntityType, GstRegistrationType, PaymentDetailsStatus } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as XLSX from 'xlsx';
import { PrismaService } from '../prisma/prisma.service';
import { formatDateIST, istDateKey } from '../common/ist-date';
import { NotificationsService } from '../notifications/notifications.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { Msg91Service } from '../notifications/msg91.service';
import { captureOtpDeliveryHandle } from '../notifications/otp-delivery';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { TenantService } from '../tenant/tenant.service';
import { resolveTenantFeatures } from '../common/tenant-features.helper';
import {
  fixTimeProblem,
  isLocationRequiredFor,
  isPhoneClockWrong,
  isRealFix,
  LOCATION_REQUIRED_KYC_MESSAGE,
  PHONE_CLOCK_WRONG_MESSAGE,
  recordFenceBlock,
  STALE_BOARD_FIX_MESSAGE,
  WRONG_TIME_BOARD_FIX_MESSAGE,
} from '../common/location-gate.helper';
import { EventKey } from '../notification-templates/notification-templates.config';
import { isFixedOtpAllowed } from '../common/fixed-otp';
import { generateNumericOtp } from '../common/otp';
import { claimOtpAttempt, markOtpUsed, whyOtpClaimRefused } from '../common/otp-attempt';
import { sniffFileType } from '../common/file-signature';
import { ensureOutletAccount } from '../common/reward-account.helper';
import { isActivePhoneConflict } from '../common/phone-conflict';
import { isReKycPending, isKycInFlight, KYC_IN_FLIGHT_STATUSES } from '../common/kyc-rekyc.helper';
import { kycDuplicatePendingMessage, loadPendingKycs, presentPendingKyc, type PendingKycInfo } from './kyc-pending.helper';
import { isPartnerLoginRole } from '../partner/partner-display.helper';
import {
  fastTrackFromHistory,
  gifsyRejectionAfterManagers,
  hasFastTrackFeature,
  loadKycFastTrackMap,
  KYC_FAST_TRACK_FEATURE,
  KYC_FAST_TRACK_MARKER,
  KYC_FAST_TRACK_NOTE,
} from './kyc-fast-track.helper';
// Outlet-master geo-fence (Bajaj-only). REUSE the pure visibility haversine + validity helpers
// and the shared radius constant — never re-implement the distance math (per the design).
import {
  haversineMeters,
  isValidGeo,
  isUsableReference,
  OUTLET_MASTER_GEOFENCE_RADIUS_M,
} from '../visibility/geo-fence.helper';
import { isSalesRedeemEnabledForPartner } from '../common/sales-redeem-eligibility';
import { businessHoursBetween } from '../common/business-hours';
import { loadHolidaySet } from '../common/holiday-calendar';
import { loadOutletTypeDisplayNames, labelFor } from '../common/outlet-type-display';
import {
  kycStageOf,
  latestGifsyEntryMs,
  KYC_FIELD_SLA_KEY,
  KYC_GIFSY_SLA_KEY,
  KYC_FIELD_SLA_DEFAULT,
  KYC_GIFSY_SLA_DEFAULT,
  KYC_SLA_MIN_HOURS,
  KYC_SLA_MAX_HOURS,
  KYC_FIELD_STATUSES,
  KYC_GIFSY_STATUS,
} from '../common/kyc-sla-stage';
import { buildStatementResponse, EMPTY_STATEMENT, StatementApiResponse } from '../common/points-statement.helper';
import { buildPayoutStatement } from '../common/payout-statement.helper';
import { resolveOutletWalletActivity } from '../common/outlet-wallet-activity.helper';
import {
  isPaymentModeAllowed,
  allowedPaymentModes,
  pinnedPaymentMode,
  type PaymentMode,
} from '../common/payment-type.helper';
import {
  hasReKycFlags,
  allowedDocTypes,
  applyReKycTextLock,
  isNotOnFileRuleInScope,
  isReKycFlagSet,
  isPayoutGroupOpen,
  notOnFileDocTypes,
  withPayoutNotOnFile,
  REKYC_OPENED_META_KEY,
  REKYC_OPENED_NOT_ON_FILE,
  type ReKycFlags,
} from '../common/rekyc-fields';
// Partner-child owner GROUP uniqueness (docs/plans/PARTNER-MULTI-OUTLET.md). The shared
// contract: PAN identical-within-group + GST/bank/UPI unique-except-within-group per policy.
// `acquireIdentityLocks` serializes concurrent same-value writers (advisory xact-lock);
// `normalizeIdentityValue` is the canonical form for BOTH the check and the persisted value.
import {
  checkGroupUniqueness,
  acquireIdentityLocks,
  isLockConflictError,
  normalizeIdentityValue,
  resolveGroupPan,
  resolveGroupIdentity,
  resolveGroupCarryForwardDocs,
  resolveGroupClassification,
  acquireGroupClassificationLock,
  type CarryForwardDoc,
} from '../common/partner-group.helper';
import {
  PayoutRail,
  type PayoutField,
  PAYOUT_RAIL_FIELDS,
  PAYOUT_ROUTING_FIELDS,
  asUpiCaptureMethod,
  carriedPayoutRouting,
  carriesBothPayoutRails,
  effectiveProposedPayout,
  payoutCarriedChanged,
  PAYOUT_CARRIED_KEY,
  PAYOUT_ON_FILE_SNAPSHOT_KEY,
  payoutOnFileSnapshot,
  payoutOnFileChangedSinceSubmit,
  stripPayoutCarried,
  incompletePayoutRailMessage,
  isPayoutMissingOnFile,
  livePayoutRail,
  isCompletePayoutRail,
  payoutFieldEditability,
  payoutRailFor,
  isPayoutRailFullyStaged,
  resolveProposedPayoutRail,
  resolveReKycPayout,
  resolveUpiCaptureMethod,
} from '../common/payout-rail.helper';
// Government Registration Document (per-tenant flag `kycGovRegistrationDoc`; KYC-GOV-REGISTRATION-DESIGN.md §5–§8).
import {
  GOV_REG_DOC_TYPES,
  GOV_REG_LABELS,
  GOV_REG_META_NAME,
  GOV_REG_META_NUMBER,
  GOV_REG_NUMBER_REQUIRED,
  PAN_REGEX,
  govRegistrationFromDocs,
  govRegNameError,
  govRegNumberError,
  isGovRegistrationEnabled,
  isGovRegType,
  isNonGstGovRegType,
  maskGovRegNumber,
  normalizeGovRegNumber,
  type GovRegistrationDocType,
  type GovRegistrationSummary,
} from '../common/gov-registration';
import {
  APPROVED_GSTIN_META_KEY,
  resolveGroupGstin,
  validGstinOrNull,
  type GroupGstin,
} from '../common/group-gstin';
import {
  GROUP_CHILD_HEADINGS,
  GST_TYPE_LABELS,
  attentionCount,
  childItemText,
  classifyGroupChildren,
  loadGroupChildren,
  type GroupChildClassification,
  type GroupChildRef,
} from '../common/group-children';
import { resolveInvoiceGstIdentity } from '../invoices/invoice-gst-identity';
import { govRegistrationInScope, loadGovRegistrationDocs, loadGovRegistrationFlags } from './gov-registration-scope';
import {
  assertGovRegistrationUnique,
  govRegAcceptedSubmissionWhere,
  govRegistrationHolderMessage,
  type GovRegUniquenessArgs,
} from './gov-registration-uniqueness';
import { StorageService } from '../storage/storage.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide, isGifsyOperator } from '../common/tenant-scope';
import { problemRowsEcho, type ProblemRowsEcho } from '../common/upload-echo';
import { KYC_FIELD_KEYS, BridgeResult, requiredFieldKeys } from './kyc-verification.helper';
import { evaluateSubmission } from './kyc-verification.helper';
import { mintDocViewToken } from './doc-view-token';
import {
  KycReviewDumpEntry,
  KycReviewDumpFieldState,
  RejectedKycRow,
} from './kyc-review-dump';
import {
  parseKycApprovalSheet,
  KycVerifyUpdate,
  KycVerifyParseResult,
} from './kyc-bulk-verify';
import {
  ConsentKycDto,
  CreateKycDto,
  KycDocumentDto,
  FirstApproveKycDto,
  GstDetailsDto,
  ListKycQueryDto,
  NotInterestedKycDto,
  ParentGstRegistrationTypeDto,
  RejectKycDto,
  ReKycDto,
  UpdateKycDto,
  UploadKycDocumentDto,
  VerifyKycFieldDto,
} from './dto/kyc.dto';
import {
  nextStatusAfterFirstApprove,
  statusForApproverCode,
} from './kyc-approval.helper';
import { assertDisplayedTermsCurrent, currentProgramTerms, programTermsConsentText } from '../program-terms/program-terms.service';
import {
  descendantSalesUserIds,
  HIERARCHY_MAX_HOPS,
  managerChainOf,
  isSelfOrDescendant,
} from '../sales/sales-hierarchy-access.helper';
import { isVacantLogin } from '../admin-core/hierarchy-persistence';
import {
  FIELD_APPROVAL_STATUSES as FIELD_APPROVAL_STATUS_LIST,
  isFieldApprovalStatus,
  NO_ACTIVE_APPROVER_MESSAGE,
  resolveLiveApprovals,
  type LiveApproval,
  type LiveApprovalSubmission,
} from './kyc-live-approver';
import {
  hasRealDocumentFile,
  isSubstockistPolicy,
  isSubstockistSubmitterLevel,
  SS_NO_SO_DECLARATION_MESSAGE,
  SS_SUBMITTER_MESSAGE,
  ssFilelessDocMessage,
  ssGroupGstinSourceMessage,
  SS_GST_CLEAR_UNREGISTERED_MESSAGE,
  SUBSTOCKIST_POLICY,
  substockistPanIssueOnFile,
  substockistSubmissionError,
} from './substockist-kyc.helper';
import {
  ASM_DECL_FILE_NAME,
  type AsmDeclarationFields,
  approverDesignationFor,
  asmDeclarationApplies,
  asmDeclarationHash,
  asmDeclarationMissing,
  asmDeclarationMissingMessage,
  asmDeclarationPlainText,
  asmDeclarationUnprintable,
  asmDeclarationUnprintableMessage,
  buildAsmDeclarationDocument,
  cleanDeclValue,
  composeDeclAddress,
  isWinAnsiPrintable,
  ddmmyyyyHhmmIst,
  ddmmyyyyIst,
  maskPhone,
  type MissingDeclField,
  normalizeTypedPlace,
} from './asm-declaration';
import { buildAsmDeclarationPdf, signatureImageKind } from './asm-declaration-pdf';
import { BAJAJ_SLUG, isBajajTenant } from '../common/hierarchy-labels';
import { isUsableFix, resolvePlaceCity } from './approver-place';

// ── Bajaj Sub-D ASM declaration — messages (platform/docs/plans/SUBSTOCKIST-KYC.md §5) ─────────────────────────────
export const ASM_DECL_DOC_REFUSED_MESSAGE = 'The ASM declaration can only be attached at approval.';
export const ASM_DECL_NOT_NEEDED_MESSAGE = 'No declaration is needed at this approval step.';
export const ASM_DECL_MISSING_PARTS_MESSAGE = 'Sign the declaration and verify the OTP sent to your mobile to approve.';
export const ASM_DECL_SIGNATURE_IMAGE_MESSAGE = 'The signature must be a PNG or JPEG image.';
/**
 * The Sub-D address fields printed on the ASM declaration (create-time printability check): [dto field, rep-facing
 * label, re-KYC flag key].
 */
const SS_ADDRESS_PRINT_FIELDS: ReadonlyArray<readonly [string, string, string]> = [
  ['address', 'Address', 'streetAddress'],
  ['city', 'City', 'city'],
  ['state', 'State', 'state'],
  ['pincode', 'Pincode', 'pincode'],
];
export const ssUnprintableAddressMessage = (labels: string[]): string =>
  `${labels.join(', ')} ${labels.length > 1 ? 'have' : 'has'} characters that can't be printed on the ASM declaration — type ${labels.length > 1 ? 'them' : 'it'} in English letters.`;
export const ASM_DECL_OTP_TEXT_CHANGED_MESSAGE =
  'The declaration changed after your OTP was sent — request a new OTP for the declaration shown now.';
export const ASM_DECL_SIGNED_NO_DRAFT_MESSAGE =
  'This Sub-D KYC has a signed ASM declaration, so it cannot be sent back to draft. Reject it instead — the rep then submits a new KYC, which gets its own declaration.';
export const ASM_DECL_ALREADY_SIGNED_MESSAGE =
  'This KYC already has a signed ASM declaration — reload the page.';
export const ASM_DECL_SIGNATURE_UNREADABLE_MESSAGE =
  'Your signature image could not be read — clear the pad, sign again and approve.';
export const ASM_DECL_PDF_STORE_FAILED_MESSAGE =
  'The signed declaration could not be saved, so the KYC was NOT approved. Tap Approve & Sign again (the same OTP works until it expires).';
export const ASM_DECL_SIGNATURE_READ_FAILED_MESSAGE =
  'Your signature could not be read back from storage — clear the pad, sign again and approve.';
export const ASM_DECL_INVALID_REF_MESSAGE = 'Invalid declaration document reference';
export const ASM_DECL_CHANGED_MESSAGE = 'The declaration text changed — reload it, then sign and verify again.';
export const ASM_DECL_NOT_FIELD_STAGE_MESSAGE = 'This KYC is not waiting for a manager approval.';
export const ASM_DECL_NO_PHONE_MESSAGE = 'Your profile has no mobile number — ask your client admin to add it in Employee Hierarchy.';
export const ASM_DECL_PLACE_REQUIRED_MESSAGE =
  'Your location could not be used to find your city — type the Place (your current city) to sign.';

/** The stored ASM-declaration snapshot as an object (null when absent / malformed). */
function asDeclSnapshot(v: unknown): Record<string, unknown> & { signedAt?: string } | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown> & { signedAt?: string }) : null;
}

// ─── KycFieldKey → ReKYCFlags map (reconcile §6 SHOULD-FIX #3) ──────────────
// Proposed map from the spec; drives which boolean flags are set on the
// primary outlet's reKycFlags when a field is REJECTED on bulk commit.
const KYC_FIELD_TO_REKYCFLAGS: Record<KycFieldKey, string[]> = {
  PAYMENT: ['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'upiId', 'cancelledCheque'],
  GST_VALIDATION: ['gstNumber', 'panNumber'],
  GST_DOCUMENT: ['gstCertificate'],
  ADDRESS: ['streetAddress', 'city', 'state', 'pincode'],
  ADDRESS_DOCUMENT: ['addressProof', 'selfDeclaration'],
  BOARD_PHOTO: ['storeBoardPhoto'],
  OWNER_PHOTO: ['ownerPhoto'],
};

// ─── Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md) ───────
/** §6.2 (decision 7): flag-ON tenants — rejecting GST_DOCUMENT also reopens the GSTIN + PAN (the doc type may change). */
const GOV_REG_GST_DOCUMENT_REKYC_FLAGS = ['gstCertificate', 'gstNumber', 'panNumber'];
/** The six registration types as the Prisma enum (typed — tsc fails if a literal is missing from the enum). */
const GOV_REG_PRISMA_TYPES: KycDocumentType[] = [...GOV_REG_DOC_TYPES];
/** §5.1 — a flag-OFF tenant sending the registration choice or a GOVREG_* document. */
export const GOV_REG_NOT_ENABLED_MESSAGE = 'This document type is not enabled for this tenant.';
const GOV_REG_CHOOSE_TYPE_MESSAGE = 'Choose the Government Registration Document type.';
const GOV_REG_ONLY_ONE_MESSAGE = 'Only one Government Registration Document can be uploaded.';
const GOV_REG_GST_ONLY_MESSAGE = 'GST number is only for a GST Certificate — clear it or choose GST Certificate.';
const GOV_REG_SWITCH_MESSAGE =
  'Changing between a GST Certificate and another document needs the GST details reopened — ask the reviewer to reject the Government Registration Document.';
const GOV_REG_PAN_REQUIRED_MESSAGE = 'PAN is required.';
const GOV_REG_PAN_FORMAT_MESSAGE = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';
const GOV_REG_NO_GSTIN_UNREGISTERED_MESSAGE = 'This outlet has no GSTIN — GST Registration Type must be Unregistered.';
const GOV_REG_NO_GSTIN_ANYWHERE_MESSAGE =
  'This outlet has no GSTIN and the group has none — set GST Registration Type to Unregistered.';
const GOV_REG_GSTIN_NEEDS_REGULAR_MESSAGE =
  'This outlet has a GSTIN — GST Registration Type must be Regular or Composition.';
/** A12: ONE label set everywhere (API messages + UI) — shared with common/group-children.ts. */
const GOV_REG_TYPE_LABELS: Record<GstRegistrationType, string> = GST_TYPE_LABELS;
/** One child whose GST Registration Type followed its parent (POST /kyc/parents/:id/gst-registration-type). */
export type ParentTypeChildChange = GroupChildRef & { previous: 'REGULAR' | 'COMPOSITE' };
/**
 * The full child-list text of a parent-type save (API `message`): the changed children, then each NOT-changed group
 * under its GROUP_CHILD_HEADINGS heading — " <heading> — N child outlet(s): CODE (Name) (KYC not approved yet), …."
 */
function parentTypeListsText(c: GroupChildClassification, label: string): string {
  const items = (xs: Array<GroupChildRef & { gstinMasked?: string }>) => xs.map(childItemText).join(', ');
  let out = '';
  if (c.toChange.length) {
    const from = GOV_REG_TYPE_LABELS[c.toChange[0].previous] ?? c.toChange[0].previous;
    out += ` ${c.toChange.length} child outlet(s) without their own GSTIN moved from ${from} to ${label}: ${items(c.toChange)}.`;
  }
  const groups: Array<[keyof typeof GROUP_CHILD_HEADINGS, Array<GroupChildRef & { gstinMasked?: string }>]> = [
    ['invalidGstin', c.invalidGstin], ['panMismatch', c.panMismatch], ['unregistered', c.unregistered], ['noType', c.noType],
  ];
  for (const [k, xs] of groups) {
    if (xs.length) out += ` ${GROUP_CHILD_HEADINGS[k]} — ${xs.length} child outlet(s): ${items(xs)}.`;
  }
  return out;
}
const govRegAllowedTypesMessage = (allowed: GstRegistrationType[]): string =>
  `GST Registration Type must be ${allowed.map((t) => GOV_REG_TYPE_LABELS[t] ?? t).join(' or ')} for this outlet — set it before approving.`;
export const GOV_REG_PARENT_TYPE_MISSING_MESSAGE = (parentCode: string): string =>
  `Parent ${parentCode}'s GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.`;
export const GOV_REG_FLAG_READ_FAILED_MESSAGE = "Couldn't load KYC settings — retry";
export const GOV_REG_LOCK_RETRY_MESSAGE =
  'Please retry — another KYC with the same registration number was being saved at the same moment.';
const GOV_REG_GSTIN_NOT_UNREGISTERED_MESSAGE =
  'This outlet has a GSTIN — set GST Registration Type to Regular or Composition before approving.';
/** A carried document's metadata minus the "nothing on file" capture tag (null/empty → omitted). */
export function withoutOpenedTag(meta: Prisma.JsonValue | null | undefined): Prisma.InputJsonValue | undefined {
  if (meta === null || meta === undefined) return undefined;
  if (typeof meta !== 'object' || Array.isArray(meta)) return meta as Prisma.InputJsonValue;
  const { [REKYC_OPENED_META_KEY]: _drop, ...rest } = meta as Record<string, unknown>;
  void _drop;
  return Object.keys(rest).length ? (rest as Prisma.InputJsonValue) : undefined;
}

/** `{ reKycNotOnFile: { fields, docTypes } }` from the DRAFT history row create() wrote, or {} when none. */
export function reKycNotOnFileFromHistory(
  history: Array<{ metadata?: Prisma.JsonValue | null }> | null | undefined,
): { reKycNotOnFile?: { fields: string[]; docTypes: string[] } } {
  for (const h of history ?? []) {
    const m = h?.metadata as Record<string, unknown> | null | undefined;
    const v = m && typeof m === 'object' ? (m.reKycNotOnFile as Record<string, unknown> | undefined) : undefined;
    if (v && typeof v === 'object') {
      const arr = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
      return { reKycNotOnFile: { fields: arr(v.fields), docTypes: arr(v.docTypes) } };
    }
  }
  return {};
}

/** Rep-facing names of the re-KYC "nothing on file" text fields (stale-list refusal). */
const REKYC_TEXT_LABELS: Record<string, string> = {
  partnerName: 'Owner / contact name',
  mobile: 'Mobile number',
  address: 'Street address',
  city: 'City',
  state: 'State',
  pincode: 'Pincode',
  // Sub-Stockist only (audit F4): the PAN opens when it is empty / invalid on file — never present for STANDARD.
  panNumber: 'PAN',
  // Payment group opened because NO payout method was on file (withPayoutNotOnFile) — recorded in reKycNotOnFile.fields.
  paymentDetails: 'Payment details (Bank or UPI)',
};
/** reKycNotOnFile.fields entry: the payment group was opened because no payout method was on file. */
export const REKYC_PAYMENT_NOT_ON_FILE_FIELD = 'paymentDetails';
/** Stale page: payment was opened because nothing was on file, but a payout method was saved while the form was open. */
export const REKYC_PAYMENT_STALE_MESSAGE =
  'Payment details were added for this outlet while you had this form open — nothing was saved. Go back to the KYC list, reopen the outlet and submit again.';
/** Old cached wizard: payment opened because nothing is on file, but the page could not show it (no declaration). */
export const REKYC_PAYMENT_OLD_PAGE_MESSAGE =
  'This outlet has no payment details on file, so bank or UPI must be added in this re-KYC — nothing was saved. Go back to the KYC list, reopen the outlet and submit again.';
/** Rep-facing names of document types (stale-list refusal for an upload the server can no longer accept). */
const REKYC_DOC_LABELS: Record<string, string> = {
  SELFIE: 'Owner photo',
  SHOP_ESTABLISHMENT: 'Address proof',
  STORE_BOARD_PHOTO: 'Store board photo',
  CANCELLED_CHEQUE: 'Cancelled cheque',
  SELF_DECLARATION: 'Self declaration',
  GST_CERTIFICATE: 'GST certificate',
};
export const REKYC_NEW_CHEQUE_MESSAGE =
  'Upload a cancelled cheque for the new bank account — the cheque on file is for the old account.';
export const REKYC_FIRST_CHEQUE_MESSAGE =
  'Upload a cancelled cheque for this bank account — no bank account was on file for this outlet.';
export const GOV_REG_NON_GST_ONLY_MESSAGE =
  'No GSTIN is on file and the GST number can’t be changed in this re-KYC — choose a non-GST registration document (FSSAI, Trade licence, Shop & Establishment, Udyam or Other).';
export const reKycStaleDocMessage = (types: string[]): string =>
  `${types.map((t) => REKYC_DOC_LABELS[t] ?? GOV_REG_LABELS[t as GovRegistrationDocType] ?? t).join(', ')} is already on file for this outlet, so a new one can't be accepted in this re-KYC — go back to the KYC list, reopen the outlet and submit again.`;
const govRegUploadMessage = (t: GovRegistrationDocType): string =>
  `Upload the Government Registration Document (${GOV_REG_LABELS[t]}).`;
const govRegMismatchMessage = (t: GovRegistrationDocType): string =>
  `The uploaded document does not match the selected type (${GOV_REG_LABELS[t]}).`;
const govRegPanMismatchMessage = (derived: string): string => `PAN must match the PAN inside the GSTIN (${derived}).`;

/** The create()-time decision for the registration document (flag-ON tenants only). */
interface GovRegPlan {
  /** Effective registration type of THIS submission (null = legacy / none chosen and none carried). */
  type: GovRegistrationDocType | null;
  /** E(gstCertificate) — the type/number/name/document are editable this submission. */
  editable: boolean;
  /** Editable ONLY because nothing is on file (re-KYC "nothing on file" rule, not flagged) — tagged for reviewers. */
  openedNotOnFile?: boolean;
  /** The incoming registration document (created INSIDE the create transaction). */
  incomingDoc: KycDocumentDto | null;
  /** Normalized non-GST registration number (metadata), when provided. */
  number: string | null;
  /** Others document name (trimmed), when provided. */
  name: string | null;
  /** The live partner's stored GSTIN (re-KYC) — rule 10 stages an explicit clear when non-blank. */
  storedGstNumber: string | null;
  /**
   * Locked re-KYC (!editable): the accepted prior registration document, copied INSIDE the create transaction (after
   * the number's lock + re-check, audit #6) instead of by the post-tx carry loop. Null otherwise.
   */
  carriedDoc: GovRegCarriedDoc | null;
}

/** A prior registration document row carried forward (with its metadata, §6.3). */
interface GovRegCarriedDoc {
  documentType: KycDocumentType;
  metadata: Prisma.JsonValue | null;
  fileUrl: string;
  fileKey: string;
  fileName: string | null;
  mimeType: string | null;
  fileSizeBytes: number | null;
}

/** A partner's Government Registration Document review state (KycService.govRegReviewState). */
interface GovRegReviewState {
  on: boolean;
  /** The lock parent: the outlet's parentId, or null on a group departure (flag ON). */
  effectiveParentId: string | null;
  ownGstin: string | null;
  groupGstin: GroupGstin | null;
  lock: { entityType: EntityType; gstRegistrationType: GstRegistrationType; sourcePartnerId: string } | null;
  /** Flag ON: the exact allowed GST Registration Types now; null when flag OFF. */
  allowed: GstRegistrationType[] | null;
}

/** Proposal keys (§6.1): `gstNumber: null` present = CLEAR at approval; a staged `gstRegistrationType`. */
function proposedGovRegKeys(proposed: Prisma.JsonValue | null | undefined): {
  clearsGst: boolean;
  gstRegistrationType: GstRegistrationType | null;
} {
  if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) {
    return { clearsGst: false, gstRegistrationType: null };
  }
  const p = proposed as Record<string, unknown>;
  const t = p.gstRegistrationType;
  return {
    clearsGst: 'gstNumber' in p && p.gstNumber === null,
    gstRegistrationType:
      typeof t === 'string' && (Object.values(GstRegistrationType) as string[]).includes(t)
        ? (t as GstRegistrationType)
        : null,
  };
}

/** Effective GSTIN for a submission: a present proposed key wins (null = cleared), else the live partner's. */
function effectiveGstinOf(
  proposed: Prisma.JsonValue | null | undefined,
  liveGstNumber: string | null | undefined,
): string | null {
  if (proposed && typeof proposed === 'object' && !Array.isArray(proposed)) {
    const p = proposed as Record<string, unknown>;
    if ('gstNumber' in p) {
      if (p.gstNumber === null) return null;
      const g = normalizeIdentityValue('gst', typeof p.gstNumber === 'string' ? p.gstNumber : null);
      if (g) return g;
    }
  }
  return normalizeIdentityValue('gst', liveGstNumber ?? null);
}

/**
 * The Outlet.reKycFlags a rejected / re-KYC'd field sets (KYC_FIELD_TO_REKYCFLAGS). §6.2 (decision 7): with the
 * RECORD tenant's Government Registration Document flag ON, GST_DOCUMENT → gstCertificate + gstNumber + panNumber
 * (the document type may change, which needs the GST details reopened); OFF → gstCertificate only (unchanged). The
 * caller reads the flag once per request (only when GST_DOCUMENT is involved) and passes it.
 */
function reKycFlagsForField(fieldKey: KycFieldKey, govRegOn: boolean): string[] {
  if (fieldKey === 'GST_DOCUMENT' && govRegOn) return GOV_REG_GST_DOCUMENT_REKYC_FLAGS;
  return KYC_FIELD_TO_REKYCFLAGS[fieldKey] ?? [];
}

/** Round 3 #4: a lock conflict (40P01 deadlock / serialization) on the registration-number lock → a clear 409. */
async function withGovRegLockRetry<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (isLockConflictError(e)) throw new ConflictException(GOV_REG_LOCK_RETRY_MESSAGE);
    throw e;
  }
}

/** Masks the D1 `approvedGstin` on status-history metadata (§8.4); the input array is returned when nothing changes. */
function maskApprovedGstinInHistory<T extends { metadata?: Prisma.JsonValue | null }>(rows: T[]): T[] {
  if (!Array.isArray(rows)) return rows;
  let changed = false;
  const out = rows.map((h) => {
    const m = h?.metadata;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return h;
    const v = (m as Record<string, unknown>)[APPROVED_GSTIN_META_KEY];
    if (typeof v !== 'string') return h;
    changed = true;
    return { ...h, metadata: { ...(m as Record<string, unknown>), [APPROVED_GSTIN_META_KEY]: maskGovRegNumber(v) } };
  });
  return changed ? out : rows;
}

/** Masks `documents[].metadata.govRegistrationNumber` for masked readers (§8.4). Other metadata untouched. */
function maskGovRegDocMetadata<T extends { metadata?: Prisma.JsonValue | null }>(doc: T, masked: boolean): T {
  const m = doc.metadata;
  if (!masked || !m || typeof m !== 'object' || Array.isArray(m)) return doc;
  const meta = m as Record<string, unknown>;
  if (typeof meta[GOV_REG_META_NUMBER] !== 'string') return doc;
  return { ...doc, metadata: { ...meta, [GOV_REG_META_NUMBER]: maskGovRegNumber(meta[GOV_REG_META_NUMBER] as string) } };
}

// ─── KYC event routing → bell-feed subject + (optional) config-driven paid channel ──
// `eventKey` present → the event has a per-tenant SMS/WhatsApp contract (notify() routes it
// through NotificationsService.notifyUserWithChannels: IN_APP + PUSH to the submitter/rep PLUS
// the paid channels to the OUTLET OWNER). `eventKey` absent → free channels only (IN_APP + PUSH),
// exactly as before. An event NOT in this map writes nothing (mirrors the prior "no feed" default).
const KYC_EVENT_ROUTING: Record<string, { eventKey?: EventKey; subject: string }> = {
  KYC_APPROVED: { eventKey: 'KYC_APPROVED', subject: 'KYC approved' },
  KYC_UNDER_REVIEW: { eventKey: 'KYC_UNDER_REVIEW', subject: 'KYC under review' },
  KYC_REJECTED: { eventKey: 'KYC_REJECTED', subject: 'KYC rejected' },
  KYC_RE_UPLOAD_REQUIRED: { subject: 'KYC re-upload required' },
  KYC_RE_KYC_REQUIRED: { subject: 'Re-KYC required' },
};

/** 409 refusing a re-KYC approval whose payout details changed after submission (F2 / FIX 2 / lock conflict). */
const PAYOUT_CHANGED_AFTER_SUBMIT_MESSAGE =
  "The outlet's payment details changed after this KYC was submitted — reject it and submit a new re-KYC";

/**
 * KYC consent OTP send cap (sendConsentOtp): at most this many sends per (normalised phone, OUTLET
 * PARTNER — all its KYC submissions) per rolling window. Per outlet so a fresh draft never resets the
 * budget, while group onboarding (sibling outlets = distinct partners sharing one owner phone) is
 * never blocked by a sibling's sends.
 */
export const KYC_CONSENT_OTP_MAX_PER_WINDOW = 5;
/**
 * Overall ceiling on top of the per-outlet cap (owner decision 2026-11-11): at most this many
 * KYC_CONSENT sends per normalised phone per rolling window ACROSS ALL outlets/submissions of the
 * caller's tenant — bounds a group owner's number even when many sibling outlets are onboarded.
 */
export const KYC_CONSENT_OTP_MAX_PER_PHONE_WINDOW = 15;
/** Rolling window for the KYC consent OTP send caps, in hours. */
export const KYC_CONSENT_OTP_WINDOW_HOURS = 1;

/** Outcome for a single submission in a bulk-verify commit. */
export interface BulkVerifySubmissionResult {
  submissionId: string;
  outcome: 'approved' | 'reupload' | 'recorded' | 'skipped' | 'error';
  detail?: string;
  /** Commit failures only: where the operator finds it — spreadsheet row + the partner's outlet(s). */
  rowNumber?: number;
  outletCode?: string;
  outletName?: string;
}

export interface BulkVerifyResult extends ProblemRowsEcho<BulkVerifySubmissionResult> {
  committed: boolean;
  // Memory-safety (2026-11-13): per-submission outcomes are no longer echoed in full —
  // only the 'error' outcomes come back (problemRows, capped); the counts live in summary.
  /** Parse errors, capped at UPLOAD_ECHO_MAX_ROWS (errorCount = true total). */
  errors: KycVerifyParseResult['errors'];
  errorCount: number;
  errorsTruncated: boolean;
  summary: {
    rowsParsed: number;
    fieldsSet: number;
    parseErrors: number;
    approved: number;
    reupload: number;
    recorded: number;
    skipped: number;
    commitErrors: number;
  };
}

/** Parse errors are already problem-only; cap the list (memory-safety) and report the true total. */
function cappedParseErrors(errors: KycVerifyParseResult['errors']): {
  errors: KycVerifyParseResult['errors'];
  errorCount: number;
  errorsTruncated: boolean;
} {
  const e = problemRowsEcho(errors, () => true);
  return { errors: e.problemRows, errorCount: e.problemRowCount, errorsTruncated: e.problemRowsTruncated };
}

export interface BulkVerifyDryRunResult {
  committed: false;
  /** One entry per PENDING_GIFSY submission in the file — bounded by the tenant's pending queue;
   *  the review screen merges these decisions into its in-memory state, so they stay. */
  updates: KycVerifyUpdate[];
  /** Parse errors, capped at UPLOAD_ECHO_MAX_ROWS (errorCount = true total). */
  errors: KycVerifyParseResult['errors'];
  errorCount: number;
  errorsTruncated: boolean;
  summary: KycVerifyParseResult['summary'];
  /** Audit #5 (owner 2027-01-01): rows whose approval would leave the outlet with NO payout method (bank or UPI).
   *  Non-blocking, shown per row on the preview. Key absent when none. */
  warnings?: Array<{ rowNumber: number; submissionId: string; message: string }>;
}

/** Bulk-verify preview warning (same meaning as getOne payoutMissingAfterApproval). */
export const BULK_PAYOUT_MISSING_WARNING = 'Approving leaves this outlet unable to receive payouts';

/**
 * Would approving this submission leave the partner with NO payout method? RAW live routing columns overlaid with the
 * effective proposal (non-empty staged values + explicit-null clears) — exactly what approval writes. "Any payout on
 * file counts" (owner 2027-01-01).
 */
export function payoutMissingAfterApproval(
  livePartner: Record<string, unknown> | null | undefined,
  proposedRaw: unknown,
  outletReKycFlags: unknown,
): boolean {
  if (!livePartner) return false;
  let prop: Record<string, unknown> = {};
  if (proposedRaw && typeof proposedRaw === 'object' && !Array.isArray(proposedRaw)) {
    const eff = effectiveProposedPayout(proposedRaw as Record<string, unknown>, outletReKycFlags, livePartner);
    prop = { ...eff.proposal, ...eff.clears };
  }
  const after = (k: string): unknown =>
    k in prop && (prop[k] === null || (typeof prop[k] === 'string' && (prop[k] as string).trim() !== ''))
      ? prop[k]
      : livePartner[k];
  return isPayoutMissingOnFile({ upiId: after('upiId'), accountNumber: after('bankAccountNumber'), ifscCode: after('ifscCode') });
}

/**
 * A notification to enqueue AFTER a per-submission commit tx resolves (audit B1):
 * NotificationsService.enqueue writes via its own (base) Prisma client, NOT the tx,
 * so enqueuing inside the tx would persist independently and could outlive a
 * rolled-back approval. We carry the intent out and enqueue post-commit.
 */
interface CommitNotifyIntent {
  userId: string;
  event: string;
  body: string;
  variables: Record<string, unknown>;
  phone?: string;
}

/** The approved partner whose held opening balance (if any) is applied AFTER the approval commits. */
interface HeldPartnerRef {
  partnerId: string;
  clientId: string;
}

type CommitOutcome = BulkVerifySubmissionResult & { notification?: CommitNotifyIntent; heldPartner?: HeldPartnerRef };

/**
 * KYC & Enrollment — ported from platform/src/app/api/kyc/* onto /v1.
 * Tenant-scoped by clientId (from the session-bound JWT). The multi-level field
 * approval chain (SO → ASM → RSM → Gifsy) is preserved; pure routing logic lives
 * in kyc-approval.helper.ts. Business logic lives here; the controller is a thin
 * HTTP adapter.
 *
 * Notifications: the source `sendNotification(userId, EVENT, data)` looked up a
 * DB template and dispatched SMS/WhatsApp. Here we enqueue a QUEUED row via the
 * foundation NotificationsService (delivery is P7); the original event code is
 * passed through `variables.event` so the worker can resolve the template.
 *
 * Documents: the source stored the provided dataUrl/storage URL directly on
 * KycDocument.fileUrl (no multipart upload happens on this path — the form posts
 * JSON with base64/url document references), so no StorageService upload is used.
 */
/** Keyset position of a KYC export page (submissions ordered by createdAt, id ascending). */
export interface KycExportCursor {
  createdAt: Date;
  id: string;
}

/** Submissions strictly after `c` in (createdAt, id) ascending order. */
function kycExportAfter(c: KycExportCursor): Prisma.KycSubmissionWhereInput {
  return { OR: [{ createdAt: { gt: c.createdAt } }, { createdAt: c.createdAt, id: { gt: c.id } }] };
}

/** The cursor after a page — null when the page was not full (the last page). */
function kycExportNext(page: { createdAt: Date; id: string }[], take: number): KycExportCursor | null {
  const last = page[page.length - 1];
  return page.length === take && last ? { createdAt: last.createdAt, id: last.id } : null;
}

/** 409 when an approve / reject loses a race (the KYC moved on since this request read it). */
export const KYC_JUST_ACTED_MESSAGE = 'This KYC was just acted on — reload';

/** Shared empty display-name map (per-tenant fallback) so `labelFor` always receives a Map. */
const EMPTY_TYPE_DISPLAY: ReadonlyMap<string, string> = new Map<string, string>();

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  /**
   * F5 — the tenant sales hierarchy, loaded ONCE per request: keyed by the request's JwtPayload object
   * (a fresh object per request; WeakMap → released with the request). consent() runs the A1 gate and the
   * fast-track B1 check, list/view/approve each walk once — no repeated full-tenant reads.
   */
  private readonly hierarchyByRequest = new WeakMap<JwtPayload, Promise<SalesHierarchyNode[]>>();
  private tenantHierarchy(user: JwtPayload): Promise<SalesHierarchyNode[]> {
    let p = this.hierarchyByRequest.get(user);
    if (!p) {
      p = loadSalesHierarchy(this.prisma, user.clientId);
      this.hierarchyByRequest.set(user, p);
      p.catch(() => this.hierarchyByRequest.delete(user)); // a failed read is retried, never cached
    }
    return p;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly salesNotifications: SalesNotificationsService,
    private readonly msg91: Msg91Service,
    private readonly tenantSettings: TenantSettingsService,
    private readonly tenant: TenantService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  // ─── Tokenized document-view (security-critical) ─────────────────────────────
  /**
   * Mint a self-contained, 30-day, single-document view token.
   *
   * The token is a JWT signed with the platform JWT_SECRET carrying ONLY:
   *   { sub: <kycDocumentId>, clientId: <clientId>, typ: 'docview' }
   * It is unforgeable (HMAC), scoped to exactly one document + one tenant, and
   * type-gated (`typ:'docview'`) so a normal access token can never be replayed
   * at the doc-view endpoint and vice-versa. Used to embed copy-pasteable
   * document links in the Outlet Master export.
   */
  signDocViewToken(docId: string, clientId: string): string {
    return mintDocViewToken(this.jwt, this.config.get('JWT_SECRET'), docId, clientId);
  }

  /**
   * GET /v1/kyc/documents/view?token=<jwt> (PUBLIC) — stream a private KYC
   * document inline, authorised SOLELY by the token.
   *
   * Security contract — on ANY failure we throw a BARE NotFoundException (no
   * descriptive detail) so the endpoint never enumerates documents or leaks why a
   * request failed:
   *   - token missing / malformed / bad signature / expired → 404
   *   - payload.typ !== 'docview'                            → 404 (replay guard)
   *   - document not found                                   → 404
   *   - document's tenant ≠ token clientId                   → 404 (cross-tenant)
   *   - object missing / too large in GCS                    → 404
   *
   * Tenant scope is enforced by the token's `clientId` claim matched against the
   * document's real tenant (KycDocument → kycSubmission → user.clientId) — there
   * is no logged-in user on this public route, so the token IS the authority.
   */
  async viewDocument(token: string): Promise<{ stream: Readable; size: number; contentType: string; inline: boolean }> {
    const deny = () => new NotFoundException();

    if (!token || typeof token !== 'string') throw deny();

    let payload: { sub?: unknown; clientId?: unknown; typ?: unknown };
    try {
      // Pin HS256 (defense-in-depth: never accept alg:none or an asymmetric-key confusion).
      payload = this.jwt.verify(token, { secret: this.config.get('JWT_SECRET'), algorithms: ['HS256'] });
    } catch {
      // Bad signature / expired / malformed — all collapse to a bare 404.
      throw deny();
    }

    // Type-gate: ONLY a 'docview' token may be used here. This rejects a replayed
    // access token (which has no `typ`) and any other token shape.
    if (payload.typ !== 'docview') throw deny();
    if (typeof payload.sub !== 'string' || typeof payload.clientId !== 'string') throw deny();

    const docId = payload.sub;
    const tokenClientId = payload.clientId;

    // Load the doc + walk to its real tenant: KycDocument → kycSubmission → user.clientId.
    const doc = await this.prisma.kycDocument.findUnique({
      where: { id: docId },
      select: {
        fileKey: true,
        mimeType: true,
        kycSubmission: { select: { user: { select: { clientId: true } } } },
      },
    });
    if (!doc) throw deny();

    // Cross-tenant guard: the document's owning tenant MUST equal the token's clientId.
    const docClientId = doc.kycSubmission?.user?.clientId;
    if (!docClientId || docClientId !== tokenClientId) throw deny();
    if (!doc.fileKey) throw deny();

    const file = await this.storage.openBoundedObject(doc.fileKey);
    if (!file) throw deny();

    // Stored-XSS guard: a KYC document's mimeType is CLIENT-supplied at upload, and
    // this link is opened in the app origin (via the FE /api proxy). Only render
    // known-safe types INLINE; anything else (e.g. text/html, image/svg+xml) is
    // served as an octet-stream attachment so the browser downloads it — never
    // executes it. Mirrors the openDocument allowlist on the KYC review screen (K17).
    const SAFE = new Set([
      'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
    ]);
    const rawMime = (doc.mimeType || file.contentType || '').toLowerCase();
    const inline  = SAFE.has(rawMime);

    return {
      stream: file.stream,
      size: file.size,
      contentType: inline ? rawMime : 'application/octet-stream',
      inline,
    };
  }

  /** 6-digit OTP (100000–999999) via CSPRNG — see common/otp.ts (AF-10). */
  private generateOtpCode(): string {
    return generateNumericOtp();
  }

  /**
   * Canonical last-10-digit phone form — strips +91/91/punctuation. The SINGLE source
   * of truth used by every phone match/uniqueness path (assertPhoneAvailable,
   * checkPhoneAvailable, and the sibling-login `existingUser` lookup in create()), so a
   * format variant (e.g. `91xxxxxxxxxx` vs `xxxxxxxxxx`) can never slip past one guard
   * while another normalizes it (F2). Empty when the input has no digits.
   */
  private phoneLast10(raw: string | null | undefined): string {
    return (raw ?? '').replace(/\D/g, '').slice(-10);
  }

  /**
   * Guard the outlet-owner mobile entered for KYC: it must NOT already belong to
   * another enrolled partner/outlet in the tenant, and must NOT be a sales
   * employee's number. Format-tolerant match on the last 10 digits.
   * `exceptPartnerId` skips the partner being (re-)enrolled so Re-KYC of the same
   * outlet doesn't self-collide.
   */
  private async assertPhoneAvailable(
    clientId: string,
    rawMobile: string,
    exceptPartnerId?: string | null,
    // Group context (partner-child owner groups). `ourParentId` = the group of the outlet
    // under KYC (null = ungrouped). `phoneEnforced` = the tenant policy's phone flag.
    // Both default to today's strict behavior for any caller that doesn't pass them.
    opts?: { ourParentId?: string | null; phoneEnforced?: boolean },
  ): Promise<void> {
    const mobile = this.phoneLast10(rawMobile);
    if (mobile.length !== 10) {
      throw new BadRequestException('Enter a valid 10-digit mobile number');
    }

    const ourParentId = opts?.ourParentId ?? null;
    const phoneEnforced = opts?.phoneEnforced ?? true;

    // Outlet↔outlet phone uniqueness — tenant-policy gated + GROUP-AWARE. When the tenant
    // disables phone uniqueness (`phoneEnforced=false`) we skip this entirely. When the
    // outlet under KYC is GROUPED (`ourParentId` set), a phone shared with a SAME-GROUP
    // sibling does NOT block — the `NOT { outlets.some.parentId == ourParentId }` filter
    // excludes any partner that is a member of our group (the group shares one login).
    // A phone on an outlet OUTSIDE the group still blocks. Parents (isParent) and
    // soft-deleted partners never participate in the outlet-clash.
    if (phoneEnforced) {
      const partnerClash = await this.prisma.channelPartner.findFirst({
        where: {
          clientId,
          phone: { endsWith: mobile },
          isParent: false,
          deletedAt: null,
          ...(exceptPartnerId ? { id: { not: exceptPartnerId } } : {}),
          ...(ourParentId ? { NOT: { outlets: { some: { parentId: ourParentId } } } } : {}),
        },
        select: { businessName: true },
      });
      if (partnerClash) {
        throw new BadRequestException(
          `This number is already registered to another outlet${partnerClash.businessName ? ` (${partnerClash.businessName})` : ''}. Each outlet must have a unique contact number.`,
        );
      }
    }

    // Sales-employee phone clash is ALWAYS blocked, regardless of policy/grouping — an
    // outlet KYC can never reuse a team member's number.
    const employeeClash = await this.prisma.salesUser.findFirst({
      // Decision #3: only an ACTIVE sales employee reserves a number — a DEACTIVATED
      // employee's number becomes reusable for an outlet KYC.
      where: { deletedAt: null, user: { clientId, phone: { endsWith: mobile }, status: 'ACTIVE' } },
      select: { user: { select: { name: true } } },
    });
    if (employeeClash) {
      throw new BadRequestException(
        `This number belongs to a sales employee${employeeClash.user?.name ? ` (${employeeClash.user.name})` : ''} and cannot be used for an outlet KYC.`,
      );
    }
  }

  /**
   * GET /v1/kyc/phone-available — pre-submit uniqueness probe for the new-KYC form.
   *
   * Answers ONLY: "is this phone already a sales employee (SalesUser) in THIS
   * tenant?" so the form can block enrolling an outlet whose owner phone collides
   * with a real team member — replacing a hardcoded fake roster in the FE.
   *
   * Tenant-safe: the SalesUser is reached through its related User, filtered by
   * `user.clientId === user.clientId` (the JWT's tenant); we NEVER query across
   * clientId. Soft-deleted employees are excluded (deletedAt: null). The phone is
   * normalized to its last 10 digits (strips +91/91/punctuation) before an
   * endsWith match, mirroring assertPhoneAvailable.
   *
   * PII-safe: returns ONLY { available, conflictType } — no employee name/id is
   * exposed. The OUTLET-duplicate check stays in the FE (it reads the rep's own
   * assigned-outlet list, which the rep is already authorized to see).
   */
  async checkPhoneAvailable(
    user: JwtPayload,
    rawPhone: string,
  ): Promise<{ available: boolean; conflictType: 'EMPLOYEE' | null }> {
    const mobile = this.phoneLast10(rawPhone);
    if (mobile.length !== 10) {
      throw new BadRequestException('Enter a valid 10-digit mobile number');
    }

    const employeeClash = await this.prisma.salesUser.findFirst({
      // status:'ACTIVE' — a DEACTIVATED sales employee's number is reusable (deactivate frees the
      // phone), so this pre-submit probe must agree with the submit-time assertPhoneAvailable guard
      // and NOT block a freed number. Without it the FE phone-available check over-blocks.
      where: { deletedAt: null, user: { clientId: user.clientId, phone: { endsWith: mobile }, status: 'ACTIVE' } },
      select: { id: true },
    });

    return employeeClash
      ? { available: false, conflictType: 'EMPLOYEE' }
      : { available: true, conflictType: null };
  }

  /**
   * POST /v1/kyc/consent-otp — send the outlet-owner consent OTP. Permanent path
   * is real MSG91 (prod); FIXED_OTP is honored ONLY where isFixedOtpAllowed (local
   * dev + staging UAT). Stores a KYC_CONSENT OtpCode that consent() verifies.
   * Re-validates the phone (employee / duplicate-outlet) as a gate before sending.
   */
  async sendConsentOtp(user: JwtPayload, dto: { submissionId: string; mobile: string }): Promise<{ success: boolean; expiresIn: number }> {
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id: dto.submissionId, userId: user.sub, user: { clientId: user.clientId } },
      select: { id: true, partnerId: true, outletId: true, proposedPartner: true, partner: { select: { phone: true } } },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    // A1: the outlet must STILL be assigned to the sales caller's team when the owner is asked to consent (an outlet
    // reassigned since the draft was started cannot be routed by the old rep). consent() re-checks the same rule
    // before verifying the OTP (R2), so a reassignment between send and verify is also caught.
    // G2: checked on the submission's OWN outlet when recorded (legacy null rows → the partner-level check).
    const consentGateTarget = this.consentGateTarget(submission);
    if (consentGateTarget) await this.assertOutletAssignedToCallerTeam(user, consentGateTarget);

    // Bind the consent OTP to THIS submission's outlet owner: the number must be the one persisted on
    // the submission (re-KYC → the proposed phone; new outlet → the partner's phone), never an
    // arbitrary body value. The rep's form sends that same number, so the honest flow is unchanged.
    const ownerPhone = this.consentOwnerPhone(submission);
    if (!ownerPhone || ownerPhone !== this.phoneLast10(dto.mobile)) {
      throw new BadRequestException('This mobile number does not match the outlet owner on this KYC.');
    }

    // Group-aware phone re-validation (partner-child owner groups): a grouped sibling
    // that legitimately shares the group phone was ALLOWED at create() time — this gate
    // must not now block it (that would strand the sibling before consent). Resolve the
    // outlet's group + the tenant phone policy so assertPhoneAvailable is consistent with
    // create(). Ungrouped/unconfigured tenants keep today's strict behavior.
    const { uniquenessPolicy } = await this.tenantSettings.getEffectiveSettings(user.clientId);
    let ourParentId: string | null = null;
    if (submission.partnerId) {
      const grp = await this.prisma.outlet.findFirst({
        where: { partnerId: submission.partnerId, clientId: user.clientId },
        select: { parentId: true },
      });
      ourParentId = grp?.parentId ?? null;
    }

    await this.assertPhoneAvailable(user.clientId, dto.mobile, submission.partnerId, {
      ourParentId,
      phoneEnforced: uniquenessPolicy.phone,
    });

    const mobile = ownerPhone;

    // Send cap + supersede, keyed on (normalised phone, OUTLET PARTNER) — owner decision 2026-11-11 +
    // audit M1: every KYC submission of this outlet's partnerId shares one budget, so creating a fresh
    // DRAFT for the same outlet (drafts are unlimited) can never reset it; group siblings are distinct
    // partners, so they stay independent. Without a partner yet, the submission alone is the scope.
    // Mirrors the LOGIN cap in auth.service sendOtp: a DB COUNT over a rolling window, holding across
    // ALL Cloud Run instances; login / redemption / scheme OTPs have their own budgets. Skipped only
    // when the fixed-OTP dev/staging bypass is active, so UAT/e2e can resend freely — like the login cap.
    //
    // On top of it, an overall ceiling of KYC_CONSENT_OTP_MAX_PER_PHONE_WINDOW sends per phone per
    // window across ALL outlets/submissions of the caller's tenant (owner decision 2026-11-11).
    //
    // Audit M2: count → supersede → create run in ONE transaction holding transaction-scoped
    // advisory locks, so concurrent sends serialise (no check-then-create race letting a burst past
    // a cap). Lock ORDER is fixed — the phone-wide lock FIRST, then the (phone, partner) lock — and
    // this is the only taker of either key, so two sends can never deadlock. The SMS goes out only
    // after the transaction commits.
    const fixedOtpActive = isFixedOtpAllowed() && !!process.env.FIXED_OTP;
    const scopeKey = submission.partnerId ?? `submission:${submission.id}`;
    const otp = this.generateOtpCode();

    const otpRow = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kyc-consent-otp-phone:${mobile}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kyc-consent-otp:${mobile}:${scopeKey}`}, 0))`;

      // Every submission of this outlet (incl. this one) — the OTP rows reference them by id.
      const refIds = submission.partnerId
        ? (await tx.kycSubmission.findMany({ where: { partnerId: submission.partnerId }, select: { id: true } })).map((s) => s.id)
        : [];
      if (!refIds.includes(submission.id)) refIds.push(submission.id);

      if (!fixedOtpActive) {
        const windowStart = new Date(Date.now() - KYC_CONSENT_OTP_WINDOW_HOURS * 60 * 60 * 1000);
        const recentSends = await tx.otpCode.count({
          where: { phone: mobile, purpose: 'KYC_CONSENT', referenceId: { in: refIds }, createdAt: { gte: windowStart } },
        });
        if (recentSends >= KYC_CONSENT_OTP_MAX_PER_WINDOW) {
          // Distinct structured line (the login cap logs event 'otp.send_cap'). Masked — never log the raw number.
          this.logger.warn(
            `[kyc-consent-otp-send-cap] ${JSON.stringify({ event: 'kyc_consent_otp.send_cap', phone: `******${mobile.slice(-4)}`, partnerId: submission.partnerId, submissionId: submission.id, recentSends, max: KYC_CONSENT_OTP_MAX_PER_WINDOW, windowHours: KYC_CONSENT_OTP_WINDOW_HOURS })}`,
          );
          throw new HttpException(
            'Too many OTPs sent to this number. Please try again later.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }

        // Per-phone ceiling within the caller's tenant: this phone's KYC_CONSENT rows in the window
        // (a handful — each outlet is itself capped), kept only when their referenceId is a submission
        // of THIS tenant (OtpCode has no tenant column; the submission → user carries clientId).
        const phoneRows = await tx.otpCode.findMany({
          where: { phone: mobile, purpose: 'KYC_CONSENT', createdAt: { gte: windowStart } },
          select: { referenceId: true },
        });
        const phoneRefs = [...new Set(phoneRows.map((r) => r.referenceId).filter((r): r is string => !!r))];
        const tenantRefs = phoneRefs.length === 0 ? new Set<string>() : new Set(
          (await tx.kycSubmission.findMany({
            where: { id: { in: phoneRefs }, user: { clientId: user.clientId } },
            select: { id: true },
          })).map((s) => s.id),
        );
        const phoneSends = phoneRows.filter((r) => !!r.referenceId && tenantRefs.has(r.referenceId)).length;
        if (phoneSends >= KYC_CONSENT_OTP_MAX_PER_PHONE_WINDOW) {
          // Distinct structured line for the phone-wide ceiling. Masked — never log the raw number.
          this.logger.warn(
            `[kyc-consent-otp-send-cap-phone] ${JSON.stringify({ event: 'kyc_consent_otp.send_cap_phone', phone: `******${mobile.slice(-4)}`, clientId: user.clientId, submissionId: submission.id, recentSends: phoneSends, max: KYC_CONSENT_OTP_MAX_PER_PHONE_WINDOW, windowHours: KYC_CONSENT_OTP_WINDOW_HOURS })}`,
          );
          throw new HttpException(
            'Too many OTPs sent to this number. Please try again later.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }

      // One active consent OTP per (number, outlet): SUPERSEDE (expire) this outlet's earlier
      // unverified consent OTPs to this number — across ALL its submissions (a fresh draft replaces
      // the old draft's code) but never a sibling outlet's. Expired, not deleted: the rows must
      // survive so the cap above can count actual sends; consent() only accepts an unexpired row
      // bound to its submission, so an expired one is inert. Rows age out via the global expired-OTP
      // cleanup in auth.service sendOtp.
      await tx.otpCode.updateMany({
        where: { phone: mobile, purpose: 'KYC_CONSENT', referenceId: { in: refIds }, verifiedAt: null, expiresAt: { gt: new Date() } },
        data:  { expiresAt: new Date() },
      });
      return tx.otpCode.create({
        data: {
          phone: mobile,
          code: otp,
          purpose: 'KYC_CONSENT',
          // Bound to the submission — consent() only accepts the OTP issued for THIS submission.
          referenceId: submission.id,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          maxAttempts: 3,
        },
      });
    });

    // Real send in prod; a no-op when FIXED_OTP is honored (msg91 service handles it).
    // Per-tenant KYC consent template; undefined → global env template.
    const tpl = await this.tenantSettings.getOtpTemplateId(user.clientId, 'kycConsent');
    const sendRes = await this.msg91.sendOtp(mobile, otp, 'SMS', tpl);
    // Light D1 OTP delivery tracking — best-effort (never throws → send behaviour unchanged).
    await captureOtpDeliveryHandle(this.prisma, otpRow.id, sendRes);
    return { success: true, expiresIn: 600 };
  }

  // ─── POST /v1/kyc/documents ──────────────────────────────────────────────────
  /**
   * Upload a single KYC document to GCS and return its object reference. The form
   * uploads each file here as the user picks it, then submits the KYC (POST /v1/kyc)
   * with the returned { fileKey, fileUrl } instead of inlining base64 — keeping the
   * bytes in object storage, not the DB. Files are private; reads go through a
   * signed URL at review time.
   */
  async uploadDocument(user: JwtPayload, file: Express.Multer.File, dto: UploadKycDocumentDto) {
    if (!file) throw new BadRequestException('No file uploaded');
    if (!file.buffer?.length) throw new BadRequestException('Empty file');

    const MAX_BYTES = 5 * 1024 * 1024; // 5 MB — typical KYC photo/doc
    if (file.size > MAX_BYTES) {
      throw new BadRequestException('File too large (max 5 MB)');
    }

    // AF-10: the client-supplied mimetype is untrusted (an HTML/SVG payload can be
    // uploaded as image/jpeg). Validate the REAL type from the file's magic bytes
    // and reject anything that isn't an allowed KYC document type; store the SNIFFED
    // mimetype so the view-side render decision (K17/K27 safe-mime allowlist) can
    // trust it rather than the client's claim.
    const sniffed = sniffFileType(file.buffer);
    if (!sniffed) {
      throw new BadRequestException(
        'Unsupported or corrupt file. Upload a JPG, PNG, WEBP, GIF, or PDF.',
      );
    }

    // Tenant-foldered key so objects are partitioned per client.
    const key = this.storage.generateKey(
      `kyc/${user.clientId}`,
      file.originalname || `${dto.documentType}.${sniffed.ext}`,
    );
    const fileUrl = await this.storage.uploadFile(file.buffer, key, sniffed.mime);

    return {
      documentType: dto.documentType,
      fileKey: key,
      fileUrl,
      fileName: file.originalname ?? null,
      mimeType: sniffed.mime, // trusted (sniffed from bytes), not client-supplied
      fileSizeBytes: file.size,
    };
  }

  private isAdmin(role: string): boolean {
    // RBAC Option-X: a GIFSY_STAFF (permission-gated upstream) is a platform operator, treated
    // as admin for KYC read/view breadth — same as the owner. Write actions keep their own gates.
    return role === 'GIFSY_ADMIN' || role === 'GIFSY_STAFF' || role === 'CLIENT_ADMIN';
  }

  /**
   * Who may see UN-masked KYC PII (PAN / GST / bank account): the admins PLUS the
   * sales reviewers in the approval chain — they validate these values against the
   * submitted GST/PAN/cheque documents, so masking them to last-4 made the review
   * impossible (owner 2026-06-25). Access to the submission itself is already gated
   * by assertCanViewSubmission (own or downline), so this only un-masks for callers
   * who can already see the row. Pure observers (MIS_USER) and any other incidental
   * viewer stay masked.
   */
  private canSeeFullKycPii(role: string): boolean {
    return (
      this.isAdmin(role) ||
      ['SALES_ISR', 'SALES_SO', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'].includes(role)
    );
  }

  /**
   * Roles that READ tenant-wide (no sales-subtree scoping): the admins plus the
   * tenant-side read-only observer MIS_USER (DATA-VISIBILITY Q5). Used ONLY for
   * read-access scoping — NOT for writes (MIS can't approve: canFirstApprove is
   * false for it) and NOT for PII unmasking (masking still keys off isAdmin, so
   * MIS sees PAN/bank as last-4).
   */
  private canReadTenantWide(role: string): boolean {
    return this.isAdmin(role) || role === 'MIS_USER';
  }

  /**
   * Tenant filter for KYC submission lookups (gap #38 / VERIFICATION-PROTOCOL §72).
   * The GIFSY_ADMIN is the cross-tenant platform operator: final KYC approval + bulk
   * validation act on ANY tenant's records, so they are EXEMPT from the caller-tenant
   * filter (the record is scoped by its OWN tenant instead). Every other role —
   * including CLIENT_ADMIN — stays hard-scoped to its own clientId. Returns a
   * spreadable where-fragment so callers write `{ id, ...this.kycTenantFilter(user) }`.
   * Owner decision: Gifsy sees all tenants (DATA-VISIBILITY §3.1).
   */
  private kycTenantFilter(user: JwtPayload): Prisma.KycSubmissionWhereInput {
    // platformWide (un-assumed GIFSY) → all tenants; a tenant admin OR an ASSUMED
    // GIFSY operator is pinned to their (assumed) clientId — no cross-tenant leak.
    return platformWide(user) ? {} : { user: { clientId: user.clientId } };
  }

  /**
   * Task 3.4e — DPDP read-masking.
   * When `mask` is true, replaces bank account number, PAN, and GST number with
   * "****<last4>" on the partner object. Full values are never stored differently —
   * the mask is applied at the response layer only.
   * Privileged callers (GIFSY_ADMIN / CLIENT_ADMIN) receive the unmasked values.
   * NB: every OTHER field (incl. a re-KYC's staged OUTLET ADDRESS on proposedPartner —
   * addressLine1/city/state/pincode) passes through UNCHANGED via the spread — address is
   * not PII (not PAN/bank/GST), so the reviewer always sees the proposed address in full.
   */
  private maskPartnerSensitiveFields<T extends Record<string, unknown>>(partner: T, mask: boolean): T {
    if (!mask) return partner;
    const last4 = (v: unknown): string | null => {
      if (typeof v !== 'string' || v.length === 0) return v as string | null;
      return v.length <= 4 ? `****` : `****${v.slice(-4)}`;
    };
    return {
      ...partner,
      bankAccountNumber: last4(partner.bankAccountNumber),
      panNumber: last4(partner.panNumber),
      gstNumber: last4(partner.gstNumber),
    };
  }

  /**
   * JOB B — PAYMENT-DETAILS-AT-REDEMPTION display gate.
   * Hide the five payout rails (+ the redemption cheque key) on any reviewer-facing emitter when the
   * partner's `paymentDetailsStatus` is explicitly non-VERIFIED (UNVERIFIED / NEEDS_RECAPTURE). The
   * ONLY code path that writes those values is the redemption self-capture; the DB column is
   * non-nullable `@default(VERIFIED)`, so every existing row, every KYC-captured (operator/rep)
   * record and all of Deoleo carry VERIFIED and pass through byte-identical. A missing status (never
   * happens on a real selected row, only in a synthetic object) is treated as the default VERIFIED
   * state → shown; the real protection is that the capture path marks hidden rows explicitly AND
   * every emitter selects the column. Nulls the ChannelPartner field names
   * (bankName/bankAccountNumber/bankAccountHolder/ifscCode/upiId); the emit layer renames
   * accountNumber/accountHolderName AFTER this runs.
   */
  private isPayoutHidden(status: unknown): boolean {
    return status === 'UNVERIFIED' || status === 'NEEDS_RECAPTURE';
  }

  private hidePayoutUnlessVerified<T extends Record<string, unknown>>(partner: T | null): T | null {
    if (!partner) return partner;
    if (!this.isPayoutHidden((partner as { paymentDetailsStatus?: unknown }).paymentDetailsStatus)) {
      return partner;
    }
    return {
      ...partner,
      bankName: null,
      bankAccountNumber: null,
      bankAccountHolder: null,
      ifscCode: null,
      upiId: null,
      upiCaptureMethod: null,
      payoutChequeFileKey: null,
    };
  }

  /**
   * Reviewer-facing EFFECTIVE identity/payout values (stage-at-approval model). A re-KYC stages its
   * PROPOSED values on `KycSubmission.proposedPartner` and does NOT write them to the live
   * ChannelPartner until approval — so a reviewer queue/export must OVERLAY those proposed values
   * over the (still-current) live partner values, else the reviewer would see + approve STALE data.
   * `proposedPartner` null (brand-new KYC / no re-KYC) → the live partner passes through unchanged.
   * An absent proposed key falls back to the live value (matches the apply's "undefined = untouched").
   * Overlays the identity/payout scalars AND the staged outlet ADDRESS (onto the PRIMARY outlet,
   * `outlets[0]` — the same outlet the approval applies the address to), so a reviewer queue/export
   * that reads `outlets[0].address*` sees the PROPOSED address, not stale. Other outlets + fields preserved.
   */
  private overlayProposedIdentity<T extends object>(
    partner: T | null,
    proposedPartner: Prisma.JsonValue | null | undefined,
    // The RAW (never display-hidden) live partner — effectiveProposedPayout judges a staged rail's
    // completeness over it, exactly as the apply does. Defaults to `partner` (un-hidden callers).
    rawLivePartner: object | null = partner,
  ): T | null {
    if (!partner || !proposedPartner || typeof proposedPartner !== 'object' || Array.isArray(proposedPartner)) {
      return partner;
    }
    const cur = partner as Record<string, unknown>;
    // VPA safeguard: present EXACTLY what approval applies (effectiveProposedPayout — the SAME helper
    // the apply uses): a legacy draft's locked payout echoes are dropped (→ live value shown), and the
    // rail a new draft sets clears the other rail. Re-KYC flags come from the primary outlet (outlets[0],
    // the outlet the approval reads them from).
    const firstOutlet = Array.isArray(cur.outlets) ? (cur.outlets[0] as Record<string, unknown> | undefined) : undefined;
    const { proposal: prop, clears } = effectiveProposedPayout(
      proposedPartner as Record<string, unknown>,
      firstOutlet?.reKycFlags,
      rawLivePartner as Record<string, unknown> | null,
    );
    const pick = (k: string): unknown =>
      typeof prop[k] === 'string' && (prop[k] as string).length > 0 ? prop[k] : cur[k];

    // Overlay the staged address onto the PRIMARY outlet (outlets[0]) so bulk/queue/Excel review
    // surfaces (which read outlets[0].address*) show what's being approved, not the stale address.
    const outlets = cur.outlets;
    const overlaidOutlets =
      Array.isArray(outlets) && outlets.length > 0
        ? [
            {
              ...(outlets[0] as Record<string, unknown>),
              addressLine1: pick('addressLine1'),
              city: pick('city'),
              state: pick('state'),
              pincode: pick('pincode'),
            },
            ...outlets.slice(1),
          ]
        : outlets;

    return {
      ...cur,
      ...(overlaidOutlets !== undefined ? { outlets: overlaidOutlets } : {}),
      businessName: pick('businessName'),
      ownerName: pick('ownerName'),
      phone: pick('phone'),
      // §6.1: a PRESENT `gstNumber: null` is an explicit CLEAR (flag-ON re-KYC to a non-GST registration document)
      // → shown as cleared ("<old> → —"). Legacy proposals never carry null → pick() exactly as before.
      gstNumber: 'gstNumber' in prop && prop.gstNumber === null ? null : pick('gstNumber'),
      panNumber: pick('panNumber'),
      bankName: pick('bankName'),
      bankAccountNumber: pick('bankAccountNumber'),
      bankAccountHolder: pick('bankAccountHolder'),
      ifscCode: pick('ifscCode'),
      upiId: pick('upiId'),
      // Present key (value or explicit null) wins, else the live value — mirrors the apply.
      upiCaptureMethod:
        'upiCaptureMethod' in prop ? asUpiCaptureMethod(prop.upiCaptureMethod) : (cur.upiCaptureMethod ?? null),
      paymentMode: pick('paymentMode'),
      // VPA safeguard: show the EFFECTIVE post-approval rails — the rail this re-KYC sets clears the
      // other one at apply, so the reviewer never sees a stale rail. Empty for legacy/payout-locked drafts.
      ...clears,
    } as T;
  }

  /**
   * R10 — the rail a re-KYC APPROVAL will actually CLEAR on the live partner: the OTHER rail of the
   * proposal's effective (explicit, complete) payoutRail — via effectiveProposedPayout, the SAME
   * helper the apply uses — but only when the LIVE partner holds a non-empty value in one of the
   * columns that clear nulls. Null when no rail is set (legacy / in-rail / payout-locked draft,
   * brand-new KYC) or the cleared rail is already empty. Pass the RAW (un-hidden) live partner.
   */
  private removedRailFor(
    livePartner: object | null | undefined,
    proposedPartner: Prisma.JsonValue | null | undefined,
  ): PayoutRail | null {
    if (!livePartner || !proposedPartner || typeof proposedPartner !== 'object' || Array.isArray(proposedPartner)) {
      return null;
    }
    const live = livePartner as Record<string, unknown>;
    const firstOutlet = Array.isArray(live.outlets) ? (live.outlets[0] as Record<string, unknown> | undefined) : undefined;
    const { rail, clears } = effectiveProposedPayout(
      proposedPartner as Record<string, unknown>,
      firstOutlet?.reKycFlags,
      live,
    );
    if (!rail) return null;
    // upiCaptureMethod is provenance metadata, not a rail value — a lone method never counts.
    const removesSomething = Object.keys(clears).some(
      (k) => k !== 'upiCaptureMethod' && typeof live[k] === 'string' && (live[k] as string).trim() !== '',
    );
    return removesSomething ? (rail === 'upi' ? 'bank' : 'upi') : null;
  }

  /**
   * Resolves the initial KYC status and escalation note by walking the real
   * SalesUser reporting tree upward from the submitter's record.
   *
   * Algorithm:
   *   1. Find the submitter's SalesUser (tenant-scoped, not soft-deleted).
   *      If none (non-sales role: GIFSY_ADMIN, RETAILER, etc.) → SUBMITTED, null.
   *   2. Walk reportingToId upward (max 10 hops, cycle-safe). Skip any manager
   *      that is inactive (isActive=false) OR soft-deleted (deletedAt != null).
   *   3. The first ACTIVE manager found → map their hierarchyLevel.code to a
   *      KycStatus via statusForApproverCode (SO→PENDING_SO, ASM→PENDING_ASM,
   *      RSM/ZNM/NSM→PENDING_RSM).
   *   4. escalatedFrom: if one or more intermediate managers were skipped, set it
   *      to the FIRST skipped level code (matches legacy detectEscalation intent).
   *   5. Fallback when no active manager found up the entire chain:
   *      PENDING_RSM_APPROVAL (routes to the top of the known bucket rather than
   *      silently dropping the submission into SUBMITTED). escalatedFrom is set to
   *      the first skipped level code if any skips occurred, else null.
   *
   * Every Prisma query is scoped to `user.clientId` to prevent cross-tenant reads.
   * The walk is bounded to MAX_HOPS to avoid infinite loops on cyclic data.
   */
  private async resolveInitialRouting(
    user: JwtPayload,
  ): Promise<{ status: string; escalatedFrom: string | null }> {
    const MAX_HOPS = HIERARCHY_MAX_HOPS; // F6: one shared bound for every upward walk

    // Step 1: find the submitter's own SalesUser.
    const submitterSalesUser = await this.prisma.salesUser.findFirst({
      where: {
        userId: user.sub,
        clientId: user.clientId,
        deletedAt: null,
      },
      select: {
        id: true,
        reportingToId: true,
      },
    });

    // Non-sales submitter (GIFSY_ADMIN, RETAILER, etc.) → plain SUBMITTED.
    if (!submitterSalesUser) {
      return { status: 'SUBMITTED', escalatedFrom: null };
    }

    // Step 2–4: walk the reporting chain upward.
    let currentId: string | null = submitterSalesUser.reportingToId;
    let firstSkippedCode: string | null = null;
    let hops = 0;
    const visitedIds = new Set<string>();

    while (currentId && hops < MAX_HOPS) {
      if (visitedIds.has(currentId)) break; // cycle guard
      visitedIds.add(currentId);
      hops++;

      const manager = await this.prisma.salesUser.findFirst({
        where: {
          id: currentId,
          clientId: user.clientId,
        },
        select: {
          id: true,
          isActive: true,
          deletedAt: true,
          reportingToId: true,
          hierarchyLevel: { select: { code: true } },
          user: { select: { name: true, phone: true, status: true } },
        },
      });

      if (!manager) break; // dangling reference — stop walking

      // Vacant logins (owner-approved PLATFORM-WIDE 2026-12-22): a manager whose login can never act — no real phone
      // (sign-in is by phone OTP), not ACTIVE, or named "Vacant" — is a vacant level too ("if the number is blank we
      // skip to the senior manager"). Same rule as firstActiveApproverId (loadSalesHierarchy → vacantLogin).
      const isInactive = !manager.isActive || manager.deletedAt != null || isVacantLogin(manager.user);

      if (isInactive) {
        // Record the first skipped level for the escalation note.
        if (firstSkippedCode === null) {
          firstSkippedCode = manager.hierarchyLevel.code;
        }
        currentId = manager.reportingToId;
        continue;
      }

      // Active manager found — resolve status.
      const status = statusForApproverCode(manager.hierarchyLevel.code);
      return { status, escalatedFrom: firstSkippedCode };
    }

    // Step 5: no active manager found up the chain → escalate to RSM bucket.
    return { status: 'PENDING_RSM_APPROVAL', escalatedFrom: firstSkippedCode };
  }

  /**
   * Multi-stage approval climb. From the APPROVER (a sales manager who just approved), walk the
   * reporting chain upward and return the FIRST ACTIVE manager's hierarchy level code — i.e. the
   * NEXT required sales approver. Skips inactive / soft-deleted managers (same escalation as
   * resolveInitialRouting). Returns null when no active manager remains above the approver.
   *
   * Used ONLY when the tenant's `multiLevelApproval` flag is ON (Bajaj). A PENDING_SO_APPROVAL
   * status exists only for an ISR submission; after the SO approves, this yields the ASM (or RSM
   * if the ASM is vacant) that the submission must climb to before Gifsy. For every other tenant
   * (flag off) the caller skips this and the flow stays single-stage (byte-identical for Deoleo).
   */
  /**
   * Whether the tenant uses multi-stage sales approval (Bajaj, via the `multiLevelApproval` feature).
   * Reads the cached tenant config. On a resolve ERROR it LOGS and falls back to single-stage (false)
   * rather than silently swallowing — so a transient failure (a) is traceable and (b) degrades
   * CONSISTENTLY: both the first-approve climb and the routed-approver check call this one helper, so
   * they never disagree (which could otherwise strand a submission). Single source of truth for the gate.
   */
  private async isMultiLevelApproval(clientId: string): Promise<boolean> {
    try {
      const cfg = await this.tenant.resolveClient(clientId);
      const features = (cfg.features ?? {}) as unknown as Record<string, unknown>;
      return features.multiLevelApproval === true;
    } catch (e) {
      this.logger.error(
        `multiLevelApproval resolve failed for tenant ${clientId}; falling back to single-stage approval. ` +
          (e instanceof Error ? e.message : String(e)),
      );
      return false;
    }
  }

  /**
   * Whether the tenant fast-tracks a resubmission after a GIFSY rejection straight to Gifsy (Bajaj, via the
   * `gifsyRejectFastTrack` feature; default OFF → every other tenant incl. Deoleo routes exactly as before).
   * Reads the cached tenant config; on a resolve ERROR it LOGS a warning and fails SAFE to OFF (the normal
   * manager route — never skips an approval by accident).
   */
  private async isGifsyRejectFastTrack(clientId: string): Promise<boolean> {
    try {
      const cfg = await this.tenant.resolveClient(clientId);
      const features = (cfg.features ?? {}) as unknown as Record<string, unknown>;
      return features[KYC_FAST_TRACK_FEATURE] === true;
    } catch (e) {
      this.logger.warn(
        `${KYC_FAST_TRACK_FEATURE} resolve failed for tenant ${clientId}; falling back to the normal manager route. ` +
          (e instanceof Error ? e.message : String(e)),
      );
      return false;
    }
  }

  /**
   * Bajaj Sub-D ASM declaration — whether the caller's export scope holds a Bajaj outlet type under the SUBSTOCKIST
   * policy (→ the trailing "ASM Declaration" column). Tenant-pinned caller → their tenant must be Bajaj; an un-assumed
   * Gifsy → the Bajaj tenant. ONE query. A Deoleo-pinned scope never queries (false). On a read ERROR it fails OPEN
   * (true): the scope already includes Bajaj, an extra column is harmless, while hiding the declaration would be a
   * silent pass-through.
   */
  async asmDeclarationInScope(user: JwtPayload): Promise<boolean> {
    const clientId = platformWide(user) ? BAJAJ_SLUG : user.clientId;
    if (!asmDeclarationApplies(clientId, SUBSTOCKIST_POLICY)) return false;
    try {
      const cfg = await this.prisma.outletTypeClientConfig.findFirst({
        where: { clientId, kycPolicy: SUBSTOCKIST_POLICY },
        select: { id: true },
      });
      return !!cfg;
    } catch (e) {
      this.logger.warn(`ASM declaration scope check failed (${clientId}); showing the column. ${e instanceof Error ? e.message : String(e)}`);
      return true;
    }
  }

  /**
   * D2 — whether ANY tenant in this caller's KYC read scope has `gifsyRejectFastTrack` ON, i.e. whether KYC read
   * responses / exports carry the `fastTrack` marker (+ the export "Routing" column) at all. Flag-off scopes (Deoleo)
   * get byte-identical JSON/files: no key, no column, and the marker loader never runs.
   *   - `recordClientId` given (a single record, e.g. GET /kyc/:id) → decided by THAT record's tenant;
   *   - an assumed GIFSY / CLIENT_ADMIN / any tenant-pinned caller → their (assumed) tenant;
   *   - an un-assumed GIFSY (platform-wide read) → true iff ANY tenant has the flag (the scope is every tenant).
   * On a read ERROR it warns and fails OPEN (true): showing a `fastTrack: null` key is harmless, while hiding a real
   * skip would be a silent pass-through.
   */
  async fastTrackInScope(user: JwtPayload, recordClientId?: string | null): Promise<boolean> {
    const clientId = recordClientId || (platformWide(user) ? null : user.clientId);
    try {
      if (clientId) {
        const cfg = await this.tenant.resolveClient(clientId);
        return hasFastTrackFeature(cfg?.features);
      }
      const clients = await this.prisma.client.findMany({ select: { features: true } });
      return Array.isArray(clients) && clients.some((c) => hasFastTrackFeature(c.features));
    } catch (e) {
      this.logger.warn(
        `${KYC_FAST_TRACK_FEATURE} scope check failed (${clientId ?? 'all tenants'}); including the fast-track marker. ` +
          (e instanceof Error ? e.message : String(e)),
      );
      return true;
    }
  }

  /**
   * The caller's live (non-deleted) SalesUser in this tenant + their reporting subtree (self + every descendant), from
   * ONE tenant-scoped read. null when the caller has no live SalesUser (admin / partner / soft-deleted rep).
   * G3: the read INCLUDES soft-deleted nodes so the downline walk passes THROUGH a deleted middle manager (an ASM
   * above a deleted SO keeps that SO's ISRs) — the same rule as the sales outlet picker (SalesService.getMyOutlets).
   * Deleted nodes are never team members themselves, and the caller must be live.
   */
  private async callerSalesTeam(user: JwtPayload): Promise<{ salesUserId: string; team: Set<string> } | null> {
    const nodes = await this.tenantHierarchy(user);
    const me = nodes.find((n) => n.userId === user.sub && n.deletedAt == null);
    if (!me) return null;
    return { salesUserId: me.id, team: descendantSalesUserIds(me.id, nodes) };
  }

  /**
   * A1 (PLATFORM-WIDE, owner-approved) — who may act on an outlet (file a KYC, mark "Not interested", send / verify
   * the consent OTP). Deny by default:
   *   - ADMINS (isAdmin: GIFSY_ADMIN / GIFSY_STAFF / CLIENT_ADMIN) → allowed, unchanged;
   *   - PARTNER logins (isPartnerLoginRole: SSS / WHOLESALER / SUB_STOCKIST) → ONLY their OWN outlet/partner
   *     (ChannelPartner.userId = the caller), tenant-scoped (R1);
   *   - SALES callers (a live SalesUser row, or any SALES_* role) → ONLY an outlet ACTIVELY assigned
   *     (SalesUserAssignment, unassignedAt null) to them or someone in their downline; a SALES_* role WITHOUT a live
   *     SalesUser row is refused, never waved through;
   *   - every OTHER role (MIS_USER, VENDOR, anything else) → refused (R1).
   * Target: `{ outletId }` → that outlet; `{ partnerId }` → the partner OR any of its (tenant, non-deleted) outlets.
   * (Only the sales app calls these endpoints — platform/src/app/sales/kyc/new.)
   */
  private async assertOutletAssignedToCallerTeam(
    user: JwtPayload,
    target: { outletId: string } | { partnerId: string },
  ): Promise<void> {
    if (this.isAdmin(user.role)) return;
    const notAssigned = "This outlet isn't assigned to you or your team.";
    if (isPartnerLoginRole(user.role)) {
      const owned =
        'outletId' in target
          ? await this.prisma.outlet.count({
              where: { id: target.outletId, clientId: user.clientId, deletedAt: null, partner: { userId: user.sub } },
            })
          : await this.prisma.channelPartner.count({
              where: { id: target.partnerId, clientId: user.clientId, userId: user.sub },
            });
      if (!owned) throw new ForbiddenException(notAssigned);
      return;
    }
    const caller = await this.callerSalesTeam(user);
    // Not a sales user (MIS_USER, VENDOR, a SALES_* role with no live SalesUser row, anything else) → refused.
    if (!caller) throw new ForbiddenException(notAssigned);
    const team = Array.from(caller.team);
    const rows = await this.prisma.salesUserAssignment.findMany({
      where:
        'outletId' in target
          ? { outletId: target.outletId, unassignedAt: null, salesUserId: { in: team } }
          : {
              unassignedAt: null,
              salesUserId: { in: team },
              OR: [
                { partnerId: target.partnerId, partner: { clientId: user.clientId } },
                { outlet: { partnerId: target.partnerId, clientId: user.clientId, deletedAt: null } },
              ],
            },
      select: { salesUserId: true },
    });
    if (!Array.isArray(rows) || !rows.some((r) => caller.team.has(r.salesUserId))) {
      throw new ForbiddenException(notAssigned);
    }
  }

  /**
   * G2 (PLATFORM-WIDE, owner-approved 2026-11-17) — what the consent / OTP gate checks for a submission:
   *   - `outletId` recorded (every submission created since the column was added) → THAT outlet. A multi-outlet
   *     partner's other outlets no longer count: a rep who still holds O2 cannot consent an O1 draft once O1 was
   *     reassigned away;
   *   - legacy row (`outletId` null) with a partner → the old partner-level check (any outlet of the partner);
   *   - neither → null (no gate, unchanged).
   */
  private consentGateTarget(submission: {
    outletId?: string | null;
    partnerId: string | null;
  }): { outletId: string } | { partnerId: string } | null {
    if (submission.outletId) return { outletId: submission.outletId };
    if (submission.partnerId) return { partnerId: submission.partnerId };
    return null;
  }

  /**
   * GIFSY-reject fast-track eligibility for a DRAFT about to be routed at consent (see kyc-fast-track.helper.ts
   * for the full business rule). Returns the previous submission + its Gifsy-rejection time when the KYC must
   * go STRAIGHT to PENDING_GIFSY, else null (→ the normal resolveInitialRouting route, `routedStatus`).
   *
   * Gates, cheapest first:
   *   1. the NEW submission's variant (SO Declaration always goes via managers — the ASM must re-sign) + a partner;
   *   2. B2 — the normal route would have gone to a sales MANAGER (`routedStatus` = PENDING_*_APPROVAL). A non-sales
   *      submitter (CLIENT_ADMIN, partner login, soft-deleted sales user) routes to SUBMITTED → never fast-tracked;
   *   3. the tenant flag (fail-safe OFF);
   *   4. the partner's most recently ROUTED prior submission was rejected by Gifsy after the managers (B3/B4);
   *   5. B1 — the submitter is the outlet's CURRENT active assignee, or a manager above that assignee. Any rep can
   *      file a KYC for any outlet in the tenant, so without this a rep from another territory could ride an old
   *      rejection with no manager ever seeing it. An outlet reassigned to a new rep fast-tracks for the NEW assignee.
   *      (The A1/R2 gate at the top of consent() already refuses an unassigned SALES submitter; this check stays as
   *      defence in depth — e.g. a reassignment between the gate and here — and is what keeps it fast-track-specific.)
   * B5: any lookup ERROR in 4–5 → warn + null (the normal route; the KYC is never left in DRAFT by this).
   *
   * KEY = partnerId (the OUTLET's ChannelPartner), not the rep and not the outlet row: every KycSubmission is filed
   * ABOUT a partner; a resubmission after a rejection takes the `outlet.partnerId` (re-KYC) branch of create() → the
   * SAME partnerId; group child outlets each get their OWN partner, so siblings never share a key.
   */
  private async resolveGifsyRejectFastTrack(
    user: JwtPayload,
    submission: {
      id: string; partnerId: string | null; kycVariant?: string | null; kycPolicy?: string | null; outletId?: string | null;
    },
    routedStatus: string,
  ): Promise<{ previousSubmissionId: string; previousRejectedAt: Date } | null> {
    if (submission.kycVariant === 'SO_DECLARATION') return null;
    // Bajaj Sub-D (SUBSTOCKIST-KYC.md §5.1): never skip the managers when a declaration is needed — every submission (a
    // resubmission after a Gifsy rejection included) must get a NEW ASM declaration at the approver step.
    if (await this.asmDeclarationNeeded(user.clientId, submission)) return null;
    if (!submission.partnerId) return null;
    if (!/^PENDING_[A-Z]+_APPROVAL$/.test(routedStatus)) return null; // B2
    const clientId = user.clientId;
    const partnerId = submission.partnerId;
    if (!(await this.isGifsyRejectFastTrack(clientId))) return null;

    try {
      // B4: the partner's most recently ROUTED prior submission (submittedAt = the consent/routing moment; nulls
      // last, then createdAt, id). Excludes this submission and every DRAFT. Tenant-scoped via the partner.
      const prior = await this.prisma.kycSubmission.findFirst({
        where: { partnerId, id: { not: submission.id }, status: { not: 'DRAFT' }, partner: { clientId } },
        orderBy: [{ submittedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          status: true,
          // B3: the FULL history (the walk-back needs the rejected→rejected chain), oldest first.
          statusHistory: {
            select: { fromStatus: true, toStatus: true, createdAt: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
      });
      if (!prior) return null;
      const rejection = gifsyRejectionAfterManagers(prior, prior.statusHistory);
      if (!rejection) return null;

      // B1: submitter = the current active assignee, or above them in the reporting chain.
      const submitter = await this.callerSalesTeam(user);
      if (!submitter) return null;
      const assignments = await this.prisma.salesUserAssignment.findMany({
        where: {
          unassignedAt: null,
          salesUser: { clientId, deletedAt: null },
          OR: [
            { partnerId, partner: { clientId } },
            { outlet: { partnerId, clientId, deletedAt: null } },
          ],
        },
        select: { salesUserId: true },
      });
      const covered = Array.isArray(assignments) && assignments.some((a) => submitter.team.has(a.salesUserId));
      if (!covered) return null;

      return { previousSubmissionId: prior.id, previousRejectedAt: rejection.rejectedAt };
    } catch (e) {
      this.logger.warn(
        `${KYC_FAST_TRACK_FEATURE} eligibility lookup failed for submission ${submission.id}; taking the normal route. ` +
          (e instanceof Error ? e.message : String(e)),
      );
      return null;
    }
  }

  /**
   * K1 — the consenting submitter's reporting chain right now (direct manager upward, deleted managers
   * included, bounded + cycle-safe), from the request's single hierarchy read. [] for a non-sales submitter.
   */
  private async submitterManagerChainFor(user: JwtPayload): Promise<string[]> {
    const nodes = await this.tenantHierarchy(user);
    const me = nodes.find((n) => n.userId === user.sub && n.deletedAt == null);
    return me ? managerChainOf(me.id, nodes) : [];
  }

  private async resolveNextActiveManagerLevel(
    approverUserId: string,
    clientId: string,
  ): Promise<string | null> {
    const MAX_HOPS = HIERARCHY_MAX_HOPS; // F6: one shared bound for every upward walk
    const approver = await this.prisma.salesUser.findFirst({
      where: { userId: approverUserId, clientId, deletedAt: null },
      select: { reportingToId: true },
    });
    let currentId: string | null = approver?.reportingToId ?? null;
    let hops = 0;
    const visited = new Set<string>();
    while (currentId && hops < MAX_HOPS) {
      if (visited.has(currentId)) break; // cycle guard
      visited.add(currentId);
      hops++;
      const manager = await this.prisma.salesUser.findFirst({
        where: { id: currentId, clientId },
        select: {
          isActive: true,
          deletedAt: true,
          reportingToId: true,
          hierarchyLevel: { select: { code: true } },
          user: { select: { name: true, phone: true, status: true } },
        },
      });
      if (!manager) break; // dangling reference
      // Vacant logins (2026-12-22): a login that can never act is a vacant level (same rule as routing).
      if (!manager.isActive || manager.deletedAt != null || isVacantLogin(manager.user)) {
        currentId = manager.reportingToId; // skip vacant level
        continue;
      }
      return manager.hierarchyLevel.code; // next active manager (the ASM ceiling, or RSM if ASM vacant)
    }
    return null;
  }

  /**
   * Resolve the calling sales user's reporting subtree (Q4 — a manager sees the
   * WHOLE downline's KYC). Returns the caller's SalesUser.id plus the User.ids of
   * every sales user in their subtree (self + all descendants), so list/view can
   * scope by submitter in one query. Returns null when the caller is not a sales
   * user (e.g. a partner owner) — those callers fall back to "own submissions only".
   * Tenant-scoped throughout.
   */
  private async resolveSalesScope(
    user: JwtPayload,
  ): Promise<{
    callerSalesUserId: string;
    /** LIVE submitters in the caller's subtree (self + descendants, walked through deleted managers). */
    subtreeUserIds: string[];
    subtreeSalesUserIds: Set<string>;
    /** O1 legacy: REMOVED submitters reached through the CURRENT links (used only when no snapshot exists). */
    removedReachedUserIds: Set<string>;
    /** Every REMOVED sales user's login id in the tenant (a snapshot row is matched by its chain instead). */
    removedUserIds: Set<string>;
    /** REMOVED sales user's login id → their SalesUser.id (the KYC-list member filter's filing-time keys). */
    removedSalesIdByUserId: Map<string, string>;
    /** The KYC-list WHERE for this caller's submitter scope (live subtree + removed submitters, K1). */
    submitterWhere: Prisma.KycSubmissionWhereInput;
  } | null> {
    const caller = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true },
    });
    if (!caller) return null;

    // G3: include soft-deleted nodes so the walk passes THROUGH a deleted middle manager (same rule as
    // callerSalesTeam + the sales outlet picker); descendantSalesUserIds never returns a deleted node.
    const nodes = await this.tenantHierarchy(user);
    const subtree = descendantSalesUserIds(caller.id, nodes);
    const subtreeUserIds = nodes.filter((n) => subtree.has(n.id)).map((n) => n.userId);
    // O1 + K1 (owner 2026-11-18): a KYC filed by a rep REMOVED afterwards stays with the managers that rep had
    // WHEN IT WAS FILED — the submission's `submitterManagerChain` snapshot (taken at consent routing). A row
    // with no snapshot (legacy / pre-column) falls back to the CURRENT links (the walk through deleted nodes).
    // Live submitters are unchanged. Membership / assignment scope (`subtree`) never includes a deleted node.
    const reachedWithRemoved = descendantSalesUserIds(caller.id, nodes, { includeDeleted: true });
    const removed = nodes.filter((n) => n.deletedAt != null);
    const removedReachedUserIds = new Set(removed.filter((n) => reachedWithRemoved.has(n.id)).map((n) => n.userId));
    const removedUserIds = new Set(removed.map((n) => n.userId));
    const submitterWhere: Prisma.KycSubmissionWhereInput =
      removedUserIds.size === 0
        ? { userId: { in: subtreeUserIds } } // no removed reps in the tenant → byte-identical to before
        : {
            OR: [
              { userId: { in: subtreeUserIds } },
              ...(removedReachedUserIds.size
                ? [{ userId: { in: [...removedReachedUserIds] }, submitterManagerChain: { isEmpty: true } }]
                : []),
              { userId: { in: [...removedUserIds] }, submitterManagerChain: { has: caller.id } },
            ],
          };
    return {
      callerSalesUserId: caller.id,
      subtreeUserIds,
      subtreeSalesUserIds: subtree,
      removedReachedUserIds,
      removedUserIds,
      removedSalesIdByUserId: new Map(removed.map((n) => [n.userId, n.id])),
      submitterWhere,
    };
  }

  /**
   * Guard a single-submission READ (getOne/ledger): a non-admin caller who is not
   * the submitter may view ONLY if the submitter is in their sales subtree (their
   * own downline). A sales manager who is NOT in the submitter's reporting chain —
   * or a partner (no SalesUser) — gets Forbidden. (Owner: "some other SO who is not
   * the reporting manager of the XSR cannot view anything about the outlet.")
   */
  private async assertCanViewSubmission(
    user: JwtPayload,
    submitterUserId: string,
    partnerId?: string | null,
    outletId?: string | null,
    /** K1: the submission's `submitterManagerChain` snapshot (empty = legacy / none). */
    submitterManagerChain: string[] = [],
  ): Promise<void> {
    if (this.canReadTenantWide(user.role)) return; // admins/Gifsy + MIS read tenant-wide
    if (submitterUserId === user.sub) return; // own submission
    const scope = await this.resolveSalesScope(user);
    if (!scope) {
      throw new ForbiddenException('Forbidden'); // partner / non-sales caller → own-only
    }
    // Path A — the submitter is in the caller's reporting subtree (the historical rule). O1/K1: a REMOVED
    // submitter belongs to the managers in the submission's snapshot chain (legacy: the current links).
    if (scope.subtreeUserIds.includes(submitterUserId)) return;
    if (scope.removedUserIds.has(submitterUserId)) {
      const chain = submitterManagerChain ?? [];
      if (chain.length > 0 ? chain.includes(scope.callerSalesUserId) : scope.removedReachedUserIds.has(submitterUserId)) {
        return;
      }
    }
    // Path B (reassignment-aware) — the submission's OUTLET is CURRENTLY assigned
    // (active SalesUserAssignment, unassignedAt null) to a sales user in the caller's
    // subtree. This aligns "can view detail" with "can see in the list" (buildOutlets):
    // after an outlet is reassigned to a new rep, the new rep's manager sees it in the
    // list and must be able to open it, even though the ORIGINAL submitter is in a
    // different branch. An UNRELATED SO (neither submitter-chain nor current-assignee-
    // chain) still falls through to Forbidden below. Tenant-scoped via outlet.clientId.
    // R5 (PLATFORM-WIDE, owner-approved 2026-11-17): OUTLET-level when the submission records its outlet
    // (G2 `outletId`) — only THAT outlet's active assignment counts, so a rep holding O2 of a multi-outlet
    // owner can no longer open the KYC filed for O1. Legacy rows (`outletId` null) keep the partner-level
    // rule. The routed approver is unaffected: they sit in the submitter's chain → Path A above. The
    // subtree walks THROUGH soft-deleted managers (resolveSalesScope → loadSalesHierarchy).
    const outletScope = outletId
      ? { id: outletId, clientId: user.clientId }
      : partnerId
        ? { partnerId, clientId: user.clientId }
        : null;
    if (outletScope) {
      const activeAssignment = await this.prisma.salesUserAssignment.findFirst({
        where: {
          unassignedAt: null,
          salesUserId: { in: Array.from(scope.subtreeSalesUserIds) },
          // Outlet carries its own tenant tag (clientId) — scope to this tenant so the
          // assignment lookup can never cross a tenant boundary.
          outlet: outletScope,
        },
        select: { id: true },
      });
      if (activeAssignment) return;
    }
    throw new ForbiddenException('Forbidden');
  }

  /**
   * "Follow the LIVE hierarchy" (owner 2026-12-22, PLATFORM-WIDE approved) — guard a first-approval / rejection
   * ACTION: only the submission's LIVE approver may act — the person the reporting chain points to NOW
   * (kyc-live-approver.ts: single-stage → the first live manager above the submitter; multi-level → the first live
   * manager above the LAST field approver of this cycle; vacant logins / deleted / inactive levels skipped; a removed
   * submitter's snapshot chain K1). The STORED level (PENDING_SO/ASM/RSM) no longer vetoes them, and nobody else may act
   * (a wrong-branch manager, a same-role peer, a manager above the live approver). Admins/Gifsy are not subject to
   * this (they act via their own queues). Returns the live approval (its level is what gets stored).
   */
  /**
   * Live approvals ("follow the live hierarchy", 2026-12-22) for field-stage rows of ANY tenant (a platform-wide Gifsy
   * read spans tenants) — grouped by the submitter's tenant; the caller's own tenant reuses the request's hierarchy.
   */
  private async liveApprovalsFor(
    user: JwtPayload,
    rows: Array<LiveApprovalSubmission & { clientId: string | null | undefined }>,
  ): Promise<Map<string, LiveApproval>> {
    const out = new Map<string, LiveApproval>();
    const byTenant = new Map<string, LiveApprovalSubmission[]>();
    for (const r of rows) {
      if (!r.clientId || !isFieldApprovalStatus(r.status)) continue;
      const arr = byTenant.get(r.clientId) ?? [];
      arr.push(r);
      byTenant.set(r.clientId, arr);
    }
    for (const [clientId, subs] of byTenant) {
      const m = await resolveLiveApprovals(this.prisma, clientId, subs, {
        nodes: () => (clientId === user.clientId ? this.tenantHierarchy(user) : loadSalesHierarchy(this.prisma, clientId)),
        multiLevel: () => this.isMultiLevelApproval(clientId),
      });
      for (const [k, v] of m) out.set(k, v);
    }
    return out;
  }

  /**
   * The caller's own live SalesUser id (null for a non-sales caller) — `canAct` compares it with the live approver.
   * Only a SALES login can first-approve, so other roles never resolve one.
   */
  private async callerSalesUserId(user: JwtPayload): Promise<string | null> {
    if (!String(user.role ?? '').startsWith('SALES')) return null;
    const nodes = await this.tenantHierarchy(user);
    return nodes.find((n) => n.userId === user.sub && n.deletedAt == null)?.id ?? null;
  }

  /**
   * The read-side fields of a live approval: names only for staff (I3 — an outlet-owner login gets none). `canAct` =
   * the caller IS the live approver (exactly what assertLiveApprover accepts) — the sales screens drive the Approve /
   * Reject buttons and the "Approval Pending" queue from it, never from role-vs-status.
   */
  private liveApprovalView(live: LiveApproval | undefined, canSeeNames: boolean, callerSalesUserId: string | null = null) {
    if (!live || !canSeeNames) return {};
    const canAct = !!callerSalesUserId && live.approverSalesUserId === callerSalesUserId;
    if (live.noActiveApprover) {
      return { canAct: false, noActiveApprover: true as const, awaitingMessage: NO_ACTIVE_APPROVER_MESSAGE, awaitingApprover: null };
    }
    return {
      canAct,
      awaitingApprover: { name: live.approverName, level: live.approverLevelName },
    };
  }

  private async assertLiveApprover(
    user: JwtPayload,
    submission: { id: string; status: string; userId: string; submitterManagerChain?: string[] | null },
  ): Promise<LiveApproval> {
    const forbidden = () => new ForbiddenException('Only the submitting rep’s reporting manager can approve this KYC.');
    const caller = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true },
    });
    if (!caller) throw forbidden();
    const live = (
      await resolveLiveApprovals(this.prisma, user.clientId, [submission], {
        nodes: () => this.tenantHierarchy(user),
        multiLevel: () => this.isMultiLevelApproval(user.clientId),
      })
    ).get(submission.id);
    if (!live || !live.approverSalesUserId || live.approverSalesUserId !== caller.id) throw forbidden();
    return live;
  }

  /**
   * The SINGLE KYC notification fan-out. Routes a user-facing KYC lifecycle event to the bell
   * feed (IN_APP) + PUSH for the submitter/rep (unchanged) AND — for events with a per-tenant
   * paid-channel contract (KYC_APPROVED / KYC_SUBMITTED-equivalent / KYC_UNDER_REVIEW /
   * KYC_REJECTED) — to the config-driven SMS + WhatsApp channels addressed to the OUTLET OWNER
   * (name/phone/program resolved from the partner). Fire-and-forget: never throws into the KYC
   * request/tx (callers already invoke it post-commit).
   *
   * Behaviour-neutral for Deoleo's LIVE approval WhatsApp: KYC_APPROVED resolves through
   * NotificationTemplatesService whose DEFAULT (no DB row) for a WHATSAPP_KYC tenant is
   * mode WHATSAPP + template `deoleo_kyc_approval` + masterWhatsapp ON — the exact send as before.
   *
   * Owner context: pass it explicitly (from an approval intent's whatsapp* variables) OR pass
   * clientId+partnerId and notify() loads {ownerName, phone, primary programName} from the partner.
   */
  private async notify(opts: {
    userId: string;
    event: string;
    body: string;
    clientId?: string;
    partnerId?: string | null;
    reason?: string | null;
    ownerName?: string | null;
    ownerPhone?: string | null;
    programName?: string | null;
  }): Promise<void> {
    const routing = KYC_EVENT_ROUTING[opts.event];
    if (!routing) return; // unknown/non-user-facing event → write nothing (prior default)
    const url = '/sales/kyc';

    // Free-channel-only event (no per-tenant paid contract) → IN_APP + PUSH only, as before.
    if (!routing.eventKey) {
      await this.notifications
        .notifyUser({
          userId: opts.userId,
          event: opts.event,
          subject: routing.subject,
          body: opts.body,
          url,
          variables: opts.reason ? { reason: opts.reason } : undefined,
        })
        .catch(() => undefined);
      return;
    }

    // Config-driven event. Resolve the OWNER recipient for the paid channels (IN_APP + PUSH still
    // go to opts.userId — the submitter/rep — unchanged). If the owner context wasn't supplied,
    // load it once from the partner (tenant-scoped, best-effort).
    let ownerName = opts.ownerName ?? null;
    let ownerPhone = opts.ownerPhone ?? null;
    let programName = opts.programName ?? null;
    if (!ownerPhone && opts.clientId && opts.partnerId) {
      try {
        const partner = await this.prisma.channelPartner.findFirst({
          where: { id: opts.partnerId, clientId: opts.clientId },
          select: {
            ownerName: true,
            phone: true,
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              select: { programName: true },
              take: 1,
            },
          },
        });
        ownerName = ownerName ?? partner?.ownerName ?? null;
        ownerPhone = ownerPhone ?? partner?.phone ?? null;
        programName = programName ?? partner?.outlets?.[0]?.programName ?? null;
      } catch (e) {
        this.logger.warn(`[kyc-notify] owner-context load failed for partner ${opts.partnerId}: ${e}`);
      }
    }

    await this.notifications
      .notifyUserWithChannels({
        clientId: opts.clientId ?? '',
        userId: opts.userId,
        eventKey: routing.eventKey,
        recipientPhone: ownerPhone,
        vars: {
          ownerName: ownerName ?? 'Partner',
          programName: programName ?? '',
          reason: opts.reason ?? '',
        },
        subject: routing.subject,
        body: opts.body,
        url,
        event: opts.event,
      })
      .catch((e) => this.logger.warn(`[kyc-notify] ${opts.event} fan-out failed: ${e}`));
  }

  /**
   * HELD OPENING BALANCES — post-commit step after a KYC approval: apply the approved partner's held vendor balance
   * in its OWN transaction (held-balance-apply.runHeldForPartner). Best effort by contract: it never throws into the
   * approval response (a problem marks the row FAILED / leaves it for the retry sweep, loudly).
   */
  private async applyHeldAfterCommit(held: HeldPartnerRef | undefined, actorId: string): Promise<void> {
    if (!held) return;
    try {
      await runHeldForPartner(this.prisma, { ...held, trigger: 'KYC_APPROVAL', actorId });
    } catch (e) {
      this.logger.warn(`[held-opening-balances] post-approval apply for partner ${held.partnerId} deferred to the sweep: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Map a post-commit CommitNotifyIntent (its whatsapp* variables carry the owner context) to
   *  the notify() options object. Used by the approve + bulk-verify paths. */
  private intentToNotifyOpts(n: CommitNotifyIntent): Parameters<KycService['notify']>[0] {
    const v = (n.variables ?? {}) as Record<string, unknown>;
    return {
      userId: n.userId,
      event: n.event,
      body: n.body,
      clientId: (v.whatsappClientId as string | undefined) ?? undefined,
      ownerName: (v.whatsappOwnerName as string | null | undefined) ?? null,
      ownerPhone: (v.whatsappOwnerPhone as string | null | undefined) ?? null,
      programName: (v.whatsappProgramName as string | null | undefined) ?? null,
      reason: (v.reason as string | undefined) ?? (v.rejectedFields as string | undefined) ?? null,
    };
  }

  /**
   * Format a date as a readable "DD MMM YYYY" (e.g. "30 Jun 2026") for WhatsApp bodies.
   * Uses the canonical IST formatter — prod runs UTC, so reading .getDate()/.getMonth() off the raw
   * Date rendered the UTC wall-clock day (off-by-one in the 00:00–05:30 IST window) in the partner's
   * KYC-submitted WhatsApp message. formatDateIST gives the identical format, IST-correct.
   */
  private formatKycDate(d: Date): string {
    return formatDateIST(d);
  }

  /**
   * Create a ChannelPartner with a partnerCode that is unique per (clientId,
   * partnerCode). The code is derived deterministically from the outletCode
   * (CP-<outletCode>) and a numeric suffix is appended on a P2002 collision.
   * A P2002 on the (clientId, gstNumber) unique is surfaced as a clean
   * BadRequestException (never a 500).
   *
   * `userId` may be NULL — a grouped sibling that reuses the group's shared phone is
   * login-less (its owner login is the group's existing User, reached via the picker),
   * so it must NOT create a second User (User @@unique([clientId, phone])).
   *
   * GST group-aware uniqueness is now enforced up-front by checkGroupUniqueness in
   * create() (the old bare (clientId, gstNumber) pre-check was removed from here — it was
   * NOT group-aware and would wrongly block a legitimate sibling-shared GST). The P2002
   * catch below is retained ONLY as a race/DB-constraint safety net so a collision never
   * surfaces as a tx-aborting 500.
   */
  private async createPartnerWithUniqueCode(
    tx: Prisma.TransactionClient,
    args: {
      clientId: string;
      userId: string | null;
      outletCode: string;
      // DERIVED group key, set inline at create to avoid a NULL window before the outlets
      // trigger fires (null = ungrouped → hosts the (clientId,gst/pan) partial-unique index).
      groupId: string | null;
      // KYC classification INHERITED from an approved owner group (one registration/entity type per
      // organization) — set at create for a grouped child so it carries the lock immediately and the
      // compulsory approve gate passes with no reviewer pick. Null/undefined for ungrouped/first member.
      entityType?: EntityType | null;
      gstRegistrationType?: GstRegistrationType | null;
      details: {
        businessName: string;
        ownerName: string;
        phone: string;
        gstNumber?: string;
        panNumber?: string;
        bankName?: string;
        bankAccountNumber?: string;
        bankAccountHolder?: string;
        ifscCode?: string;
        upiId?: string;
        upiCaptureMethod?: string | null;
        paymentMode?: string;
      };
    },
  ): Promise<string> {
    // PRE-RESOLVE the partnerCode unique BEFORE the insert. A create that P2002s INSIDE a
    // $transaction aborts the WHOLE tx, so the old "retry on the next suffix" loop
    // could not work — the retry hit "current transaction is aborted" and surfaced
    // as a 500. We also must NOT branch on `e.meta.target` (empty/unreliable under
    // the Prisma pg driver adapter). So we resolve a collision-free code up front.
    // (GST uniqueness is now handled group-aware by checkGroupUniqueness in create().)

    // (clientId, partnerCode) unique → pick the first free CP-<outletCode>[-N].
    const base = `CP-${args.outletCode}`;
    const taken = new Set(
      (
        await tx.channelPartner.findMany({
          where: { clientId: args.clientId, partnerCode: { startsWith: base } },
          select: { partnerCode: true },
        })
      ).map((r) => r.partnerCode),
    );
    let partnerCode = base;
    for (let i = 1; taken.has(partnerCode) && i < 1000; i++) partnerCode = `${base}-${i}`;

    try {
      const created = await tx.channelPartner.create({
        data: {
          clientId: args.clientId,
          userId: args.userId,
          partnerCode,
          isActive: true,
          groupId: args.groupId,
          ...(args.entityType != null ? { entityType: args.entityType } : {}),
          ...(args.gstRegistrationType != null ? { gstRegistrationType: args.gstRegistrationType } : {}),
          ...args.details,
        },
        select: { id: true },
      });
      return created.id;
    } catch (e) {
      // Safety net for a race (a concurrent tx inserting the same gst/code/owner
      // between the pre-checks and this insert). Do NOT retry — the tx is already
      // aborted; a retried statement throws "current transaction is aborted".
      // Surface a clean 400 instead of a 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new BadRequestException(
          'This owner or GST number is already registered to another partner in this tenant.',
        );
      }
      throw e;
    }
  }

  /**
   * Insert the KycSubmission row. The duplicate-submission guard is scoped to the
   * resolved OUTLET partner (partnerId), NOT the rep, so a rep can have many
   * in-flight submissions across DIFFERENT outlets while a single outlet still
   * can't have two concurrent in-flight KYCs. `userId` stays the submitter/rep so
   * consent()/sendConsentOtp() ownership checks (submission.userId === user.sub)
   * keep passing for the rep.
   */
  private async createSubmissionRow(
    tx: Prisma.TransactionClient,
    args: {
      user: JwtPayload;
      dto: CreateKycDto;
      status: string;
      escalatedFrom: string | null;
      partnerId: string;
      // G2: the OUTLET this KYC is filed for (the tenant-resolved outlet of dto.outletId) — the consent / OTP
      // gate checks the assignment on THIS outlet, not on any outlet of a multi-outlet partner.
      outletId: string;
      inFlightStatuses: string[];
      // PROPOSED (new) identity/payout values PLUS the OUTLET ADDRESS {addressLine1, city, state,
      // pincode} for a re-KYC draft (undefined for a brand-new-outlet draft → column stays NULL).
      // Under the stage-at-approval model these are staged here and NOT written to the live
      // ChannelPartner/Outlet until Gifsy approval (applyBridgeOutcome).
      proposedPartner?: Prisma.InputJsonValue;
      // SO Declaration variant (Bajaj). Both undefined for STANDARD so the columns keep their
      // defaults (kycVariant → STANDARD via the DB default; declarationData/soSignatureKey → NULL).
      declarationData?: Prisma.InputJsonValue;
      soSignatureKey?: string;
      // Sub-Stockist KYC policy of the outlet type AT CREATE (undefined for STANDARD → DB default STANDARD).
      kycPolicy?: 'SUBSTOCKIST';
      // Outlet-master geo-fence outcome (Bajaj-only). All null for every non-gated tenant.
      geoFenceStatus?: 'OK' | 'UNVERIFIABLE' | null;
      geoFenceDistanceM?: number | null;
      geoFenceAccuracyM?: number | null;
      geoLockMs?: number | null;
    },
  ) {
    const { user, dto, status, escalatedFrom, partnerId, outletId, inFlightStatuses, proposedPartner, declarationData, soSignatureKey, kycPolicy, geoFenceStatus, geoFenceDistanceM, geoFenceAccuracyM, geoLockMs } = args;

    const existing = await tx.kycSubmission.findFirst({
      where: {
        partnerId,
        status: { in: inFlightStatuses as never },
      },
      select: { id: true, outletId: true, outlet: { select: { outletCode: true } } },
    });
    if (existing) {
      // Names the OUTLET (not the rep) — or, when it was filed via ANOTHER outlet of the same owner, says so (N1).
      // The sales outlets list's `pendingKyc` uses the same predicate, so the wizard refuses up-front; this stays the
      // authoritative backstop (kyc-pending.helper.ts).
      const via = existing.outletId && existing.outletId !== outletId ? existing.outlet?.outletCode ?? null : null;
      throw new BadRequestException(kycDuplicatePendingMessage(via));
    }

    return tx.kycSubmission.create({
      data: {
        userId: user.sub,
        partnerId,
        outletId,
        status: status as never,
        escalatedFrom: escalatedFrom ?? null,
        reviewerNotes: dto.reviewerNotes ?? null,
        addressNameMismatch: dto.addressNameMismatch ?? false,
        // undefined → Prisma omits the column → stays NULL (brand-new-outlet draft).
        proposedPartner: proposedPartner,
        // SO Declaration variant — all undefined for STANDARD → Prisma omits them → the DB defaults
        // apply (kycVariant STANDARD; declarationData/soSignatureKey NULL), keeping STANDARD identical.
        kycVariant: dto.kycVariant ?? undefined,
        declarationData: declarationData,
        soSignatureKey: soSignatureKey,
        // Sub-Stockist KYC: stored per submission so a later switch flip never changes this KYC (undefined → STANDARD).
        kycPolicy: kycPolicy,
        submittedAt: new Date(),

        boardPhotoLat: dto.boardPhotoGeo?.lat ?? null,
        boardPhotoLng: dto.boardPhotoGeo?.lng ?? null,
        boardPhotoGeoAccuracy: dto.boardPhotoGeo?.accuracy ?? null,
        boardPhotoGeoAt: dto.boardPhotoGeo?.ts ? new Date(dto.boardPhotoGeo.ts) : null,

        paymentLat: dto.paymentGeo?.lat ?? null,
        paymentLng: dto.paymentGeo?.lng ?? null,
        paymentGeoAccuracy: dto.paymentGeo?.accuracy ?? null,
        paymentGeoAt: dto.paymentGeo?.ts ? new Date(dto.paymentGeo.ts) : null,

        // Outlet-master geo-fence outcome + instrumentation (Bajaj-only; all null for every
        // non-gated tenant → byte-identical).
        geoFenceStatus: geoFenceStatus ?? null,
        geoFenceDistanceM: geoFenceDistanceM ?? null,
        geoFenceAccuracyM: geoFenceAccuracyM ?? null,
        geoLockMs: geoLockMs ?? null,
      },
    });
  }

  /**
   * THE "on file" submission of a partner for a field-flagged re-KYC (documents carried forward + the "nothing on
   * file" rule): the last ACCEPTED submission (govRegAcceptedSubmissionWhere — APPROVED / RE_KYC_REQUIRED or a bounced
   * one whose reviewer accepted part of it), else the latest ROUTED (non-DRAFT) one, else the latest. An abandoned
   * OTP draft therefore never becomes "on file": a retried draft re-opens (and re-tags as "Newly captured") the
   * slots it filled. MUST match SalesService's existingKyc.onFileDocTypes source.
   */
  private async loadOnFileSubmission(partnerId: string) {
    const include = { documents: true } as const;
    const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
    return (
      (await this.prisma.kycSubmission.findFirst({ where: { partnerId, ...govRegAcceptedSubmissionWhere() }, orderBy, include })) ??
      (await this.prisma.kycSubmission.findFirst({ where: { partnerId, status: { not: 'DRAFT' } }, orderBy, include })) ??
      (await this.prisma.kycSubmission.findFirst({ where: { partnerId }, orderBy, include })) ??
      null
    );
  }

  // ─── POST /v1/kyc ────────────────────────────────────────────────────────────
  /**
   * Government Registration Document — the create()-time rules (flag-ON tenants only; KYC-GOV-REGISTRATION-DESIGN.md
   * §5.2 STANDARD / §5.4 SO Declaration). Every check runs BEFORE any write. Returns the plan + the (possibly
   * PAN-derived) text. `canProvide` = the existing E(f) (editable this submission).
   */
  private async planGovRegistration(args: {
    user: JwtPayload;
    dto: CreateKycDto;
    isSoDeclaration: boolean;
    partnerId: string | null;
    canProvide: (field: string) => boolean;
    text: Record<string, unknown>;
    /** The outlet's re-KYC flags (scope of the "nothing on file" rule). */
    reKycFlags?: ReKycFlags;
    /** The submission is under the Sub-Stockist KYC policy (audit F2 — a changed GSTIN opens the registration slot). */
    substockist?: boolean;
  }): Promise<{ plan: GovRegPlan; text: Record<string, unknown> }> {
    const { user, dto, isSoDeclaration, partnerId, canProvide: E } = args;
    let text = args.text;
    const standard = !isSoDeclaration;

    // Re-KYC: the PRIOR registration state — the live GSTIN + the registration document of the last ACCEPTED
    // submission (audit #5) — decides the carried type (rule 1), the GST ↔ non-GST switch (rule 8) and the rule-10
    // GSTIN clear. "Accepted" = APPROVED / RE_KYC_REQUIRED (an approved KYC Gifsy re-opened), or a bounced
    // continuation (RE_UPLOAD_REQUIRED / RESUBMISSION_REQUIRED) whose GST_DOCUMENT the reviewer APPROVED — so a
    // rejected / abandoned FSSAI attempt can never clear a live GSTIN, while a reviewer-approved switch survives a
    // bounce on an unrelated field. Never accepted (first KYC still in review) → the latest submission.
    let priorType: GovRegistrationDocType | null = null;
    let priorNumber: string | null = null;
    let priorName: string | null = null;
    let storedGstNumber: string | null = null;
    let carriedDoc: GovRegCarriedDoc | null = null;
    if (partnerId) {
      const docSelect = {
        documents: {
          where: { documentType: { in: GOV_REG_PRISMA_TYPES } },
          orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
          select: {
            documentType: true,
            metadata: true,
            createdAt: true,
            fileUrl: true,
            fileKey: true,
            fileName: true,
            mimeType: true,
            fileSizeBytes: true,
          },
        },
      };
      const [livePartner, accepted] = await Promise.all([
        this.prisma.channelPartner.findUnique({ where: { id: partnerId }, select: { gstNumber: true } }),
        this.prisma.kycSubmission.findFirst({
          where: { partnerId, ...govRegAcceptedSubmissionWhere() },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: docSelect,
        }),
      ]);
      const prior =
        accepted ??
        (await this.prisma.kycSubmission.findFirst({
          where: { partnerId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: docSelect,
        }));
      storedGstNumber = normalizeIdentityValue('gst', livePartner?.gstNumber ?? null);
      const priorDocs = prior?.documents ?? [];
      const summary = govRegistrationFromDocs(priorDocs, storedGstNumber);
      priorType = summary.type;
      priorNumber = summary.isGst ? null : summary.number;
      priorName = summary.name;
      carriedDoc = priorDocs.find((d) => d.documentType === summary.type) ?? null;
    }
    // Editable = flagged (E) OR — re-KYC — NO registration document on file (the accepted prior holds none, e.g. an
    // imported outlet whose type is only DERIVED from its GSTIN): a locked empty slot would carry nothing and the
    // reviewer would never get the document. Same rule as allowedDocTypes / isDocSlotMissingOnFile; the sales outlets
    // list mirrors it (existingKyc.onFileDocTypes from the same source submission).
    const flaggedOrOpen = E('gstCertificate');
    const openedNotOnFile =
      !flaggedOrOpen && !!partnerId && !carriedDoc && isNotOnFileRuleInScope('gstCertificate', args.reKycFlags ?? null);
    // Sub-Stockist (audit F2): a flagged GSTIN that CHANGED needs a certificate for the new GSTIN, so the registration
    // slot opens even when the registration document itself is not flagged (else the S7 "upload required" refusal could
    // never be satisfied). Unchanged GSTIN → nothing opens (the prior document keeps carrying). STANDARD: never.
    const ssGstChanged =
      args.substockist === true &&
      !!partnerId &&
      hasReKycFlags(args.reKycFlags ?? null) &&
      isReKycFlagSet(args.reKycFlags ?? null, 'gstNumber') &&
      normalizeIdentityValue('gst', (text.gstNumber as string | null | undefined) ?? null) !== storedGstNumber;
    const editable = flaggedOrOpen || openedNotOnFile || ssGstChanged;
    // Stale outlets list: the wizard opened the registration slot by the rule, but a document is now on file.
    if (!editable && (dto.reKycOpenedDocTypes ?? []).some((t) => isGovRegType(t))) {
      const sent = (dto.documents ?? []).filter((d) => isGovRegType(d?.type)).map((d) => d.type as string);
      if (sent.length) throw new BadRequestException(reKycStaleDocMessage(sent));
    }

    let type: GovRegistrationDocType | null;
    let carried: GovRegCarriedDoc | null = null;
    let incomingDoc: KycDocumentDto | null = null;
    let number: string | null = null;
    let name: string | null = null;

    if (!editable) {
      // Rule 1: the registration document is LOCKED this re-KYC — any incoming choice / registration document is
      // ignored (the post-tx loop drops non-allowed document types and carries the prior one forward WITH its
      // metadata, §6.3). The effective type is the carried one (always present here: a slot with nothing on file is
      // editable — see `editable` above).
      if (dto.govRegistration != null) {
        this.logger.warn(
          `re-KYC lock: ignored Government Registration Document choice on partner ${partnerId} (document not flagged)`,
        );
      }
      type = priorType;
      number = priorNumber;
      name = priorName;
      carried = carriedDoc;
    } else {
      const gr = dto.govRegistration ?? null;
      const regDocs = (dto.documents ?? []).filter((d) => isGovRegType(d?.type));
      // Sub-Stockist (owner decision 2026-12-24, audit item 5): "no GSTIN → PAN card only" wins on EVERY tenant — with
      // no GSTIN this submission the registration document is NOT demanded (the Sub-Stockist rule S8 demands the PAN
      // card instead). One the rep does provide is still validated. STANDARD: regRequired === standard (unchanged).
      const ssNoGstin =
        args.substockist === true && !normalizeIdentityValue('gst', (text.gstNumber as string | null | undefined) ?? null);
      const regRequired = standard && !ssNoGstin;
      if (!gr) {
        // STANDARD: the choice is compulsory. SO Declaration: optional — absent means the default (GST Certificate),
        // so a GOVREG_* upload without a choice is refused rather than guessed.
        if (regRequired || regDocs.some((d) => isNonGstGovRegType(d.type))) {
          throw new BadRequestException(GOV_REG_CHOOSE_TYPE_MESSAGE);
        }
        type = 'GST_CERTIFICATE';
      } else {
        if (!isGovRegType(gr.type)) throw new BadRequestException(GOV_REG_CHOOSE_TYPE_MESSAGE);
        type = gr.type;
      }
      // Rule 2 — exactly one registration document, of the selected type (missing → checked after the group
      // carry-forward in create(), because an inherited group GST certificate needs no upload).
      if (regDocs.length > 1) throw new BadRequestException(GOV_REG_ONLY_ONE_MESSAGE);
      if (regDocs.length === 1 && regDocs[0].type !== type) {
        throw new BadRequestException(govRegMismatchMessage(type));
      }
      incomingDoc = regDocs[0] ?? null;
      // Tenant-safety (same guard as the post-tx document loop), checked BEFORE any write because this row is
      // created inside the create transaction.
      if (incomingDoc?.fileKey && !incomingDoc.fileKey.startsWith(`kyc/${user.clientId}/`)) {
        throw new BadRequestException('Invalid document reference');
      }
      if (type !== 'GST_CERTIFICATE') {
        // Rules 4 / 5 (and §5.4: optional in the SO variant, but whatever is provided must be valid).
        number = normalizeGovRegNumber(gr?.number);
        const numberErr = govRegNumberError(type, number, regRequired && GOV_REG_NUMBER_REQUIRED.has(type));
        if (numberErr) throw new BadRequestException(numberErr);
        if (type === 'GOVREG_OTHER') {
          const rawName = typeof gr?.name === 'string' ? gr.name : null;
          const nameErr = govRegNameError(rawName, regRequired);
          if (nameErr) throw new BadRequestException(nameErr);
          name = rawName && rawName.trim() ? rawName.trim() : null;
        }
        // The number / name live in the document's metadata — without the document they cannot be saved. Refuse
        // loudly rather than silently dropping what the rep typed (SO variant; STANDARD already demands the upload).
        // Sub-Stockist (review F1): re-sending the ON-FILE document's own type + number (+ name) unchanged is not a new
        // value — the document on file is carried below, so nothing typed is lost.
        const ssSameAsOnFile =
          ssNoGstin &&
          !!carriedDoc &&
          type === priorType &&
          (number ?? null) === (priorNumber ?? null) &&
          (type !== 'GOVREG_OTHER' || (name ?? null) === (priorName ?? null));
        if (!incomingDoc && (number || name) && !ssSameAsOnFile) throw new BadRequestException(govRegUploadMessage(type));
      }
      // Sub-Stockist with no GSTIN and nothing uploaded → no NEW registration document on this submission (none is
      // demanded: the PAN card rule S8 applies instead). The old GST certificate never rides a GSTIN-less KYC — but a
      // NON-GST registration document already on file (FSSAI, Shop & Establishment…) does not depend on the GSTIN, so it
      // is CARRIED forward with its metadata exactly like a locked one (review F1: never silently lost at approval). A
      // newly uploaded one (incomingDoc) replaces it. STANDARD: never (ssNoGstin false).
      if (ssNoGstin && !incomingDoc) {
        if (carriedDoc && priorType && priorType !== 'GST_CERTIFICATE') {
          type = priorType;
          number = priorNumber;
          name = priorName;
          carried = carriedDoc;
        } else {
          type = null;
          number = null;
          name = null;
        }
      }
    }

    // "Nothing on file" + no GSTIN on file + GST number locked: a GST Certificate could never be backed by a GSTIN in
    // this re-KYC → only the non-GST registration types are accepted (the wizard offers only those).
    if (
      openedNotOnFile &&
      type !== null && // null only for a Sub-Stockist with no GSTIN and no registration document (above)
      !E('gstNumber') &&
      !storedGstNumber &&
      (dto.govRegistration?.type === 'GST_CERTIFICATE' || incomingDoc?.type === 'GST_CERTIFICATE')
    ) {
      throw new BadRequestException(GOV_REG_NON_GST_ONLY_MESSAGE);
    }

    // Rule 8 — GST ↔ non-GST switch on a re-KYC needs the GST details (gstNumber) reopened.
    if (partnerId && editable && priorType && type) {
      const priorIsGst = priorType === 'GST_CERTIFICATE';
      const nowIsGst = type === 'GST_CERTIFICATE';
      if (priorIsGst !== nowIsGst && !E('gstNumber')) throw new BadRequestException(GOV_REG_SWITCH_MESSAGE);
    }

    // Rules 3 / 4 — the GSTIN belongs to a GST Certificate only.
    const gstin = normalizeIdentityValue('gst', text.gstNumber as string | null | undefined);
    if (type === 'GST_CERTIFICATE') {
      if (standard && E('gstNumber') && !gstin) {
        throw new BadRequestException('A GSTIN is required to submit KYC for this outlet.');
      }
      if (gstin) {
        const derived = gstin.slice(2, 12);
        const pan = normalizeIdentityValue('pan', text.panNumber as string | null | undefined);
        if (pan && pan !== derived && (E('panNumber') || E('gstNumber'))) {
          throw new BadRequestException(govRegPanMismatchMessage(derived));
        }
        // A blank PAN is filled from the GSTIN — only when the PAN is editable (a locked PAN is never rewritten).
        if (!pan && E('panNumber')) text = { ...text, panNumber: derived };
      }
    } else if (type && E('gstNumber') && gstin) {
      throw new BadRequestException(GOV_REG_GST_ONLY_MESSAGE);
    }

    // Rule 6 — PAN compulsory (STANDARD) / optional-but-valid (SO). A locked PAN is never demanded (decision 8).
    if (E('panNumber')) {
      const pan = normalizeIdentityValue('pan', text.panNumber as string | null | undefined);
      if (!pan) {
        if (standard) throw new BadRequestException(GOV_REG_PAN_REQUIRED_MESSAGE);
      } else if (!PAN_REGEX.test(pan)) {
        throw new BadRequestException(GOV_REG_PAN_FORMAT_MESSAGE);
      }
    }

    return {
      plan: { type, editable, openedNotOnFile, incomingDoc, number, name, storedGstNumber, carriedDoc: carried },
      text,
    };
  }

  /**
   * §5.2 rule 10 (re-KYC, non-GST registration document): the keys staged on `proposedPartner`. `gstNumber: null`
   * (explicit CLEAR, §6.1) when the live partner holds a GSTIN; `gstRegistrationType: 'UNREGISTERED'` unless the
   * outlet stays grouped under a group GSTIN (then the group classification lock governs and invoicing uses the
   * group GSTIN, §9).
   */
  private async govRegReKycStaging(
    tx: Prisma.TransactionClient,
    clientId: string,
    partnerId: string | null,
    effectiveParentId: string | null,
    plan: GovRegPlan | null,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const clearing = !!plan?.storedGstNumber;
    if (clearing) out.gstNumber = null;
    // Self-reference (audit): a child CLEARING its own GSTIN can never be its group's GSTIN source.
    const groupGstin = effectiveParentId
      ? await this.groupGstinFor(tx, clientId, effectiveParentId, clearing ? partnerId : null)
      : null;
    if (!groupGstin) out.gstRegistrationType = 'UNREGISTERED';
    return out;
  }

  /**
   * Sub-Stockist GSTIN clear (audit round 2 F1 + owner 2026-12-24), on ANY tenant: `gstNumber: null` + UNREGISTERED
   * unless the outlet stays grouped under a group GSTIN (self excluded — a partner clearing its own GSTIN is never the
   * group's GSTIN source). Same shape as govRegReKycStaging, without its flag-ON plan dependency.
   */
  private async ssGstClearStaging(
    tx: Prisma.TransactionClient,
    clientId: string,
    partnerId: string | null,
    effectiveParentId: string | null,
  ): Promise<Record<string, unknown>> {
    const groupGstin = effectiveParentId ? await this.groupGstinFor(tx, clientId, effectiveParentId, partnerId) : null;
    return { gstNumber: null, ...(groupGstin ? {} : { gstRegistrationType: 'UNREGISTERED' }) };
  }

  /**
   * Sub-Stockist GSTIN clear (review F3): refuse when this partner is its group's GSTIN SOURCE (the shared
   * resolveGroupGstin rule) for other live linked outlets and no other member would keep the same group GSTIN once it
   * is removed (the same group re-resolved with this partner excluded).
   */
  private async assertNotGroupGstinSource(
    tx: Prisma.TransactionClient,
    clientId: string,
    partnerId: string,
    parentId: string,
  ): Promise<void> {
    const now = await this.groupGstinFor(tx, clientId, parentId, null);
    if (!now || now.sourcePartnerId !== partnerId) return;
    const after = await this.groupGstinFor(tx, clientId, parentId, partnerId);
    if (after && after.gstin === now.gstin) return;
    const linked = await tx.outlet.findMany({
      // Prisma `{ not }` drops NULLs → OR-wrapped so a partner-less linked outlet still counts.
      where: { clientId, parentId, deletedAt: null, OR: [{ partnerId: null }, { partnerId: { not: partnerId } }] },
      select: { id: true },
    });
    const n = linked?.length ?? 0;
    if (n > 0) throw new BadRequestException(ssGroupGstinSourceMessage(n));
  }

  /** fileUrl / fileKey for an incoming document — the SAME rules as the post-tx document loop in create(). */
  private resolveIncomingDocFile(doc: KycDocumentDto, submissionId: string): { fileUrl: string; fileKey: string } {
    if (doc.fileKey) {
      // Tenant prefix already validated in planGovRegistration (before any write).
      return { fileKey: doc.fileKey, fileUrl: this.storage.publicUrl(doc.fileKey) };
    }
    if (doc.dataUrl) return { fileUrl: doc.dataUrl, fileKey: `kyc/${submissionId}/${doc.type}/${Date.now()}` };
    return {
      fileUrl: `pending://kyc/${submissionId}/${doc.type}`,
      fileKey: `kyc/${submissionId}/${doc.type}/${Date.now()}`,
    };
  }

  async create(user: JwtPayload, dto: CreateKycDto) {
    // ── ASM declaration documents are created ONLY by the approval step (SUBSTOCKIST-KYC.md §5, every tenant) ──
    if ((dto.documents ?? []).some((d) => d?.type === 'ASM_DECLARATION')) {
      throw new BadRequestException(ASM_DECL_DOC_REFUSED_MESSAGE);
    }
    // ── SUB-STOCKIST KYC POLICY (per client × outlet type; SUBSTOCKIST-KYC.md §4) ──────────────────────────────────
    // Resolved UNCACHED from the outlet's OutletTypeClientConfig (default STANDARD → every other tenant / type, incl.
    // LIVE Deoleo, takes none of the branches below). Runs BEFORE the Bajaj manager gate so a manager / admin filing a
    // Sub-Stockist KYC gets the policy's own message (S1). The outlet itself is re-resolved (and 404'd) below.
    const kycPolicy = await this.kycPolicyForOutletId(user.clientId, dto.outletId);
    const isSubstockist = isSubstockistPolicy(kycPolicy);
    if (isSubstockist) {
      // S1: only an XSR or SO (by the caller's own live hierarchy level RANK — see isSubstockistSubmitterLevel).
      const me = await this.prisma.salesUser.findFirst({
        where: { userId: user.sub, clientId: user.clientId, deletedAt: null, isActive: true },
        select: { hierarchyLevel: { select: { code: true, level: true } } },
      });
      if (!user.role?.startsWith('SALES') || !isSubstockistSubmitterLevel(me?.hierarchyLevel?.code, me?.hierarchyLevel?.level)) {
        throw new BadRequestException(SS_SUBMITTER_MESSAGE);
      }
      // S2: the SO-Declaration variant is not available for this policy.
      if (dto.kycVariant === 'SO_DECLARATION') throw new BadRequestException(SS_NO_SO_DECLARATION_MESSAGE);
    }

    // ── BAJAJ ENROLL GATE (owner 2026-10-27): only an ISR or SO may enroll a new outlet ──
    // For the Bajaj tenant a sales MANAGER (ASM and above) is an APPROVER only, never an
    // enroller — enforced server-side so a crafted request can't bypass the hidden FE button
    // (standard AND SO-Declaration flows). The denylist is the three manager sales roles; every
    // non-manager caller passes: SALES_ISR / SALES_SO (the two allowed enrollers), and non-sales
    // initiators — GIFSY_ADMIN / CLIENT_ADMIN and partner SELF-enrollment (whose role is not a
    // SALES_* code). Scoped to clientId 'bajaj', so Deoleo / every other tenant is byte-identical.
    if (
      user.clientId === 'bajaj' &&
      ['SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'].includes(user.role)
    ) {
      throw new ForbiddenException('Only an ISR or SO can enroll a new outlet for this tenant.');
    }

    // ── OUTLET-DRIVEN KYC ─────────────────────────────────────────────────────
    // The submission is FILED BY the rep (user.sub) but is ABOUT dto.outletId's
    // outlet/owner. We (a) resolve the target outlet, (b) resolve-or-create the
    // outlet-owner User (PENDING_VERIFICATION) + its ChannelPartner, (c) block
    // duplicates PER OUTLET-PARTNER (not per rep), then create the submission
    // with partnerId = the OUTLET's partner. Self-enrolment still works: an owner
    // submitting for their own outlet resolves their existing partner unchanged.

    // 1. Resolve the target outlet FIRST (tenant-scoped). dto.outletId is the
    //    Outlet `id` (CUID), confirmed from the FE (sales/kyc/new/page.tsx sends
    //    selectedOutlet.outletId = o.id, NOT outletCode).
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: dto.outletId, clientId: user.clientId },
      include: { outletType: { select: { code: true } } },
    });
    if (!outlet) throw new NotFoundException('Outlet not found');
    // A1: a sales caller may file only for an outlet actively assigned to them or their downline (after the 404,
    // so another tenant's outlet still 404s; an unassigned same-tenant outlet 403s).
    await this.assertOutletAssignedToCallerTeam(user, { outletId: outlet.id });

    // ── OUTLET-MASTER GEO-FENCE (Bajaj-only via clients.features.outletMasterGeo) ──────────
    // REUSES the SAME feature resolution admin-outlets.service.ts uses (a direct Client.features
    // read). When the flag is OFF — every tenant incl. live Deoleo — geoFenceStatus/geoFenceDistanceM
    // stay NULL and NOTHING about this flow changes (byte-identical).
    //
    // When ON: fence the submitted BOARD-PHOTO GPS fix (dto.boardPhotoGeo — owner-confirmed subject)
    // against the OUTLET-MASTER lat/long at OUTLET_MASTER_GEOFENCE_RADIUS_M, using the pure visibility
    // haversine (no re-implementation):
    //   • reference + subject both present & valid, distance > radius → BLOCK (BadRequest, the owner's
    //     exact message) — nothing is written;
    //   • both present & valid, within radius                        → record 'OK' + rounded distance;
    //   • outlet has no master coords, OR no/invalid subject fix     → ALLOW + record 'UNVERIFIABLE'
    //     (conservative: compliance-adjacent, never a wrong hard-block).
    // Computed BEFORE any write so a far-away capture fails fast (before the create transaction).
    let geoFenceStatus: 'OK' | 'UNVERIFIABLE' | null = null;
    let geoFenceDistanceM: number | null = null;
    // Instrumentation (gated path only; null for every non-gated tenant → byte-identical).
    let geoFenceAccuracyM: number | null = null;
    let geoLockMs: number | null = null;
    const geoClient = await this.prisma.client.findUnique({
      where: { id: user.clientId },
      select: { features: true },
    });
    const outletMasterGeoEnabled =
      (geoClient?.features as Record<string, unknown> | null)?.outletMasterGeo === true;
    // ── GOVERNMENT REGISTRATION DOCUMENT (features.kycGovRegistrationDoc; KYC-GOV-REGISTRATION-DESIGN.md §5) ──
    // Read from the SAME uncached features row (no extra query, no fail-open cache). OFF (every tenant incl. Deoleo):
    // the flow is byte-identical, and a body carrying the registration choice or any GOVREG_* document is refused
    // (§5.1) — a crafted request can never write a registration document to a flag-OFF tenant.
    const govRegOn = isGovRegistrationEnabled(geoClient?.features);
    if (
      !govRegOn &&
      (dto.govRegistration != null || (dto.documents ?? []).some((d) => isNonGstGovRegType(d?.type)))
    ) {
      throw new BadRequestException(GOV_REG_NOT_ENABLED_MESSAGE);
    }
    // ── LOCATION GATE ("no location, no use" — features.requireLocation, sales reps only; LOCATION-GATE.md) ──
    // DEFAULT ON for every tenant (owner 2026-11-21); explicit `false` (console emergency off) → nothing here runs.
    // ON → a rep's KYC without a valid board-photo
    // GPS fix is refused before any write (the phone gate blocks it first; this stops an old page / crafted call).
    const locationRequired = isLocationRequiredFor(geoClient?.features, user.role);
    if (locationRequired) {
      if (isPhoneClockWrong(dto.clientNow)) throw new BadRequestException(PHONE_CLOCK_WRONG_MESSAGE);
      if (!isRealFix(dto.boardPhotoGeo ?? null)) throw new BadRequestException(LOCATION_REQUIRED_KYC_MESSAGE);
      // Re-KYC stale-geo guard: a board-photo fix pre-filled from an earlier submission (or with no time) is refused.
      const timeProblem = fixTimeProblem(dto.boardPhotoGeo?.ts, new Date(), dto.clientNow);
      if (timeProblem === 'old') throw new BadRequestException(STALE_BOARD_FIX_MESSAGE);
      if (timeProblem) throw new BadRequestException(WRONG_TIME_BOARD_FIX_MESSAGE); // missing / future
    }
    if (outletMasterGeoEnabled) {
      const reference =
        outlet.latitude != null && outlet.longitude != null
          ? { lat: Number(outlet.latitude), lng: Number(outlet.longitude) }
          : null;
      const subject = dto.boardPhotoGeo ?? null;
      // Instrumentation: record the fix accuracy + lock time whenever present (regardless of
      // the fence outcome) so UAT can benchmark the timed acquire.
      const subjectAccuracy =
        subject && typeof subject.accuracy === 'number' && Number.isFinite(subject.accuracy)
          ? subject.accuracy
          : null;
      geoFenceAccuracyM = subjectAccuracy != null ? Math.round(subjectAccuracy) : null;
      geoLockMs =
        typeof dto.boardPhotoLockMs === 'number' && Number.isFinite(dto.boardPhotoLockMs)
          ? Math.round(dto.boardPhotoLockMs)
          : null;
      // isUsableReference (not just a null-check) guards the OUTLET-MASTER coords: a 0/0
      // sentinel or out-of-range master value → UNVERIFIABLE (allow+flag), never a spurious
      // block of a rep standing at the real outlet.
      if (isUsableReference(reference) && isValidGeo(subject)) {
        // ACCURACY BUFFER (conservative, compliance-adjacent): if the fix's own reported
        // accuracy is WORSE than the fence radius, the distance comparison is meaningless —
        // a genuinely-at-the-outlet rep could read as "outside" purely from GPS error. So an
        // accuracy > radius → UNVERIFIABLE (allow + flag), never compute/block. A present
        // accuracy ≤ radius → fence as before; a null/absent accuracy → unchanged behaviour.
        if (subjectAccuracy != null && subjectAccuracy > OUTLET_MASTER_GEOFENCE_RADIUS_M) {
          geoFenceStatus = 'UNVERIFIABLE';
          geoFenceDistanceM = null;
        } else {
          const distance = haversineMeters({ lat: subject.lat, lng: subject.lng }, reference);
          if (distance > OUTLET_MASTER_GEOFENCE_RADIUS_M) {
            // Location-gate tenants record the refusal (best-effort) for the location-compliance report.
            if (locationRequired) {
              await recordFenceBlock(this.prisma, {
                actorId: user.sub,
                clientId: user.clientId,
                flow: 'KYC',
                outletId: outlet.id,
                distanceM: distance,
                accuracyM: subjectAccuracy,
              });
            }
            throw new BadRequestException(
              'You are far from the outlet. Please go to the outlet and try again.',
            );
          }
          geoFenceStatus = 'OK';
          geoFenceDistanceM = Math.round(distance);
        }
      } else {
        // Missing/invalid reference coords OR a missing/invalid subject fix → allow + flag (never block).
        geoFenceStatus = 'UNVERIFIABLE';
        geoFenceDistanceM = null;
      }
    }

    // ── SO Declaration variant (Bajaj) — see platform/docs/plans/SO-DECLARATION-KYC.md ──
    // Gated ENTIRELY on this flag so the STANDARD path stays byte-identical for every other
    // tenant (Deoleo). When set, the SO fills + signs a declaration in place of the optional
    // PAN/GST/address documents. Validate the declaration payload up-front (fail fast).
    const isSoDeclaration = dto.kycVariant === 'SO_DECLARATION';
    if (isSoDeclaration) {
      // DEOLEO-SAFETY SERVER GATE: the SO Declaration flow is accepted ONLY for a tenant whose
      // `clients.features.soDeclarationKyc` is ON. The FE already only offers it to Bajaj, but the
      // DTO alone can't stop a hand-crafted request from another tenant skipping the GSTIN gate —
      // so we enforce the feature server-side here. resolveTenantFeatures fails SOFT ({}), which is
      // fail-CLOSED for a gate (a DB blip → feature absent → variant refused, never silently opened).
      const features = await resolveTenantFeatures(this.tenant, user.clientId);
      if (features.soDeclarationKyc !== true) {
        throw new ForbiddenException('The SO Declaration KYC flow is not enabled for this tenant.');
      }
      // ONLY a Sales Officer may file an SO Declaration (owner rule 2026-10-15). An ISR always uses
      // the normal document-submission flow. Enforced server-side so a crafted request can't bypass it.
      if (user.role !== 'SALES_SO') {
        throw new ForbiddenException('Only a Sales Officer can file an SO Declaration.');
      }
      const d = dto.declaration;
      const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
      if (!d || !filled(d.ownerFatherName) || !filled(d.ownerResidence) || !filled(d.soSignatureFileKey)) {
        throw new BadRequestException(
          "SO Declaration requires the owner's father/husband name, residence, and the SO signature.",
        );
      }
      // The SO signature is a GCS object uploaded via POST /v1/kyc/documents, which always
      // tenant-folders as kyc/<clientId>/… — reject a key outside this tenant's namespace
      // (same guard the document-attach path applies at ~L1885; blocks a crafted foreign key).
      if (!d.soSignatureFileKey.startsWith(`kyc/${user.clientId}/`)) {
        throw new BadRequestException('Invalid SO signature reference');
      }
    }

    // Tenant uniqueness policy + this outlet's GROUP (parentId) drive the identity/phone
    // uniqueness gates below (partner-child owner groups — PARTNER-MULTI-OUTLET.md).
    // Fetched once here (cached) and reused for the payout-mandate guard's salesApp too.
    // `ourParentId` = null for the ~2,900 ungrouped Deoleo outlets → strict, current behavior.
    const settings = await this.tenantSettings.getEffectiveSettings(user.clientId);
    const { salesApp, uniquenessPolicy } = settings;
    const ourParentId = outlet.parentId ?? null;

    // Guard the owner phone BEFORE any write (H1): it must not belong to a sales
    // EMPLOYEE or to a DIFFERENT existing partner/outlet OUTSIDE this group. `exceptPartnerId`
    // skips this outlet's own partner so Re-KYC of the same outlet doesn't self-collide; the
    // group context lets a same-group sibling legitimately share the phone (tenant-policy gated).
    // This prevents attaching the outlet's wallet/payouts (and the on-approval activation)
    // to the wrong account. Throws a clean 400.
    await this.assertPhoneAvailable(user.clientId, dto.mobile, outlet.partnerId ?? undefined, {
      ourParentId,
      phoneEnforced: uniquenessPolicy.phone,
    });

    // Map outlet type code → owner UserRole. Unknown/other → SSS (default).
    const ownerRole = this.deriveOwnerRole(outlet.outletType?.code);

    // ── RE-KYC LOCK (text fields) ──────────────────────────────────────────────
    // When the admin flagged specific fields for re-capture (Outlet.reKycFlags), a
    // resubmission may only change THOSE fields. We pin every non-flagged text field
    // back to its currently-stored value (fail-safe: a tampered payload cannot edit a
    // field the admin did not flag). Only meaningful on the re-entry branch (the outlet
    // already has a partner); first-time/blanket re-KYC (no field flags) → full form
    // editable, `text` passes through unchanged (guard rails a/b/c).
    // EFFECTIVE flags for this submission (never persisted): the outlet's flags, with the payment group OPENED when the
    // partner has NO payout method on file (withPayoutNotOnFile — reassigned below once the partner is loaded).
    let reKycFlags = outlet.reKycFlags as unknown as ReKycFlags;
    // True when the payment group was opened ONLY because nothing was on file (reviewer "newly captured" record).
    let payoutOpenedNotOnFile = false;
    // Text fields keyed by their CreateKycDto dtoField names (the SAME keys REKYC_FIELDS
    // uses), so applyReKycTextLock can compare incoming↔stored per field.
    const incomingText: Record<string, unknown> = {
      partnerName: dto.partnerName,
      mobile: dto.mobile,
      gstNumber: dto.gstNumber,
      panNumber: dto.panNumber,
      address: dto.address,
      city: dto.city,
      pincode: dto.pincode,
      state: dto.state,
      bankName: dto.bankName,
      accountHolderName: dto.accountHolderName,
      accountNumber: dto.accountNumber,
      ifscCode: dto.ifscCode,
      upiId: dto.upiId,
    };
    let text = incomingText;
    // The LIVE partner's RAW payout columns (re-KYC only) — read by the re-KYC rail rules (live rail,
    // reachability; resolveReKycPayout) and the UPI capture-method rules (stored UPI + its recorded
    // method). Loaded below for EVERY re-KYC (field-flagged: with the text lock; blanket: on its own).
    let storedPayout:
      | { upiId: string | null; upiCaptureMethod: string | null; bankAccountNumber: string | null; ifscCode: string | null }
      | null
      | undefined;
    // Re-KYC "nothing on file" (field-flagged re-KYC only): the text fields the rule opened AND the rep filled, and
    // whether the bank rail is reachable (gates opening an empty cheque slot). Recorded for reviewers below.
    let openedTextFields: string[] = [];
    let bankRailReachable = false;
    // Sub-Stockist re-KYC (field-flagged): the STORED GSTIN / PAN (audit F2 — a changed one needs a fresh document) and
    // whether an empty / invalid stored PAN was OPENED (audit F4 — then demanded, never approved without one).
    let ssStoredIdentity: { gstNumber: string | null; panNumber: string | null } | null = null;
    let ssPanOpened = false;
    const isFilledText = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
    if (outlet.partnerId && hasReKycFlags(reKycFlags)) {
      // Load the CURRENTLY-PERSISTED values, keyed by the SAME dtoField names. Stored
      // columns VERIFIED against the Prisma models (schema.prisma):
      //   ChannelPartner: ownerName←partnerName, phone←mobile, gstNumber, panNumber,
      //     bankName, bankAccountHolder←accountHolderName, bankAccountNumber←accountNumber,
      //     ifscCode, upiId
      //   Outlet: addressLine1←address, city, state, pincode
      const storedPartner = await this.prisma.channelPartner.findUnique({
        where: { id: outlet.partnerId },
        select: {
          ownerName: true, phone: true, gstNumber: true, panNumber: true,
          bankName: true, bankAccountHolder: true, bankAccountNumber: true,
          ifscCode: true, upiId: true, upiCaptureMethod: true, paymentDetailsStatus: true,
        },
      });
      // "Nothing on file ⇒ payment opens" (owner 2027-01-01): NO payout method on file (raw columns) → the payment
      // group is open on this re-KYC exactly as if flagged (the rep picks bank / UPI; resolveReKycPayout then requires it).
      // Owner 2027-01-01: ANY payout on file counts (regardless of mandate / UPI gate).
      const rawFlags = reKycFlags;
      reKycFlags = withPayoutNotOnFile(
        reKycFlags,
        isPayoutMissingOnFile({
          upiId: storedPartner?.upiId,
          accountNumber: storedPartner?.bankAccountNumber,
          ifscCode: storedPartner?.ifscCode,
        }),
      );
      payoutOpenedNotOnFile = reKycFlags !== rawFlags;
      // "Nothing on file" cheque rule: the bank rail must be reachable — account number AND IFSC each flagged OR
      // VISIBLY stored (a hidden self-captured payout counts as empty) — the wizard's isRailReachable('bank').
      const payoutVisible = !this.isPayoutHidden(storedPartner?.paymentDetailsStatus);
      const filledVisible = (v: string | null | undefined) => payoutVisible && typeof v === 'string' && v.trim() !== '';
      bankRailReachable =
        (isReKycFlagSet(reKycFlags, 'accountNumber') || filledVisible(storedPartner?.bankAccountNumber)) &&
        (isReKycFlagSet(reKycFlags, 'ifscCode') || filledVisible(storedPartner?.ifscCode));
      storedPayout = {
        upiId: storedPartner?.upiId ?? null,
        upiCaptureMethod: storedPartner?.upiCaptureMethod ?? null,
        bankAccountNumber: storedPartner?.bankAccountNumber ?? null,
        ifscCode: storedPartner?.ifscCode ?? null,
      };
      const stored: Record<string, unknown> = {
        partnerName: storedPartner?.ownerName,
        mobile: storedPartner?.phone,
        gstNumber: storedPartner?.gstNumber,
        panNumber: storedPartner?.panNumber,
        address: outlet.addressLine1,
        city: outlet.city,
        pincode: outlet.pincode,
        state: outlet.state,
        bankName: storedPartner?.bankName,
        accountHolderName: storedPartner?.bankAccountHolder,
        accountNumber: storedPartner?.bankAccountNumber,
        ifscCode: storedPartner?.ifscCode,
        upiId: storedPartner?.upiId,
      };
      const lock = applyReKycTextLock(reKycFlags, incomingText, stored);
      text = lock.effective;
      openedTextFields = lock.opened.filter((f) => isFilledText(incomingText[f]));
      if (isSubstockist) {
        ssStoredIdentity = { gstNumber: storedPartner?.gstNumber ?? null, panNumber: storedPartner?.panNumber ?? null };
        // Audit F4: an unflagged PAN that is EMPTY / INVALID on file opens (the rep's value is taken) and S3 demands it.
        if (substockistPanIssueOnFile(reKycFlags, storedPartner?.panNumber)) {
          ssPanOpened = true;
          text = { ...text, panNumber: incomingText.panNumber };
          if (isFilledText(incomingText.panNumber)) openedTextFields.push('panNumber');
        }
      }
      // Stale outlets list: the wizard OPENED a field by the "nothing on file" rule, but a valid value is now on
      // file (so it would be pinned). Never drop what the rep typed silently — refuse with a reason they can act on.
      // Sub-Stockist (audit round 2, F4): a PAN still empty / invalid on file stays OPEN (ssPanOpened above) — it is
      // pinned by the generic lock only, so it is not stale; once a valid PAN is on file it is refused like the rest.
      const staleText = (dto.reKycOpenedFields ?? []).filter(
        (f) => lock.blocked.includes(f) && !(f === 'panNumber' && ssPanOpened),
      );
      if (staleText.length) {
        throw new BadRequestException(
          `${staleText.map((f) => REKYC_TEXT_LABELS[f] ?? f).join(', ')} is already on file for this outlet and can't be changed in this re-KYC — go back to the KYC list, reopen the outlet and submit again.`,
        );
      }
      // Stale page — PAYMENT (owner 2027-01-01, no silent pass-through): the wizard opened the payment group ONLY because
      // no payout method was on file (it declares REKYC_PAYMENT_NOT_ON_FILE_FIELD), but one has been saved since → payment
      // is LOCKED again and the bank / UPI the rep entered would be silently dropped. Refuse before anything is written.
      if (
        (dto.reKycOpenedFields ?? []).includes(REKYC_PAYMENT_NOT_ON_FILE_FIELD) &&
        !isPayoutGroupOpen(reKycFlags)
      ) {
        throw new BadRequestException(REKYC_PAYMENT_STALE_MESSAGE);
      }
      if (lock.blocked.length) {
        // Pin (not 400) — avoids false positives from formatting drift; the FE pre-fills
        // non-flagged fields from `stored`, so a changed value here is a tamper/observability signal.
        this.logger.warn(
          `re-KYC lock: ignored changes to non-flagged fields [${lock.blocked.join(', ')}] on outlet ${outlet.outletCode}`,
        );
      }
    } else if (outlet.partnerId) {
      // BLANKET re-KYC (no field flags): nothing is locked, but the re-KYC rail rules still need the
      // live partner's RAW payout columns (live rail / reachability / stored-UPI capture method).
      const sp = await this.prisma.channelPartner.findUnique({
        where: { id: outlet.partnerId },
        select: { upiId: true, upiCaptureMethod: true, bankAccountNumber: true, ifscCode: true },
      });
      storedPayout = sp
        ? {
            upiId: sp.upiId ?? null,
            upiCaptureMethod: sp.upiCaptureMethod ?? null,
            bankAccountNumber: sp.bankAccountNumber ?? null,
            ifscCode: sp.ifscCode ?? null,
          }
        : null;
    }

    // ── PAYOUT MANDATE (per-outlet requiredPaymentType) ──────────────────────────
    // The outlet's requiredPaymentType pins which payout method a KYC submission may capture.
    //  • BRAND-NEW KYC: the BACKEND is authoritative — reject a submission whose paymentMode
    //    violates the mandate (or the tenant UPI gate), an ambiguous body, and missing payout
    //    fields (every field is editable, so each 400 is fixable from the form).
    //  • RE-KYC (outlet already has a partner): "the server never rejects for something the rep
    //    cannot fix in the form" — the mandate / mode / field rules are applied by resolveReKycPayout
    //    below, which falls back to the partner's live rail instead of 400-ing an unusable request.
    const requiredType = outlet.requiredPaymentType;
    // Tenant UPI gate: UPI is never usable when salesApp.upiEnabled is false.
    // (`salesApp` was resolved once from getEffectiveSettings above.)
    const upiEnabled = salesApp.upiEnabled;
    const isReKyc = !!outlet.partnerId;
    const isFilled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
    // A field is only ENFORCEABLE when the rep can actually provide it THIS submission: on first
    // submit everything is editable; on a field-flagged re-KYC only FLAGGED fields are editable
    // (non-flagged fields are locked to stored). Never demand a locked-empty field the rep is unable
    // to fill — that would deadlock the resubmission.
    const reKycActive = isReKyc && hasReKycFlags(reKycFlags);
    const canProvide = (field: string): boolean =>
      !reKycActive || isReKycFlagSet(reKycFlags, field); // group-aware (payment details are one group)

    // Resolve the effective payout mode (brand-new): prefer the DTO's explicit mode (the FE always
    // sends it); otherwise derive it only when the mandate pins exactly one mode. Never silently
    // default when the mode is genuinely ambiguous (ANY with no mode sent). A re-KYC resolves its
    // rail in resolveReKycPayout below (effectiveMode is reassigned there).
    let effectiveMode: PaymentMode | undefined = dto.paymentMode;
    if (!isReKyc) {
      if (!effectiveMode) {
        const pinned = pinnedPaymentMode(requiredType, upiEnabled);
        if (!pinned) {
          throw new BadRequestException(
            'A payment method (bank or UPI) must be selected for this outlet.',
          );
        }
        effectiveMode = pinned;
      }

      // Validate the effective mode against the mandate + tenant UPI gate.
      if (!isPaymentModeAllowed(requiredType, effectiveMode, upiEnabled)) {
        const allowed = allowedPaymentModes(requiredType, upiEnabled);
        const label =
          allowed.length > 1 ? 'bank or UPI' : allowed[0] === 'upi' ? 'UPI' : 'bank';
        throw new BadRequestException(
          `This outlet requires payout by ${label}; the submitted payment method is not permitted.`,
        );
      }

      // ── VPA SAFEGUARD: EXCLUSIVE PAYOUT RAIL ─────────────────────────────────
      // Payouts route UPI-first, so a partner holding BOTH a UPI and bank details is always paid on
      // the UPI — even when the rep chose Bank. When the body names a `paymentMode`, THAT rail is
      // authoritative and the other rail's fields are simply IGNORED (old cached frontends send all
      // five payout fields whichever mode is picked) — they are never persisted (see partnerDetails).
      // Only a body with NO paymentMode that CARRIES both rails (empty/whitespace = absent; a bank
      // rail needs an account number AND an IFSC — isCompletePayoutRail) is ambiguous → 400.
      if (
        !dto.paymentMode &&
        carriesBothPayoutRails({ upiId: dto.upiId, accountNumber: dto.accountNumber, ifscCode: dto.ifscCode })
      ) {
        throw new BadRequestException('Provide either UPI or bank details, not both');
      }

      // Enforce the required payout FIELDS for the effective mode. The cancelled-cheque doc is gated
      // by the FE; the backend validates the text fields here.
      if (effectiveMode === 'bank') {
        const missing = (
          [
            ['bankName', text.bankName],
            ['accountNumber', text.accountNumber],
            ['ifscCode', text.ifscCode],
          ] as const
        )
          .filter(([, v]) => !isFilled(v))
          .map(([k]) => k);
        if (missing.length) {
          throw new BadRequestException(
            `Bank payout requires: ${missing.join(', ')}.`,
          );
        }
      } else if (!isFilled(text.upiId)) {
        throw new BadRequestException('UPI payout requires a upiId.');
      }
    }

    // ── GSTIN COMPULSORY (per-tenant Gifsy-toggle, default ON) ─────────────────
    // Reject a blank GSTIN up-front (before any write) when the tenant requires one — but ONLY
    // when GST is actually editable THIS submission (canProvide): first submit, or a re-KYC where
    // gstNumber is flagged. A re-KYC of some OTHER field on a legacy no-GST outlet leaves
    // gstNumber LOCKED to its stored (blank) value; demanding it there would DEADLOCK a
    // resubmission the rep cannot fix (identical to the payout-field reasoning above). Read
    // UNCACHED so an OFF→ON tightening takes effect immediately across the fleet (no stale-cache
    // fail-open window). A group-child submits the group's own GSTIN, so this never blocks an
    // inherited child. Uncached DB read is last so it only runs when the cheap checks don't clear it.
    // SO Declaration (Bajaj) makes GST optional by design — skip the compulsory-GSTIN throw for
    // this variant ONLY (the `!isSoDeclaration` short-circuit also avoids the uncached DB read).
    // STANDARD enforcement is unchanged for every tenant.
    // Government Registration Document tenants (flag ON) REPLACE this check with §5.2 rule 3 (a GSTIN is required iff
    // the GST Certificate is the chosen document) — `kycGstinRequired` is ignored for them (decision 9). The plan also
    // derives a blank PAN from the GSTIN, so it runs BEFORE partnerDetails is built from `text`.
    // ── RE-KYC DOCUMENT LOCK inputs (field-flagged re-KYC only) — resolved BEFORE any write so a refusal never
    //    leaves an orphan draft. The PRIOR submission (the partner's latest) is what is "on file": its documents are
    //    carried forward below, and an unflagged slot with NOTHING on it is opened by the "nothing on file" rule
    //    (common/rekyc-fields notOnFileDocTypes — the sales outlets list mirrors it as existingKyc.onFileDocTypes).
    let priorForCarry: Prisma.KycSubmissionGetPayload<{ include: { documents: true } }> | null = null;
    let allowedDocs: Set<string> | null = null;
    let openedDocTypes = new Set<string>();
    if (hasReKycFlags(reKycFlags) && outlet.partnerId) {
      priorForCarry = await this.loadOnFileSubmission(outlet.partnerId);
      const onFile = (priorForCarry?.documents ?? []).map((d) => d.documentType as string);
      openedDocTypes = notOnFileDocTypes(reKycFlags, onFile, { bankRailReachable });
      // Sub-Stockist: the PAN card opens when its document rule could require one (common/rekyc-fields).
      allowedDocs = allowedDocTypes(reKycFlags, onFile, { bankRailReachable, substockistPolicy: isSubstockist }) ?? new Set<string>();
      // Sub-Stockist (audit round 2, F5 — deadlock): the PAN was OPENED (empty / invalid on file, F4) and the rep's PAN
      // differs from the stored one with NO GSTIN → S8 needs a PAN card for the NEW PAN (the one on file proves the old
      // one), so the PAN card slot opens even when nothing PAN/GST-side is flagged. Mirrored by the wizard. STANDARD: never.
      if (
        isSubstockist &&
        ssPanOpened &&
        !normalizeIdentityValue('gst', text.gstNumber as string | null | undefined) &&
        String(text.panNumber ?? '').trim().toUpperCase() !== String(ssStoredIdentity?.panNumber ?? '').trim().toUpperCase()
      ) {
        allowedDocs.add('PAN_CARD');
      }
      // Stale outlets list: the wizard opened a slot by the rule but a document is now on file (or the slot is
      // otherwise shut) → refuse loudly rather than silently dropping the upload. Registration documents on a
      // flag-ON tenant are judged by the plan (accepted prior) below.
      const stale = (dto.reKycOpenedDocTypes ?? []).filter(
        (t) => !(govRegOn && isGovRegType(t)) && !allowedDocs!.has(t) && (dto.documents ?? []).some((d) => d.type === t),
      );
      if (stale.length) throw new BadRequestException(reKycStaleDocMessage(stale));
    }
    // Sub-Stockist BLANKET re-KYC (review F4): the wizard pre-fills the on-file PAN card / GST certificate and re-sends
    // it under its ORIGINAL key — a legacy `kyc/<submissionId>/…` key is only recognised as "the document on file"
    // (ssIsPriorResend) against the prior submission, so load it here too (allowedDocs stays null → nothing is locked;
    // the post-tx loop copies the recognised prior row). STANDARD / first KYC: never.
    if (isSubstockist && !priorForCarry && outlet.partnerId && !hasReKycFlags(reKycFlags)) {
      priorForCarry = await this.loadOnFileSubmission(outlet.partnerId);
    }

    let govRegPlan: GovRegPlan | null = null;
    if (govRegOn) {
      const planned = await this.planGovRegistration({
        user,
        dto,
        isSoDeclaration,
        partnerId: outlet.partnerId ?? null,
        canProvide,
        text,
        reKycFlags,
        substockist: isSubstockist,
      });
      govRegPlan = planned.plan;
      text = planned.text;
    }
    if (
      !govRegOn &&
      !isSoDeclaration &&
      // Sub-Stockist KYC (S6): GSTIN is optional by owner rule — the tenant's GSTIN-compulsory toggle does not apply.
      !isSubstockist &&
      canProvide('gstNumber') &&
      !normalizeIdentityValue('gst', text.gstNumber as string | null | undefined) &&
      (await this.tenantSettings.getKycGstinRequiredUncached(user.clientId))
    ) {
      throw new BadRequestException('A GSTIN is required to submit KYC for this outlet.');
    }

    // WRITE-SIDE NORMALIZATION (F5). The uniqueness fields (gst/pan/bank/upi) are persisted
    // through the SAME `normalizeIdentityValue` the helper uses to compare/lock — PAN & GST
    // upper-cased+trimmed, bank/UPI trimmed. This guarantees the stored value equals its
    // canonical form, so a whitespace/case variant can never slip a duplicate past the check
    // (audit finding). A normalized-empty value maps to `undefined` (not null) to preserve the
    // established semantics: on a re-KYC UPDATE `undefined` leaves the stored value untouched
    // (never clobbers an existing GST/PAN), and on create it stores NULL — never '' (an empty
    // string is a real value that would collide the partial-unique index; NULLs do not).
    const persistIdentity = (
      field: 'gst' | 'pan' | 'bank' | 'upi',
      v: unknown,
    ): string | undefined => normalizeIdentityValue(field, v as string | null | undefined) ?? undefined;

    // ── VPA SAFEGUARD — RAIL RULES: which payout fields this submission may SET ─────────────────
    //  • BRAND-NEW KYC: exactly one COMPLETE rail (the mandate guard above already 400'd anything
    //    missing); paymentMode selects it; all of that rail's fields are persisted, the other rail's
    //    fields are ignored (never persisted).
    //  • RE-KYC (blanket or field-flagged) — resolveReKycPayout, the SINGLE source of truth the sales
    //    form mirrors. Principle: the server never rejects for something the rep cannot fix in the form.
    //      a. C = body.paymentMode ?? mandate when that rail is permitted (mandate + tenant UPI gate)
    //         AND REACHABLE (each routing field editable or already stored); else the partner's LIVE
    //         rail (when permitted); else null → no payout keys staged. Never a 400.
    //      b. C reachable but incomplete → 400 naming ONLY the missing EDITABLE routing field(s).
    //      c. Only the EDITABLE, non-empty fields of C are staged — never a locked/stored value (a
    //         stored, possibly hidden self-captured value never rides a proposal). Flagged fields of
    //         the other rail are ignored.
    //      d. payoutRail + paymentMode = C only when a ROUTING field of C is staged — only then does
    //         approval clear the other rail (effectiveProposedPayout keys on payoutRail).
    let payoutRail: PayoutRail | undefined;
    let stagedPayoutFields: readonly PayoutField[] = [];
    if (!isReKyc) {
      const chosenRail: PayoutRail = effectiveMode === 'upi' ? 'upi' : 'bank';
      payoutRail = payoutRailFor(chosenRail, {
        upiId: text.upiId,
        accountNumber: text.accountNumber,
        ifscCode: text.ifscCode,
      });
      if (!payoutRail) {
        throw new BadRequestException(incompletePayoutRailMessage(chosenRail, PAYOUT_ROUTING_FIELDS[chosenRail]));
      }
      stagedPayoutFields = PAYOUT_RAIL_FIELDS[payoutRail];
    } else {
      const decision = resolveReKycPayout({
        requestedMode: dto.paymentMode,
        mandateMode: pinnedPaymentMode(requiredType, upiEnabled),
        isRailAllowed: (r) => isPaymentModeAllowed(requiredType, r, upiEnabled),
        editable: payoutFieldEditability(false, reKycFlags),
        submitted: {
          upiId: text.upiId,
          accountNumber: text.accountNumber,
          ifscCode: text.ifscCode,
          bankName: text.bankName,
          accountHolderName: text.accountHolderName,
        },
        stored: {
          upiId: storedPayout?.upiId,
          accountNumber: storedPayout?.bankAccountNumber,
          ifscCode: storedPayout?.ifscCode,
        },
      });
      if (decision.error) {
        // Old cached wizard (audit #9): payment opened by "nothing on file" but the page didn't declare it — it could not
        // have shown the payment fields, so a field-level message would be unfixable there → ask for a reload instead.
        if (payoutOpenedNotOnFile && !(dto.reKycOpenedFields ?? []).includes(REKYC_PAYMENT_NOT_ON_FILE_FIELD)) {
          throw new BadRequestException(REKYC_PAYMENT_OLD_PAGE_MESSAGE);
        }
        throw new BadRequestException(decision.error);
      }
      // The rail this re-KYC is evaluated against (null = nothing payout-related staged).
      effectiveMode = decision.rail ?? undefined;
      payoutRail = decision.payoutRail ?? undefined;
      stagedPayoutFields = decision.stageFields;
    }
    // Is this DTO payout field staged/persisted by this submission?
    const stages = (k: PayoutField): boolean => stagedPayoutFields.includes(k);
    const setsUpi = stages('upiId');

    // ── VPA SAFEGUARD — UPI capture method + manual-entry gate (R6/R7) + fresh settings (M1) ──────
    // Whenever this submission WRITES a UPI, the tenant settings are re-read UNCACHED ONCE and that
    // fresh copy drives BOTH the manual-entry gate (a just-enabled flag is never refused from a stale
    // per-instance cache) AND the UPI uniqueness lock/check below (a just-enabled UPI-uniqueness
    // policy is never skipped from a stale cache).
    // A UPI being SET whose canonical value equals the partner's STORED UPI (re-KYC) or the GROUP UPI
    // the form was prefilled from is not a fresh capture: it keeps that prior's recorded method when
    // no usable method was sent (old cached FE sends none) or when a MANUAL claim arrives with manual
    // entry OFF. Only a genuinely NEW typed UPI is rejected when manual entry is OFF.
    let upiCaptureMethod: string | null | undefined;
    let identityPolicy = uniquenessPolicy;
    if (setsUpi) {
      const fresh = await this.tenantSettings.getEffectiveSettings(user.clientId, { fresh: true });
      identityPolicy = fresh.uniquenessPolicy;
      const manualAllowed = fresh.salesApp.upiManualEntry;
      const submittedUpi = normalizeIdentityValue('upi', text.upiId as string | null | undefined);
      const storedMatch =
        storedPayout && submittedUpi != null && normalizeIdentityValue('upi', storedPayout.upiId) === submittedUpi
          ? storedPayout
          : null;
      const sentMethod = asUpiCaptureMethod(dto.upiCaptureMethod);
      const explicitMethod = sentMethod === 'QR' || (sentMethod === 'MANUAL' && manualAllowed);
      let prior: { upiCaptureMethod?: unknown } | null = storedMatch;
      // L3: no usable method sent (none / MANUAL with manual entry OFF) → the group-prefill UPI's
      // recorded method is kept when the UPI equals it.
      if (!prior && !explicitMethod && outlet.parentId) {
        const gi = await resolveGroupIdentity(this.prisma, user.clientId, outlet.parentId);
        if (gi && submittedUpi != null && normalizeIdentityValue('upi', gi.upiId) === submittedUpi) prior = gi;
      }
      if (!prior && sentMethod === 'MANUAL' && !manualAllowed) {
        throw new BadRequestException('Manual UPI entry is not enabled');
      }
      // An UNCHANGED stored UPI keeping its stored method → key omitted (untouched at apply; on a
      // re-KYC the stored row already carries it). Otherwise the resolved method is written.
      upiCaptureMethod =
        storedMatch && !explicitMethod
          ? undefined
          : resolveUpiCaptureMethod(dto.upiCaptureMethod, manualAllowed, prior);
    }

    // Sub-Stockist re-KYC (audit round 2, F1): a DELIBERATE clear of the GSTIN on file — the GSTIN is editable this
    // submission (flagged, or a blanket re-KYC) and arrives blank — is staged as an explicit `gstNumber: null`, which
    // approval applies (the partner's GSTIN becomes null; proposedGovRegKeys().clearsGst) and every reviewer surface shows
    // as a removal. persistIdentity alone maps blank → undefined ("untouched"), so the OLD GSTIN would survive approval
    // while the rule above judged the submission as "no GSTIN". Every tenant (owner decision 2026-12-24 — registration-
    // document tenants too: "no GSTIN → PAN card only"). STANDARD → never (false).
    let ssGstCleared = false;
    if (
      isSubstockist &&
      outlet.partnerId &&
      canProvide('gstNumber') &&
      !normalizeIdentityValue('gst', text.gstNumber as string | null | undefined)
    ) {
      const storedGst = ssStoredIdentity
        ? ssStoredIdentity.gstNumber
        : ((
            await this.prisma.channelPartner.findUnique({ where: { id: outlet.partnerId }, select: { gstNumber: true } })
          )?.gstNumber ?? null);
      ssGstCleared = !!normalizeIdentityValue('gst', storedGst);
    }

    const partnerDetails = {
      businessName: text.partnerName as string,
      ownerName: text.partnerName as string,
      phone: text.mobile as string,
      gstNumber: ssGstCleared ? null : persistIdentity('gst', text.gstNumber),
      panNumber: persistIdentity('pan', text.panNumber),
      bankName: stages('bankName') ? ((text.bankName as string | undefined) ?? undefined) : undefined,
      bankAccountNumber: stages('accountNumber') ? persistIdentity('bank', text.accountNumber) : undefined,
      bankAccountHolder: stages('accountHolderName')
        ? ((text.accountHolderName as string | undefined) ?? undefined)
        : undefined,
      ifscCode: stages('ifscCode') ? ((text.ifscCode as string | undefined) ?? undefined) : undefined,
      upiId: setsUpi && stages('upiId') ? persistIdentity('upi', text.upiId) : undefined,
      // How the UPI was captured (R6/R7 above) — only when this submission sets the UPI rail. A UPI
      // that is unchanged and keeps its recorded method → omitted (untouched at apply).
      upiCaptureMethod,
      // paymentMode = the rail this submission SETS (also when the outlet mandate pinned the mode and
      // the body carried none). A re-KYC that sets no routing field of C never changes the mode.
      paymentMode: payoutRail,
    };

    // ── RE-KYC CANCELLED CHEQUE vs the bank account it verifies (money path; mirrored by the wizard) ──
    //  • the submission stages the UPI rail → the bank rail is cleared at approval → NO cheque (none accepted,
    //    none carried);
    //  • it stages a bank account / IFSC DIFFERENT from the stored one (normalised: account trimmed, IFSC trimmed +
    //    upper-cased) → a NEW cheque is REQUIRED — the cheque already on file verifies the old account, and approval
    //    would otherwise mark an unchecked new account VERIFIED. Refused here, before any write;
    //  • otherwise (no bank routing staged, or the same account) the cheque on file stays valid.
    let chequeExcluded = false;
    if (isReKyc) {
      const sameAcct = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim();
      const sameIfsc = (a: unknown, b: unknown) => String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase();
      if (payoutRail === 'upi') {
        chequeExcluded = true;
      } else if (partnerDetails.bankAccountNumber !== undefined || partnerDetails.ifscCode !== undefined) {
        const changed =
          !sameAcct(partnerDetails.bankAccountNumber ?? storedPayout?.bankAccountNumber, storedPayout?.bankAccountNumber) ||
          !sameIfsc(partnerDetails.ifscCode ?? storedPayout?.ifscCode, storedPayout?.ifscCode);
        if (changed) {
          const incoming = (dto.documents ?? []).filter((d) => d.type === 'CANCELLED_CHEQUE');
          let priorKeys = new Set((priorForCarry?.documents ?? []).map((d) => d.fileKey));
          if (!priorForCarry && incoming.length) {
            const p = await this.loadOnFileSubmission(outlet.partnerId!);
            priorKeys = new Set((p?.documents ?? []).map((d) => d.fileKey));
          }
          const hasNewCheque = incoming.some((d) => !d.fileKey || !priorKeys.has(d.fileKey));
          if (!hasNewCheque) {
            // No bank account on file (e.g. the "nothing on file" payment group) → there is no OLD account to mention.
            // A COMPLETE bank rail on file (account + IFSC) — same definition as everywhere else (audit #7).
            const hadAccount =
              storedPayout != null &&
              isCompletePayoutRail('bank', { accountNumber: storedPayout.bankAccountNumber, ifscCode: storedPayout.ifscCode });
            throw new BadRequestException(hadAccount ? REKYC_NEW_CHEQUE_MESSAGE : REKYC_FIRST_CHEQUE_MESSAGE);
          }
        }
      }
    }

    // Identity details for the GROUP-AWARE uniqueness gate — built from the LOCKED/effective
    // values actually being persisted (so a re-KYC resubmit that pins non-flagged fields to
    // stored is validated against those, not the raw payload).
    const groupUniquenessDetails = {
      gstNumber: partnerDetails.gstNumber ?? null,
      panNumber: partnerDetails.panNumber ?? null,
      bankAccountNumber: partnerDetails.bankAccountNumber ?? null,
      upiId: partnerDetails.upiId ?? null,
    };

    // ── SO Declaration — default classification + persisted declaration payload ──
    // Default an SO-Declaration owner with NEITHER PAN NOR GST to an UNREGISTERED INDIVIDUAL.
    // This is ONLY a default (null for STANDARD, and never applied when the owner provided a
    // PAN/GST, nor when the owner group supplies a classification to inherit — group wins below).
    // Gifsy can still overwrite it later via `gstDetails`.
    const soDefaultEntityType: EntityType | null =
      isSoDeclaration && !partnerDetails.panNumber && !partnerDetails.gstNumber ? 'INDIVIDUAL' : null;
    const soDefaultGstRegType: GstRegistrationType | null =
      isSoDeclaration && !partnerDetails.panNumber && !partnerDetails.gstNumber ? 'UNREGISTERED' : null;

    // The declaration snapshot persisted on the submission (SO_DECLARATION only). Auto fields:
    // verificationDate = now (physical-verification = submission date), soName = the submitting rep.
    // Reference fields come from the outlet master; the address snapshot is the submitted (re-KYC-
    // locked `text`) address. Undefined for STANDARD → the column stays NULL (byte-identical).
    let declarationData: Prisma.InputJsonValue | undefined;
    let soSignatureKey: string | undefined;
    if (isSoDeclaration && dto.declaration) {
      soSignatureKey = dto.declaration.soSignatureFileKey;
      declarationData = {
        ownerFatherName: dto.declaration.ownerFatherName,
        ownerResidence: dto.declaration.ownerResidence,
        verificationDate: new Date().toISOString(),
        soName: user.name,
        programName: outlet.programName ?? null,
        distributorName: outlet.distributorName ?? null,
        distributorCode: outlet.distributorCode ?? null,
        outletAddressSnapshot: {
          address: (text.address as string | undefined) ?? null,
          city: (text.city as string | undefined) ?? null,
          state: (text.state as string | undefined) ?? null,
          pincode: (text.pincode as string | undefined) ?? null,
        },
      } as Prisma.InputJsonValue;
    }

    // 2a. GROUP DOCUMENT CARRY-FORWARD — decided BEFORE the submission is created. The KycDocument
    //     rows are written AFTER the tx commits, so we resolve + VALIDATE here (a post-tx throw would
    //     orphan the submission) and stash the exact docs to attach. Resolving once means the
    //     validation and the attach can never diverge — this closes the race where the FE waives the
    //     upload on a STALE group value the backend would then decline to attach, leaving the child
    //     approved with a missing required document. Scope: a BRAND-NEW grouped child only
    //     (`parentId` set, no existing partner); a re-KYC uses the per-outlet carry inside the doc
    //     section (guarded by `outlet.partnerId`).
    let groupCarryGstCert: CarryForwardDoc | null = null;
    let groupCarryCheque: CarryForwardDoc | null = null;
    // C6: group-inheritance auto-verification (brand-new grouped child only). These are decided in the
    // carry-forward block below (reusing its already-computed match booleans) and CONSUMED inside the
    // create tx (after the submission row exists) to pre-seed APPROVED GROUP_INHERITED verification
    // items for the fields already vetted on the group's APPROVED source. Null source ⇒ inherit nothing.
    let groupInheritSourcePartnerId: string | null = null;
    let inheritGstValidation = false;
    let inheritGstDocument = false;
    let inheritPayment = false;
    // The owner group's APPROVED classification (Entity Type + GST Registration Type), when one exists.
    // Written onto the new child ChannelPartner at create so a grouped child inherits+locks the group's
    // classification immediately (the reviewer only picks for the FIRST/ungrouped member). Null otherwise.
    let groupClassification: { entityType: EntityType; gstRegistrationType: GstRegistrationType } | null = null;
    // Flag ON (audit round 2 #5): the SAME review state the approval gates use, so a new child is never born into a
    // guaranteed hold (own GSTIN under an UNREGISTERED lock → left for the reviewer to pick Regular/Composition; no
    // GSTIN anywhere → Unregistered, never a Regular/Composition lock).
    let govRegCreateState: GovRegReviewState | null = null;
    if (outlet.parentId && !outlet.partnerId) {
      let gc: { entityType: EntityType; gstRegistrationType: GstRegistrationType } | null;
      if (govRegOn) {
        govRegCreateState = await this.govRegReviewState(this.prisma, {
          clientId: user.clientId,
          partnerId: null,
          parentId: outlet.parentId,
          proposedPartner: null,
          liveGstNumber: partnerDetails.gstNumber ?? null,
          govRegOn: true,
        });
        gc = govRegCreateState.lock;
      } else {
        gc = (await this.groupClassificationLock(this.prisma, user.clientId, outlet.parentId, false)).lock;
      }
      if (gc) groupClassification = { entityType: gc.entityType, gstRegistrationType: gc.gstRegistrationType };
      const providedTypes = new Set(
        (dto.documents ?? []).filter((d) => d.type).map((d) => d.type as KycDocumentType),
      );
      const groupIdentity = await resolveGroupIdentity(this.prisma, user.clientId, outlet.parentId);
      const srcDocs = groupIdentity?.sourcePartnerId
        ? await resolveGroupCarryForwardDocs(this.prisma, user.clientId, groupIdentity.sourcePartnerId)
        : { gstCertificate: null, cancelledCheque: null };

      // Defense-in-depth (security audit): the child must ASSERT a PAN to inherit any doc. PAN is the
      // group golden key and is validated == the group PAN inside the tx below; requiring it here
      // blocks a PAN-less outlet from inheriting the group's cert/cheque on a bare GST/account match.
      const childPan = normalizeIdentityValue('pan', partnerDetails.panNumber);

      const childGst = normalizeIdentityValue('gst', partnerDetails.gstNumber);
      const groupGst = normalizeIdentityValue('gst', groupIdentity?.gstNumber);
      if (
        childPan != null &&
        !providedTypes.has('GST_CERTIFICATE') &&
        childGst != null &&
        groupGst != null &&
        childGst === groupGst &&
        srcDocs.gstCertificate
      ) {
        groupCarryGstCert = srcDocs.gstCertificate;
      }

      const trimOrNull = (v: string | null | undefined): string | null => {
        const t = (v ?? '').trim();
        return t ? t : null;
      };
      const upperOrNull = (v: string | null | undefined): string | null => {
        const t = (v ?? '').trim().toUpperCase();
        return t ? t : null;
      };
      const childAcct = trimOrNull(partnerDetails.bankAccountNumber);
      const groupAcct = trimOrNull(groupIdentity?.bankAccountNumber);
      const childIfsc = upperOrNull(partnerDetails.ifscCode);
      const groupIfsc = upperOrNull(groupIdentity?.ifscCode);
      if (
        childPan != null &&
        effectiveMode === 'bank' &&
        !providedTypes.has('CANCELLED_CHEQUE') &&
        childAcct != null &&
        childAcct === groupAcct &&
        childIfsc != null &&
        childIfsc === groupIfsc &&
        srcDocs.cancelledCheque
      ) {
        groupCarryCheque = srcDocs.cancelledCheque;
      }

      // AUTHORITATIVE safety net that makes the FE "waive the upload" decision safe — WITHOUT forcing
      // a doc where none was ever inheritable. It fires ONLY when the group HAS an approved doc the
      // child could have inherited (`srcDocs.*` present) but we are NOT attaching it (the child's
      // GST / bank diverged from the group) AND the rep did not upload one. That is exactly the
      // stale-prefill race: the FE waived the upload expecting the inheritance, but the child's value
      // no longer matches the group's, so nothing gets attached → reject NOW (before any write, so no
      // orphaned submission) and make the rep upload their own. When the group has NO inheritable doc,
      // the FE never waived (the rep already uploads), so this never fires — leaving docs-optional
      // paths untouched.
      if (
        srcDocs.gstCertificate &&
        childGst != null &&
        !groupCarryGstCert &&
        !providedTypes.has('GST_CERTIFICATE')
      ) {
        throw new BadRequestException(
          'GST certificate is required — it could not be inherited from the group because this outlet’s GST number differs from the group. Please upload the certificate.',
        );
      }
      if (
        effectiveMode === 'bank' &&
        srcDocs.cancelledCheque &&
        !groupCarryCheque &&
        !providedTypes.has('CANCELLED_CHEQUE')
      ) {
        throw new BadRequestException(
          'Cancelled cheque is required — it could not be inherited from the group because this outlet’s bank details differ from the group. Please upload the cheque.',
        );
      }

      // C6: decide which of the 3 group-shareable fields this child inherits as APPROVED. Gated on an
      // APPROVED parent/sibling existing (sourcePartnerId — the SAME provenance the doc carry-forward
      // uses); an ungrouped/first-in-group child has none → inherits nothing. NEVER inherits ADDRESS /
      // ADDRESS_DOCUMENT / BOARD_PHOTO / OWNER_PHOTO (per-store, always reviewer-verified).
      if (groupIdentity?.sourcePartnerId) {
        groupInheritSourcePartnerId = groupIdentity.sourcePartnerId;
        // GST_VALIDATION (FIX 2 — never auto-approve without a REAL matching group PAN). The in-tx
        // checkPanMatchesGroup NO-OPS when the group source has a null PAN, so a null-group-PAN source
        // would otherwise let an arbitrary child PAN ride through as APPROVED and key TDS 194 bucketing
        // on an unverified PAN. Require a NON-NULL group PAN AND child PAN === group PAN, PLUS a real
        // matching GST (removes the old "both GST absent → inherit" free pass). Everything else →
        // reviewer verifies GST_VALIDATION.
        const groupPan = normalizeIdentityValue('pan', groupIdentity.panNumber);
        inheritGstValidation =
          groupPan != null &&
          childPan === groupPan &&
          groupGst != null &&
          childGst === groupGst;
        // GST_DOCUMENT: the group's GST certificate was inherited (attached above).
        inheritGstDocument = !!groupCarryGstCert;
        // PAYMENT: bank → the group's cancelled cheque was inherited; upi → child UPI == group UPI
        // (both non-null), computed the same trimmed way as the bank match.
        const childUpi = trimOrNull(partnerDetails.upiId);
        const groupUpi = trimOrNull(groupIdentity.upiId);
        inheritPayment =
          (effectiveMode === 'bank' && !!groupCarryCheque) ||
          (effectiveMode === 'upi' && childUpi != null && childUpi === groupUpi);
      }
    }

    // Government Registration Document — §5.2 rule 2 "missing upload" (STANDARD, editable). Decided HERE, after the
    // group carry-forward above, because a grouped child keeping the group's GSTIN inherits the GST certificate
    // (groupCarryGstCert) and needs no upload (§7). Still before any write.
    if (
      govRegPlan &&
      govRegPlan.editable &&
      !isSoDeclaration &&
      govRegPlan.type &&
      !govRegPlan.incomingDoc &&
      // Sub-Stockist no-GSTIN carry of the on-file non-GST document (review F1). STANDARD: carriedDoc is only ever set
      // on a LOCKED (!editable) plan, so this is a no-op there.
      !govRegPlan.carriedDoc &&
      !(govRegPlan.type === 'GST_CERTIFICATE' && groupCarryGstCert)
    ) {
      throw new BadRequestException(govRegUploadMessage(govRegPlan.type));
    }
    // ── SUB-STOCKIST KYC identity + document rule (SUBSTOCKIST-KYC.md §4 S3–S8) — after every carry-forward decision
    //    above (group GST certificate, registration-document plan, re-KYC allowed/carried set), still before any write.
    // Shared Sub-Stockist document predicates — used by BOTH the S3–S8 rule below AND the post-tx carry / document loops,
    // so "will the submission hold this document?" and "what is actually stored?" can never disagree (audit round 2,
    // F2 / F3). Every predicate is false / a no-op for STANDARD (isSubstockist gates each one).
    const ssSameId = (a: unknown, b: unknown) =>
      String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase();
    // Audit F2: on a field-flagged re-KYC a CHANGED (or cleared) GSTIN / PAN needs a fresh document — the one on file
    // (carried, or the prior file re-sent by the wizard's pre-fill) no longer proves the new number.
    const ssGstChanged =
      isSubstockist &&
      !!ssStoredIdentity &&
      isReKycFlagSet(reKycFlags, 'gstNumber') &&
      !ssSameId(text.gstNumber, ssStoredIdentity.gstNumber);
    const ssPanChanged =
      isSubstockist &&
      !!ssStoredIdentity &&
      (isReKycFlagSet(reKycFlags, 'panNumber') || ssPanOpened) &&
      !ssSameId(text.panNumber, ssStoredIdentity.panNumber);
    const ssStaleOnFile = (type: string): boolean =>
      (type === 'GST_CERTIFICATE' && (ssGstChanged || ssGstCleared)) || (type === 'PAN_CARD' && ssPanChanged);
    const ssPriorKeys = (type: string) =>
      new Set((priorForCarry?.documents ?? []).filter((d) => d.documentType === type).map((d) => d.fileKey));
    const ssIdDocType = (t: unknown): boolean => t === 'PAN_CARD' || t === 'GST_CERTIFICATE';
    // Audit round 2, F3: the wizard pre-fills the on-file document and re-sends it under its ORIGINAL key. A key the
    // document loop cannot take (a legacy `kyc/<submissionId>/…` from the inline-upload era) that equals the prior
    // submission's document of that type IS the document on file — it is carried forward server-side, never refused
    // as "no file" and never re-stored.
    const ssIsPriorResend = (d: { type?: string; fileKey?: string | null; dataUrl?: string | null } | null | undefined): boolean =>
      isSubstockist &&
      !!d &&
      ssIdDocType(d.type) &&
      typeof d.fileKey === 'string' &&
      !hasRealDocumentFile(d, user.clientId) &&
      ssPriorKeys(d.type as string).has(d.fileKey);
    // Would the post-tx document loop STORE this entry? (Mirrors its skip rules for the identity documents: a
    // registration document only through the plan; a locked slot is ignored; a prior re-send is carried instead.)
    const ssEntryAccepted = (d: { type?: string; fileKey?: string | null; dataUrl?: string | null } | null | undefined): boolean => {
      if (!d?.type) return false;
      if (govRegOn && isGovRegType(d.type)) return d === govRegPlan?.incomingDoc;
      if (allowedDocs && !allowedDocs.has(d.type)) return false;
      return !ssIsPriorResend(d);
    };
    const ssNewUpload = (type: string): boolean =>
      (dto.documents ?? []).some((d) => d?.type === type && ssEntryAccepted(d));
    // THE keep rule for a Sub-Stockist PAN card / GST certificate in an OPEN slot (opened by the policy, not flagged
    // itself): the prior one is carried only when no new one is accepted, it still proves the number (not stale /
    // cleared — F1, F2), and — GST certificate — the reviewer did not flag the certificate itself.
    const ssKeepPriorDoc = (type: string): boolean =>
      isSubstockist &&
      ssIdDocType(type) &&
      !ssNewUpload(type) &&
      !ssStaleOnFile(type) &&
      (type === 'PAN_CARD' || !isReKycFlagSet(reKycFlags, 'gstCertificate'));
    if (isSubstockist) {
      // Audit F1: a GST certificate / PAN card entry that will be STORED must carry a REAL file (a kyc/<client>/ key or
      // a real data URL) — a type-only placeholder never counts as the document and is refused outright. Entries in a
      // LOCKED slot (ignored — the prior is carried) and prior re-sends (carried) are not uploads (audit round 2, F3).
      const fileless = [
        ...new Set(
          (dto.documents ?? [])
            .filter((d) => ssIdDocType(d?.type) && ssEntryAccepted(d) && !hasRealDocumentFile(d, user.clientId))
            .map((d) => d.type as string),
        ),
      ];
      if (fileless.length) throw new BadRequestException(ssFilelessDocMessage(fileless));
      const willHaveDoc = (type: KycDocumentType): boolean => {
        // Uploaded now AND accepted by the post-tx loop (a field-flagged re-KYC drops a non-allowed type; a flag-ON
        // tenant accepts a registration document only through the plan).
        const regType = govRegOn && isGovRegType(type);
        const stale = ssStaleOnFile(type);
        const incoming = regType
          ? govRegPlan?.incomingDoc?.type === type &&
            !(stale && govRegPlan.incomingDoc.fileKey && ssPriorKeys(type).has(govRegPlan.incomingDoc.fileKey))
          : (dto.documents ?? []).some(
              (d) =>
                d?.type === type &&
                ssEntryAccepted(d) &&
                hasRealDocumentFile(d, user.clientId) &&
                // F2: the prior file re-sent unchanged is still the OLD document.
                !(stale && !!d.fileKey && ssPriorKeys(type).has(d.fileKey)),
            );
        if (incoming) return true;
        if (type === 'GST_CERTIFICATE' && groupCarryGstCert) return true;
        if (stale) return false; // F2: a carried document never proves a changed number
        if (regType) return govRegPlan?.carriedDoc?.documentType === type;
        // Blanket re-KYC (review F4): the on-file document re-sent under its legacy key is copied by the post-tx loop.
        if (!allowedDocs && (dto.documents ?? []).some((d) => d?.type === type && ssIsPriorResend(d))) return true;
        // Re-KYC carry-forward — EXACTLY the carry loop's rule: a locked (non-allowed) type on the prior submission is
        // copied; an OPEN PAN card / GST certificate only by ssKeepPriorDoc (audit round 2, F2: a flagged certificate
        // with no new upload is NOT carried, so it is refused here rather than passing with nothing stored).
        if (!allowedDocs || !(priorForCarry?.documents ?? []).some((d) => d.documentType === type)) return false;
        return !allowedDocs.has(type) || ssKeepPriorDoc(type);
      };
      const ssError = substockistSubmissionError({
        pan: text.panNumber as string | null | undefined,
        gstin: text.gstNumber as string | null | undefined,
        // A locked PAN is never demanded (would deadlock the re-KYC) — editable = first submit or flagged.
        panEditable: canProvide('panNumber') || ssPanOpened,
        hasGstCertificate: willHaveDoc('GST_CERTIFICATE'),
        hasPanCard: willHaveDoc('PAN_CARD'),
      });
      if (ssError) throw new BadRequestException(ssError);
      // Bajaj Sub-D: the address is printed on the ASM declaration PDF (Helvetica/WinAnsi). Refuse text it cannot print
      // NOW, while the rep can still fix it — only for fields the rep can edit on THIS submission (a locked re-KYC field
      // is the stored value and is never demanded; its fix is a Gifsy re-KYC flag, as the approver is told).
      // Only when THIS KYC will need the declaration (its own outlet is a Sub-Stockist one — asmDeclarationNeeded).
      if (isBajajTenant(user.clientId) && (await this.asmDeclarationNeeded(user.clientId, { kycPolicy, outletId: outlet.id }))) {
        // Editable = first submit / blanket re-KYC, the field's re-KYC flag (flag keys ≠ dto fields: streetAddress →
        // address), or opened by the "nothing on file" rule.
        const bad = SS_ADDRESS_PRINT_FIELDS.filter(
          ([f, , flagKey]) =>
            (canProvide(flagKey) || openedTextFields.includes(f)) && !isWinAnsiPrintable(cleanDeclValue(text[f])),
        ).map(([, label]) => label);
        if (bad.length) throw new BadRequestException(ssUnprintableAddressMessage(bad));
      }
    }

    // §5.2 rule 10 (new partner): a non-GST registration document defaults the GST Registration Type to UNREGISTERED
    // (the group lock still wins when one exists). Null for GST / flag OFF → the existing defaults apply unchanged.
    const govRegNonGst = !!govRegPlan?.type && govRegPlan.type !== 'GST_CERTIFICATE';
    const govRegDefaultGstRegType: GstRegistrationType | null = govRegNonGst ? 'UNREGISTERED' : null;
    // Grouped new child, flag ON: the single allowed type; else Unregistered when allowed and this is a non-GST /
    // SO-default owner; else unset (the reviewer picks). `undefined` = not computed → the existing default expression.
    let govRegCreateGstRegType: GstRegistrationType | null | undefined;
    if (govRegCreateState?.on && govRegCreateState.allowed) {
      const allowed = govRegCreateState.allowed;
      govRegCreateGstRegType =
        allowed.length === 1
          ? allowed[0]
          : (govRegNonGst || soDefaultGstRegType) && allowed.includes('UNREGISTERED')
            ? 'UNREGISTERED'
            : null;
    }

    // 2. The submission is SAVED as DRAFT here and NOT yet routed to an approver.
    //    Routing (→ the approver bucket) is deferred to consent(), AFTER the outlet
    //    owner verifies the consent OTP — the OTP sent to the outlet's own phone is the
    //    outlet's confirmation of the KYC, so it must not reach the approver's queue
    //    before that. resolveInitialRouting() now runs at consent time instead.
    const status = 'DRAFT';
    const escalatedFrom: string | null = null;

    // Statuses that mean "a live submission already exists for this partner" → block a
    // duplicate create. DRAFT is intentionally NOT included: an un-confirmed KYC can be
    // re-opened + resubmitted (a fresh DRAFT supersedes the old one, mirroring the
    // rejected re-entry flow). Once consent routes it, the routed status blocks dups.
    // ONE shared list (common/kyc-rekyc.helper) — the sales outlets list's `pendingKyc` reads the same set.
    const IN_FLIGHT_STATUSES = KYC_IN_FLIGHT_STATUSES;

    // 3. All resolve-or-create + submission writes in ONE transaction so a partial
    //    failure can't orphan a User without a ChannelPartner.
    const submission = await this.prisma.$transaction(async (tx) => {
      // 3a-(-1). ADVISORY LOCK (partner-child owner groups). Serialize concurrent writers of the
      //   SAME identity value BEFORE the read-then-write uniqueness check below, so two txns
      //   inserting the same GST/PAN/bank/UPI can't both pass the check and race a duplicate in.
      //   The lock is transaction-scoped (auto-released on commit/rollback) and keyed on the SAME
      //   normalized values the check + write use. For PAN/GST it backstops the partial-unique DB
      //   index; for bank/UPI (no DB rule — tenant-configurable) it is the ONLY race guard.
      // `identityPolicy` = the FRESH (uncached) policy whenever this submission writes a UPI (M1).
      await acquireIdentityLocks(tx, {
        clientId: user.clientId,
        details: groupUniquenessDetails,
        policy: identityPolicy,
      });

      // 3a-0. GROUP-AWARE IDENTITY UNIQUENESS (partner-child owner groups). For the BRAND-NEW branch
      //   this is the AUTHORITATIVE reservation (the partner is created here). For a re-KYC (stage-at-
      //   approval) it is a NON-AUTHORITATIVE EARLY-UX pre-check only — a helpful 400 for the rep — as
      //   the re-KYC no longer writes the partner here; the authoritative lock + check + apply run at
      //   approval (applyBridgeOutcome). Either way it REPLACES the old bare (clientId, gstNumber)
      //   single-field pre-checks (NOT group-aware). Enforces: PAN identical-within-group + absent-
      //   outside; GST/bank/UPI unique-except-within-group (per tenant policy). `exceptPartnerId` =
      //   this outlet's existing partner so a re-KYC of the SAME partner never clashes with itself. An
      //   UNGROUPED outlet (ourParentId=null) → every clash is "outside" → today's strict behavior.
      //   GROUP-LEAVE via re-KYC (Wave-4, Option A). A grouped child re-KYC that proposes a PAN
      //   DIFFERENT from the group's canonical PAN is an explicit request to LEAVE the group. For
      //   such a departure we validate the proposed identity as a STANDALONE (ungrouped) shop:
      //   `effectiveParentId = null`. This both (a) skips the pan-group-mismatch throw (the whole
      //   point — a changed PAN is now allowed, staged as a departure) AND (b) checks the new
      //   PAN/GST/bank/UPI don't collide with any outlet OUTSIDE (every outlet is "outside" when
      //   ungrouped). The actual `parentId` detach happens atomically at Gifsy approval; here we only
      //   STAGE the proposal (proposedPartner) exactly as any re-KYC. Gated on `outlet.partnerId`
      //   (re-KYC only) so a brand-new (grouped-before-KYC) outlet's behavior is byte-identical to
      //   today. A NON-departure re-KYC keeps `ourParentId` → identical to today.
      const isDeparture = outlet.partnerId
        ? await this.isGroupDeparture(
            tx,
            user.clientId,
            ourParentId,
            groupUniquenessDetails.panNumber,
            outlet.partnerId,
          )
        : false;
      const effectiveParentId = isDeparture ? null : ourParentId;

      const violation = await checkGroupUniqueness(tx, {
        clientId: user.clientId,
        ourParentId: effectiveParentId,
        details: groupUniquenessDetails,
        policy: identityPolicy,
        exceptPartnerId: outlet.partnerId ?? null,
      });
      if (violation) throw new BadRequestException(violation.message);

      // 3a-0b. GOVERNMENT REGISTRATION NUMBER UNIQUENESS (flag ON; §5.3). Advisory lock + check here, and the
      //   registration KycDocument row is created later in THIS transaction (3c-b) — so two concurrent creates of
      //   the same (tenant, type, number) serialize and the second sees the first's row. Same group (and this
      //   outlet's own partner) may share; a departure is validated standalone (effectiveParentId = null).
      // Also for a CARRIED (locked) registration number (audit #6): re-validated under the same lock — standalone on a
      // group departure (effectiveParentId = null) — and its row is copied inside this transaction (3c-b).
      if (
        (govRegPlan?.incomingDoc || govRegPlan?.carriedDoc) &&
        govRegPlan.number &&
        govRegPlan.type &&
        govRegPlan.type !== 'GST_CERTIFICATE'
      ) {
        await withGovRegLockRetry(assertGovRegistrationUnique(tx, {
          clientId: user.clientId,
          type: govRegPlan.type,
          number: govRegPlan.number,
          // Others: name + number together (owner decision; blank name = its own bucket).
          name: govRegPlan.name,
          exceptPartnerId: outlet.partnerId ?? null,
          effectiveGroupId: effectiveParentId,
        }));
      }

      // 3a. Resolve-or-create the ChannelPartner that OWNS this outlet.
      let partnerId: string;
      // PROPOSED (new) identity/payout + OUTLET ADDRESS patch for a re-KYC draft, staged on this
      // DRAFT's `proposedPartner` JSON. Under the STAGE-AT-APPROVAL model a re-KYC never overwrites
      // the live, already-approved ChannelPartner OR its Outlet at draft time — the proposed values
      // are applied ONLY at Gifsy approval (applyBridgeOutcome). A brand-new-outlet draft leaves
      // this undefined (column NULL) — it reserves its identity by CREATING the partner + writing
      // the outlet address directly (nothing is staged; the brand-new entity IS the draft).
      // Shape (re-KYC only): identity/payout scalars {businessName, ownerName, phone, gstNumber,
      //   panNumber, bankName, bankAccountNumber, bankAccountHolder, ifscCode, upiId, paymentMode}
      //   + the OUTLET ADDRESS {addressLine1, city, state, pincode} (the four fields the live
      //   outlet.update writes; addressLine2 isn't captured separately by the form → omitted).
      let proposedSnapshot: Prisma.InputJsonValue | undefined;

      if (outlet.partnerId) {
        // Re-KYC / already-owned outlet → STAGE the proposed changes; do NOT touch the partner OR
        // the outlet address. The top-of-tx acquireIdentityLocks + checkGroupUniqueness above ran as
        // a non-authoritative EARLY-UX pre-check (helpful error for the rep) — the AUTHORITATIVE lock
        // + uniqueness check + apply happen at approval, so an approved partner/outlet never carries
        // unverified re-KYC values.
        // GROUP-LEAVE via re-KYC (Wave-4, Option A — now implemented, PARTNER-MULTI-OUTLET.md §4.5).
        // A grouped child re-KYC proposing a PAN != the group PAN is a departure: it's validated as a
        // STANDALONE shop here (effectiveParentId=null above) and, at Gifsy approval, the identity is
        // applied AND `outlet.parentId` cleared ATOMICALLY (the DB trigger clears groupId). Nothing is
        // detached at draft time — the departure is only STAGED on proposedPartner, like any re-KYC.
        partnerId = outlet.partnerId;
        // Sub-Stockist GSTIN clear (review F3): a GSTIN that is the GROUP GSTIN SOURCE for other linked outlets can't be
        // removed through this KYC — the siblings would silently fall back to "Regular" with no group GSTIN to invoice
        // on. Refused loudly (inside the tx → nothing written) unless another group member keeps the same GSTIN.
        // STANDARD → never (ssGstCleared false).
        if (isSubstockist && ssGstCleared && effectiveParentId) {
          await this.assertNotGroupGstinSource(tx, user.clientId, outlet.partnerId, effectiveParentId);
        }
        // Stage the normalized, re-KYC-lock-applied identity patch (identity fields already
        // normalized via normalizeIdentityValue in partnerDetails) PLUS the KYC-captured outlet
        // address (pinned to stored for non-flagged fields by the re-KYC text lock above). `undefined`
        // values are dropped by the JSON serialization → at apply time an absent key means "leave
        // that field untouched" (preserving the exact semantics of the old in-place partner+outlet
        // updates). Address is applied to the PRIMARY outlet at approval (applyBridgeOutcome).
        proposedSnapshot = {
          ...partnerDetails,
          // VPA safeguard: the rail this re-KYC sets → applyBridgeOutcome clears the OTHER rail on
          // the live partner at approval. Absent (payout fields locked / rail empty → undefined, dropped
          // by JSON) → no payout keys are staged and approval writes/clears nothing payout-related.
          payoutRail,
          // FIX 2: the routing values of the staged rail CARRIED from the live partner (a LOCKED field
          // completing the rail — never rep-entered). Approval refuses (409) when any of them differs on
          // the row-locked partner ("changed, not just vanished"). Internal bookkeeping: never written
          // to the partner, stripped from every reviewer/rep surface (stripPayoutCarried). Absent when
          // no rail is staged or every routing field is rep-entered (dropped by JSON as undefined).
          [PAYOUT_CARRIED_KEY]: payoutRail
            ? carriedPayoutRouting(payoutRail, partnerDetails as Record<string, unknown>, storedPayout)
            : undefined,
          // Approval race (owner 2027-01-01): ANY re-KYC submitted while NO payout method was on file (admin-flagged
          // payment, blanket re-KYC, or the nothing-on-file opening) records what WAS on file; approval refuses (409)
          // if the partner's payout changed since (payoutOnFileChangedSinceSubmit). Internal bookkeeping (stripped like
          // payoutCarried). Absent when a payout was on file, or for a brand-new KYC.
          [PAYOUT_ON_FILE_SNAPSHOT_KEY]:
            storedPayout &&
            isPayoutMissingOnFile({
              upiId: storedPayout.upiId,
              accountNumber: storedPayout.bankAccountNumber,
              ifscCode: storedPayout.ifscCode,
            })
              ? payoutOnFileSnapshot(storedPayout)
              : undefined,
          addressLine1: text.address as string,
          city: text.city as string,
          state: text.state as string,
          pincode: text.pincode as string,
          // Government Registration Document (flag ON, §5.2 rule 10 + §6.1): a NON-GST document stages an explicit
          // GSTIN CLEAR (`gstNumber: null` — legacy proposals never carry null) when the live partner has one, and
          // GST Registration Type UNREGISTERED unless the outlet is grouped under a group GSTIN (the group lock
          // governs; invoiced on the group GSTIN). Applied ONLY at approval. Absent for GST / flag OFF.
          ...(govRegNonGst ? await this.govRegReKycStaging(tx, user.clientId, outlet.partnerId ?? null, effectiveParentId, govRegPlan) : {}),
          // Sub-Stockist GSTIN clear (every tenant, owner 2026-12-24): the SAME rule-10 staging as a non-GST document —
          // explicit GSTIN clear + UNREGISTERED unless a group GSTIN governs — so the partner never ends up Regular /
          // Composition with no GSTIN and Gifsy approval is never blocked by it. STANDARD → never (ssGstCleared false).
          ...(!govRegNonGst && ssGstCleared
            ? await this.ssGstClearStaging(tx, user.clientId, outlet.partnerId ?? null, effectiveParentId)
            : {}),
        } as unknown as Prisma.InputJsonValue;
      } else {
        // Partner-less (brand-new) outlet → resolve the owner login, then create the partner.
        // assertPhoneAvailable() above already blocked the phone if it belongs to a sales
        // employee or an existing partner OUTSIDE this group.
        //
        // Match by the LAST-10 digits (F2), the SAME normalization assertPhoneAvailable uses.
        // A raw `phone: dto.mobile` exact-match would MISS a same-digits User stored in a
        // different format (e.g. `91xxxxxxxxxx` vs `xxxxxxxxxx`), and — because
        // User @@unique([clientId, phone]) keys on the FULL string — would then create a
        // SECOND login for the same number instead of reusing the group's login-less sibling.
        const existingUser = await tx.user.findFirst({
          // Only an ACTIVE user reserves a phone (deactivate-frees-phone feature) — a
          // deactivated sibling's freed number must not be reused as a live login here.
          where: { clientId: user.clientId, phone: { endsWith: this.phoneLast10(dto.mobile) }, deletedAt: null, status: 'ACTIVE' },
          select: { id: true, status: true, role: true },
        });

        // Owner login for the new partner. Null = LOGIN-LESS (a grouped sibling that reuses
        // the group's shared phone; its login is the group's existing User, reached via the
        // picker — Stream D). User @@unique([clientId, phone]) means we must NOT create a
        // second User for a phone that already has one.
        let ownerUserId: string | null;
        if (existingUser) {
          // A User already carries this phone. For a GROUPED outlet whose group-aware phone
          // check PASSED, this existing User should be the group's single login. We confirm
          // it genuinely belongs to a SAME-GROUP sibling before reusing it as login-less;
          // otherwise it's some OTHER account (e.g. an admin) and must NOT be repurposed as
          // an outlet owner (H1).
          const sameGroupSibling =
            ourParentId != null
              ? await tx.channelPartner.findFirst({
                  where: {
                    clientId: user.clientId,
                    userId: existingUser.id,
                    isParent: false,
                    deletedAt: null,
                    outlets: { some: { parentId: ourParentId, clientId: user.clientId } },
                  },
                  select: { id: true },
                })
              : null;

          if (sameGroupSibling) {
            // Login-less sibling: reuse the group's existing login (do NOT create a 2nd User).
            ownerUserId = null;
          } else {
            // SAFE-ORPHAN REUSE (approach B). For an UNGROUPED outlet, this phone may belong to an
            // ORPHANED owner-login left behind when the 48h stale-draft cleanup HARD-DELETED an
            // abandoned brand-new partner: the partner row is gone but its PENDING_VERIFICATION
            // owner `User` survives, still holding the phone via User @@unique([clientId, phone]).
            // Without reuse a fresh KYC on the SAME outlet+phone would be permanently rejected here
            // (that User can never own the outlet → the outlet is un-KYC-able). assertPhoneAvailable()
            // has already blocked any phone belonging to a sales EMPLOYEE or a live partner OUTSIDE
            // this scope (for an ungrouped outlet that means ANY live partner), so a User reaching
            // here that owns NO ChannelPartner is provably the SAME owner → REUSE it as the new
            // partner's owner login instead of rejecting. All guards must hold: the outlet is
            // ungrouped, the User is still PENDING_VERIFICATION, its role is an OUTLET-OWNER role
            // (never an admin/sales login — H1), and it owns NO ChannelPartner (even a soft-deleted
            // one — userId is @unique on ChannelPartner, so a surviving row would P2002 the create).
            const isOwnerRole =
              existingUser.role === 'SSS' ||
              existingUser.role === 'WHOLESALER' ||
              existingUser.role === 'SUB_STOCKIST';
            const orphanEligible =
              ourParentId == null && existingUser.status === 'PENDING_VERIFICATION' && isOwnerRole;
            // Only pay for the "owns a partner?" read once the cheap gates pass.
            const existingPartner = orphanEligible
              ? await tx.channelPartner.findFirst({
                  where: { userId: existingUser.id },
                  select: { id: true },
                })
              : null;

            if (orphanEligible && !existingPartner) {
              // Reuse the orphan as THIS outlet's owner login. Refresh its name/role to the current
              // submission (a brand-new partner for this outlet); approval later flips it ACTIVE.
              // No 2nd User is created (User @@unique([clientId, phone])).
              await tx.user.update({
                where: { id: existingUser.id },
                data: { name: dto.partnerName, role: ownerRole },
              });
              ownerUserId = existingUser.id;
            } else {
              // A real, DIFFERENT account (owns a partner, or is a non-owner/non-pending login) →
              // never repurpose it as an outlet owner (H1).
              throw new BadRequestException(
                'This number is already registered to another account and cannot be used for an outlet.',
              );
            }
          }
        } else {
          // Create the owner User in PENDING_VERIFICATION (NOT a usable login until
          // GIFSY approval flips it to ACTIVE), then its ChannelPartner.
          const created = await tx.user.create({
            data: {
              clientId: user.clientId,
              phone: dto.mobile,
              name: dto.partnerName,
              role: ownerRole,
              status: 'PENDING_VERIFICATION',
            },
            select: { id: true },
          });
          ownerUserId = created.id;
        }
        partnerId = await this.createPartnerWithUniqueCode(tx, {
          clientId: user.clientId,
          userId: ownerUserId,
          outletCode: outlet.outletCode,
          // A brand-new partner never stages a clear (ssGstCleared needs an existing partner) → null never reaches here.
          details: { ...partnerDetails, gstNumber: partnerDetails.gstNumber ?? undefined },
          // Inherit the owner group's APPROVED classification at create (null for ungrouped/first member).
          // SO Declaration no-PAN/no-GST owners default to INDIVIDUAL/UNREGISTERED — the group lock
          // still takes precedence when one exists; both default to null for STANDARD (unchanged).
          entityType: groupClassification?.entityType ?? soDefaultEntityType,
          // Government Registration Document (flag ON): a non-GST document → UNREGISTERED unless the group locks it.
          gstRegistrationType:
            govRegCreateGstRegType !== undefined
              ? govRegCreateGstRegType
              : (groupClassification?.gstRegistrationType ?? govRegDefaultGstRegType ?? soDefaultGstRegType),
          // Set the DERIVED group key inline at CREATE so a grouped-before-KYC sibling enters
          // already-grouped — excluded from the (clientId,gst/pan) partial-unique index
          // (WHERE groupId IS NULL) with NO NULL window (the outlets trigger would otherwise
          // only set it moments later). Ungrouped outlet → null → strict partial index applies.
          groupId: outlet.parentId ?? null,
        });
      }

      // 3b. Link the outlet to its partner AND persist the KYC-captured address — for a BRAND-NEW
      //     outlet ONLY. The submitted address lives on Outlet, not ChannelPartner (schema:
      //     `addressLine1 // captured at KYC`). Under the STAGE-AT-APPROVAL model a RE-KYC no longer
      //     writes the address to the live Outlet here — it is staged on proposedPartner (above) and
      //     applied to the primary outlet ONLY at Gifsy approval (applyBridgeOutcome), exactly like
      //     the identity/payout fields, so an approved outlet never carries an unverified address.
      //     For a re-KYC the partnerId is unchanged (partnerId === outlet.partnerId), so there is
      //     nothing to write → the outlet.update is skipped entirely.
      if (!outlet.partnerId) {
        await tx.outlet.update({
          where: { id: outlet.id },
          data: {
            partnerId,
            // Address fields come from the LOCKED text (full form editable on a brand-new outlet).
            addressLine1: text.address as string,
            city: text.city as string,
            state: text.state as string,
            pincode: text.pincode as string,
          },
        });
      }

      // 3c. Create the submission (duplicate guard scoped to THIS partner). The re-KYC
      //     PROPOSED patch (undefined for a brand-new-outlet draft) rides along as
      //     `proposedPartner` — the values applied to the live partner only at approval.
      const created = await this.createSubmissionRow(tx, {
        user,
        dto,
        status,
        escalatedFrom,
        partnerId,
        outletId: outlet.id,
        inFlightStatuses: [...IN_FLIGHT_STATUSES],
        proposedPartner: proposedSnapshot,
        // SO Declaration variant (undefined for STANDARD → DB default STANDARD, NULL JSON/key).
        declarationData,
        soSignatureKey,
        // Sub-Stockist KYC: the outlet type's policy at create (undefined for STANDARD → DB default).
        kycPolicy: isSubstockist ? SUBSTOCKIST_POLICY : undefined,
        // Outlet-master geo-fence outcome + instrumentation (all null for every non-gated tenant → byte-identical).
        geoFenceStatus,
        geoFenceDistanceM,
        geoFenceAccuracyM,
        geoLockMs,
      });

      // 3c-b. GOVERNMENT REGISTRATION DOCUMENT row (flag ON, §5.3) — created INSIDE this transaction (the only
      //   document that moves into the tx) so the uniqueness lock/check above and this row commit atomically.
      //   Metadata = the normalized number / Others name (absent keys omitted; GST Certificate → none). The post-tx
      //   document loop skips this exact object.
      if (govRegPlan?.incomingDoc) {
        const regDoc = govRegPlan.incomingDoc;
        const file = this.resolveIncomingDocFile(regDoc, created.id);
        const meta: Record<string, string> = {};
        if (govRegPlan.type && govRegPlan.type !== 'GST_CERTIFICATE') {
          if (govRegPlan.number) meta[GOV_REG_META_NUMBER] = govRegPlan.number;
          if (govRegPlan.type === 'GOVREG_OTHER' && govRegPlan.name) meta[GOV_REG_META_NAME] = govRegPlan.name;
        }
        if (govRegPlan.openedNotOnFile) meta[REKYC_OPENED_META_KEY] = REKYC_OPENED_NOT_ON_FILE;
        await tx.kycDocument.create({
          data: {
            kycSubmissionId: created.id,
            documentType: regDoc.type as KycDocumentType,
            fileUrl: file.fileUrl,
            fileKey: file.fileKey,
            fileName: regDoc.fileName ?? null,
            mimeType: regDoc.mimeType ?? null,
            fileSizeBytes: regDoc.fileSizeBytes ?? null,
            status: 'PENDING',
            ...(Object.keys(meta).length ? { metadata: meta as Prisma.InputJsonValue } : {}),
          },
        });
      }
      // Locked re-KYC: the accepted prior registration document, WITH its metadata (§6.3), inside this transaction
      // (audit #6) — the post-tx carry loop skips registration types for flag-ON tenants.
      if (govRegPlan?.carriedDoc) {
        const c = govRegPlan.carriedDoc;
        await tx.kycDocument.create({
          data: {
            kycSubmissionId: created.id,
            documentType: c.documentType,
            fileUrl: c.fileUrl,
            fileKey: c.fileKey,
            fileName: c.fileName,
            mimeType: c.mimeType,
            fileSizeBytes: c.fileSizeBytes,
            status: 'PENDING',
            metadata: withoutOpenedTag(c.metadata as Prisma.JsonValue | null | undefined),
          },
        });
      }

      // 3d. C6 — pre-seed APPROVED GROUP_INHERITED verification items for the group-shareable fields
      //     already vetted on the group's APPROVED source. Runs AFTER the submission row exists (FK)
      //     and inside the SAME tx so a rolled-back create never leaves orphan items. Only the 3
      //     group fields are ever seeded; address/photos stay lazily-PENDING so the bridge keeps the
      //     submission PENDING_GIFSY until a reviewer approves them. REVERSIBLE: verifyField's upsert
      //     overwrites source→PORTAL + decision on a later manual verify/reject (no special-casing).
      if (groupInheritSourcePartnerId) {
        const sourcePartnerId = groupInheritSourcePartnerId;
        const inheritedKeys = [
          inheritGstValidation ? ('GST_VALIDATION' as KycFieldKey) : null,
          inheritGstDocument ? ('GST_DOCUMENT' as KycFieldKey) : null,
          inheritPayment ? ('PAYMENT' as KycFieldKey) : null,
        ].filter((k): k is KycFieldKey => k != null);
        if (inheritedKeys.length > 0) {
          const inheritedAt = new Date();
          await tx.kycVerificationItem.createMany({
            data: inheritedKeys.map((fieldKey) => ({
              kycSubmissionId: created.id,
              fieldKey,
              decision: 'APPROVED' as const,
              source: 'GROUP_INHERITED' as const,
              verifiedAt: inheritedAt,
              evidence: { groupInherited: true, sourcePartnerId } as Prisma.InputJsonValue,
            })),
            skipDuplicates: true,
          });
        }
      }

      return created;
    });

    // Re-KYC "nothing on file": what this submission CAPTURED in slots the rule opened (text the rep filled +
    // documents actually supplied) — recorded on the DRAFT history row (audit) and surfaced to reviewers
    // (getOne `reKycNotOnFile`) as "Newly captured — nothing was on file". Absent when nothing was opened.
    const openedDocsCaptured = [
      ...new Set([
        ...(dto.documents ?? [])
          .filter((d) => !!d.type && openedDocTypes.has(d.type) && !(govRegOn && isGovRegType(d.type)))
          .map((d) => d.type as string),
        ...(govRegPlan?.openedNotOnFile && govRegPlan.incomingDoc?.type ? [govRegPlan.incomingDoc.type as string] : []),
      ]),
    ].sort();
    // The payment group opened ONLY because no payout method was on file, and the rep set one → "Payment details".
    if (payoutOpenedNotOnFile && payoutRail) openedTextFields.push(REKYC_PAYMENT_NOT_ON_FILE_FIELD);
    const reKycNotOnFile =
      openedTextFields.length || openedDocsCaptured.length
        ? { fields: [...openedTextFields].sort(), docTypes: openedDocsCaptured }
        : null;

    // 6. Log initial status history (DRAFT — not yet routed; consent() records the
    //    transition to the approver bucket once the outlet-owner OTP is verified).
    await this.prisma.kycStatusHistory.create({
      data: {
        kycSubmissionId: submission.id,
        toStatus: status as never,
        changedByUserId: user.sub,
        notes: reKycNotOnFile
          ? `Saved — awaiting outlet consent (OTP) before routing to the approver. Newly captured (nothing was on file): ${[
              ...reKycNotOnFile.fields.map((f) => REKYC_TEXT_LABELS[f] ?? f),
              ...reKycNotOnFile.docTypes.map((t) => REKYC_DOC_LABELS[t] ?? GOV_REG_LABELS[t as GovRegistrationDocType] ?? t),
            ].join(', ')}`
          : 'Saved — awaiting outlet consent (OTP) before routing to the approver',
        ...(reKycNotOnFile ? { metadata: { reKycNotOnFile } as Prisma.InputJsonValue } : {}),
      },
    });

    // 7. Create KycDocument records for each submitted document.
    const docPromises: Promise<unknown>[] = [];

    // RE-KYC LOCK (documents): when the admin flagged specific fields, the rep may only
    // change documents whose `type` is a flagged doc type — OR a re-KYC document slot with
    // NOTHING on the prior submission (isDocSlotMissingOnFile: e.g. an imported outlet with no
    // owner photo / address proof / cheque / GST certificate — locking an empty required slot
    // would deadlock the re-KYC). A non-flagged incoming doc whose slot HAS a document is NOT
    // trusted from the payload; the prior submission's document of that type is CARRIED FORWARD
    // server-side below. null = no field flags → process all docs.
    //
    // Carry forward non-flagged documents from the PRIOR submission. A re-KYC resubmit
    // creates a NEW KycSubmission and KycDocument rows are keyed to it, so simply skipping
    // the non-flagged incoming docs would leave the new submission with NO document of that
    // type (the reviewer would see an empty panel — data loss). Copy the prior submission's
    // rows for every non-flagged, non-signature type (server-authoritative: a locked doc can
    // neither be dropped nor swapped for a crafted fileKey). The SAME prior submission decides
    // what is "on file" (the sales outlets list mirrors it as existingKyc.onFileDocTypes). Both were resolved
    // BEFORE the create transaction (priorForCarry / allowedDocs) so a stale-list refusal never orphans a draft.
    if (allowedDocs && outlet.partnerId) {
      const allowed = allowedDocs;
      const carried = new Set<string>();
      // Payment group (owner 2026-12-07): a cheque opened only because ANOTHER payment field was flagged keeps the
      // prior cheque when the rep sends none (e.g. switched to UPI, or kept the same account) — never silently lost.
      const chequeFlaggedItself = (reKycFlags as Record<string, unknown> | null)?.cancelledCheque === true;
      const chequeSent = (dto.documents ?? []).some((x) => x.type === 'CANCELLED_CHEQUE');
      for (const d of priorForCarry?.documents ?? []) {
        if (d.documentType === 'SIGNATURE') continue; // signature is always re-collected below
        // The ASM declaration belongs to ITS submission's approval — never carried to a new KYC (a fresh one is signed).
        if (d.documentType === 'ASM_DECLARATION') continue;
        // A UPI submission clears the bank rail at approval → its cheque is never carried (money path above).
        if (d.documentType === 'CANCELLED_CHEQUE' && chequeExcluded) continue;
        // Kept only when the bank account is UNCHANGED (a changed one was refused above without a new cheque).
        const keepGroupCheque = d.documentType === 'CANCELLED_CHEQUE' && !chequeFlaggedItself && !chequeSent;
        // Sub-Stockist PAN card / GST certificate in an OPEN slot → THE shared keep rule (ssKeepPriorDoc — the SAME
        // predicate the S7/S8 check used): kept only when no new one is accepted and it still proves the number (a
        // changed / cleared GSTIN or PAN never carries the old document; a flagged certificate is never carried).
        const keepSsIdDoc = ssKeepPriorDoc(d.documentType);
        if (allowed.has(d.documentType) && !keepGroupCheque && !keepSsIdDoc) continue; // flagged → the rep provides a new one
        // Flag ON: registration documents are carried inside the create transaction from the ACCEPTED prior
        // (planGovRegistration / audit #5–#6), never from this latest-any-status submission.
        if (govRegOn && isGovRegType(d.documentType)) continue;
        if (carried.has(d.documentType)) continue; // one (latest) per type
        carried.add(d.documentType);
        docPromises.push(
          this.prisma.kycDocument.create({
            data: {
              kycSubmissionId: submission.id,
              documentType: d.documentType,
              fileUrl: d.fileUrl,
              fileKey: d.fileKey,
              fileName: d.fileName,
              mimeType: d.mimeType,
              fileSizeBytes: d.fileSizeBytes,
              status: 'PENDING',
              // Decision 17 (owner-approved platform-wide, §6.3): carry the document's metadata for ALL types — a
              // registration number (GOVREG_*) and a Bajaj imported OTHER's `label` survive the re-KYC. Null → omitted.
              // The "nothing on file" capture tag is NOT carried: a carried document is no longer newly captured.
              metadata: withoutOpenedTag(d.metadata),
            },
          }),
        );
      }
    }

    const ssResendCopied = new Set<string>();
    if (dto.documents?.length) {
      for (const doc of dto.documents) {
        if (!doc.type) continue;
        // Government Registration Document (flag ON): already created inside the create transaction (3c-b).
        if (govRegPlan?.incomingDoc && doc === govRegPlan.incomingDoc) continue;
        // Flag ON: a registration document is accepted ONLY through the plan above (its editability — flagged or
        // nothing on file — is decided there against the ACCEPTED prior, §6.3). Any other one is ignored here.
        if (govRegOn && isGovRegType(doc.type)) {
          this.logger.warn(
            `re-KYC lock: ignored registration document ${doc.type} on outlet ${outlet.outletCode} (not the planned document)`,
          );
          continue;
        }

        // A UPI submission clears the bank rail at approval → no cheque is stored with it (the wizard never sends
        // one in UPI mode; an old cached form might).
        if (doc.type === 'CANCELLED_CHEQUE' && chequeExcluded) continue;

        // Locked types (flagged NOT, and a document IS on file) are carried forward from the prior
        // submission above — ignore any incoming (untrusted) doc of that type on a re-KYC resubmit.
        if (allowedDocs && !allowedDocs.has(doc.type)) {
          this.logger.warn(
            `re-KYC lock: ignored non-flagged document type ${doc.type} on outlet ${outlet.outletCode} (prior carried forward)`,
          );
          continue;
        }

        // Sub-Stockist (audit round 2, F3): the on-file PAN card / GST certificate re-sent under its legacy key is the
        // document on file — carried forward above by ssKeepPriorDoc, never re-stored (its key would be refused below).
        // Blanket re-KYC (no carry loop — review F4): the recognised prior row is COPIED here (same columns as the
        // carry loop), once per type; a stale one (GSTIN cleared) is not — the S7/S8 check already judged without it.
        if (ssIsPriorResend(doc)) {
          if (!allowedDocs && !ssStaleOnFile(doc.type) && !ssResendCopied.has(doc.type)) {
            const p = (priorForCarry?.documents ?? []).find((x) => x.documentType === doc.type && x.fileKey === doc.fileKey);
            if (p) {
              ssResendCopied.add(doc.type);
              docPromises.push(
                this.prisma.kycDocument.create({
                  data: {
                    kycSubmissionId: submission.id,
                    documentType: p.documentType,
                    fileUrl: p.fileUrl,
                    fileKey: p.fileKey,
                    fileName: p.fileName,
                    mimeType: p.mimeType,
                    fileSizeBytes: p.fileSizeBytes,
                    status: 'PENDING',
                    metadata: withoutOpenedTag(p.metadata),
                  },
                }),
              );
            }
          }
          continue;
        }

        let fileUrl: string;
        let fileKey: string;
        if (doc.fileKey) {
          // A GCS object reference — accept ONLY keys this tenant owns (the upload
          // endpoint always tenant-folders as kyc/<clientId>/…). Reconstruct the URL
          // from the validated key; never trust a client-supplied fileUrl (a foreign
          // key would otherwise be signed into another tenant's doc at review time).
          if (!doc.fileKey.startsWith(`kyc/${user.clientId}/`)) {
            throw new BadRequestException('Invalid document reference');
          }
          fileKey = doc.fileKey;
          fileUrl = this.storage.publicUrl(fileKey);
        } else if (doc.dataUrl) {
          // Legacy inline base64 fallback.
          fileUrl = doc.dataUrl;
          fileKey = `kyc/${submission.id}/${doc.type}/${Date.now()}`;
        } else {
          fileUrl = `pending://kyc/${submission.id}/${doc.type}`;
          fileKey = `kyc/${submission.id}/${doc.type}/${Date.now()}`;
        }

        docPromises.push(
          this.prisma.kycDocument.create({
            data: {
              kycSubmissionId: submission.id,
              documentType: doc.type as KycDocumentType,
              fileUrl,
              fileKey,
              fileName: doc.fileName ?? null,
              mimeType: doc.mimeType ?? null,
              fileSizeBytes: doc.fileSizeBytes ?? null,
              status: 'PENDING',
              // Captured in a slot opened by the re-KYC "nothing on file" rule → tagged for reviewers.
              ...(openedDocTypes.has(doc.type)
                ? { metadata: { [REKYC_OPENED_META_KEY]: REKYC_OPENED_NOT_ON_FILE } as Prisma.InputJsonValue }
                : {}),
            },
          }),
        );
      }
    }

    // 8. Signature document — store the base64 PNG.
    if (dto.signatureDataUrl) {
      docPromises.push(
        this.prisma.kycDocument.create({
          data: {
            kycSubmissionId: submission.id,
            documentType: 'SIGNATURE',
            fileUrl: dto.signatureDataUrl,
            fileKey: `kyc/${submission.id}/SIGNATURE/${Date.now()}`,
            fileName: 'signature.png',
            mimeType: 'image/png',
            status: 'PENDING',
          },
        }),
      );
    }

    // 8b. GROUP DOCUMENT CARRY-FORWARD (attach). The decision, validation, and PAN/unchanged checks
    //     all happened pre-tx (§2a) — a single resolve stashed the exact source docs to attach, so the
    //     validation and the attach can never diverge. Here we just create the KycDocument rows on the
    //     new submission, reusing the source's fileKey (no GCS copy) exactly like the re-KYC carry
    //     above, so the reviewer sees a complete, approved-provenance document set.
    if (groupCarryGstCert) {
      docPromises.push(
        this.prisma.kycDocument.create({
          data: {
            kycSubmissionId: submission.id,
            documentType: 'GST_CERTIFICATE',
            fileUrl: groupCarryGstCert.fileUrl,
            fileKey: groupCarryGstCert.fileKey,
            fileName: groupCarryGstCert.fileName,
            mimeType: groupCarryGstCert.mimeType,
            fileSizeBytes: groupCarryGstCert.fileSizeBytes,
            status: 'PENDING',
            // Decision 17: metadata travels with the carried document (null → omitted).
            metadata: (groupCarryGstCert.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        }),
      );
    }
    if (groupCarryCheque) {
      docPromises.push(
        this.prisma.kycDocument.create({
          data: {
            kycSubmissionId: submission.id,
            documentType: 'CANCELLED_CHEQUE',
            fileUrl: groupCarryCheque.fileUrl,
            fileKey: groupCarryCheque.fileKey,
            fileName: groupCarryCheque.fileName,
            mimeType: groupCarryCheque.mimeType,
            fileSizeBytes: groupCarryCheque.fileSizeBytes,
            status: 'PENDING',
            metadata: (groupCarryCheque.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        }),
      );
    }

    await Promise.all(docPromises);

    // NOTE: the approver is NOT notified here. Routing + the approver notification are
    // deferred to consent() (after the outlet-owner OTP verifies) so the KYC only reaches
    // the approver's queue once the outlet has confirmed it.

    // NOTE: the outlet-owner "KYC submitted" WhatsApp is intentionally NOT sent here.
    // It fires from consent() AFTER the outlet owner verifies the consent OTP — the OTP
    // sent to the outlet's own phone is the outlet's confirmation of the KYC, so the
    // "submitted" message must follow that confirmation, not this (pre-consent) create.

    return { submissionId: submission.id, status, escalatedFrom };
  }

  // ─── 48h STALE-DRAFT CLEANUP (partner-child owner groups) ────────────────────
  /**
   * Reclaim identity values (PAN/GST/bank/UPI) reserved by KYC DRAFTs that were started
   * but never completed. A DRAFT create() already writes the partner's identity fields (and,
   * for a brand-new outlet, creates the partner), so an abandoned DRAFT keeps "holding" those
   * values against the group-uniqueness engine. After 48h we release them:
   *
   *   • Brand-new-outlet draft (partner created FOR this KYC, never routed/onboarded, no wallet)
   *     → HARD-DELETE the partner, then delete the draft. A HARD delete (not a soft delete) is
   *     required because it SetNulls the outlet's partnerId (onDelete: SetNull) so the outlet is
   *     free to be re-KYC'd fresh (and its surviving owner login can be reused — see create()'s
   *     safe-orphan branch). Freeing the partial-unique GST/PAN slot alone would NOT need a hard
   *     delete: that index is `WHERE deletedAt IS NULL`, so a soft delete already drops the row
   *     out of it — the outlet re-link is the real reason for the hard delete.
   *   • Re-KYC draft (`proposedPartner` present) → the STAGE-AT-APPROVAL model means the live,
   *     already-approved partner was NEVER overwritten at draft time (the proposed values live only
   *     on the DRAFT's `proposedPartner` JSON and are applied to the partner ONLY at Gifsy approval).
   *     So an abandoned re-KYC draft reserves NOTHING on the partner → we simply DELETE the draft;
   *     there is no partner to revert, delete, or lock.
   *
   * The two cases are discriminated by `proposedPartner` (set only on a re-KYC create). The
   * brand-new (partner-delete) path carries a delete-safety guard — no wallet, no non-DRAFT
   * submission, and no downstream redemption/payout/visibility/leaderboard data of any kind — so a
   * partner that became real between draft-create and cleanup is never destroyed.
   *
   * Idempotent + chunked: each draft is handled in its OWN small transaction (never one giant
   * tx → avoids an at-scale statement-timeout 500), re-reading state inside the tx so a draft
   * that routed/resubmitted in the meantime is left alone. A re-run simply finds fewer drafts.
   *
   * Invoked by an internal, secret-gated, Cloud-Scheduler-driven endpoint (see KycController.
   * cleanupStaleDrafts) — Cloud Run throttles in-process timers, so it must be an HTTP hit.
   */
  async cleanupStaleKycDrafts(): Promise<{
    deletedDrafts: number;
    deletedPartners: number;
  }> {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const PAGE = 200;
    let deletedDrafts = 0;
    let deletedPartners = 0;

    // Page over stale DRAFTs. Every processed draft is deleted, so the matching set strictly
    // shrinks — we just re-fetch the first page until it's empty. `progressed` guards against
    // an infinite loop if a whole page fails to process (they'd otherwise be re-fetched forever).
    for (;;) {
      const page = await this.prisma.kycSubmission.findMany({
        // A row carrying a signed ASM declaration (Bajaj Sub-D) is never listed — it is audit evidence (and can't fill
        // the page and stall the sweep); cleanupOneStaleDraft re-checks inside its transaction.
        where: { status: 'DRAFT', createdAt: { lt: cutoff }, approverDeclaration: { equals: Prisma.DbNull } },
        select: { id: true },
        take: PAGE,
      });
      if (page.length === 0) break;

      let progressed = false;
      for (const { id } of page) {
        try {
          const r = await this.cleanupOneStaleDraft(id, cutoff);
          if (r.deletedDraft) {
            deletedDrafts++;
            progressed = true;
          }
          if (r.deletedPartner) deletedPartners++;
        } catch (e) {
          // One bad draft must never abort the whole sweep. Log + continue; it is retried on
          // the next scheduled run (idempotent). Not counted as progress → guards termination.
          this.logger.warn(`[kyc-cleanup] draft ${id} skipped: ${e}`);
        }
      }

      if (!progressed) break; // nothing deletable this page → stop (avoid re-fetching forever)
    }

    this.logger.log(
      `[kyc-cleanup] done: deletedDrafts=${deletedDrafts} deletedPartners=${deletedPartners}`,
    );
    return { deletedDrafts, deletedPartners };
  }

  /** Handle ONE stale draft in its own transaction (tenant-safe: keyed by the draft's own id). */
  private async cleanupOneStaleDraft(
    draftId: string,
    cutoff: Date,
  ): Promise<{ deletedDraft: boolean; deletedPartner: boolean }> {
    const noop = { deletedDraft: false, deletedPartner: false };
    return this.prisma.$transaction(async (tx) => {
      // Re-read INSIDE the tx (race/idempotency guard): the draft may have been routed,
      // deleted, or resubmitted since it was listed by the paging query above.
      const draft = await tx.kycSubmission.findUnique({
        where: { id: draftId },
        select: { id: true, status: true, partnerId: true, proposedPartner: true, createdAt: true, approverDeclaration: true },
      });
      if (!draft) return noop; // already gone
      // Only act on a row that is STILL a stale DRAFT (a status flip means it routed → keep it).
      if (draft.status !== 'DRAFT' || draft.createdAt >= cutoff) return noop;
      // Bajaj Sub-D: a row carrying a SIGNED ASM declaration is audit evidence — never hard-deleted (defence in depth;
      // update() already refuses to send a signed KYC back to DRAFT).
      if (asDeclSnapshot(draft.approverDeclaration)?.signedAt) {
        this.logger.warn(`[kyc-cleanup] draft ${draftId} kept: it carries a signed ASM declaration`);
        return noop;
      }

      let deletedPartner = false;

      // A re-KYC draft (`proposedPartner` present) NEVER overwrote its live partner — the proposed
      // values are staged on the DRAFT and only applied at approval (stage-at-approval model). So an
      // abandoned re-KYC reserves nothing → there is no partner to revert/delete; just drop the draft.
      // Only a BRAND-NEW-outlet draft (no proposedPartner) owns a throwaway partner to reclaim.
      if (draft.partnerId && !draft.proposedPartner) {
        const partner = await tx.channelPartner.findUnique({
          where: { id: draft.partnerId },
          select: {
            id: true,
            wallets: { select: { id: true }, take: 1 },
            // Any OTHER submission that ever routed beyond DRAFT ⇒ a real partner → never delete.
            kycSubmissions: {
              where: { id: { not: draft.id }, status: { not: 'DRAFT' } },
              select: { id: true },
              take: 1,
            },
            // "Provably never became real" delete-safety: ANY downstream row of these kinds means
            // the partner is live (money / points / history) and must never be hard-deleted.
            redemptionOrders: { select: { id: true }, take: 1 },
            payoutTransactions: { select: { id: true }, take: 1 },
            // (visibility is now keyed per-OUTLET, not per-partner — no partner-scoped
            // visibility relation to guard on here since the VISIBILITY-POSM rebuild.)
            leaderboardEntries: { select: { id: true }, take: 1 },
          },
        });

        if (partner) {
          // Delete the throwaway partner (freeing the reserved GST/PAN/bank + SetNulling
          // outlet.partnerId) ONLY when it PROVABLY never became real: no wallet, no OTHER
          // submission past DRAFT, and NO downstream redemption/payout/visibility/leaderboard row.
          // NOTE: the old `onboardedAt == null` clause was DEAD — KYC approval activates the outlet
          // + creates the wallet but never sets ChannelPartner.onboardedAt, so it was always null for
          // an outlet partner and gated nothing. `isActive` is intentionally NOT a gate either —
          // brand-new KYC partners are created isActive:true, so requiring isActive=false frees nothing.
          const deleteSafe =
            partner.wallets.length === 0 &&
            partner.kycSubmissions.length === 0 &&
            partner.redemptionOrders.length === 0 &&
            partner.payoutTransactions.length === 0 &&
            partner.leaderboardEntries.length === 0;
          if (deleteSafe) {
            // HARD delete: SetNulls outlet.partnerId + any other kycSubmission.partnerId
            // (onDelete: SetNull) and cascades the (absent) wallet — releasing the reserved
            // GST/PAN/bank for a fresh KYC on the same outlet.
            await tx.channelPartner.delete({ where: { id: partner.id } });
            deletedPartner = true;
          }
        }
      }

      await tx.kycSubmission.delete({ where: { id: draft.id } });
      return { deletedDraft: true, deletedPartner };
    });
  }

  // ─── GET /v1/kyc ─────────────────────────────────────────────────────────────
  async list(user: JwtPayload, q: ListKycQueryDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: Prisma.KycSubmissionWhereInput = { ...this.kycTenantFilter(user) };

    // DRAFT visibility (owner 2026-08-11): a DRAFT KYC is a work-in-progress owned by the
    // rep who started it — visible ONLY to its creator so they can continue it, and hidden
    // from EVERY approver/manager/admin queue. Exclude any DRAFT whose submitter is not the
    // caller. This layers on top of the tenant/subtree scoping below (a tenant-wide admin has
    // no own-drafts → sees none; a rep sees only their own DRAFT alongside their scoped rows).
    // Reused for the tab-count groupBy below so the counts never tally hidden drafts.
    const draftNot: Prisma.KycSubmissionWhereInput = {
      AND: [{ status: 'DRAFT' }, { userId: { not: user.sub } }],
    };
    where.NOT = draftNot;

    // Sales hierarchy scoping (Q4 + owner 2026-06-24): a sales manager sees their
    // WHOLE downline's KYC (every status — the FE "Approval Pending" tab filters to
    // the caller's level); a leaf rep sees their own. The old per-level tenant-wide
    // status filter leaked every SO's queue to every other SO — replaced here. The
    // submitter (KycSubmission.userId = the rep who filed it) must be in the caller's
    // subtree. Admins/MIS/Gifsy stay tenant-wide / cross-tenant.
    let submitterScope: string[] | null = null;
    let submitterWhere: Prisma.KycSubmissionWhereInput | null = null;
    let removedSalesIdByUserId: Map<string, string> | null = null;
    if (!this.canReadTenantWide(user.role)) {
      const scope = await this.resolveSalesScope(user);
      removedSalesIdByUserId = scope?.removedSalesIdByUserId ?? null;
      submitterScope = scope ? scope.subtreeUserIds : [user.sub];
      // K1: the scope WHERE also carries the removed-submitter rows (snapshot chain / legacy current link).
      submitterWhere = scope ? scope.submitterWhere : { userId: { in: submitterScope } };
      Object.assign(where, submitterWhere);
    }

    // Live hierarchy (owner 2026-12-22): a field-stage KYC shows the level of its LIVE approver, not the stored one.
    // ONE scan of the field-stage rows in this scope (bounded: in-flight field approvals only) serves the row overlay,
    // the tab counts and a level filter — so "Awaiting ASM" in the list, the count and the filter always agree.
    const scanWhere: Prisma.KycSubmissionWhereInput = { ...where, status: { in: [...FIELD_APPROVAL_STATUS_LIST] } };
    const scanField = async () => {
      const rows =
        (await this.prisma.kycSubmission.findMany({
          where: scanWhere,
          select: { id: true, status: true, userId: true, submitterManagerChain: true, user: { select: { clientId: true } } },
        })) ?? [];
      const live = await this.liveApprovalsFor(user, rows.map((s) => ({ ...s, clientId: s.user?.clientId ?? null })));
      return { rows, live };
    };
    let scanned: Awaited<ReturnType<typeof scanField>> | null = null;
    const canSeeNames = this.canReadTenantWide(user.role) || user.role.startsWith('SALES');

    const tenantWide = this.canReadTenantWide(user.role);
    const noApproverFilter = tenantWide && q.noActiveApprover === 'true';
    if (noApproverFilter) {
      // Admin "No active manager" filter: exactly the field-stage KYCs with nobody live above the rep.
      scanned = await scanField();
      const ids = scanned.rows.filter((s) => scanned!.live.get(s.id)?.noActiveApprover).map((s) => s.id);
      where.id = { in: ids };
    }
    if (q.status && tenantWide) {
      if (isFieldApprovalStatus(q.status)) {
        scanned = scanned ?? (await scanField());
        const { rows: fieldScan, live: liveById } = scanned;
        // A level filter matches the LIVE level (a KYC stored at SO whose SO left is an ASM item now).
        const levelIds = (fieldScan ?? []).filter((s) => (liveById.get(s.id)?.effectiveStatus ?? s.status) === q.status).map((s) => s.id);
        const prev = (where.id as { in?: string[] } | undefined)?.in;
        where.id = { in: prev ? levelIds.filter((id) => prev.includes(id)) : levelIds };
      } else {
        where.status = q.status;
      }
    }

    const [submissions, total] = await Promise.all([
      this.prisma.kycSubmission.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, phone: true } },
          // Identity shown on the sales KYC list = the OUTLET (name/code/phone), with
          // businessName kept only as a fallback. The submitter (user) stays the rep.
          partner: {
            select: {
              id: true,
              businessName: true,
              ownerName: true,
              phone: true,
              outlets: {
                select: {
                  id: true,
                  name: true,
                  outletCode: true,
                  phone: true,
                  programName: true,
                  programCategory: true,
                  outletType: { select: { code: true } },
                  // Drives the RE_KYC_REQUIRED display override below — an admin re-KYC
                  // upload sets reKycFlags without flipping the (APPROVED) submission.
                  reKycFlags: true,
                },
              },
            },
          },
          documents: { select: { id: true, documentType: true, status: true } },
          // Every PENDING_GIFSY entry for this submission — the LATEST one is the start of the
          // Gifsy-stage SLA clock (a bounced KYC that re-enters restarts it). Used ONLY to derive
          // the per-row `gifsyEnteredAt` below; the raw history never leaves the response.
          // toStatus is selected (not just createdAt) because latestGifsyEntryMs re-checks it.
          statusHistory: {
            where: { toStatus: 'PENDING_GIFSY' },
            select: { toStatus: true, createdAt: true },
          },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.kycSubmission.count({ where }),
    ]);

    const statusCounts = await this.prisma.kycSubmission.groupBy({
      by: ['status'],
      where: this.canReadTenantWide(user.role)
        ? { ...this.kycTenantFilter(user), NOT: draftNot }
        : { ...(submitterWhere ?? { userId: { in: submitterScope ?? [user.sub] } }), ...this.kycTenantFilter(user), NOT: draftNot },
      _count: { status: true },
    });

    // Live hierarchy: the field-stage scan (already run for a filter, else run now — after the page query). Skipped when
    // this read is a NON-field status tab (no field rows on the page; its counts stay stored) or when the scope has no
    // field-stage KYC at all (the grouped counts say so) — then nothing needs a live level.
    const fieldInScope = statusCounts.some((c) => isFieldApprovalStatus(c.status) && (c._count?.status ?? 0) > 0);
    const nonFieldTab = !!q.status && tenantWide && !isFieldApprovalStatus(q.status);
    if (!scanned && fieldInScope && !nonFieldTab) scanned = await scanField();
    const fieldScan = scanned?.rows ?? [];
    const liveById = scanned?.live ?? new Map<string, LiveApproval>();
    const callerSu = await this.callerSalesUserId(user);

    // Display override: an admin re-KYC upload sets Outlet.reKycFlags but leaves the
    // latest submission APPROVED. Surface such rows as RE_KYC_REQUIRED so they appear
    // under the rep's Re-KYC filter/tasks (mirrors the admin deriveKycStatus + the sales
    // buildOutlets derivation — reKycFlags is the single source of truth for re-KYC).
    // BUT once the rep has RESUBMITTED (this submission is in-flight / under review), the
    // in-flight status must show through — else a just-resubmitted re-KYC keeps reading as
    // "Re-KYC Required" instead of "Under Review" (the flags stay set until approval).
    // GIFSY-reject fast-track markers for the page in ONE query (no N+1) — `fastTrack` per row. D2: ONLY when a
    // tenant in the caller's scope has the flag; otherwise no query and no key (flag-off JSON byte-identical).
    const fastTrackById = (await this.fastTrackInScope(user))
      ? await loadKycFastTrackMap(this.prisma, submissions.map((s) => s.id))
      : null;
    // Bajaj Sub-D ASM declaration: which rows' OWN outlet is of a Sub-Stockist type (the declaration gate). Only read on
    // a Bajaj page that holds a SUBSTOCKIST-policy row; a failed read marks every such row as expecting one (never hides).
    let listSsOutlets = new Set<string>();
    if (asmDeclarationApplies(user.clientId, SUBSTOCKIST_POLICY) && submissions.some((s) => isSubstockistPolicy(s.kycPolicy))) {
      try {
        listSsOutlets = await this.substockistOutletIdSet(submissions.map((s) => s.outletId));
      } catch (e) {
        this.logger.warn(`[asm-declaration] list outlet-type read failed; marking Sub-D rows: ${e instanceof Error ? e.message : String(e)}`);
        listSsOutlets = new Set(submissions.map((s) => s.outletId).filter((x): x is string => !!x));
      }
    }
    const mapped = submissions.map((s) => {
      // Strip the raw statusHistory out of the response — it is an internal detail; the FE
      // only needs the derived `gifsyEnteredAt` (latest PENDING_GIFSY entry, ISO or null) to
      // compute the Gifsy-stage SLA badge. submittedAt/approvedAt/reviewedAt/updatedAt/status
      // stay on `rest` (the FE computes the field-stage clock + freeze from those).
      const { statusHistory, ...rest } = s;
      const gifsyMs = latestGifsyEntryMs(statusHistory);
      const gifsyEnteredAt = gifsyMs !== null ? new Date(gifsyMs).toISOString() : null;
      const live = liveById.get(s.id);
      const status =
        !isKycInFlight(s.status) && s.partner?.outlets?.some((o) => isReKycPending(o.reKycFlags))
          ? ('RE_KYC_REQUIRED' as (typeof s)['status'])
          : ((live?.effectiveStatus ?? s.status) as (typeof s)['status']);
      // K1 follow-up (2026-11-19) — the sales KYC-list Team-Member filter must place a REMOVED rep's KYC in the
      // branch it was FILED in, like the list scope + approval gate (the snapshot chain), not by today's links
      // (a moved manager would drag it to the wrong member, or to none). `filingBranchKeys` = the snapshot
      // chain + the removed submitter's own SalesUser.id; the FE matches it against each member's `branchKeys`
      // (GET /sales/team). Only on removed-submitter rows WITH a chain: live submitters + legacy (no chain)
      // rows carry no key and keep the current-link match (`submitterUserIds`), byte-identical to before.
      const removedSalesId = removedSalesIdByUserId?.get(s.userId);
      const chain = s.submitterManagerChain ?? [];
      const filingBranchKeys = removedSalesId && chain.length > 0 ? [...chain, removedSalesId] : null;
      // Bajaj Sub-D ASM declaration (SUBSTOCKIST-KYC.md §5.7): the list never ships the raw snapshot (text, storage
      // keys) — only `{ signed, signedAt }` on a Sub-D row; every other row carries no key at all (JSON unchanged).
      const { approverDeclaration: rawDecl, ...restNoDecl } = rest;
      const declSnap = asDeclSnapshot(rawDecl);
      const declSummary =
        declSnap || this.asmDeclarationExpectedForRow(user.clientId, s, listSsOutlets)
          ? { approverDeclaration: { signed: !!declSnap?.signedAt, signedAt: declSnap?.signedAt ?? null } }
          : {};
      // FIX 2: never ship the internal payoutCarried bookkeeping (it may hold a hidden live value).
      return {
        ...restNoDecl,
        ...declSummary,
        proposedPartner: stripPayoutCarried(rest.proposedPartner),
        status,
        gifsyEnteredAt,
        ...(fastTrackById ? { fastTrack: fastTrackById.get(s.id) ?? null } : {}),
        ...(filingBranchKeys ? { filingBranchKeys } : {}),
        // Live hierarchy: who it waits on now (staff only), or the loud no-approver state.
        ...this.liveApprovalView(live, canSeeNames, callerSu),
      };
    });

    const counts = statusCounts.reduce<Record<string, number>>((acc, s) => {
      acc[s.status] = s._count.status;
      return acc;
    }, {});
    // Re-bucket the field-stage counts by the LIVE level (same scan as the rows).
    for (const s of fieldScan ?? []) {
      const eff = liveById.get(s.id)?.effectiveStatus ?? s.status;
      if (eff === s.status) continue;
      counts[s.status] = Math.max(0, (counts[s.status] ?? 0) - 1);
      if (counts[s.status] === 0) delete counts[s.status];
      counts[eff] = (counts[eff] ?? 0) + 1;
    }
    const noActiveApprover = [...liveById.values()].filter((l) => l.noActiveApprover).length;
    // The "Approval Pending" count: field-stage KYCs in scope the CALLER can act on right now (canAct), across all pages.
    const canActCount = callerSu ? [...liveById.values()].filter((l) => l.approverSalesUserId === callerSu).length : 0;

    return {
      submissions: mapped,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      statusCounts: counts,
      ...(callerSu ? { canActCount } : {}),
      // Loud (staff only): field-stage KYCs in this scope with nobody live above the rep — admin action needed.
      ...(canSeeNames && noActiveApprover > 0 ? { noActiveApprover, noActiveApproverMessage: NO_ACTIVE_APPROVER_MESSAGE } : {}),
    };
  }

  // ─── GET /v1/kyc/:id ─────────────────────────────────────────────────────────
  async getOne(user: JwtPayload, id: string) {
    // Tenant-scoped fetch. getOne is already leak-safe: the owner/admin guard
    // below (`!isAdmin && submission.userId !== user.sub → Forbidden`) restricts
    // every non-admin caller to their OWN submission, so A4 leaves getOne as-is.
    // (ledger lacked that post-fetch guard — that is the one A4 fixes.)
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: {
        documents: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
        user: { select: { id: true, name: true, phone: true, role: true } },
        // partner.outlets[].outletCode is the human "outlet ID" surfaced in the detail header
        // (KYC is partner-keyed; the enrolled outlet's code lives on the partner's outlets).
        // `deletedAt: null` + the primary-first order below MATCH the approval/queue loads, so
        // outlets[0] (whose reKycFlags filter a legacy draft's payout echoes) is the SAME outlet here.
        partner: { include: { outlets: { where: { deletedAt: null }, select: {
          id: true, name: true, outletCode: true, phone: true,
          // parentId → the owner-GROUP parent (isParent ChannelPartner). Used to fetch the
          // approved parent's identity/payout values for the per-field "verified on parent"
          // signal below (booleans only — the parent's raw values never leave this method).
          parentId: true,
          // Address lives on the Outlet (captured at KYC) — surfaced so the reviewer
          // can see the submitted address (ChannelPartner has no address columns).
          addressLine1: true, addressLine2: true, city: true, state: true, pincode: true,
          // outletType.code is DISPLAY context for the reviewer. (It no longer drives the
          // "Redeem for Outlet" gate — that now reads the per-outlet-type salesRedeemEnabled
          // computed below via isSalesRedeemEnabledForPartner.)
          outletType: { select: { code: true } },
          // isPrimary picks the primary outlet for the detail-level reKycFlags below.
          isPrimary: true,
          // The admin's per-field re-KYC request (20 booleans + remarks). Surfaced on
          // the detail payload (below) so the sales/admin KYC detail page can restrict
          // the resubmission form to the flagged fields — mirrors the backend lock in create().
          reKycFlags: true,
          // Per-outlet payout MANDATE — surfaced so the reviewer detail page can show which
          // payout method (BANK/UPI/ANY) this outlet was required to provide.
          requiredPaymentType: true,
          // Order primary-first so the reviewer pages' outlets[0] (detail header, outletCode,
          // outletType AND the required-payout pill) is the PRIMARY outlet, not arbitrary DB order.
          // The `createdAt:'asc'` tiebreak MUST match the approval load's order
          // ([{isPrimary:'desc'},{createdAt:'asc'}]) so a multi-outlet child with NO primary flag
          // resolves the SAME outlet[0] here (willLeaveGroup preview) as at approval (authoritative
          // detach) — otherwise the preview could key off a different outlet than the one detached.
        }, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] } } },
        // 3.4d: the detail-page field panel seeds its current state from these.
        verificationItems: {
          select: { fieldKey: true, decision: true, remark: true, source: true, verifiedAt: true },
        },
      },
    });

    if (!submission) throw new NotFoundException('KYC submission not found');

    // Access scoping (owner 2026-06-24): a partner sees only their OWN submission;
    // a sales caller sees their own + their DOWNLINE's (Q4) — an SO outside the
    // submitting rep's reporting chain is Forbidden ("cannot view anything about the
    // outlet"). Admins/MIS/Gifsy get tenant-wide / cross-tenant read. Cross-tenant is
    // already prevented by kycTenantFilter above; PII is still masked below for any
    // non-admin non-owner (a sales reviewer sees PAN/bank as last-4). partnerId widens
    // the read to the outlet's CURRENT assignee chain (reassignment case — matches the
    // list/targets views in buildOutlets), not just the original submitter chain.
    await this.assertCanViewSubmission(
      user,
      submission.userId,
      submission.partnerId,
      submission.outletId,
      submission.submitterManagerChain ?? [],
    );

    // ── Task 3.4e: DPDP read-masking ─────────────────────────────────────────
    // Mask sensitive fields (bank account, PAN, GST → last 4) for non-admin callers
    // who are NOT the submission owner. Admins and the owner (who entered the data)
    // see full values. NB: today a non-admin non-owner is already 403'd above, so this
    // is defensive cover for any future read access (e.g. sales approvers viewing a
    // submission). TODO: switch the privileged check to the `kyc:view_documents`
    // permission once the RBAC flag-gate is enforced (currently role-based).
    const masked = !this.canSeeFullKycPii(user.role) && submission.userId !== user.sub;
    // JOB B: hide the payout rails on this detail view unless the live partner is VERIFIED
    // (redemption-captured-but-unpaid details stay hidden until a payout confirms them). Default
    // VERIFIED → every existing/KYC-captured record (and all of Deoleo) is unchanged.
    const partner = submission.partner
      ? this.hidePayoutUnlessVerified(this.maskPartnerSensitiveFields(submission.partner, masked))
      : null;

    // Resolve a viewable URL per document so the reviewer (sales SO/ASM or Gifsy
    // admin) can actually OPEN each uploaded doc/photo. GCS objects are private —
    // they only render via a short-lived signed URL; legacy inline data URLs pass
    // through; `pending://` placeholders (no file uploaded yet) resolve to null.
    // Inline docs sequentially under a per-RESPONSE byte budget. KycDocument has no
    // unique (submission, type) constraint, so a submission could in theory accrete
    // many ≤5MB uploads; without an aggregate cap, inlining them all would build a
    // huge JSON in memory. Once the budget is spent, remaining docs resolve to null
    // (the FE shows a placeholder) rather than ballooning the payload.
    const MAX_INLINE_BYTES = 24 * 1024 * 1024; // ~24MB across all docs in one review
    let remaining = MAX_INLINE_BYTES;
    const documents: Array<(typeof submission.documents)[number] & { viewUrl: string | null }> = [];
    for (const d of submission.documents) {
      const viewUrl = remaining > 0 ? await this.resolveDocumentViewUrl(d, remaining) : null;
      if (viewUrl) remaining -= viewUrl.length;
      // §8.4 (decision 18): a registration number in the document metadata is masked exactly like the GSTIN for
      // masked readers. Documents without that key (every Deoleo document) pass through unchanged.
      documents.push({ ...maskGovRegDocMetadata(d, masked), viewUrl });
    }

    // Surface the outlet's re-KYC request (20 booleans + remarks, or null) at the
    // detail level so the FE can restrict the resubmission form to the flagged fields
    // (FE contract: detail.reKycFlags: Record<string,boolean> & {remarks?:string} | null).
    // Prefer the primary outlet; fall back to the first outlet carrying flags, then the
    // first outlet. Reads the RAW stored object (masking never touches reKycFlags).
    const detailOutlets = submission.partner?.outlets ?? [];
    // Prefer the FLAGGED outlet over the primary — a secondary outlet can be the one the
    // admin re-KYC'd, and list()/deriveKycStatus use "any outlet with flags", so getOne must
    // agree or the detail page would hide the re-KYC banner/lock for that case.
    const reKycOutlet =
      detailOutlets.find((o) => isReKycPending(o.reKycFlags)) ??
      detailOutlets.find((o) => o.isPrimary) ??
      detailOutlets[0];
    const reKycFlags =
      (reKycOutlet?.reKycFlags as unknown as
        | (Record<string, boolean> & { remarks?: string })
        | null) ?? null;

    // Re-KYC (stage-at-approval): the live `partner` above still holds the CURRENT (approved) values;
    // the PROPOSED (pending-review) identity/payout values — AND the proposed OUTLET ADDRESS
    // {addressLine1, city, state, pincode} — live on submission.proposedPartner and are applied only at
    // approval. Surface them explicitly (masked like the partner) so the reviewer detail page can show
    // WHAT they're approving ALONGSIDE the current values. The proposed ADDRESS is NOT PII-masked
    // (it's not PAN/bank/GST) — maskPartnerSensitiveFields passes it through unchanged (spread), so the
    // FE can diff it against the CURRENT outlet address on the still-current `partner.outlets[0]`
    // (which is deliberately left as the approved address here). This also OVERRIDES the raw
    // `proposedPartner` scalar carried by `...submission` — which would otherwise leak the unmasked
    // proposed PAN/GST/bank to a masked (sales-reviewer) caller. Null for a brand-new KYC.
    // FE follow-up (orchestrator): the KYC detail page should render this `proposedPartner` diff for a
    // re-KYC (current vs proposed) — the live `partner` no longer reflects the pending change at draft time.
    // VPA safeguard (F3) — present the proposal EXACTLY as approval applies it, the same way the
    // queue overlay does (effectiveProposedPayout, keyed on the primary outlet's re-KYC flags =
    // detailOutlets[0], the approval's outlets[0]): a legacy draft's locked payout echoes are dropped,
    // and when this re-KYC sets a rail the OTHER rail's routing columns are included as explicit
    // `null`. FE CONTRACT: a proposed key PRESENT with value null = "will be removed at approval";
    // an ABSENT key = unchanged.
    const proposedRaw = submission.proposedPartner;
    const proposedEffective =
      proposedRaw && typeof proposedRaw === 'object' && !Array.isArray(proposedRaw)
        ? (() => {
            const eff = effectiveProposedPayout(
              proposedRaw as Record<string, unknown>,
              detailOutlets[0]?.reKycFlags,
              // RAW live partner (pre-mask / pre-hide) — the same completeness basis as the apply.
              submission.partner as unknown as Record<string, unknown> | null,
            );
            return { ...eff.proposal, ...eff.clears };
          })()
        : null;
    // M2 — which rail approval will CLEAR ('upi' | 'bank' | null), computed EXACTLY like the review
    // queue (removedRailFor) from the UNHIDDEN live partner. A rail NAME, never a value, so the detail
    // page can show a value-free removal notice even when the live payout values are hidden/masked.
    const removedRail = this.removedRailFor(submission.partner, submission.proposedPartner);
    // NO SILENT PASS-THROUGH (owner 2027-01-01): would the partner still have NO payout method after approving this
    // KYC? (RAW live routing columns, overlaid with the effective proposal — non-empty staged values + explicit-null
    // clears — exactly what approval writes.) → the reviewer sees a loud "no payment details" warning. Flag only; the
    // key is present (true) only then, so every other detail JSON is unchanged.
    // Audit #2/#3 (owner 2027-01-01): computed ONLY for a submission AWAITING REVIEW (in flight) and never for the
    // submitting rep's own view; "usable" respects the outlet mandate + tenant UPI gate (a stored method the outlet may
    // not be paid on counts as missing — the same reading as create()).
    // Owner 2027-01-01: ANY payout on file counts (no mandate / UPI-gate reading) → these are pure reads of the partner +
    // the proposal: no settings read, so nothing can fail silently here. Payout details are PARTNER-level, so a
    // multi-outlet partner gives the same answer whichever outlet is under review; the banner reads the flags of the
    // outlet that carries the re-KYC request (reKycOutlet → reKycFlags above).
    const livePartnerRaw = (submission.partner ?? null) as Record<string, unknown> | null;
    const wantsMissingCheck = !!livePartnerRaw && isKycInFlight(submission.status) && submission.userId !== user.sub;
    const wantsNotOnFileBanner =
      !!livePartnerRaw && hasReKycFlags(reKycFlags as ReKycFlags) && !isPayoutGroupOpen(reKycFlags as ReKycFlags);
    // Same helper as the bulk-verify preview (one definition of "approval leaves no payout method").
    const payoutMissing =
      wantsMissingCheck && payoutMissingAfterApproval(livePartnerRaw, proposedRaw, detailOutlets[0]?.reKycFlags);
    // Audit #6: the outlet's field-flagged re-KYC will OPEN payment because nothing (usable) is on file → the sales detail
    // "Re-KYC requested" banner says so up front. Same verdict as create() / the sales outlets list.
    const payoutNotOnFile =
      wantsNotOnFileBanner &&
      isPayoutMissingOnFile({
        upiId: livePartnerRaw!.upiId,
        accountNumber: livePartnerRaw!.bankAccountNumber,
        ifscCode: livePartnerRaw!.ifscCode,
      });
    const proposedMasked = proposedEffective
      ? this.maskPartnerSensitiveFields(proposedEffective, masked)
      : null;
    // R3 — the reviewer must SEE what they approve: the staged proposal carries ONLY rep-entered
    // payout values (create() never stages a locked/stored echo; legacy echoes are filtered by
    // effectiveProposedPayout), so it is shown even when the LIVE partner payout is UNVERIFIED /
    // NEEDS_RECAPTURE (incl. the explicit-null "will be removed" keys). The LIVE self-captured values
    // stay hidden on `partner` above (hidePayoutUnlessVerified); PII masking applies as for `partner`.
    const proposedPartner = proposedMasked;

    // ── Stream C: per-field "verified on parent" signal ──────────────────────
    // When a child outlet was grouped-BEFORE-KYC (Outlet.parentId set) under an APPROVED parent
    // (the owner group), some of the child's identity/payout details are inherited from the group.
    // Surface, per field, whether the child's CURRENT value equals the approved parent's value so
    // the reviewer UI can badge fields already vetted at the group level.
    //
    // WHY computed here on the RAW (pre-mask) values: the compare must run BEFORE the child's PII
    // is masked to last-4 (else a masked reader's PAN/GST/bank would never equal the parent's full
    // value and every field would read false). We ship ONLY the booleans — never the parent's raw
    // PAN/bank/etc — so nothing leaks past the child's mask. This is the child-vs-parent axis and is
    // INDEPENDENT of the Wave-2 proposedPartner re-KYC diff: it keys off the child's current
    // `partner` values (submission.partner), NOT proposedPartner.
    const parentIdForVerify =
      detailOutlets.find((o) => o.isPrimary)?.parentId ??
      detailOutlets.find((o) => o.parentId)?.parentId ??
      null;
    const approvedParent =
      parentIdForVerify && submission.partner
        ? await this.prisma.channelPartner.findFirst({
            where: {
              id: parentIdForVerify,
              clientId: submission.partner.clientId, // tenant-scope to the child's tenant
              isParent: true,
              onboardedAt: { not: null }, // only an APPROVED parent's values count as verified
              deletedAt: null,
            },
            select: {
              businessName: true, ownerName: true, phone: true,
              gstNumber: true, panNumber: true,
              bankName: true, bankAccountNumber: true, bankAccountHolder: true,
              ifscCode: true, upiId: true,
            },
          })
        : null;
    const parentVerified = this.computeParentVerified(
      submission.partner as Record<string, unknown> | null,
      approvedParent,
    );

    // ── C3: KYC classification + group lock ──────────────────────────────────
    // Surface the partner's current classification (entityType / gstRegistrationType) AND — when the
    // outlet belongs to an owner group with an APPROVED classification — the LOCKED group values the
    // FE must prefill + lock the gst-details form to (one registration/entity type per organization).
    // Null classificationLock ⇒ no parent, or the group has no approved classification yet ⇒ FE lets
    // the Gifsy admin pick freely. Reuses `parentIdForVerify` (the primary outlet's group parentId).
    // Government Registration Document flag of the RECORD's tenant — read STRICTLY (audit round 2 #6): a failed read is
    // a 503, never a silent "OFF" that would drop the key / signals.
    const govRegOn = await this.strictGovRegFlag(user, submission.partner?.clientId ?? null);
    // The record tenant's display name (flag ON only) — the un-assumed Gifsy notice says "Assume <client> first".
    // UI: an all-fields-approved submission held at PENDING_GIFSY because another outlet holds its registration
    // number → the SAME message verifyField returns (`registrationMessage`), recomputed on load WITHOUT locks.
    let registrationHoldMessage: string | null = null;
    if (
      govRegOn &&
      submission.status === 'PENDING_GIFSY' &&
      evaluateSubmission(submission.verificationItems, submission).next === 'APPROVED'
    ) {
      const db = this.prisma as unknown as Prisma.TransactionClient;
      const args = await this.govRegUniquenessArgsAtApproval(db, submission);
      registrationHoldMessage = args ? await govRegistrationHolderMessage(db, args) : null;
    }
    let clientName: string | null = null;
    if (govRegOn && submission.partner?.clientId) {
      const c = await this.prisma.client.findUnique({
        where: { id: submission.partner.clientId },
        select: { internalName: true, branding: true },
      });
      const display = ((c?.branding ?? {}) as Record<string, unknown>).displayName;
      clientName = (typeof display === 'string' && display.trim()) || c?.internalName || submission.partner.clientId;
    }
    // Flag ON: departure-aware lock + the exact allowed GST Registration Types (UI audit A) for EVERY outlet (grouped
    // or not); flag OFF: the lock exactly as before (grouped outlets only).
    const classification =
      submission.partner && (parentIdForVerify || govRegOn)
        ? await this.classificationForReview(this.prisma, {
            clientId: submission.partner.clientId,
            partnerId: submission.partnerId,
            parentId: parentIdForVerify,
            proposedPartner: submission.proposedPartner,
            liveGstNumber: submission.partner.gstNumber ?? null,
            govRegOn,
          })
        : null;
    const classificationLock = classification?.lock ?? null;
    // Owner D2 (parent type): the group GSTIN is the PARENT's and nobody (parent incl.) has set Regular/Composition
    // → LOUD: children cannot be invoiced with GST until Gifsy sets it on the parent.
    const gg = classification?.state.on ? classification.state.groupGstin : null;
    // UI audit B: only a child WITHOUT its own valid GSTIN — an own-GSTIN child sets the group type itself.
    const parentTypeMissing =
      !!gg &&
      !gg.registrationType &&
      gg.sourcePartnerId === classification?.state.effectiveParentId &&
      !validGstinOrNull(classification?.state.ownGstin ?? null);
    const parentCode = parentTypeMissing
      ? ((
          await this.prisma.channelPartner.findFirst({
            where: { id: gg!.sourcePartnerId },
            select: { partnerCode: true, businessName: true },
          })
        )?.partnerCode ?? gg!.sourcePartnerId)
      : null;

    // ── Wave-4: group-leave-via-re-KYC preview flag ──────────────────────────
    // `willLeaveGroup` = true iff this submission STAGES a group departure: the outlet is currently
    // grouped (primary outlet's parentId set) AND the re-KYC proposes a PAN that DIFFERS from the
    // group's canonical PAN. At Gifsy approval such a submission detaches the outlet from its group
    // (see applyBridgeOutcome). The reviewer UI uses this to warn "approving this removes the outlet
    // from its owner group". Reuses the SAME isGroupDeparture predicate the create/approval paths use
    // (reading the RAW — pre-mask — proposed PAN so the compare is against the real value). Ships ONLY
    // the boolean — the group PAN is masked PII and never leaves this method. False for a brand-new /
    // ungrouped / same-PAN submission.
    const rawProposedForLeave = submission.proposedPartner;
    const willLeaveGroup =
      submission.partner &&
      rawProposedForLeave &&
      typeof rawProposedForLeave === 'object' &&
      !Array.isArray(rawProposedForLeave)
        ? await this.isGroupDeparture(
            this.prisma,
            submission.partner.clientId,
            detailOutlets[0]?.parentId ?? null,
            (rawProposedForLeave as Record<string, unknown>).panNumber as string | null | undefined,
            submission.partnerId,
          )
        : false;

    // Per-outlet-type "Redeem for Outlet" eligibility for THIS outlet — drives the sales KYC
    // detail page's redeem-button gate (settings-driven, per outlet type; NOT hardcoded to a role).
    // The backend redeemForOutlet/confirmRedeemForOutlet enforce this too, so this is the UX signal.
    const salesRedeemEnabled = submission.partnerId
      ? await isSalesRedeemEnabledForPartner(
          this.prisma,
          submission.partner?.clientId ?? user.clientId,
          submission.partnerId,
        )
      : false;

    // ── SO Declaration: resolve the SO's stored declaration signature to a viewable data URL ──
    // So the ASM client can embed the ACTUAL SO ink into the final dual-signed declaration PDF
    // (both signatures as real images, not a typed name). Resolved directly from soSignatureKey,
    // independent of the KycDocument list (which can carry two SIGNATURE rows — the outlet owner's
    // enrollment signature AND the SO's declaration signature). Null for STANDARD/when absent.
    const soSignatureViewUrl =
      submission.kycVariant === 'SO_DECLARATION' && submission.soSignatureKey
        ? await this.resolveDocumentViewUrl(
            {
              fileKey: submission.soSignatureKey,
              fileUrl: this.storage.publicUrl(submission.soSignatureKey),
              mimeType: 'image/png',
            },
            2 * 1024 * 1024,
          )
        : null;

    // ── SO Declaration: the ASM's stored approval signature (mirrors soSignatureViewUrl) so the
    // dual-signed declaration shows BOTH actual inks ON SCREEN (ASM review + Gifsy final), not just
    // typed names. Populated once the ASM has approved+signed. Null for STANDARD/when absent. ──
    const asmSignatureViewUrl =
      submission.kycVariant === 'SO_DECLARATION' && submission.asmSignatureKey
        ? await this.resolveDocumentViewUrl(
            {
              fileKey: submission.asmSignatureKey,
              fileUrl: this.storage.publicUrl(submission.asmSignatureKey),
              mimeType: 'image/png',
            },
            2 * 1024 * 1024,
          )
        : null;

    // D2: whether the record's tenant shows the fast-track marker (partner.clientId; else the caller's scope).
    const fastTrackOn = await this.fastTrackInScope(user, submission.partner?.clientId ?? null);

    // Government Registration Document summary (§4.5 / §6.7) — ONLY when the record's tenant has the flag ON (key
    // absent otherwise → flag-OFF JSON byte-identical). Number masked for masked readers (§8.4).
    const govRegistration = govRegOn
      ? await this.govRegistrationForDetail(submission, detailOutlets[0]?.parentId ?? null, masked)
      : null;

    // A NEWER submission of this outlet's partner is waiting for approval (this one is NOT in flight, e.g. an old
    // rejected one opened from a notification) → the detail page shows "Awaiting approval" instead of
    // "Edit & Resubmit" (create() would refuse it — KYC_DUPLICATE_PENDING_MESSAGE). Same predicate + approver
    // resolution as the sales outlets list (kyc-pending.helper). `kycId` is '' when this caller can't open it.
    // Live hierarchy (owner 2026-12-22): a field-stage KYC shows (and lets act) the LIVE approver's level — the
    // detail's `status` is that level (so the approve button matches who can act), plus who it waits on / the loud
    // no-approver state. The stored status is unchanged until someone acts.
    const detailCanSeeNames = this.canReadTenantWide(user.role) || user.role.startsWith('SALES');
    // The tenant is the SUBMITTER's (like list()) — a platform-wide Gifsy view (home clientId 'gifsy') still resolves it.
    const detailTenant = !isFieldApprovalStatus(submission.status)
      ? null
      : platformWide(user)
        ? ((await this.prisma.user.findUnique({ where: { id: submission.userId }, select: { clientId: true } }))?.clientId ?? null)
        : user.clientId;
    const detailLive = detailTenant
      ? (await this.liveApprovalsFor(user, [{ ...submission, clientId: detailTenant }])).get(submission.id)
      : undefined;
    const detailCallerSu = detailLive ? await this.callerSalesUserId(user) : null;
    // Bajaj Sub-D ASM declaration: does the CALLER's step need it? Only the live approver can be at it; the same
    // approvalStep computation firstApprove uses (a refusal here just means "not your step").
    const declTenant = submission.partner?.clientId ?? detailTenant ?? user.clientId;
    // The gate: Bajaj + SUBSTOCKIST policy AND this KYC's OWN outlet is a Sub-Stockist one (a failed read → expected).
    let declNeeded = false;
    if (asmDeclarationApplies(declTenant, submission.kycPolicy)) {
      try {
        declNeeded = await this.asmDeclarationNeeded(declTenant, submission);
      } catch (e) {
        this.logger.warn(`[asm-declaration] outlet-type read failed for ${submission.id}: ${e instanceof Error ? e.message : String(e)}`);
        declNeeded = true;
      }
    }
    let declRequiredAtThisStep = false;
    if (
      declNeeded &&
      detailLive?.approverSalesUserId &&
      detailCallerSu === detailLive.approverSalesUserId
    ) {
      try {
        declRequiredAtThisStep = (await this.approvalStep(user, submission)).nextStatus === 'PENDING_GIFSY';
      } catch (e) {
        // Never turn a failed check into "not required" (the plain Approve card would then hit the server's refusal):
        // the caller IS the live approver, so show the declaration panel — its own read answers authoritatively
        // (required / not required, or the error with Retry).
        this.logger.warn(`[asm-declaration] step check failed for ${submission.id}: ${e instanceof Error ? e.message : String(e)}`);
        declRequiredAtThisStep = true;
      }
    }
    const approverDeclaration = this.approverDeclarationView(declNeeded, submission, declRequiredAtThisStep);
    // The raw snapshot column never ships as-is (storage keys); a Sub-D detail gets the view above, every other detail
    // gets no key at all (JSON unchanged).
    const { approverDeclaration: _rawDecl, ...submissionNoDecl } = submission;

    let outletPendingKyc: PendingKycInfo | null = null;
    const pendingClientId = submission.partner?.clientId ?? null;
    if (submission.partnerId && pendingClientId && !isKycInFlight(submission.status)) {
      // I3: staff names only for staff (sales / admin / MIS). An outlet-owner login gets the fact + a generic role and
      // no link — the approver is not even resolved for them (empty hierarchy → no name lookup).
      const canSeeNames = this.canReadTenantWide(user.role) || user.role.startsWith('SALES');
      const found = await loadPendingKycs(this.prisma, {
        clientId: pendingClientId,
        partnerIds: [submission.partnerId],
        excludeSubmissionId: submission.id,
        nodes: canSeeNames ? () => loadSalesHierarchy(this.prisma, pendingClientId) : [],
        multiLevel: () => (canSeeNames ? this.isMultiLevelApproval(pendingClientId) : Promise.resolve(false)),
      });
      const p = found.get(submission.partnerId) ?? null;
      if (p) {
        let canOpen = false;
        if (canSeeNames) {
          const pend = await this.prisma.kycSubmission.findFirst({
            where: { id: p.kycId },
            select: { userId: true, partnerId: true, outletId: true, submitterManagerChain: true },
          });
          if (pend) {
            try {
              await this.assertCanViewSubmission(user, pend.userId, pend.partnerId, pend.outletId, pend.submitterManagerChain ?? []);
              canOpen = true;
            } catch {
              canOpen = false;
            }
          }
        }
        // 2026-12-21, rebuilt on the live hierarchy (2026-12-22): is THIS viewer the live approver (the server's canAct,
        // exactly what assertLiveApprover accepts)? → "waiting for your approval". The caller's SalesUser is looked up
        // like assertLiveApprover does.
        let viewerSalesUserId: string | null = null;
        if (canOpen && p.approverSalesUserId) {
          try {
            const me = await this.prisma.salesUser.findFirst({
              where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
              select: { id: true },
            });
            viewerSalesUserId = me?.id ?? null;
          } catch {
            viewerSalesUserId = null; // degrade to the neutral sentence, never fail the detail
          }
        }
        outletPendingKyc = presentPendingKyc(p, {
          forOutletId: submission.outletId ?? null, canOpen, canSeeNames,
          viewer: viewerSalesUserId ? { salesUserId: viewerSalesUserId, tokenRole: user.role } : null,
        });
      }
    }

    return {
      submission: {
        ...submissionNoDecl,
        ...(approverDeclaration ? { approverDeclaration } : {}),
        ...(detailLive ? { status: detailLive.effectiveStatus as typeof submission.status } : {}),
        ...this.liveApprovalView(detailLive, detailCanSeeNames, detailCallerSu),
        partner,
        proposedPartner,
        removedRail,
        // Key present ONLY when a newer KYC is pending (absent otherwise → the detail JSON is unchanged).
        ...(outletPendingKyc ? { outletPendingKyc } : {}),
        documents,
        reKycFlags,
        parentVerified,
        willLeaveGroup,
        salesRedeemEnabled,
        soSignatureViewUrl,
        asmSignatureViewUrl,
        // C3: classification (from the partner) + the group lock (null when free to pick).
        entityType: (submission.partner?.entityType as EntityType | null | undefined) ?? null,
        gstRegistrationType:
          (submission.partner?.gstRegistrationType as GstRegistrationType | null | undefined) ?? null,
        classificationLock,
        // GIFSY-reject fast-track marker (Bajaj): { previousSubmissionId, previousRejectedAt } when this KYC
        // skipped the managers at consent, else null. Derived from the already-loaded status history (no query).
        // D2: the key exists ONLY for a flag-on tenant (decided by the RECORD's tenant) — flag-off JSON unchanged.
        ...(fastTrackOn ? { fastTrack: fastTrackFromHistory(submission.statusHistory) } : {}),
        ...(govRegOn ? { govRegistration } : {}),
        // Re-KYC "nothing on file": { fields, docTypes } captured in slots the rule opened (from the DRAFT history row
        // create() wrote) → reviewers tag them "Newly captured — nothing was on file". Absent otherwise.
        ...reKycNotOnFileFromHistory(submission.statusHistory),
        // Reviewer warning: approving leaves the outlet with NO payout method (bank or UPI). Key absent otherwise.
        ...(payoutMissing ? { payoutMissingAfterApproval: true } : {}),
        // The outlet's re-KYC opens payment because nothing (usable) is on file. Key absent otherwise.
        ...(payoutNotOnFile ? { payoutNotOnFile: true } : {}),
        // UI audit A (flag ON only): the exact GST Registration Types gstDetails / approval accept now + whether a
        // group GSTIN exists. Present for grouped AND ungrouped outlets (classificationLock is null when unlocked).
        ...(govRegOn && classification?.signals ? { govRegClassification: classification.signals } : {}),
        ...(govRegOn && clientName ? { clientName } : {}),
        ...(registrationHoldMessage ? { registrationHoldMessage } : {}),
        ...(parentTypeMissing
          ? {
              parentRegistrationTypeMissing: true,
              parentRegistrationTypeMessage: GOV_REG_PARENT_TYPE_MISSING_MESSAGE(parentCode ?? ''),
            }
          : {}),
        // D1 record (`statusHistory[].metadata.approvedGstin`) is masked like the GSTIN for masked readers (§8.4).
        // Rows without it (every flag-OFF row) pass through unchanged — the same array when nothing needs masking.
        ...(masked && Array.isArray(submission.statusHistory)
          ? { statusHistory: maskApprovedGstinInHistory(submission.statusHistory) }
          : {}),
      },
    };
  }

  /**
   * §6.7 getOne summary. Docs = this submission's documents; GST number = the EFFECTIVE GSTIN (staged proposal
   * first, `gstNumber: null` = cleared). `inherited` = a GST certificate whose fileKey equals the group source's
   * approved certificate (carried at create). `invoiceGstinSource` = OWN (own GSTIN) / GROUP (no own GSTIN, grouped
   * under a group GSTIN — §6.5 grouped case) / NONE.
   */
  private async govRegistrationForDetail(
    submission: {
      partnerId: string | null;
      proposedPartner: Prisma.JsonValue | null;
      documents: { documentType: string; metadata: Prisma.JsonValue | null; createdAt: Date; fileKey: string }[];
      partner: {
        clientId: string;
        gstNumber: string | null;
        gstRegistrationType?: string | null;
        panNumber?: string | null;
      } | null;
    },
    parentId: string | null,
    masked: boolean,
  ): Promise<GovRegistrationSummary> {
    const gstin = effectiveGstinOf(submission.proposedPartner, submission.partner?.gstNumber ?? null);
    const base = govRegistrationFromDocs(submission.documents, gstin);
    const clientId = submission.partner?.clientId ?? null;
    let inherited = false;
    // Audit #7: GROUP only when the invoice resolver would really invoice on the group GSTIN (Lane D's
    // resolveInvoiceGstIdentity, fed this partner's EFFECTIVE values and the self-excluding group GSTIN).
    const invoiceGstinSource = clientId
      ? await this.invoiceGstinSourceFor(this.prisma, {
          clientId,
          partnerId: submission.partnerId,
          parentId,
          proposedPartner: submission.proposedPartner,
          liveGstNumber: submission.partner?.gstNumber ?? null,
          liveType: submission.partner?.gstRegistrationType ?? null,
          livePan: submission.partner?.panNumber ?? null,
        })
      : gstin
        ? 'OWN'
        : 'NONE';
    if (clientId && parentId) {
      if (base.type === 'GST_CERTIFICATE') {
        const identity = await resolveGroupIdentity(this.prisma, clientId, parentId);
        const src = identity?.sourcePartnerId
          ? await resolveGroupCarryForwardDocs(this.prisma, clientId, identity.sourcePartnerId)
          : null;
        const srcKey = src?.gstCertificate?.fileKey ?? null;
        inherited =
          !!srcKey && submission.documents.some((d) => d.documentType === 'GST_CERTIFICATE' && d.fileKey === srcKey);
      }
    }
    const summary = govRegistrationFromDocs(submission.documents, gstin, { inherited, invoiceGstinSource });
    return masked ? { ...summary, number: maskGovRegNumber(summary.number) } : summary;
  }

  /**
   * Audit #7 — the invoice-GSTIN source a reviewer is shown, decided by Lane D's resolveInvoiceGstIdentity (imported,
   * not duplicated) over the partner's EFFECTIVE post-approval values: own GSTIN (staged first, null = cleared), GST
   * Registration Type (staged first) and PAN (staged first). The group GSTIN is pre-resolved with the self-exclusion
   * rule (groupGstinFor) and handed to the resolver through its per-run cache, so GROUP is reported only when the
   * invoice run would really use the group GSTIN (Regular/Composition + PAN = the GSTIN's PAN); else NONE.
   */
  private async invoiceGstinSourceFor(
    db: Parameters<typeof resolveGroupGstin>[0],
    a: {
      clientId: string;
      partnerId: string | null;
      parentId: string | null;
      proposedPartner: Prisma.JsonValue | null | undefined;
      liveGstNumber: string | null;
      liveType: string | null;
      livePan: string | null;
    },
    groupCache?: Map<string, GroupGstin | null>,
  ): Promise<GovRegistrationSummary['invoiceGstinSource']> {
    const gstin = effectiveGstinOf(a.proposedPartner, a.liveGstNumber);
    if (gstin) return 'OWN';
    if (!a.parentId) return 'NONE';
    const staged = proposedGovRegKeys(a.proposedPartner);
    const prop =
      a.proposedPartner && typeof a.proposedPartner === 'object' && !Array.isArray(a.proposedPartner)
        ? (a.proposedPartner as Record<string, unknown>)
        : {};
    const pan =
      typeof prop.panNumber === 'string' && prop.panNumber.trim() ? (prop.panNumber as string) : a.livePan;
    const key = a.clientId + '|' + a.parentId;
    const excluded = staged.clearsGst ? a.partnerId : null;
    // A self-excluding lookup is per partner; a plain one is shareable across rows (groupCache).
    let g: GroupGstin | null;
    if (!excluded && groupCache?.has(key)) {
      g = groupCache.get(key) ?? null;
    } else {
      g = await this.groupGstinFor(db, a.clientId, a.parentId, excluded);
      if (!excluded) groupCache?.set(key, g);
    }
    const id = await resolveInvoiceGstIdentity(
      db,
      {
        clientId: a.clientId,
        featureOn: true,
        partner: { gstNumber: null, gstRegistrationType: staged.gstRegistrationType ?? a.liveType, panNumber: pan },
        outletParentId: a.parentId,
      },
      new Map([[key, g]]),
    );
    return id.gstinSource;
  }

  /**
   * Per-field booleans: does the child's CURRENT value equal the APPROVED parent's value?
   * A field is `true` ONLY when BOTH sides carry a non-empty value AND they match after
   * normalization (PAN/GST case+space-insensitive via the shared canonical form; bank/UPI
   * trimmed; the rest trimmed). Address is intentionally absent — a parent has no address
   * columns, so no address field can ever be "verified on parent". Ships booleans only.
   */
  private computeParentVerified(
    child: Record<string, unknown> | null | undefined,
    parent: Record<string, unknown> | null | undefined,
  ): Record<string, boolean> {
    const trimOrNull = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      const t = v.trim();
      return t.length > 0 ? t : null;
    };
    // [child/parent key, canonical identity field or null]. Non-identity fields → trimmed compare.
    const fields: Array<[string, 'pan' | 'gst' | 'bank' | 'upi' | null]> = [
      ['panNumber', 'pan'],
      ['gstNumber', 'gst'],
      ['bankAccountNumber', 'bank'],
      ['ifscCode', null],
      ['upiId', 'upi'],
      ['bankName', null],
      ['bankAccountHolder', null],
      ['ownerName', null],
      ['businessName', null],
      ['phone', null],
    ];
    const result: Record<string, boolean> = {};
    for (const [key, idField] of fields) {
      let verified = false;
      if (child && parent) {
        const cn = idField
          ? normalizeIdentityValue(idField, child[key] as string | null | undefined)
          : trimOrNull(child[key]);
        const pn = idField
          ? normalizeIdentityValue(idField, parent[key] as string | null | undefined)
          : trimOrNull(parent[key]);
        verified = cn != null && pn != null && cn === pn;
      }
      result[key] = verified;
    }
    return result;
  }

  /**
   * GROUP DEPARTURE detection (Wave-4 "group-leave via re-KYC", Option A). A grouped child whose
   * re-KYC proposes a PAN DIFFERENT from the group's canonical PAN is treated as an explicit request
   * to LEAVE the group — the departing shop is then validated as a STANDALONE (ungrouped) entity and
   * detached from the group atomically at Gifsy approval. Returns true iff ALL hold:
   *   (a) the outlet is currently grouped (`ourParentId != null`),
   *   (b) the proposed PAN normalizes to a non-empty value, AND
   *   (c) the group has a canonical PAN on record AND the proposed PAN != that group PAN.
   * When the group has no PAN yet (resolveGroupPan → null) it is NOT a departure — there is no group
   * identity to diverge from (the standard uniqueness path handles it). `exceptPartnerId` excludes the
   * departing partner from the group-PAN resolution so a group of one (child == only member) reads the
   * PARENT's PAN, not the child's own about-to-change value.
   */
  private async isGroupDeparture(
    // Same DB shape resolveGroupPan accepts — satisfied by both a `$transaction` client AND
    // the base PrismaService, so create/approval pass `tx` and getOne passes `this.prisma`.
    db: Parameters<typeof resolveGroupPan>[0],
    clientId: string,
    ourParentId: string | null,
    proposedPanRaw: string | null | undefined,
    exceptPartnerId?: string | null,
  ): Promise<boolean> {
    if (ourParentId == null) return false;
    const proposedPan = normalizeIdentityValue('pan', proposedPanRaw);
    if (!proposedPan) return false;
    const groupPan = await resolveGroupPan(db, clientId, ourParentId, exceptPartnerId ?? null);
    return groupPan != null && groupPan !== proposedPan;
  }

  /**
   * Map an outlet-type code → the owner-login UserRole. Unknown/absent → SSS (default). The single
   * source of truth for the owner role, used by BOTH create() (brand-new owner-User provisioning) and
   * the Wave-4 departure apply (provisioning a departing login-less shop's own login) — so the two
   * paths can never drift to different role mappings.
   */
  private deriveOwnerRole(
    outletTypeCode: string | null | undefined,
  ): 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST' {
    const OUTLET_TYPE_TO_ROLE: Record<string, 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST'> = {
      SSS: 'SSS',
      WHOLESALER: 'WHOLESALER',
      SUB_STOCKIST: 'SUB_STOCKIST',
    };
    return OUTLET_TYPE_TO_ROLE[outletTypeCode ?? ''] ?? 'SSS';
  }

  /** A browser-renderable read URL for a single KYC document. Fails CLOSED:
   *  a not-yet-uploaded `pending://` ref or any read error resolves to null so the
   *  caller never leaks a raw private-object URL (the FE shows a placeholder).
   *
   *  GCS objects are PRIVATE — we inline them as base64 `data:` URLs read via the
   *  runtime SA's objectAdmin grant, deliberately NOT via V4 signed URLs. Signed
   *  URLs require the SA to sign blobs over IAM, which is unreliable on Cloud Run
   *  here (every signed URL came back null at runtime) and impossible locally (no
   *  keyfile); object READ works wherever uploads work. Already-inline data URLs
   *  (e.g. SIGNATURE, legacy base64) pass through untouched. */
  private async resolveDocumentViewUrl(
    d: { fileUrl: string; fileKey: string; mimeType?: string | null },
    maxBytes = 8 * 1024 * 1024,
  ): Promise<string | null> {
    if (!d.fileUrl || d.fileUrl.startsWith('pending://')) return null;
    if (d.fileUrl.startsWith('data:')) return d.fileUrl; // already inline
    if (d.fileKey && d.fileUrl.startsWith('https://storage.googleapis.com/')) {
      try {
        return await this.storage.downloadAsDataUrl(d.fileKey, d.mimeType ?? undefined, maxBytes);
      } catch (err) {
        // Don't swallow silently — a read failure here is exactly why the reviewer
        // sees a blank doc; log it so the cause is visible in Cloud Run logs.
        this.logger.warn(
          `KYC doc inline failed for ${d.fileKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    }
    return null;
  }

  // ─── PATCH /v1/kyc/:id ───────────────────────────────────────────────────────
  async update(user: JwtPayload, id: string, dto: UpdateKycDto) {
    // GIFSY-only is enforced by @Roles on the controller; re-checked logically here.
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Admin only');

    const { status, rejectionReason, reviewerNotes } = dto;

    // APPROVAL BYPASS GUARD: PATCH is a raw status writer. A status=APPROVED here would skip
    // applyBridgeOutcome entirely — the re-KYC apply, payout-rail / verify rules, the partner row
    // lock + identity locks + group-uniqueness re-check, activation and wallet creation. No caller
    // (platform UI, e2e, scripts) sends APPROVED through this route; approval goes through the KYC
    // review flow (POST /:id/approve, /:id/verify, bulk-verify) which all funnel into applyBridgeOutcome.
    // Refuse it outright (400) BEFORE any read/write; every other PATCH behaviour is unchanged.
    if (status === 'APPROVED') {
      throw new BadRequestException('Use the KYC review flow to approve');
    }

    // Reason is mandatory for REJECTED and RE_UPLOAD_REQUIRED.
    if ((status === 'REJECTED' || status === 'RE_UPLOAD_REQUIRED') && !rejectionReason) {
      throw new BadRequestException(
        'Rejection reason is mandatory for REJECTED or RE_UPLOAD_REQUIRED status',
      );
    }

    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    // Bajaj Sub-D: a signed ASM declaration is bound to THIS submission — sending it back to DRAFT would let it be
    // re-signed (overwriting the evidence) or hard-deleted by the stale-draft sweep. Refused; reject it instead so
    // the rep files a new KYC (which gets its own declaration).
    if (status === 'DRAFT' && asDeclSnapshot(submission.approverDeclaration)?.signedAt) {
      throw new ConflictException(ASM_DECL_SIGNED_NO_DRAFT_MESSAGE);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // (status=APPROVED never reaches here — refused at the top of update(); the old in-tx
      // classification gate for a PATCH approval is therefore gone.)
      // Back to DRAFT only while NO ASM declaration is stored — a guarded write (row-locked for the rest of this
      // transaction), so a signing that commits after the check above can't be overwritten / swept as a draft.
      if (status === 'DRAFT') {
        const g = await tx.kycSubmission.updateMany({
          where: { id, approverDeclaration: { equals: Prisma.DbNull } },
          data: { status: 'DRAFT' },
        });
        if (g.count !== 1) throw new ConflictException(ASM_DECL_SIGNED_NO_DRAFT_MESSAGE);
      }
      const result = await tx.kycSubmission.update({
        where: { id },
        data: {
          ...(status && { status: status as never }),
          ...(rejectionReason && { rejectionReason }),
          ...(reviewerNotes && { reviewerNotes }),
        },
      });

      if (status) {
        await tx.kycStatusHistory.create({
          data: {
            kycSubmissionId: id,
            fromStatus: submission.status,
            toStatus: status as never,
            notes: rejectionReason ?? null,
            changedByUserId: user.sub,
            // B7: label every GIFSY status change (as reject() does) — PATCH is GIFSY-only.
            metadata: { stage: 'GIFSY', approverRole: user.role },
          },
        });
      }

      return result;
    });

    // FIX 2: never ship the internal payoutCarried bookkeeping. The Sub-D ASM-declaration snapshot (storage keys) never
    // ships raw either — and its key is dropped for every row, so this response is unchanged for every tenant.
    const { approverDeclaration: _decl, ...updatedNoDecl } = updated;
    return { submission: { ...updatedNoDecl, proposedPartner: stripPayoutCarried(updated.proposedPartner) } };
  }

  // ─── Sub-Stockist KYC policy (platform/docs/plans/SUBSTOCKIST-KYC.md) ─────────────────────────────────────────

  /**
   * The KYC policy for a KYC filed through this outlet (UNCACHED — a switch flip takes effect on the next create).
   * Resolved at the PARTNER level (audit F3): an owner's KYC is one record whichever of its outlets it is filed
   * through, so it is SUBSTOCKIST when THIS outlet's type — or the type of ANY live outlet of the same partner — has
   * the switch on for this client. (Filing through a sibling retailer outlet can't dodge the Sub-Stockist rules.)
   * Unknown outlet / no SUBSTOCKIST config row → STANDARD (the create path 404s an unknown outlet itself right after).
   */
  private async kycPolicyForOutletId(clientId: string, outletId: string | null | undefined): Promise<string> {
    if (!outletId) return 'STANDARD';
    // ONE query on the config table: a SUBSTOCKIST (clientId, outletType) row whose type owns this outlet, or owns a
    // live outlet of this outlet's partner.
    const cfg = await this.prisma.outletTypeClientConfig.findFirst({
      where: {
        clientId,
        kycPolicy: SUBSTOCKIST_POLICY,
        outletType: {
          outlets: {
            some: {
              clientId,
              OR: [
                { id: outletId },
                { deletedAt: null, partner: { outlets: { some: { id: outletId, clientId } } } },
              ],
            },
          },
        },
      },
      select: { kycPolicy: true },
    });
    return cfg?.kycPolicy === SUBSTOCKIST_POLICY ? SUBSTOCKIST_POLICY : 'STANDARD';
  }

  // ─── Bajaj Sub-D ASM declaration (platform/docs/plans/SUBSTOCKIST-KYC.md §5) ──────────────────────────────────

  /**
   * THE declaration gate (owner 2027-01-02): needed / expected only when the KYC's OWN outlet is of a Sub-Stockist type.
   * The stored partner-level `kycPolicy` (kycPolicyForOutletId — unchanged) is the cheap first check (Bajaj +
   * SUBSTOCKIST); then the submission's own outlet must be of a type whose (Bajaj, type) config is SUBSTOCKIST, so a
   * KYC an owner files through their OTHER (non-Sub-D) outlet needs none (it would otherwise name the wrong outlet).
   * No outletId (a legacy, partner-only row) → still REQUIRED (fail safe); its outlet blanks come from the partner's
   * primary live outlet (buildApproverDeclaration). Every "needed / expected?" question goes through here.
   */
  private async asmDeclarationNeeded(
    clientId: string | null | undefined,
    submission: { kycPolicy?: string | null; outletId?: string | null },
  ): Promise<boolean> {
    if (!asmDeclarationApplies(clientId, submission.kycPolicy)) return false;
    if (!submission.outletId) return true;
    const cfg = await this.prisma.outletTypeClientConfig.findFirst({
      where: {
        clientId: clientId as string,
        kycPolicy: SUBSTOCKIST_POLICY,
        outletType: { outlets: { some: { id: submission.outletId, clientId: clientId as string } } },
      },
      select: { id: true },
    });
    return !!cfg;
  }

  /**
   * Batch form of the outlet half of asmDeclarationNeeded for list / export pages: which of these outlet ids are Bajaj
   * outlets of a Sub-Stockist type (ONE config read + ONE outlet read; nothing when no id is given).
   */
  private async substockistOutletIdSet(outletIds: Array<string | null | undefined>): Promise<Set<string>> {
    const ids = [...new Set(outletIds.filter((x): x is string => typeof x === 'string' && x.length > 0))];
    if (ids.length === 0) return new Set();
    const cfgs = await this.prisma.outletTypeClientConfig.findMany({
      where: { clientId: BAJAJ_SLUG, kycPolicy: SUBSTOCKIST_POLICY },
      select: { outletTypeId: true },
    });
    const typeIds = (cfgs ?? []).map((c) => c.outletTypeId);
    if (typeIds.length === 0) return new Set();
    const rows = await this.prisma.outlet.findMany({
      where: { id: { in: ids }, clientId: BAJAJ_SLUG, outletTypeId: { in: typeIds } },
      select: { id: true },
    });
    return new Set((rows ?? []).map((r) => r.id));
  }

  /** Row form: declaration expected for a list / export row (policy + own outlet, from a pre-loaded set). */
  private asmDeclarationExpectedForRow(
    clientId: string | null | undefined,
    row: { kycPolicy?: string | null; outletId?: string | null },
    ssOutlets: Set<string>,
  ): boolean {
    if (!asmDeclarationApplies(clientId, row.kycPolicy)) return false;
    return !row.outletId || ssOutlets.has(row.outletId);
  }

  /**
   * The manager step a field-stage KYC is at, for the LIVE approver (the caller — 403 otherwise): the live approval,
   * the level actually acting, and where an approval sends it. The SINGLE computation shared by firstApprove and the
   * declaration endpoints, so "is this the declaration step?" can never disagree between them.
   *  - Multi-stage (Bajaj `multiLevelApproval`): an SO-level approval CLIMBS to the next active manager (ASM, or RSM
   *    when the ASM is vacant); every other approval goes to Gifsy.
   *  - Single-stage tenants: one manager step → Gifsy.
   * Decided on the level ACTUALLY acting (live hierarchy), not the stored one.
   */
  private async approvalStep(
    user: JwtPayload,
    submission: { id: string; status: string; userId: string; submitterManagerChain?: string[] | null },
  ): Promise<{ live: LiveApproval; effectiveStatus: string; nextStatus: string }> {
    const live = await this.assertLiveApprover(user, submission);
    const effectiveStatus = live.effectiveStatus;
    let nextStatus = nextStatusAfterFirstApprove(effectiveStatus);
    if (effectiveStatus === 'PENDING_SO_APPROVAL' && (await this.isMultiLevelApproval(user.clientId))) {
      const nextLevel = await this.resolveNextActiveManagerLevel(user.sub, user.clientId);
      if (nextLevel) nextStatus = statusForApproverCode(nextLevel);
    }
    return { live, effectiveStatus, nextStatus };
  }

  /**
   * Render the declaration for THIS submission + live approver from current data (SUBSTOCKIST-KYC.md §5.3). Never
   * writes. `placeInput` = the approver's GPS fix (→ the suggested city from the outlet master) and/or a typed place —
   * a typed place WINS (a correction; the fix is still recorded), the GPS city is used otherwise, and with neither the
   * place is required. Every value is cleaned (cleanDeclValue) and checked for printability. `now` = the approval
   * moment (approval date = market-visit date, owner 2027-01-02).
   */
  private async buildApproverDeclaration(
    clientId: string,
    submissionId: string,
    live: LiveApproval,
    placeInput: { lat?: number | null; lng?: number | null; place?: string | null },
    now: Date,
  ) {
    const sub = await this.prisma.kycSubmission.findFirst({
      where: { id: submissionId },
      select: {
        submittedAt: true,
        proposedPartner: true,
        userId: true,
        partnerId: true,
        user: { select: { name: true } },
        outlet: {
          select: {
            name: true,
            outletCode: true,
            distributorName: true,
            distributorCode: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            pincode: true,
          },
        },
      },
    });
    const approverRow = live.approverSalesUserId
      ? await this.prisma.salesUser.findFirst({
          where: { id: live.approverSalesUserId, clientId },
          select: {
            employeeCode: true,
            user: { select: { name: true, phone: true } },
            hierarchyLevel: { select: { name: true, code: true } },
          },
        })
      : null;
    const submitterRow = sub?.userId
      ? await this.prisma.salesUser.findFirst({
          where: { userId: sub.userId, clientId },
          orderBy: [{ deletedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
          select: { hierarchyLevel: { select: { name: true, code: true } } },
        })
      : null;
    const proposed =
      sub?.proposedPartner && typeof sub.proposedPartner === 'object' && !Array.isArray(sub.proposedPartner)
        ? (sub.proposedPartner as Record<string, unknown>)
        : {};
    // Every blank is cleaned the same way (zero-width removed, line breaks / repeated spaces collapsed, trimmed).
    const t = cleanDeclValue;
    // A staged re-KYC address value wins (stage-at-approval); else the outlet's KYC-captured address.
    const pick = (key: string, liveVal: string | null | undefined): string => t(key in proposed ? proposed[key] : liveVal);
    // The outlet the declaration names: the KYC's OWN outlet; a legacy row with no outletId (declaration still required —
    // asmDeclarationNeeded) → the partner's primary live outlet (primary first, then oldest — the approval load's order).
    const o =
      sub?.outlet ??
      (sub?.partnerId
        ? await this.prisma.outlet.findFirst({
            where: { partnerId: sub.partnerId, clientId, deletedAt: null },
            orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
            select: {
              name: true, outletCode: true, distributorName: true, distributorCode: true,
              addressLine1: true, addressLine2: true, city: true, state: true, pincode: true,
            },
          })
        : null);
    const outletAddress = composeDeclAddress({
      addressLine1: pick('addressLine1', o?.addressLine1),
      // A re-KYC that stages a new line 1 (the form captures no separate line 2) never prints the OLD line 2 with it.
      addressLine2: 'addressLine1' in proposed && !('addressLine2' in proposed) ? '' : pick('addressLine2', o?.addressLine2),
      city: pick('city', o?.city),
      state: pick('state', o?.state),
      pincode: pick('pincode', o?.pincode),
    });

    // Place: a value the approver TYPED wins (they may correct the GPS city — the fix is still recorded with it); else
    // the GPS city (outlet-master consensus); else missing (required text box).
    let place = '';
    let placeSource: 'GPS' | 'TYPED' | null = null;
    const gpsGiven = isUsableFix(placeInput.lat, placeInput.lng);
    const gpsCity = gpsGiven ? await resolvePlaceCity(this.prisma, clientId, placeInput.lat as number, placeInput.lng as number) : null;
    const typed = normalizeTypedPlace(placeInput.place);
    if (typed) {
      place = typed;
      placeSource = 'TYPED';
    } else if (gpsCity) {
      place = gpsCity;
      placeSource = 'GPS';
    }

    const approverName = t(approverRow?.user?.name ?? live.approverName);
    const fields: AsmDeclarationFields = {
      outletName: t(o?.name),
      outletCode: t(o?.outletCode),
      distributorName: t(o?.distributorName),
      distributorCode: t(o?.distributorCode),
      outletAddress,
      approverName,
      approverDesignation: approverDesignationFor(
        approverRow?.hierarchyLevel?.code ?? live.approverLevelCode,
        approverRow?.hierarchyLevel?.name ?? live.approverLevelName,
      ),
      approverEmployeeCode: t(approverRow?.employeeCode),
      kycDate: sub?.submittedAt ? ddmmyyyyIst(sub.submittedAt) : '',
      submitterName: t(sub?.user?.name),
      submitterDesignation: t(submitterRow?.hierarchyLevel?.name) || t(submitterRow?.hierarchyLevel?.code),
      approvalDate: ddmmyyyyIst(now),
      place,
    };
    const missing: MissingDeclField[] = asmDeclarationMissing(fields);
    // A value the PDF font cannot print exactly (e.g. Devanagari) → refused at signing, naming the field.
    const unprintable: MissingDeclField[] = asmDeclarationUnprintable(fields);
    const document = buildAsmDeclarationDocument(fields);
    const text = asmDeclarationPlainText(document);
    const phone10 = this.phoneLast10(approverRow?.user?.phone ?? '');
    return {
      fields,
      missing,
      unprintable,
      placeSource,
      placeRequired: !place,
      /** A GPS fix was sent but no outlet-master city is within reach → the typed box is needed. */
      gpsCityNotFound: gpsGiven && !gpsCity,
      /** The city the GPS fix resolved to (shown as the suggestion; kept with a typed correction). */
      gpsCity,
      document,
      text,
      textHash: asmDeclarationHash(text),
      approver: {
        userId: live.approverUserId,
        salesUserId: live.approverSalesUserId,
        name: approverName || null,
        designation: fields.approverDesignation || null,
        levelCode: approverRow?.hierarchyLevel?.code ?? live.approverLevelCode ?? null,
        employeeCode: fields.approverEmployeeCode || null,
        phone: /^\d{10}$/.test(phone10) ? phone10 : null,
      },
    };
  }

  /**
   * After a failed first-approve: remove the uploaded declaration PDF only when the submission provably does NOT hold
   * it (the snapshot's pdfKey ≠ ours). Ours stored (ambiguous commit that did land) → keep it; re-read failed → keep it
   * (an orphan object is only a storage cost — never delete evidence that may be referenced).
   */
  private async discardDeclarationPdfIfUncommitted(submissionId: string, pdfKey: string): Promise<void> {
    let stored: string | null;
    try {
      const row = await this.prisma.kycSubmission.findUnique({
        where: { id: submissionId },
        select: { approverDeclaration: true },
      });
      const snap = asDeclSnapshot(row?.approverDeclaration);
      stored = typeof snap?.pdfKey === 'string' ? snap.pdfKey : null;
    } catch (e) {
      this.logger.warn(`[asm-declaration-pdf] kept ${pdfKey}: could not re-read ${submissionId} (${e instanceof Error ? e.message : String(e)})`);
      return;
    }
    if (stored === pdfKey) {
      this.logger.warn(`[asm-declaration-pdf] kept ${pdfKey}: the approval for ${submissionId} committed despite the error`);
      return;
    }
    try {
      await this.storage.deleteFile(pdfKey);
    } catch {
      /* best-effort — an orphan object is only a storage cost */
    }
  }

  /** Load a submission for the declaration endpoints (tenant-scoped), refusing a non-field-stage KYC. */
  private async loadForDeclaration(user: JwtPayload, id: string) {
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      select: { id: true, status: true, userId: true, submitterManagerChain: true, kycPolicy: true, outletId: true },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    if (!isFieldApprovalStatus(submission.status)) throw new ConflictException(ASM_DECL_NOT_FIELD_STAGE_MESSAGE);
    return submission;
  }

  /** POST /v1/kyc/:id/approver-declaration (a read; the place inputs in the body) — the live approver's view (§5.2). */
  async getApproverDeclaration(
    user: JwtPayload,
    id: string,
    q: { lat?: number; lng?: number; place?: string } = {},
  ) {
    const submission = await this.loadForDeclaration(user, id);
    const step = await this.approvalStep(user, submission);
    if (step.nextStatus !== 'PENDING_GIFSY' || !(await this.asmDeclarationNeeded(user.clientId, submission))) {
      return { kycPolicy: submission.kycPolicy, requiredAtThisStep: false };
    }
    const d = await this.buildApproverDeclaration(user.clientId, submission.id, step.live, q, new Date());
    const hasPhone = !!d.approver.phone;
    return {
      kycPolicy: submission.kycPolicy,
      requiredAtThisStep: true,
      // Everything needed to sign is present (the OTP is sent separately).
      ready: d.missing.length === 0 && d.unprintable.length === 0 && !d.placeRequired && hasPhone,
      missing: d.missing,
      missingMessage: d.missing.length ? asmDeclarationMissingMessage(d.missing) : null,
      unprintable: d.unprintable,
      unprintableMessage: d.unprintable.length ? asmDeclarationUnprintableMessage(d.unprintable) : null,
      placeRequired: d.placeRequired,
      placeSource: d.placeSource,
      gpsCityNotFound: d.gpsCityNotFound,
      gpsCity: d.gpsCity,
      document: d.document,
      text: d.text,
      textHash: d.textHash,
      approver: {
        name: d.approver.name,
        designation: d.approver.designation,
        employeeCode: d.approver.employeeCode,
        phoneMasked: maskPhone(d.approver.phone),
        hasPhone,
      },
    };
  }

  /**
   * POST /v1/kyc/:id/approver-declaration/otp — OTP to the APPROVER'S OWN registered phone (§5.4). Purpose
   * KYC_APPROVER_DECLARATION, bound to the submission. Same cap / supersede / advisory-lock pattern as the consent OTP;
   * caps skipped only under the dev/staging FIXED_OTP bypass. Per-tenant template `otpTemplates.kycApproverDeclaration`
   * (empty → the global MSG91 template).
   */
  async sendApproverDeclarationOtp(
    user: JwtPayload,
    id: string,
    placeInput: { lat?: number; lng?: number; place?: string } = {},
  ): Promise<{ success: boolean; expiresIn: number; phoneMasked: string | null; textHash: string }> {
    const submission = await this.loadForDeclaration(user, id);
    const step = await this.approvalStep(user, submission);
    if (step.nextStatus !== 'PENDING_GIFSY' || !(await this.asmDeclarationNeeded(user.clientId, submission))) {
      throw new BadRequestException(ASM_DECL_NOT_NEEDED_MESSAGE);
    }
    // Rendered from the SAME place inputs the approver is looking at — the OTP is bound to that exact text (hash).
    const d = await this.buildApproverDeclaration(user.clientId, submission.id, step.live, placeInput, new Date());
    if (d.missing.length) throw new BadRequestException(asmDeclarationMissingMessage(d.missing));
    if (d.placeRequired) throw new BadRequestException(ASM_DECL_PLACE_REQUIRED_MESSAGE);
    if (d.unprintable.length) throw new BadRequestException(asmDeclarationUnprintableMessage(d.unprintable));
    const phone = d.approver.phone;
    if (!phone) throw new BadRequestException(ASM_DECL_NO_PHONE_MESSAGE);

    const fixedOtpActive = isFixedOtpAllowed() && !!process.env.FIXED_OTP;
    const otp = this.generateOtpCode();
    const windowStart = new Date(Date.now() - KYC_CONSENT_OTP_WINDOW_HOURS * 60 * 60 * 1000);
    const otpRow = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kyc-approver-decl-otp-phone:${phone}`}, 0))`;
      if (!fixedOtpActive) {
        const perSubmission = await tx.otpCode.count({
          where: { phone, purpose: 'KYC_APPROVER_DECLARATION', referenceId: submission.id, createdAt: { gte: windowStart } },
        });
        const perPhone = await tx.otpCode.count({
          where: { phone, purpose: 'KYC_APPROVER_DECLARATION', createdAt: { gte: windowStart } },
        });
        if (perSubmission >= KYC_CONSENT_OTP_MAX_PER_WINDOW || perPhone >= KYC_CONSENT_OTP_MAX_PER_PHONE_WINDOW) {
          this.logger.warn(
            `[kyc-approver-decl-otp-send-cap] ${JSON.stringify({ event: 'kyc_approver_decl_otp.send_cap', phone: maskPhone(phone), submissionId: submission.id, perSubmission, perPhone })}`,
          );
          throw new HttpException('Too many OTPs sent to this number. Please try again later.', HttpStatus.TOO_MANY_REQUESTS);
        }
      }
      // One active declaration OTP per (approver phone, submission): supersede (expire) the earlier unverified ones.
      await tx.otpCode.updateMany({
        where: { phone, purpose: 'KYC_APPROVER_DECLARATION', referenceId: submission.id, verifiedAt: null, expiresAt: { gt: new Date() } },
        data: { expiresAt: new Date() },
      });
      return tx.otpCode.create({
        data: {
          // Bound to the approver (their login), the submission and the exact text they are confirming.
          userId: user.sub,
          phone,
          code: otp,
          purpose: 'KYC_APPROVER_DECLARATION',
          referenceId: submission.id,
          contextHash: d.textHash,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          maxAttempts: 3,
        },
      });
    });
    const tpl = await this.tenantSettings.getOtpTemplateId(user.clientId, 'kycApproverDeclaration');
    const sendRes = await this.msg91.sendOtp(phone, otp, 'SMS', tpl);
    await captureOtpDeliveryHandle(this.prisma, otpRow.id, sendRes);
    return { success: true, expiresIn: 600, phoneMasked: maskPhone(phone), textHash: d.textHash };
  }

  /**
   * The detail-view `approverDeclaration` block (§5.7); null (key omitted) for anything but a Bajaj Sub-D KYC. Shown to
   * everyone who can open the KYC (owner 2027-01-02: the PDF link is on the admin AND sales detail pages); the PDF is
   * the ASM_DECLARATION entry of `documents[]` (its viewUrl). `passedWithoutDeclaration` = this KYC reached Gifsy with
   * no declaration (it passed the approver step before the declaration was required) — said loudly on screen.
   */
  private approverDeclarationView(
    /** asmDeclarationNeeded for this submission (Bajaj + SUBSTOCKIST policy + its own outlet is a Sub-Stockist). */
    needed: boolean,
    submission: {
      approverDeclaration?: Prisma.JsonValue | null;
      statusHistory?: Array<{ toStatus: string }>;
    },
    requiredAtThisStep: boolean,
  ): Record<string, unknown> | null {
    const snap = asDeclSnapshot(submission.approverDeclaration);
    if (!snap && !needed) return null;
    return {
      required: true,
      signed: !!snap?.signedAt,
      requiredAtThisStep,
      passedWithoutDeclaration: !snap && (submission.statusHistory ?? []).some((h) => h.toStatus === 'PENDING_GIFSY'),
      signedAt: snap?.signedAt ?? null,
      approverName: snap?.approverName ?? null,
      approverDesignation: snap?.approverDesignation ?? null,
      approverEmployeeCode: snap?.approverEmployeeCode ?? null,
      place: snap?.place ?? null,
      placeSource: snap?.placeSource ?? null,
      /** A GPS fix was taken (with a TYPED place: no city was found from it, or the approver corrected it). */
      placeGpsFix: snap ? snap.placeLat != null && snap.placeLng != null : null,
      /** The city the GPS fix suggested (set when a typed place corrected it). */
      placeGpsCity: snap?.placeGpsCity ?? null,
      otpVerifiedAt: snap?.otpVerifiedAt ?? null,
      textHash: snap?.textHash ?? null,
      document: snap?.document ?? null,
      pdfDocumentId: snap?.pdfDocumentId ?? null,
    };
  }

  // ─── POST /v1/kyc/:id/first-approve ──────────────────────────────────────────
  async firstApprove(user: JwtPayload, id: string, dto: FirstApproveKycDto) {
    const { remarks } = dto;

    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: {
        user: { select: { id: true, name: true, phone: true } },
        partner: { select: { id: true, businessName: true } },
      },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');

    // Only a field-stage submission can be first-approved…
    if (!isFieldApprovalStatus(submission.status)) {
      throw new ForbiddenException(
        `Your role (${user.role}) cannot approve a submission in status "${submission.status}"`,
      );
    }

    // …and only by its LIVE approver ("follow the live hierarchy", owner 2026-12-22): the person the reporting chain
    // points to NOW. The stored level no longer vetoes them (canFirstApprove is not applied to the stored status); a
    // same-level manager in another branch, a peer or a manager above the live approver is still rejected.
    // The level that is ACTUALLY acting (stored when it differs from the routed one) + where this approval sends it
    // (multi-stage climb — see approvalStep; the SAME computation the declaration endpoints use).
    const { live, effectiveStatus, nextStatus } = await this.approvalStep(user, submission);

    // ── SO Declaration variant (Bajaj) — the ASM signs the declaration at first-approve ──
    // Gated on the submission's variant so STANDARD first-approve is byte-identical. Require
    // both the ASM signature and the final dual-signed PDF; persist them + attach the PDF as a
    // KycDocument(SO_DECLARATION) linked to the submission before the normal → PENDING_GIFSY.
    const isSoDeclaration = submission.kycVariant === 'SO_DECLARATION';
    if (isSoDeclaration) {
      const asmKey = dto.asmSignatureFileKey?.trim();
      const pdfKey = dto.declarationPdfFileKey?.trim();
      if (!asmKey || !pdfKey) {
        throw new BadRequestException(
          'This SO Declaration requires the ASM signature and the signed declaration PDF to approve.',
        );
      }
      // Both are GCS objects uploaded via POST /v1/kyc/documents (tenant-foldered kyc/<clientId>/…);
      // reject a key outside this tenant's namespace (blocks a crafted foreign key — same guard the
      // create() document-attach path applies).
      if (!asmKey.startsWith(`kyc/${user.clientId}/`) || !pdfKey.startsWith(`kyc/${user.clientId}/`)) {
        throw new BadRequestException('Invalid declaration document reference');
      }
    }

    // Multi-stage sales approval (gated on the tenant's `multiLevelApproval` flag — Bajaj ON; every
    // other tenant OFF, so STANDARD/Deoleo stays byte-identical single-stage). A PENDING_SO_APPROVAL
    // status exists ONLY for an ISR submission; when the SO approves under multiLevel, the submission
    // must CLIMB to the next active manager (the ASM, or RSM if the ASM is vacant) before Gifsy,
    // instead of collapsing straight to PENDING_GIFSY. Every other approval (an SO-submitter's ASM, an
    // ASM-or-above approval, or any non-multiLevel tenant) goes straight to Gifsy as before.
    // Live hierarchy (2026-12-22): decided on the level ACTUALLY acting (`effectiveStatus`), not the stored one — an
    // ASM acting on a KYC stored at PENDING_SO_APPROVAL (its SO left / is a vacant login) is the ASM stage → Gifsy,
    // exactly as if it had been routed to the ASM; an SO acting on a KYC routed to the ASM while the SO post was vacant
    // (now filled) is the SO stage → climbs to the ASM. (Computed in approvalStep above.)

    // ── Bajaj Sub-D ASM declaration (SUBSTOCKIST-KYC.md §5.4) ──
    // Required ONLY on the manager step that hands a Bajaj Sub-D KYC to Gifsy (nextStatus PENDING_GIFSY). Every other
    // step — incl. the SO step of an XSR's KYC, and every other tenant / policy — ignores the declaration fields
    // (byte-identical). All checks run BEFORE any write; the OTP is claimed here and marked used in the transaction.
    let approverSnapshot: Record<string, unknown> | null = null;
    let approverOtpId: string | null = null;
    let serverPdfKey: string | null = null;
    let approverPdfSize: number | null = null;
    // The gate (asmDeclarationNeeded): Bajaj + SUBSTOCKIST policy + this KYC's OWN outlet is a Sub-Stockist one. A read
    // error propagates (the approval is refused) — an unsigned Sub-D KYC can never reach Gifsy through a failed check.
    if (nextStatus === 'PENDING_GIFSY' && (await this.asmDeclarationNeeded(user.clientId, submission))) {
      const now = new Date();
      const decl = await this.buildApproverDeclaration(
        user.clientId,
        submission.id,
        live,
        { lat: dto.declarationLat, lng: dto.declarationLng, place: dto.declarationPlace },
        now,
      );
      // No silent pass-through: a blank that cannot be filled blocks, naming the field and who can fix it.
      if (decl.missing.length) throw new BadRequestException(asmDeclarationMissingMessage(decl.missing));
      if (decl.placeRequired || !decl.placeSource) throw new BadRequestException(ASM_DECL_PLACE_REQUIRED_MESSAGE);
      if (decl.unprintable.length) throw new BadRequestException(asmDeclarationUnprintableMessage(decl.unprintable));
      // Written once: a KYC that already holds a signed declaration is never re-signed (the guarded write re-checks).
      if (asDeclSnapshot(submission.approverDeclaration)?.signedAt) throw new ConflictException(ASM_DECL_ALREADY_SIGNED_MESSAGE);
      const sigKey = dto.approverSignatureFileKey?.trim();
      const otp = dto.declarationOtp?.trim();
      if (!sigKey || !otp || !dto.declarationTextHash?.trim()) {
        throw new BadRequestException(ASM_DECL_MISSING_PARTS_MESSAGE);
      }
      // An object uploaded via POST /v1/kyc/documents (tenant-foldered kyc/<clientId>/…) — refuse a foreign key.
      if (!sigKey.startsWith(`kyc/${user.clientId}/`)) throw new BadRequestException(ASM_DECL_INVALID_REF_MESSAGE);
      // The approver must have signed EXACTLY the text the server renders now (a data change, the place, or the IST
      // date rolling over since they loaded it → re-read and sign again).
      if (dto.declarationTextHash.trim() !== decl.textHash) throw new ConflictException(ASM_DECL_CHANGED_MESSAGE);
      const phone = decl.approver.phone;
      if (!phone) throw new BadRequestException(ASM_DECL_NO_PHONE_MESSAGE);
      // Uploads record no uploader, so "who drew it" can't be proven; what CAN be refused is a file already attached to
      // a KYC as a document (e.g. an outlet owner's enrollment signature) — the approver's signature is a fresh upload.
      if (await this.prisma.kycDocument.findFirst({ where: { fileKey: sigKey }, select: { id: true } })) {
        throw new BadRequestException(ASM_DECL_INVALID_REF_MESSAGE);
      }
      // The signature image is read + checked BEFORE the OTP is claimed (a bad upload never burns an attempt).
      const sig = await this.storage.downloadBytes(sigKey, 2 * 1024 * 1024);
      const sigKind = signatureImageKind(sig?.bytes);
      if (!sig) throw new BadRequestException(ASM_DECL_SIGNATURE_READ_FAILED_MESSAGE);
      if (!sigKind) throw new BadRequestException(ASM_DECL_SIGNATURE_IMAGE_MESSAGE);
      const signatureSha256 = createHash('sha256').update(sig.bytes).digest('hex');
      // Server-built PDF from the snapshot — rendered BEFORE the OTP is claimed, so an undecodable signature image is
      // refused (re-sign) without burning an OTP attempt. Uploaded only after the OTP is verified (below).
      let pdfBytes: Uint8Array;
      try {
        pdfBytes = await buildAsmDeclarationPdf({
          document: decl.document,
          textHash: decl.textHash,
          signature: { bytes: sig.bytes, kind: sigKind },
          audit: {
            signedAtIst: ddmmyyyyHhmmIst(now),
            otpPhoneMasked: maskPhone(phone),
            placeSource:
              decl.placeSource !== 'TYPED'
                ? decl.placeSource
                : decl.gpsCity
                  ? 'TYPED_OVERRIDE'
                  : decl.gpsCityNotFound
                    ? 'TYPED_NO_CITY'
                    : 'TYPED',
            gpsCity: decl.gpsCity,
            signatureSha256,
          },
        });
      } catch (e) {
        this.logger.error(`[asm-declaration-pdf] render failed for ${submission.id}: ${e instanceof Error ? e.message : String(e)}`);
        throw new BadRequestException(ASM_DECL_SIGNATURE_UNREADABLE_MESSAGE);
      }
      // OTP — sent to the approver's OWN phone for THIS submission (sendApproverDeclarationOtp). Claim-before-compare.
      const otpRecord = await this.prisma.otpCode.findFirst({
        where: {
          phone,
          userId: user.sub, // another approver's OTP for the same phone can never be consumed here
          purpose: 'KYC_APPROVER_DECLARATION',
          referenceId: submission.id,
          verifiedAt: null,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!otpRecord) throw new UnauthorizedOtp('OTP not found or expired');
      // The OTP confirms ONE text: one requested for a different text (place / data changed since) is refused before
      // any attempt is claimed — the approver requests a new OTP for what they now see.
      if (otpRecord.contextHash !== decl.textHash) throw new ConflictException(ASM_DECL_OTP_TEXT_CHANGED_MESSAGE);
      if (otpRecord.attempts >= otpRecord.maxAttempts) {
        throw new HttpException('OTP locked due to too many attempts. Request a new OTP.', HttpStatus.TOO_MANY_REQUESTS);
      }
      const claimed = await claimOtpAttempt(this.prisma, otpRecord);
      if (claimed === null) {
        const why = await whyOtpClaimRefused(this.prisma, otpRecord.id);
        if (why !== 'SPENT') throw new UnauthorizedOtp('OTP not found or expired');
        throw new HttpException('OTP locked due to too many attempts. Request a new OTP.', HttpStatus.TOO_MANY_REQUESTS);
      }
      const fixedOtp = isFixedOtpAllowed() ? process.env.FIXED_OTP : undefined;
      if (!(otpRecord.code === otp || (!!fixedOtp && otp === fixedOtp))) {
        throw new UnauthorizedOtp(`Invalid OTP. ${Math.max(0, otpRecord.maxAttempts - claimed)} attempt(s) remaining.`);
      }
      approverOtpId = otpRecord.id;
      const nowIso = now.toISOString();
      // Uploaded BEFORE the transaction (storage is not transactional); deleted again if the guarded transition below
      // loses. An upload failure → 503, nothing written.
      const pdfKey = this.storage.generateKey(`kyc/${user.clientId}`, ASM_DECL_FILE_NAME);
      try {
        await this.storage.uploadFile(Buffer.from(pdfBytes), pdfKey, 'application/pdf');
      } catch (e) {
        this.logger.error(`[asm-declaration-pdf] upload failed for ${submission.id}: ${e instanceof Error ? e.message : String(e)}`);
        throw new ServiceUnavailableException(ASM_DECL_PDF_STORE_FAILED_MESSAGE);
      }
      serverPdfKey = pdfKey;
      approverPdfSize = pdfBytes.length;
      approverSnapshot = {
        text: decl.text,
        textHash: decl.textHash,
        document: decl.document,
        fields: decl.fields,
        approverUserId: decl.approver.userId ?? user.sub,
        approverSalesUserId: decl.approver.salesUserId,
        approverName: decl.approver.name,
        approverDesignation: decl.approver.designation,
        approverLevelCode: decl.approver.levelCode,
        approverEmployeeCode: decl.approver.employeeCode,
        actedAtStatus: effectiveStatus,
        place: decl.fields.place,
        placeSource: decl.placeSource,
        // What the GPS fix resolved to (null = none) — kept when the approver typed a correction.
        placeGpsCity: decl.gpsCity,
        // The fix itself is kept whenever one was sent (also when no city could be taken from it → typed place).
        placeLat: isUsableFix(dto.declarationLat, dto.declarationLng) ? dto.declarationLat : null,
        placeLng: isUsableFix(dto.declarationLat, dto.declarationLng) ? dto.declarationLng : null,
        otpPhoneMasked: maskPhone(phone),
        otpVerifiedAt: nowIso,
        signedAt: nowIso,
        signatureKey: sigKey,
        signatureSha256,
        pdfKey,
        pdfSha256: createHash('sha256').update(pdfBytes).digest('hex'),
      };
    }

    // SO Declaration: capture the approver's ACTUAL designation (sales hierarchy level name) so the
    // declaration prints the real title — e.g. when the ASM is vacant and an RSM approves, the deed
    // reads "Regional Sales Manager", not a hard-coded "Area Sales Manager". Falls back to null →
    // the FE then uses its default "Area Sales Manager" label.
    let asmDesignation: string | null = null;
    if (isSoDeclaration) {
      const approver = await this.prisma.salesUser.findFirst({
        where: { userId: user.sub, clientId: user.clientId, deletedAt: null },
        select: { hierarchyLevel: { select: { name: true } } },
      });
      asmDesignation = approver?.hierarchyLevel?.name ?? null;
    }

    try {
    await this.prisma.$transaction(async (tx) => {
      // Guarded write (2026-12-22): only while the submission is STILL in the status this request read — two approvers
      // racing (or a double tap) can't both write: the loser gets a 409 and no second history row / declaration doc.
      const guarded = await tx.kycSubmission.updateMany({
        // Bajaj Sub-D: the snapshot is written ONCE — the transition also requires that none is stored yet.
        where: { id, status: submission.status, ...(approverSnapshot ? { approverDeclaration: { equals: Prisma.DbNull } } : {}) },
        data: {
          status: nextStatus as never,
          reviewedAt: new Date(),
          // SO Declaration: persist the ASM signature + final PDF (omitted for STANDARD → unchanged).
          // Also stamp the REAL approving ASM's name + designation into declarationData so the on-screen
          // declaration (sales detail + Gifsy review) shows the actual approver, not whoever is viewing.
          ...(isSoDeclaration
            ? {
                asmSignatureKey: dto.asmSignatureFileKey!.trim(),
                declarationPdfKey: dto.declarationPdfFileKey!.trim(),
                declarationData: {
                  ...((submission.declarationData as Record<string, unknown> | null) ?? {}),
                  asmName: user.name ?? null,
                  asmDesignation,
                  asmApprovedAt: new Date().toISOString(),
                } as Prisma.InputJsonValue,
              }
            : {}),
        },
      });
      if (guarded.count !== 1) throw new ConflictException(KYC_JUST_ACTED_MESSAGE);

      // Bajaj Sub-D: consume the approver's OTP (one OTP → one approval), attach the signed PDF as an ASM_DECLARATION
      // document, and write the IMMUTABLE snapshot — only here, inside the guarded transition, so never twice.
      if (approverSnapshot && approverOtpId) {
        if (!(await markOtpUsed(tx, approverOtpId))) throw new UnauthorizedOtp('OTP not found or expired');
        const declPdfKey = approverSnapshot.pdfKey as string;
        const pdfDoc = await tx.kycDocument.create({
          data: {
            kycSubmissionId: id,
            documentType: 'ASM_DECLARATION',
            fileKey: declPdfKey,
            fileUrl: this.storage.publicUrl(declPdfKey),
            fileName: ASM_DECL_FILE_NAME,
            mimeType: 'application/pdf',
            fileSizeBytes: approverPdfSize,
            status: 'PENDING',
          },
        });
        await tx.kycSubmission.update({
          where: { id },
          data: { approverDeclaration: { ...approverSnapshot, pdfDocumentId: pdfDoc.id } as Prisma.InputJsonValue },
        });
      }

      // SO Declaration: attach the final dual-signed PDF as a reviewable KycDocument so Gifsy
      // sees it via the existing getOne() viewUrl (type SO_DECLARATION, linked to this submission).
      if (isSoDeclaration) {
        const pdfKey = dto.declarationPdfFileKey!.trim();
        await tx.kycDocument.create({
          data: {
            kycSubmissionId: id,
            documentType: 'SO_DECLARATION',
            fileKey: pdfKey,
            fileUrl: this.storage.publicUrl(pdfKey),
            fileName: 'so-declaration.pdf',
            mimeType: 'application/pdf',
            status: 'PENDING',
          },
        });
      }

      await tx.kycStatusHistory.create({
        data: {
          kycSubmissionId: id,
          // Live hierarchy: the level that ACTED is recorded (the routed level is kept in metadata when it differs).
          fromStatus: effectiveStatus as never,
          toStatus: nextStatus as never,
          changedByUserId: user.sub,
          notes: remarks ?? `Approved by ${user.role}`,
          // Self-describe the row (mirrors reject()) so the sales timeline can show
          // the approver stage/role without a separate User join.
          metadata: {
            stage: 'FIRST_APPROVER',
            approverRole: user.role,
            ...(effectiveStatus !== submission.status ? { routedStatus: submission.status } : {}),
            ...(approverSnapshot ? { approverDeclaration: true } : {}),
          },
        },
      });

      await tx.auditLog.create({
        data: {
          action: 'APPROVE',
          entityType: 'KYC_SUBMISSION',
          entityId: id,
          actorId: user.sub,
          oldValues: { status: submission.status },
          newValues: { status: nextStatus },
          metadata: {
            stage: 'FIRST_APPROVER',
            approverRole: user.role,
            remarks,
            ...(effectiveStatus !== submission.status ? { actedAtLevel: effectiveStatus } : {}),
            ...(approverSnapshot ? { approverDeclaration: true, declarationTextHash: String(approverSnapshot.textHash) } : {}),
          },
        },
      });
    });
    } catch (e) {
      // Bajaj Sub-D: the server-built PDF was uploaded before the transaction. Delete it ONLY when the row proves
      // nothing committed (an error can also come from an ambiguous commit — a dropped connection after COMMIT): re-read
      // the snapshot; ours stored → keep the file; a failed re-read → leave the orphan (storage cost only, logged).
      if (serverPdfKey) await this.discardDeclarationPdfIfUncommitted(id, serverPdfKey);
      throw e;
    }

    await this.notify({
      userId: submission.userId,
      event: 'KYC_UNDER_REVIEW',
      body: `Your KYC is under review.`,
      // Paid channels (if the tenant enables them) address the OUTLET OWNER — resolved from the
      // partner by notify(). IN_APP + PUSH still go to the submitter (submission.userId).
      clientId: user.clientId,
      partnerId: submission.partnerId,
    });

    return { message: 'KYC first-approval recorded successfully', nextStatus, submissionId: id };
  }

  // ─── POST /v1/kyc/:id/approve ────────────────────────────────────────────────
  /**
   * Convenience "approve all" — approves all still-PENDING verification items,
   * then evaluates via the bridge (§5 locked decision).
   *
   * - If bridge → APPROVED: calls applyBridgeOutcome (activate + wallet + history + audit).
   * - If bridge → RE_UPLOAD_REQUIRED: some field was already REJECTED by a prior portal
   *   verify call → ConflictException (lists rejected fields). Entire tx rolls back; no mutation.
   * - If bridge → PENDING_GIFSY: impossible when we just set all pending items to APPROVED
   *   (the only way this stays PENDING is if < 7 items exist, which can't happen after
   *   the approve-all upsert writes all 7) — guarded defensively.
   *
   * B1: notification enqueued AFTER the tx resolves.
   * S1: RE_UPLOAD case is a ConflictException (never reaches applyBridgeOutcome's outlet check).
   */
  async approve(user: JwtPayload, id: string) {
    // GIFSY-only is enforced by @Roles on the controller; re-checked logically here.
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: {
        user: true,
        partner: {
          include: {
            // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
            },
          },
        },
      },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    if (submission.status === 'APPROVED') throw new BadRequestException('Already approved');

    // Guard: field approver must have acted first.
    if (submission.status !== 'PENDING_GIFSY') {
      throw new ConflictException(
        `Cannot approve — submission is in "${submission.status}". ` +
          `The field approver (SO / ASM / RSM) must act first via POST /v1/kyc/${id}/first-approve.`,
      );
    }

    const now = new Date();

    const committed = await this.prisma.$transaction(async (tx) => {
      // ── (a) Re-assert PENDING_GIFSY + tenant inside the tx ────────────────
      const sub = await tx.kycSubmission.findFirst({
        where: { id, status: 'PENDING_GIFSY', ...this.kycTenantFilter(user) },
        include: {
          user: true,
          partner: {
            include: {
              // WHY no `isPrimary: true` filter: real outlets are created with
              // isPrimary=false (schema default; nothing in the upload/creation path
              // flags an outlet primary — only seed/test data does). Filtering on
              // isPrimary:true returned an EMPTY outlets[] in prod, so the approval
              // WhatsApp's program name resolved to null (blank "…enrolled under ").
              // applyBridgeOutcome reads outlets[0] for whatsappProgramName (approve)
              // AND as the outlet to attach reKycFlags (re-upload) — both must be a
              // REAL outlet. Prefer a primary if one is ever flagged, else the first
              // (oldest) non-deleted outlet; forward-correct if isPrimary is ever set.
              outlets: {
                where: { deletedAt: null },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                take: 1,
              },
            },
          },
        },
      });
      if (!sub) {
        // Raced — already moved or tenant mismatch.
        throw new ConflictException('Submission is no longer PENDING_GIFSY');
      }

      // ── (b) Approve all still-PENDING verification items (do NOT touch REJECTED) ──
      //
      // We cannot use a single upsert because Prisma's upsert.update block runs
      // unconditionally and would overwrite already-REJECTED items. Instead:
      //   Step 1: updateMany(where decision=PENDING) → APPROVED for existing rows.
      //   Step 2: For fields that have NO row yet, create them as APPROVED.
      //           (Load existing field keys first so we know which are missing.)
      const existingItems = await tx.kycVerificationItem.findMany({
        where: { kycSubmissionId: id },
        select: { fieldKey: true, decision: true },
      });
      const existingByKey = new Map(existingItems.map((it) => [it.fieldKey, it.decision]));

      // Step 1: flip all existing PENDING rows to APPROVED (leave REJECTED alone).
      await tx.kycVerificationItem.updateMany({
        where: {
          kycSubmissionId: id,
          decision: 'PENDING',
        },
        data: {
          decision: 'APPROVED',
          source: 'PORTAL',
          verifiedById: user.sub,
          verifiedAt: now,
        },
      });

      // Step 2: create rows for any REQUIRED field that has no row yet. For STANDARD this is the
      // 7 canonical keys (unchanged); for an SO Declaration it is only the 4 blocking keys, so a
      // blanket-approve never fabricates APPROVED rows for the optional GST/address-doc fields.
      const missingKeys = requiredFieldKeys(sub).filter((k) => !existingByKey.has(k));
      if (missingKeys.length > 0) {
        await tx.kycVerificationItem.createMany({
          data: missingKeys.map((fieldKey) => ({
            kycSubmissionId: id,
            fieldKey,
            decision: 'APPROVED' as const,
            source: 'PORTAL' as const,
            verifiedById: user.sub,
            verifiedAt: now,
          })),
          skipDuplicates: true,
        });
      }

      // ── (c) Load all 7 items → bridge ─────────────────────────────────────
      const allItems = await tx.kycVerificationItem.findMany({
        where: { kycSubmissionId: id },
        select: { fieldKey: true, decision: true },
      });
      const bridgeResult = evaluateSubmission(allItems, sub);

      // ── (d) Conflict check: any already-REJECTED field blocks a blanket approve ─
      if (bridgeResult.next === 'RE_UPLOAD_REQUIRED') {
        // S3 nit: surface the blocked blanket-approve server-side (the client only
        // sees the 409) so the conflict is traceable in logs.
        this.logger.warn(
          `Blanket approve blocked for submission ${id}: rejected fields [${bridgeResult.rejectedFields.join(', ')}] → RE_UPLOAD_REQUIRED.`,
        );
        throw new ConflictException(
          `Cannot approve: fields [${bridgeResult.rejectedFields.join(', ')}] are rejected — resolve them first`,
        );
      }

      // ── (e) Apply side-effects via shared helper ──────────────────────────
      const applied = await this.applyBridgeOutcome(tx, sub, bridgeResult, 'PORTAL', user.sub, now);
      return applied;
    });

    // B1: enqueue AFTER the tx commits (never inside the tx).
    if (committed.notification) {
      await this.notify(this.intentToNotifyOpts(committed.notification));
    }
    await this.applyHeldAfterCommit(committed.heldPartner, user.sub);

    return { message: 'KYC approved successfully' };
  }

  // ─── POST /v1/kyc/:id/verify ─────────────────────────────────────────────────
  /**
   * Field-level portal verification (Lane B) — Gifsy-only, #14.
   *
   * Approves or rejects a single field of a PENDING_GIFSY submission. After each
   * field action, runs the bridge and — if all 7 are now terminal — commits the
   * appropriate side-effects (APPROVED: activate + wallet; RE_UPLOAD: reKycFlags).
   *
   * B1: notification enqueued AFTER the tx.
   * S1: RE_UPLOAD outlet-before-flip throw inside applyBridgeOutcome.
   */
  async verifyField(user: JwtPayload, id: string, dto: VerifyKycFieldDto) {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    const now = new Date();
    const { fieldKey, decision, remark } = dto;

    // Defense-in-depth (audit NIT): the DTO @ValidateIf already requires a remark on
    // REJECT, but re-assert here so any future non-HTTP caller can't store a
    // remark-less rejection (which would also break the dump round-trip).
    if (decision === 'REJECTED' && !remark?.trim()) {
      throw new BadRequestException('A remark is required when rejecting a field');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // ── (a) Re-assert PENDING_GIFSY + tenant ──────────────────────────────
      const submission = await tx.kycSubmission.findFirst({
        where: { id, status: 'PENDING_GIFSY', ...this.kycTenantFilter(user) },
        include: {
          user: true,
          partner: {
            include: {
              // WHY no `isPrimary: true` filter: real outlets are created with
              // isPrimary=false (schema default; nothing in the upload/creation path
              // flags an outlet primary — only seed/test data does). Filtering on
              // isPrimary:true returned an EMPTY outlets[] in prod, so the approval
              // WhatsApp's program name resolved to null (blank "…enrolled under ").
              // applyBridgeOutcome reads outlets[0] for whatsappProgramName (approve)
              // AND as the outlet to attach reKycFlags (re-upload) — both must be a
              // REAL outlet. Prefer a primary if one is ever flagged, else the first
              // (oldest) non-deleted outlet; forward-correct if isPrimary is ever set.
              outlets: {
                where: { deletedAt: null },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                take: 1,
              },
            },
          },
        },
      });
      if (!submission) {
        throw new NotFoundException(
          'KYC submission not found, not PENDING_GIFSY, or does not belong to this tenant',
        );
      }

      // ── (b) Upsert the ONE field being verified ───────────────────────────
      await tx.kycVerificationItem.upsert({
        where: {
          kycSubmissionId_fieldKey: { kycSubmissionId: id, fieldKey },
        },
        create: {
          kycSubmissionId: id,
          fieldKey,
          decision,
          source: 'PORTAL',
          remark: remark ?? null,
          verifiedById: user.sub,
          verifiedAt: now,
        },
        update: {
          decision,
          source: 'PORTAL',
          remark: remark ?? null,
          verifiedById: user.sub,
          verifiedAt: now,
        },
      });

      // ── (c) Load all 7 items → bridge ─────────────────────────────────────
      const allItems = await tx.kycVerificationItem.findMany({
        where: { kycSubmissionId: id },
        select: { fieldKey: true, decision: true },
      });
      const bridgeResult = evaluateSubmission(allItems, submission);

      // ── (d) Apply bridge outcome (only fires if all 7 are terminal) ───────
      let applied: { outcome: 'approved' | 'reupload' | 'recorded' | 'skipped'; notification?: CommitNotifyIntent; heldPartner?: HeldPartnerRef } = { outcome: 'recorded' };
      // FIX 4 (no data-loss): when the grid is complete (bridge → APPROVED) but classification is
      // unset AND the owner group has no lock to inherit, we must NOT throw — that would roll back the
      // field decision just committed above in this shared tx. Instead pre-resolve the group lock
      // (fills/overwrites classification when a lock exists) and, if the partner is STILL unclassified,
      // HOLD at PENDING_GIFSY (skip the transition) and signal the FE via `classificationRequired`. The
      // field decision persists (the reviewer's work is never lost). approve()/bulk keep throwing — an
      // explicit approve action has nothing to lose. When classification is set (or a lock filled it),
      // this proceeds to applyBridgeOutcome exactly as before → APPROVED.
      let classificationRequired = false;
      // §6.6 hold reason (flag ON only) — surfaced as `classificationMessage` so the hold is never silent.
      let govRegHold: string | null = null;
      // Round 3 #3: a registration-number clash at the final approval HOLDS too (the reviewer's decision persists).
      let registrationHold: string | null = null;
      if (bridgeResult.next === 'APPROVED') {
        // Round 3 #6: ONE tenant-flag read for this request, before the gates write anything; passed down.
        const govRegOn = submission.partner ? await this.govRegFlagFor(submission.partner.clientId) : false;
        // §6.1: the staged GST Registration Type counts (in memory) before the gate, exactly as applyBridgeOutcome.
        this.applyStagedGovRegClassification(submission);
        const classified = await this.ensureGroupClassification(tx, submission, govRegOn);
        // §6.6 (flag ON): a GSTIN outlet still set to UNREGISTERED holds here like an unset classification (the
        // reviewer fixes the GST Registration Type) — never a throw that would roll back the field decision above.
        govRegHold = classified ? await this.govRegApprovalBlock(submission, govRegOn, tx) : null;
        if (classified && !govRegHold && govRegOn) {
          // Non-authoritative pre-check (no lock — the authoritative locked re-check runs inside applyBridgeOutcome in
          // the global lock order): another outlet already holds this registration number → hold, name the holder.
          const args = await this.govRegUniquenessArgsAtApproval(tx, submission);
          registrationHold = args ? await govRegistrationHolderMessage(tx, args) : null;
        }
        if (!classified || govRegHold) {
          classificationRequired = true; // hold at PENDING_GIFSY; do NOT throw, do NOT transition
        } else if (!registrationHold) {
          applied = await this.applyBridgeOutcome(tx, submission, bridgeResult, 'PORTAL', user.sub, now, govRegOn);
        }
      } else if (bridgeResult.next !== 'PENDING_GIFSY') {
        // RE_UPLOAD_REQUIRED (a rejected field) — unchanged.
        applied = await this.applyBridgeOutcome(tx, submission, bridgeResult, 'PORTAL', user.sub, now);
      }

      return {
        submissionId: id,
        fieldKey,
        decision,
        bridgeResult,
        applied,
        classificationRequired,
        govRegHold,
        registrationHold,
      };
    });

    // B1: enqueue AFTER the tx commits.
    if (result.applied.notification) {
      const n = result.applied.notification;
      await this.notify(this.intentToNotifyOpts(n));
    }
    await this.applyHeldAfterCommit(result.applied.heldPartner, user.sub);

    return {
      submissionId: result.submissionId,
      fieldKey: result.fieldKey,
      fieldDecision: result.decision,
      // When held for classification the submission STAYS PENDING_GIFSY (not transitioned to APPROVED),
      // so report the real status; `classificationRequired` tells the FE to point the reviewer at the
      // Classification section. The 7-field grid is still complete (approvedCount reflects that).
      derivedStatus:
        result.classificationRequired || result.registrationHold ? 'PENDING_GIFSY' : result.bridgeResult.next,
      approvedCount: result.bridgeResult.approvedCount,
      rejectedFields: result.bridgeResult.rejectedFields,
      outcome: result.applied.outcome,
      classificationRequired: result.classificationRequired,
      // §6.6 (flag-ON tenants only): WHY the approval is held — key absent otherwise (flag-OFF JSON unchanged).
      ...(result.govRegHold ? { classificationMessage: result.govRegHold } : {}),
      // Round 3 #3 (flag-ON tenants only): held because another outlet holds the registration number — key absent
      // otherwise. The reviewer's field decision is kept; the submission stays PENDING_GIFSY.
      ...(result.registrationHold ? { registrationMessage: result.registrationHold } : {}),
    };
  }

  // ─── POST /v1/kyc/:id/reject ─────────────────────────────────────────────────
  async reject(user: JwtPayload, id: string, dto: RejectKycDto) {
    const { reason, requiredAction } = dto;
    const status = dto.status ?? 'REJECTED';

    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: { user: true },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    if (submission.status === 'REJECTED') throw new BadRequestException('Already rejected');

    // Gifsy admin can reject at any stage. Field approvers can only reject when
    // the submission is currently awaiting them.
    const isGifsyAdmin = isGifsyOperator(user);

    if (!isGifsyAdmin && !isFieldApprovalStatus(submission.status)) {
      throw new ForbiddenException(
        `Your role (${user.role}) cannot reject a submission in status "${submission.status}"`,
      );
    }

    // A field approver may reject only as the LIVE approver ("follow the live hierarchy", owner 2026-12-22 — the
    // stored level no longer vetoes them; nobody else may). Gifsy admin is exempt (acts at the final stage).
    let actedAtStatus: string = submission.status;
    if (!isGifsyAdmin) {
      actedAtStatus = (await this.assertLiveApprover(user, submission)).effectiveStatus;
    }

    const stage = isGifsyAdmin ? 'GIFSY' : 'FIRST_APPROVER';

    await this.prisma.$transaction(async (tx) => {
      // Guarded write (2026-12-22): only while still in the status this request read (no double reject / history row).
      const guarded = await tx.kycSubmission.updateMany({
        where: { id, status: submission.status },
        data: { status: status as never, rejectionReason: reason },
      });
      if (guarded.count !== 1) throw new ConflictException(KYC_JUST_ACTED_MESSAGE);

      await tx.kycStatusHistory.create({
        data: {
          kycSubmissionId: id,
          // Live hierarchy: the level that ACTED (routed level kept in metadata when it differs).
          fromStatus: actedAtStatus as never,
          toStatus: status as never,
          changedByUserId: user.sub,
          notes: reason,
          metadata: {
            stage,
            requiredAction,
            approverRole: user.role,
            ...(actedAtStatus !== submission.status ? { routedStatus: submission.status } : {}),
          },
        },
      });

      await tx.auditLog.create({
        data: {
          action: 'REJECT',
          entityType: 'KYC_SUBMISSION',
          entityId: id,
          actorId: user.sub,
          oldValues: { status: submission.status },
          newValues: { status },
          metadata: { stage, reason, requiredAction },
        },
      });
    });

    await this.notify({
      userId: submission.userId,
      event: 'KYC_REJECTED',
      body: `Your KYC was rejected. Reason: ${reason}`,
      // Paid channels (if enabled) address the OUTLET OWNER; IN_APP + PUSH go to the submitter.
      clientId: submission.user.clientId,
      partnerId: submission.partnerId,
      reason,
    });

    // Also notify the responsible SALES rep that their KYC was bounced back.
    // Use the SUBMISSION's own tenant (not user.clientId): a GIFSY_ADMIN rejecting
    // without an assume-token carries the GIFSY home clientId, which would resolve no
    // outlet and silently skip the rep's push. submission.user.clientId is the outlet
    // owner's real tenant — the rep lives there too.
    await this.salesNotifications.kycBounced(
      submission.user.clientId,
      submission.partnerId,
      status === 'RE_UPLOAD_REQUIRED' ? 'RE_UPLOAD_REQUIRED' : 'REJECTED',
      reason ?? null,
    );

    return {
      message:
        status === 'REJECTED'
          ? 'KYC rejected successfully'
          : 'Re-upload requested successfully',
    };
  }

  // ─── GET /v1/kyc/:id/ledger (+ /ledger/statement) ─────────────────────────────
  /**
   * The shared, access-checked lookup behind BOTH ledger routes: resolves the submission's
   * partner, wallet and primary outlet code, enforcing the same read boundary for each.
   */
  private async resolveLedgerContext(user: JwtPayload, id: string) {
    // Intra-tenant read leak fix: a partner could read ANY submission's wallet
    // ledger in their tenant (PII). Restrict partner callers to their own
    // submission; admins + sales stay tenant-wide (mirrors list()).
    const where: Prisma.KycSubmissionWhereInput = { id, ...this.kycTenantFilter(user) };
    if (isPartnerLoginRole(user.role)) where.userId = user.sub; // a partner may only read their own KYC

    const submission = await this.prisma.kycSubmission.findFirst({
      where,
      include: {
        partner: {
          select: {
            clientId: true,
            businessName: true,
            phone: true,
            // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              // name: the statement's outletName — the SAME Outlet row (and source) as the partner
              // download's GET /v1/wallet/statement, so both documents name the outlet identically.
              select: { outletCode: true, name: true },
              take: 1,
            },
            // The passbook rows are NOT nested here any more (that carried a `take: 200`
            // newest-rows cap). They are read in full by the shared loadPointsStatement.
            // The balance fields the partner wallet's points card reads (GET /v1/wallet), so the
            // sales ledger draws the SAME card from the SAME numbers.
            wallets: {
              select: {
                id: true,
                // fix round 4 (item 2): orders "which reversal caused the debt" by seq (negativeBalanceSignals)
                movementSeq: true,
                earnedPoints: true,
                lockedPoints: true,
                redeemablePoints: true,
                redeemedPoints: true,
                expiredPoints: true,
                lifetimeEarned: true,
                lifetimeRedeemed: true,
              },
            },
          },
        },
      },
    });

    if (!submission) throw new NotFoundException('KYC submission not found');

    // A sales caller may read the ledger only for their own + downline submissions
    // (Q4) OR for an outlet currently assigned into their subtree (reassignment case —
    // same widening as getOne, so the ledger read matches what the list exposes); an
    // out-of-chain manager is Forbidden. (Partner callers are already scoped to their
    // own via the where.userId filter above → a foreign id 404s here.)
    await this.assertCanViewSubmission(
      user,
      submission.userId,
      submission.partnerId,
      submission.outletId,
      submission.submitterManagerChain ?? [],
    );

    const partner = submission.partner;
    return {
      submission,
      partner,
      wallet: partner?.wallets[0] ?? null,
      outletCode: partner?.outlets[0]?.outletCode ?? '',
      outletName: partner?.outlets[0]?.name ?? null,
      clientId: partner?.clientId ?? user.clientId,
    };
  }

  /** The FULL statement for the context's wallet (empty zero statement when there is no wallet). */
  private async ledgerStatementFor(
    ctx: Awaited<ReturnType<KycService['resolveLedgerContext']>>,
    range: { from?: string; to?: string },
  ): Promise<StatementApiResponse & { outletName: string | null }> {
    // Same outlet name/code pairing as GET /v1/wallet/statement (WalletService.statement): the
    // primary outlet row supplies BOTH, including for a no-wallet (payout-only / pre-KYC) outlet.
    const { outletCode, outletName } = ctx;
    if (!ctx.wallet) return { ...EMPTY_STATEMENT, outletCode, outletName, rows: [] };
    const stmt = await buildStatementResponse(this.prisma, this.logger, {
      wallet: ctx.wallet,
      clientId: ctx.clientId,
      outletCode,
      from: range.from,
      to: range.to,
    });
    return { ...stmt, outletName };
  }

  async ledger(user: JwtPayload, id: string) {
    const ctx = await this.resolveLedgerContext(user, id);
    const { submission, partner, wallet } = ctx;

    // ALL points rows (no 200-row cap) from the SAME shared loader the partner wallet
    // statement uses — stored balances, chain-ordered, credit FIELD NAME resolved over all
    // the wallet's CREDIT_BATCH rows — so the sales ledger and partner wallet can never drift.
    const statement = await this.ledgerStatementFor(ctx, {});

    // Unified payout history for this outlet's owner (₹ + UTR), from the SAME shared
    // builder the partner wallet uses (buildPayoutStatement) — so the sales outlet
    // ledger and the partner wallet can never drift. Scoped to the submission's
    // partner; access is already gated by assertCanViewSubmission above.
    const payouts = submission.partnerId
      ? await buildPayoutStatement(this.prisma, ctx.clientId, submission.partnerId)
      : [];

    // Which wallet cards this outlet gets — from the SAME shared helper as the partner's own
    // GET /v1/partner/me, so the sales view and the outlet's own wallet draw the same cards.
    // Scoped to the submission's partner + its tenant; access already gated above.
    const activity = submission.partnerId
      ? await resolveOutletWalletActivity(this.prisma, ctx.clientId, submission.partnerId)
      : { outletType: null, hasPointsActivity: false, hasPayoutActivity: false, loyaltyEnabled: true };
    // The tenant's "Incl. Activation" note flag (fails SOFT to off), from the OUTLET's tenant.
    const features = await resolveTenantFeatures(this.tenant, ctx.clientId);

    return {
      meta: {
        name: partner?.businessName ?? 'Unknown',
        outletCode: ctx.outletCode,
        mobile: partner?.phone ?? '',
        balance: wallet?.redeemablePoints ?? 0,
        lifetime: wallet?.lifetimeEarned ?? 0,
        redeemed: wallet?.lifetimeRedeemed ?? 0,
        // ── Shared-wallet signals (mirror GET /v1/partner/me) ──
        outletType: activity.outletType,
        hasPointsActivity: activity.hasPointsActivity,
        hasPayoutActivity: activity.hasPayoutActivity,
        loyaltyEnabled: activity.loyaltyEnabled,
        wholesalerPayoutInclActivation: features.wholesalerPayoutInclActivation === true,
        // The SAME balance fields GET /v1/wallet returns (zeros when there is no wallet yet).
        walletBalance: {
          earnedPoints: wallet?.earnedPoints ?? 0,
          lockedPoints: wallet?.lockedPoints ?? 0,
          redeemablePoints: wallet?.redeemablePoints ?? 0,
          redeemedPoints: wallet?.redeemedPoints ?? 0,
          expiredPoints: wallet?.expiredPoints ?? 0,
          lifetimeEarned: wallet?.lifetimeEarned ?? 0,
          lifetimeRedeemed: wallet?.lifetimeRedeemed ?? 0,
          // Owner decision 2 (2026-11-19): a NEGATIVE wallet says what is owed (same helper as GET /v1/wallet).
          ...(await negativeBalanceSignals(this.prisma, wallet)),
        },
      },
      // The FULL points statement in the SAME shape as GET /v1/wallet/statement (oldest first,
      // ISO instants, per-type default description) — the sales screen renders it with the
      // partner wallet's own row mapping, so the two can never drift.
      statement,
      // LEGACY on-screen contract (pre-2026-11-19 sales FE): newest first, IST date key, coarse type.
      // Kept for ONE release so an old FE served against this API (deploy skew / cached bundle) still
      // renders its statement instead of silently showing it empty.
      // TODO(2026-11-19): remove `transactions` (+ mapTxType) after the next release ships the
      // shared-wallet FE everywhere — the current FE reads `statement` only.
      transactions: [...statement.rows].reverse().map((tx) => ({
        id: tx.id,
        date: istDateKey(new Date(tx.date)),
        description: tx.narration ?? '',
        type: mapTxType(tx.transactionType),
        points: tx.points,
        balance: tx.balanceAfter,
        ref: tx.referenceId ?? undefined,
        fieldName: tx.fieldName,
      })),
      payouts,
    };
  }

  /**
   * GET /v1/kyc/:id/ledger/statement?from=YYYY-MM&to=YYYY-MM — the outlet's statement (oldest
   * first, stored balances, opening/closing) in the SAME shape as GET /v1/wallet/statement, for
   * the sales ledger's Excel/PDF download. Same access boundary as ledger().
   */
  async ledgerStatement(user: JwtPayload, id: string, range: { from?: string; to?: string }) {
    const ctx = await this.resolveLedgerContext(user, id);
    return this.ledgerStatementFor(ctx, range);
  }

  // ─── POST /v1/kyc/consent ────────────────────────────────────────────────────
  async consent(user: JwtPayload, dto: ConsentKycDto) {
    const { submissionId, otp } = dto;

    // Load the submission FIRST (caller + tenant scoped) — the OTP is bound to it and to its outlet
    // owner's phone, normalised exactly as sendConsentOtp stored it.
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id: submissionId, userId: user.sub, user: { clientId: user.clientId } },
      include: {
        // For post-consent routing + notifications (owner name, outlet name, program) + the owner phone.
        partner: { select: { ownerName: true, phone: true, outlets: { select: { name: true, programName: true }, take: 1 } } },
      },
    });
    if (!submission) throw new NotFoundException('KYC submission not found');
    // A1/R2: re-check the assignment HERE too, before the OTP is claimed — an outlet reassigned between the OTP
    // send and the verify must not be routed by the old rep. G2: on the submission's OWN outlet when recorded.
    const consentGateTarget = this.consentGateTarget(submission);
    if (consentGateTarget) await this.assertOutletAssignedToCallerTeam(user, consentGateTarget);
    const mobile = this.consentOwnerPhone(submission);
    if (!mobile || mobile !== this.phoneLast10(dto.mobile)) throw new UnauthorizedOtp('OTP not found or expired');

    // Programme T&C (2026-12-14): the page sends the id of the terms document it OFFERED (none when no link was offered).
    // It must be the tenant's CURRENT document, else 409 "terms were updated" — checked (and the row read) BEFORE the
    // OTP is claimed, so a refusal or a DB blip here never burns the OTP. No document + nothing shown → unchanged.
    const programTerms = await currentProgramTerms(this.prisma, user.clientId);
    assertDisplayedTermsCurrent(programTerms, dto.programTermsId);

    const otpRecord = await this.prisma.otpCode.findFirst({
      where: {
        phone: mobile,
        purpose: 'KYC_CONSENT',
        referenceId: submission.id,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!otpRecord) throw new UnauthorizedOtp('OTP not found or expired');
    if (otpRecord.attempts >= otpRecord.maxAttempts) {
      throw new HttpException(
        'OTP locked due to too many attempts. Request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // FIXED_OTP is a dev/staging-only bypass (gated by isFixedOtpAllowed; always
    // refused on the prod DB). Permanent path is the real MSG91 code stored above.
    // Claim-before-compare (common/otp-attempt): the attempt is claimed ATOMICALLY before the code is
    // compared, so parallel guesses can't exceed maxAttempts; a losing claim gets the same 429 as above.
    const claimed = await claimOtpAttempt(this.prisma, otpRecord);
    if (claimed === null) {
      // Refused: re-read so a code superseded/expired or pruned meanwhile gets the honest message (L1).
      const why = await whyOtpClaimRefused(this.prisma, otpRecord.id);
      if (why !== 'SPENT') throw new UnauthorizedOtp('OTP not found or expired');
      throw new HttpException(
        'OTP locked due to too many attempts. Request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const fixedOtp = isFixedOtpAllowed() ? process.env.FIXED_OTP : undefined;
    const otpMatches = otpRecord.code === otp || (!!fixedOtp && otp === fixedOtp);
    if (!otpMatches) {
      // From the atomic claim's post-increment value — exact under parallel guesses (not the stale read).
      const remaining = Math.max(0, otpRecord.maxAttempts - claimed);
      throw new UnauthorizedOtp(`Invalid OTP. ${remaining} attempt(s) remaining.`);
    }

    // Mark OTP as verified — CONDITIONALLY: a parallel correct consent that lost the race gets the
    // not-found 401 and writes nothing (one OTP → at most one ConsentRecord / routing).
    const verifiedAt = new Date();
    if (!(await markOtpUsed(this.prisma, otpRecord.id, verifiedAt))) {
      throw new UnauthorizedOtp('OTP not found or expired');
    }

    // ── Task 3.5: Write a durable ConsentRecord on successful OTP verification ─
    // Idempotency note: if consent() is called twice for the same submission we
    // write a second ConsentRecord (each has its own OTP cycle so this is valid
    // auditable proof). The schema allows multiple records per submission (no
    // unique constraint on kycSubmissionId alone).
    // Programme T&C (2026-12-14): when the tenant has an uploaded terms PDF, the evidence cites the document that was
    // current and OFFERED on the consent page (its id was sent and matched above: version label + document id +
    // sha256) — not proof the owner opened it. No document → byte-identical.
    await this.prisma.consentRecord.create({
      data: {
        userId: user.sub,
        kycSubmissionId: submissionId,
        consentType: 'KYC_TERMS',
        consentText: programTerms
          ? programTermsConsentText(programTerms)
          : `KYC Terms & Conditions v${process.env.KYC_TERMS_VERSION ?? '1.0'}`,
        version: programTerms ? programTerms.versionLabel : process.env.KYC_TERMS_VERSION ?? '1.0',
        consentedAt: verifiedAt,
        // ipAddress / deviceInfo: not available on this path — left null (DPDP §3.2)
      },
    });

    // ── OTP GATES ROUTING ──────────────────────────────────────────────────────
    // The submission was saved as DRAFT at create() and NOT routed to any approver.
    // NOW that the outlet owner has verified the consent OTP (the outlet's confirmation
    // of the KYC), route it to the approver bucket + notify the approver + WhatsApp the
    // owner. Guarded on DRAFT so a repeat consent (OTP re-verify) is idempotent — no
    // double-routing, double-notify, or duplicate "submitted" WhatsApp.
    if (submission.status === 'DRAFT') {
      // GIFSY-reject FAST-TRACK (Bajaj `gifsyRejectFastTrack`; OFF for every other tenant → this returns null
      // and the normal routing below runs byte-identically). A resubmission after Gifsy rejected the previous
      // KYC AFTER the managers approved it goes STRAIGHT to PENDING_GIFSY — no manager to approve, so no
      // sales-approver notification. The skip is made VISIBLE: a DRAFT→PENDING_GIFSY history row carrying the
      // marker (surfaced as `fastTrack` on the detail/queue + the exports' "Routing" column) + an AuditLog row.
      // The normal route is resolved FIRST (read-only): B2 fast-tracks only what would have gone to a manager.
      const initialRouting = await this.resolveInitialRouting(user);
      // K1: snapshot the submitter's reporting chain NOW (routing time) — if the submitter is removed later, the
      // KYC stays with these managers. Written only for a sales submitter (empty → field untouched).
      const managerChain = await this.submitterManagerChainFor(user);
      const chainData = managerChain.length > 0 ? { submitterManagerChain: managerChain } : {};
      const fastTrack = await this.resolveGifsyRejectFastTrack(user, submission, initialRouting.status);
      if (fastTrack) {
        // stage GIFSY (the KYC now sits with Gifsy); deliberately NO approverRole — nobody approved it.
        const ftMeta = {
          fastTrack: KYC_FAST_TRACK_MARKER,
          previousSubmissionId: fastTrack.previousSubmissionId,
          previousRejectedAt: fastTrack.previousRejectedAt.toISOString(),
          stage: 'GIFSY',
        };
        // ATOMIC: the DRAFT-guarded flip + its history + audit commit together (a racing consent sees count 0).
        const routedFast = await this.prisma.$transaction(async (tx) => {
          const r = await tx.kycSubmission.updateMany({
            where: { id: submissionId, status: 'DRAFT' },
            data: { status: 'PENDING_GIFSY', escalatedFrom: null, submittedAt: verifiedAt, ...chainData },
          });
          if (r?.count !== 1) return false;
          await tx.kycStatusHistory.create({
            data: {
              kycSubmissionId: submissionId,
              fromStatus: 'DRAFT',
              toStatus: 'PENDING_GIFSY',
              changedByUserId: user.sub,
              notes: KYC_FAST_TRACK_NOTE,
              metadata: ftMeta,
            },
          });
          await tx.auditLog.create({
            data: {
              action: 'UPDATE',
              entityType: 'KYC_SUBMISSION',
              entityId: submissionId,
              actorId: user.sub,
              oldValues: { status: 'DRAFT' },
              newValues: { status: 'PENDING_GIFSY' },
              metadata: { ...ftMeta, reason: KYC_FAST_TRACK_NOTE },
            },
          });
          return true;
        });
        if (!routedFast) return { verified: true, submissionId };
        this.logger.log(
          `[kyc-fast-track] ${submissionId} → PENDING_GIFSY (previous ${fastTrack.previousSubmissionId} rejected by GIFSY)`,
        );

        // Owner KYC_SUBMITTED — exactly as the normal path below (paid channels only, fire-and-forget). B6: ONLY
        // this one — no extra immediate KYC_UNDER_REVIEW (two paid owner messages seconds apart).
        await this.notifyOwnerKycSubmitted(user, submission, mobile, verifiedAt);
        return { verified: true, submissionId };
      }

      const { status: routedStatus, escalatedFrom } = initialRouting;
      // ATOMIC DRAFT→routed: only the consent that actually moves the row out of DRAFT writes the
      // history row + notifies (a racing consent sees count 0 and stops here).
      const routed = await this.prisma.kycSubmission.updateMany({
        where: { id: submissionId, status: 'DRAFT' },
        // submittedAt = the consent moment: the KYC only truly reaches the approver now,
        // so approver SLA/aging starts here.
        data: { status: routedStatus as never, escalatedFrom, submittedAt: verifiedAt, ...chainData },
      });
      if (routed.count !== 1) return { verified: true, submissionId };
      await this.prisma.kycStatusHistory.create({
        data: {
          kycSubmissionId: submissionId,
          fromStatus: 'DRAFT' as never,
          toStatus: routedStatus as never,
          changedByUserId: user.sub,
          notes: escalatedFrom
            ? `Outlet consent verified (OTP) — routed for review (escalated: ${escalatedFrom} resigned)`
            : 'Outlet consent verified (OTP) — routed to the approver for review',
        },
      });

      // Notify the routed approver (sales) — fire-and-forget, tenant-scoped, never blocks.
      await this.salesNotifications.kycSubmittedForApproval(
        user.clientId,
        submission.userId,
        submission.partner?.outlets?.[0]?.name ?? '',
      );

      // Notify the OUTLET OWNER that their KYC was submitted — fired HERE, AFTER the OTP
      // verifies (the outlet's own confirmation). Recipient = the verified consent `mobile`.
      // Routed through the config-driven paid channels (SMS/WhatsApp per tenant); for a
      // WHATSAPP_KYC tenant the default reproduces today's `deoleo_kyc_submission` WhatsApp.
      // includeFreeChannels:false — submission historically wrote NO bell/push row, only the
      // owner WhatsApp, so keep it paid-channel-only (behaviour-neutral). Fire-and-forget.
      await this.notifyOwnerKycSubmitted(user, submission, mobile, verifiedAt);
    }

    return { verified: true, submissionId };
  }

  /** The owner's KYC_SUBMITTED fan-out at consent (shared by the normal + fast-track routes; unchanged payload). */
  private async notifyOwnerKycSubmitted(
    user: JwtPayload,
    submission: {
      userId: string;
      partner?: { ownerName?: string | null; outlets?: { programName?: string | null }[] } | null;
    },
    mobile: string,
    verifiedAt: Date,
  ): Promise<void> {
    await this.notifications
      .notifyUserWithChannels({
        clientId: user.clientId,
        userId: submission.userId,
        eventKey: 'KYC_SUBMITTED',
        recipientPhone: mobile,
        includeFreeChannels: false,
        vars: {
          ownerName: submission.partner?.ownerName ?? 'Partner',
          submissionDate: this.formatKycDate(verifiedAt),
          programName: submission.partner?.outlets?.[0]?.programName ?? '',
        },
        body: 'Your KYC has been submitted.',
        event: 'KYC_SUBMITTED',
      })
      .catch((e) => this.logger.warn(`[kyc-notify] KYC_SUBMITTED fan-out failed: ${e}`));
  }

  /**
   * The outlet-owner phone a consent OTP must go to, normalised to 10 digits: a re-KYC's PROPOSED phone
   * (what the rep entered; applied only at approval), else the submission partner's phone. null when
   * the submission carries no usable owner phone.
   */
  private consentOwnerPhone(sub: {
    proposedPartner?: Prisma.JsonValue | null;
    partner?: { phone?: string | null } | null;
  }): string | null {
    const proposed = sub.proposedPartner && typeof sub.proposedPartner === 'object' && !Array.isArray(sub.proposedPartner)
      ? (sub.proposedPartner as Record<string, unknown>).phone
      : undefined;
    const raw = typeof proposed === 'string' && proposed.trim() ? proposed : sub.partner?.phone ?? '';
    const digits = this.phoneLast10(raw);
    return digits.length === 10 ? digits : null;
  }

  // ─── POST /v1/kyc/not-interested ─────────────────────────────────────────────
  async notInterested(user: JwtPayload, dto: NotInterestedKycDto) {
    const { outletId } = dto;

    // dto.outletId is the Outlet `id` (CUID) — the SAME identifier the FE sends to
    // create() (sales/kyc/new sets outletId = outlet.id, NOT outletCode). Look it up by
    // id, tenant-scoped. (The old clientId_outletCode lookup 404'd on EVERY call because
    // the FE never sends the outlet CODE — so "Not Interested" never persisted and the
    // KYC list's Not-Interested filter stayed empty.)
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId: user.clientId },
    });

    if (!outlet) throw new NotFoundException(`Outlet "${outletId}" not found`);
    if (!outlet.isActive && outlet.kycIntent === 'NOT_INTERESTED' && outlet.kycIntentBy === user.sub) {
      // Already marked BY THIS CALLER — idempotent. Answered BEFORE the A1 gate (R3): the same person's repeat
      // click after the outlet was reassigned gets the same harmless reply. Limited to the original marker so
      // the early reply can't be used by anyone else to probe an outlet's status (audit L1).
      return { outletId, alreadyMarked: true };
    }
    // A1: a sales caller may mark only an outlet actively assigned to them or their downline.
    await this.assertOutletAssignedToCallerTeam(user, { outletId: outlet.id });
    // Already marked by someone else on the team — still idempotent (no re-write), now that the caller passed the gate.
    if (!outlet.isActive && outlet.kycIntent === 'NOT_INTERESTED') {
      return { outletId, alreadyMarked: true };
    }

    // G1 (PLATFORM-WIDE, owner-approved 2026-11-17): "Not interested" deactivates the outlet, so it must never
    // switch off an outlet the admin PARKED, one whose KYC is APPROVED, or one with a KYC under review. Checked
    // AFTER the A1 gate (an unassigned caller learns nothing about the outlet's status) and for every role.
    if (outlet.kycIntent === 'PARKED') {
      throw new ConflictException(NOT_INTERESTED_REFUSAL.PARKED);
    }
    // Submissions about this outlet: its partner's (every KycSubmission is filed ABOUT a partner) + any filed for
    // this outlet row (G2 `outletId`; covers an outlet whose partner link changed). Tenant-safe: both keys come
    // from the tenant-scoped outlet read above.
    // F3 (2026-11-18): an APPROVED KYC blocks only when it belongs to the outlet's CURRENT owner (partnerId) —
    // a PREVIOUS owner's approval (matched only via `outletId`) must not block forever. A KYC IN FLIGHT blocks
    // via either key (the current owner's, or one filed for this outlet row).
    const blocking = await this.prisma.kycSubmission.findMany({
      where: {
        OR: [
          ...(outlet.partnerId
            ? [{ partnerId: outlet.partnerId, status: { in: [...NOT_INTERESTED_BLOCKING_KYC_STATUSES] } }]
            : []),
          { outletId: outlet.id, status: { in: [...NOT_INTERESTED_IN_FLIGHT_KYC_STATUSES] } },
        ],
      },
      select: { status: true },
    });
    if (Array.isArray(blocking) && blocking.length > 0) {
      throw new ConflictException(
        blocking.some((s) => s.status === 'APPROVED')
          ? NOT_INTERESTED_REFUSAL.APPROVED
          : NOT_INTERESTED_REFUSAL.IN_REVIEW,
      );
    }

    await this.prisma.outlet.update({
      where: { id: outlet.id },
      data: {
        kycIntent: 'NOT_INTERESTED',
        kycIntentBy: user.sub,
        kycIntentAt: new Date(),
        isActive: false,
      },
    });

    return { outletId, markedAt: new Date().toISOString() };
  }

  /**
   * Resolve the TWO per-tenant KYC review-SLA targets (business hours) — the two-stage model
   * (owner 2026-08-11) that replaced the single `slaTargetHours`:
   *   • field  — submitted → reached Gifsy   (default KYC_FIELD_SLA_DEFAULT = 24)
   *   • gifsy  — latest PENDING_GIFSY → decision (default KYC_GIFSY_SLA_DEFAULT = 96)
   *
   * Each reads its own per-tenant programSetting row (`fieldSlaTargetHours`/`gifsySlaTargetHours`,
   * the keys the admin settings page persists). Fully defensive — never throws and never lets a
   * bad stored value poison the metric: a non-integer or out-of-range (1–168) value falls back to
   * the stage default. A single settings read covers both keys.
   */
  private async resolveTwoStageSlaTargets(
    user: JwtPayload,
  ): Promise<{ fieldHrs: number; gifsyHrs: number }> {
    const inRange = (n: number) =>
      Number.isInteger(n) && n >= KYC_SLA_MIN_HOURS && n <= KYC_SLA_MAX_HOURS;
    const coerce = (raw: unknown): number =>
      typeof raw === 'string' ? parseInt(raw, 10) : typeof raw === 'number' ? raw : NaN;

    let fieldHrs = KYC_FIELD_SLA_DEFAULT;
    let gifsyHrs = KYC_GIFSY_SLA_DEFAULT;
    try {
      const rows = await this.prisma.programSetting.findMany({
        where: { clientId: user.clientId, settingKey: { in: [KYC_FIELD_SLA_KEY, KYC_GIFSY_SLA_KEY] } },
        select: { settingKey: true, settingValue: true },
      });
      for (const r of rows) {
        const v = coerce(r.settingValue);
        if (!inRange(v)) continue;
        if (r.settingKey === KYC_FIELD_SLA_KEY) fieldHrs = v;
        else if (r.settingKey === KYC_GIFSY_SLA_KEY) gifsyHrs = v;
      }
    } catch {
      // Never let a settings read failure break the metric — keep the stage defaults.
    }
    return { fieldHrs, gifsyHrs };
  }

  // ─── GET /v1/kyc/sla-metrics ─────────────────────────────────────────────────
  async slaMetrics(user: JwtPayload) {
    // GIFSY-only is enforced by @Roles on the controller; re-checked logically here.
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Gifsy Admin only');

    // Two per-tenant SLA targets (business hours): field stage + Gifsy stage.
    const { fieldHrs: fieldTarget, gifsyHrs: gifsyTarget } =
      await this.resolveTwoStageSlaTargets(user);
    const now = new Date();
    // Business-hours SLA clock: count only Mon–Fri minus the national holiday calendar,
    // so the breach count + aging buckets never inflate over a weekend/holiday.
    const holidays = await loadHolidaySet(this.prisma);

    const approved = await this.prisma.kycSubmission.findMany({
      // A1 cross-tenant filter: GIFSY → {} (aggregate over all tenants), else
      // clientId-scoped — consistent with list()/getOne(). Filtering by the raw
      // user.clientId made a GIFSY operator see only their empty `gifsy` tenant.
      where: { status: 'APPROVED', ...this.kycTenantFilter(user) },
      include: {
        statusHistory: {
          where: { toStatus: 'APPROVED' },
          orderBy: { createdAt: 'asc' },
          take: 1,
        },
      },
    });

    const approvalTimes = approved
      .filter((s) => s.statusHistory.length > 0)
      .map((s) => {
        const approvedAt = s.statusHistory[0].createdAt;
        // Anchor at consent (submittedAt) — leaving DRAFT — not draft-creation, so the turnaround
        // excludes draft dwell time and matches every other SLA clock. Fall back to createdAt for
        // legacy rows with no submittedAt.
        const startTs = (s.submittedAt ?? s.createdAt).getTime();
        return businessHoursBetween(startTs, approvedAt.getTime(), holidays);
      });

    const avgApprovalTimeHours =
      approvalTimes.length > 0
        ? approvalTimes.reduce((a, b) => a + b, 0) / approvalTimes.length
        : 0;

    // End-to-end approval turnaround: breach is measured against the GIFSY target (the stage
    // that owns the final decision), per the two-stage model.
    const slaBreachCount = approvalTimes.filter((t) => t > gifsyTarget).length;
    const slaComplianceRate =
      approvalTimes.length > 0
        ? ((approvalTimes.length - slaBreachCount) / approvalTimes.length) * 100
        : 100;

    // Pending rows across BOTH live stages (DRAFT dropped — a draft has no active SLA):
    //   • field stage  (KYC_FIELD_STATUSES: SUBMITTED … PENDING_RSM_APPROVAL) — ages from
    //     submittedAt (consent) ?? createdAt vs the FIELD target.
    //   • gifsy stage  (KYC_GIFSY_STATUS = PENDING_GIFSY) — ages from the LATEST PENDING_GIFSY
    //     entry (statusHistory) vs the GIFSY target.
    // Querying the union of both status sets both drops DRAFT and covers the gifsy stage (the
    // old query only saw SUBMITTED/UNDER_REVIEW, so the Gifsy queue never aged here).
    const pending = await this.prisma.kycSubmission.findMany({
      where: {
        status: { in: [...KYC_FIELD_STATUSES, KYC_GIFSY_STATUS] as KycStatus[] },
        ...this.kycTenantFilter(user),
      },
      select: {
        status: true,
        submittedAt: true,
        createdAt: true,
        // toStatus selected alongside createdAt because latestGifsyEntryMs re-checks it.
        statusHistory: { where: { toStatus: 'PENDING_GIFSY' }, select: { toStatus: true, createdAt: true } },
      },
    });

    const emptyAging = () => ({ '0-24h': 0, '24-48h': 0, '48-72h': 0, '72h+': 0 });
    const bucket = (aging: ReturnType<typeof emptyAging>, hours: number) => {
      if (hours <= 24) aging['0-24h']++;
      else if (hours <= 48) aging['24-48h']++;
      else if (hours <= 72) aging['48-72h']++;
      else aging['72h+']++;
    };

    // Combined (legacy shape) + per-stage aging/breach.
    const pendingAging = emptyAging();
    const fieldAging = emptyAging();
    const gifsyAging = emptyAging();
    let fieldPending = 0;
    let gifsyPending = 0;
    let fieldBreachCount = 0;
    let gifsyBreachCount = 0;

    for (const p of pending) {
      const stage = kycStageOf(p.status); // 'field' | 'gifsy' for this status set
      if (stage === 'gifsy') {
        // Gifsy clock starts at the LATEST PENDING_GIFSY entry; when that history entry is missing
        // (legacy/imported/direct-set row) fall back to submittedAt → createdAt rather than dropping
        // the row, so a stuck Gifsy row still ages + surfaces here exactly as it does on the
        // dashboard and in the digest report (all three now share the same fallback).
        const startMs = latestGifsyEntryMs(p.statusHistory) ?? (p.submittedAt ?? p.createdAt).getTime();
        const hours = businessHoursBetween(startMs, now.getTime(), holidays);
        bucket(gifsyAging, hours);
        bucket(pendingAging, hours);
        gifsyPending++;
        if (hours > gifsyTarget) gifsyBreachCount++;
      } else {
        const startMs = (p.submittedAt ?? p.createdAt).getTime();
        const hours = businessHoursBetween(startMs, now.getTime(), holidays);
        bucket(fieldAging, hours);
        bucket(pendingAging, hours);
        fieldPending++;
        if (hours > fieldTarget) fieldBreachCount++;
      }
    }

    // Defense-in-depth (GLm-3): scope to the caller's tenant via the related
    // submission, like every other query in this method. Today slaMetrics is
    // GIFSY-only (kycTenantFilter → {} = all tenants, by design), so this is a
    // no-op for the live caller; it prevents a cross-tenant rejection-reason leak
    // if this metric is ever opened to a CLIENT_ADMIN.
    const rejectionHistory = await this.prisma.kycStatusHistory.findMany({
      where: {
        toStatus: 'REJECTED',
        notes: { not: null },
        kycSubmission: { ...this.kycTenantFilter(user) },
      },
      select: { notes: true },
    });

    const rejectionByReason: Record<string, number> = {};
    for (const r of rejectionHistory) {
      const reason = r.notes ?? 'Unknown';
      rejectionByReason[reason] = (rejectionByReason[reason] ?? 0) + 1;
    }

    const reUploadCount = await this.prisma.kycSubmission.count({
      where: { status: 'RE_UPLOAD_REQUIRED', ...this.kycTenantFilter(user) },
    });
    const totalCount = await this.prisma.kycSubmission.count({
      where: { ...this.kycTenantFilter(user) },
    });
    const reUploadRate = totalCount > 0 ? (reUploadCount / totalCount) * 100 : 0;

    return {
      // Legacy top-level field: the approval-turnaround breach is measured against the GIFSY
      // target (the decision-owning stage), so surface that as `slaTargetHours` for any older
      // consumer. The two resolved stage targets are also exposed explicitly below.
      slaTargetHours: gifsyTarget,
      fieldSlaTargetHours: fieldTarget,
      gifsySlaTargetHours: gifsyTarget,
      avgApprovalTimeHours: Math.round(avgApprovalTimeHours * 10) / 10,
      slaComplianceRate: Math.round(slaComplianceRate * 10) / 10,
      slaBreachCount,
      // Combined pending aging (legacy shape) — every pending row across both stages.
      pendingAging,
      // Two-stage detail: each stage's target, live-pending count, breach count, and aging.
      field: {
        target: fieldTarget,
        pending: fieldPending,
        breachCount: fieldBreachCount,
        aging: fieldAging,
      },
      gifsy: {
        target: gifsyTarget,
        pending: gifsyPending,
        breachCount: gifsyBreachCount,
        aging: gifsyAging,
      },
      rejectionByReason,
      reUploadRate: Math.round(reUploadRate * 10) / 10,
    };
  }

  // ─── POST /v1/kyc/:id/re-kyc ─────────────────────────────────────────────────
  /**
   * Task 3.6 — Manual re-KYC trigger (Gifsy-only).
   *
   * Transitions an APPROVED submission to RE_KYC_REQUIRED and optionally sets
   * the reKycFlags on the primary outlet for the specified fieldKeys.
   *
   * B1: notification enqueued AFTER the tx.
   * S1: if fieldKeys are supplied but no primary outlet exists, throws a ConflictException
   *     inside the tx → full rollback, no half-commit. (item #1: a clean 409, not a raw
   *     Error → 500, and the message does not leak the internal submission id.)
   *
   * Permission: @Roles('GIFSY_ADMIN') + @RequirePermission('kyc:gifsy_approve').
   * Closest existing perm is kyc:gifsy_approve (the Gifsy-side approve action);
   * re-KYC is likewise a Gifsy-only workflow gate so it reuses the same perm.
   */
  async reKyc(user: JwtPayload, id: string, dto: ReKycDto) {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    const { reason, fieldKeys } = dto;
    const now = new Date();

    const notifyIntent = await this.prisma.$transaction(async (tx) => {
      // Load and tenant-scope the submission.
      const submission = await tx.kycSubmission.findFirst({
        where: { id, ...this.kycTenantFilter(user) },
        include: {
          user: { select: { id: true, name: true, phone: true } },
          partner: {
            include: {
              // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
              outlets: {
                where: { deletedAt: null },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                take: 1,
                select: { id: true, reKycFlags: true },
              },
            },
          },
        },
      });

      if (!submission) throw new NotFoundException('KYC submission not found');

      // Only an APPROVED KYC can be sent back for re-KYC.
      if (submission.status !== 'APPROVED') {
        throw new ConflictException(
          `Re-KYC can only be triggered on an APPROVED submission (current status: "${submission.status}")`,
        );
      }

      // S1: if fieldKeys given, we must have a primary outlet to write reKycFlags.
      const primaryOutlet = submission.partner?.outlets[0] ?? null;
      if (fieldKeys?.length && !primaryOutlet) {
        // Clean 409 instead of a raw Error → 500. Do not leak the internal submission
        // id or the field list in the client message; the tx rolls back (no status flip).
        throw new ConflictException(
          'Cannot set re-KYC field flags: this submission has no active outlet to attach them to. Activate the outlet first.',
        );
      }

      // Round 3 #6: the flag (it widens GST_DOCUMENT's flags) is read ONCE, only when GST_DOCUMENT is requested,
      // BEFORE any write — a read failure is a clear 503 with nothing written.
      const govRegOnReKyc =
        fieldKeys?.includes('GST_DOCUMENT') && submission.partner?.clientId
          ? await this.govRegFlagFor(submission.partner.clientId)
          : false;

      // Flip status → RE_KYC_REQUIRED.
      await tx.kycSubmission.update({
        where: { id },
        data: { status: 'RE_KYC_REQUIRED' as never },
      });

      // Optionally set reKycFlags on the primary outlet.
      if (fieldKeys?.length && primaryOutlet) {
        const flagsUpdate: Record<string, boolean> = {};
        for (const fk of fieldKeys) {
          // §6.2: the record tenant's Government Registration Document flag widens GST_DOCUMENT (one read, only then).
          for (const flag of reKycFlagsForField(fk, govRegOnReKyc)) {
            flagsUpdate[flag] = true;
          }
        }
        const existing = (primaryOutlet.reKycFlags ?? {}) as Record<string, boolean>;
        const merged = { ...existing, ...flagsUpdate };
        await tx.outlet.update({
          where: { id: primaryOutlet.id },
          data: { reKycFlags: merged },
        });
      }

      // KycStatusHistory
      await tx.kycStatusHistory.create({
        data: {
          kycSubmissionId: id,
          fromStatus: 'APPROVED' as never,
          toStatus: 'RE_KYC_REQUIRED' as never,
          changedByUserId: user.sub,
          notes: reason,
          metadata: { stage: 'GIFSY', fieldKeys: fieldKeys ?? null },
        },
      });

      // AuditLog
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'KYC_SUBMISSION',
          entityId: id,
          actorId: user.sub,
          oldValues: { status: 'APPROVED' },
          newValues: { status: 'RE_KYC_REQUIRED' },
          metadata: { reason, fieldKeys: fieldKeys ?? null, triggeredAt: now.toISOString() },
        },
      });

      // Return notification intent — enqueued post-tx (B1).
      return {
        userId: submission.userId,
        event: 'KYC_RE_KYC_REQUIRED',
        body: `Your KYC requires re-verification. Reason: ${reason}`,
        variables: {
          name: submission.user.name ?? submission.user.phone,
          reason,
          fieldKeys: fieldKeys?.join(', ') ?? '',
        },
        phone: submission.user.phone ?? undefined,
      };
    });

    // B1: enqueue AFTER the tx commits.
    await this.notify(this.intentToNotifyOpts(notifyIntent));

    return {
      message: 'Re-KYC triggered successfully',
      submissionId: id,
      newStatus: 'RE_KYC_REQUIRED',
    };
  }

  // ─── POST /v1/kyc/:id/gst-details ────────────────────────────────────────────
  /**
   * Task 3.4e — Capture entityType + gstRegistrationType on the ChannelPartner.
   *
   * Gifsy-only endpoint. Sets the two enum fields on the submission's partner
   * (tenant-scoped). Optionally stores gstLegalName/gstStatus in the
   * KycVerificationItem.evidence JSON for the GST_VALIDATION field.
   *
   * P6 seam: lib/invoice will read partner.entityType + partner.gstRegistrationType
   * here to determine TDS applicability and invoice category. Do NOT build invoice
   * computation in this task — leave this comment as the integration point.
   */
  /**
   * POST /v1/kyc/parents/:parentId/gst-registration-type (owner decision 2026-11-28, parent type). Gifsy sets the
   * PARENT's Regular / Composition — the group type source when the group GSTIN is the parent's and no member holds
   * it with a type (resolveGroupGstin falls back to it). Refused loudly when: the tenant flag is OFF; the parent is
   * missing / out of scope; the parent has no valid GSTIN; or a member already set a DIFFERENT group type (the parent
   * follows the first outlet approved holding its GSTIN — D2). Writes ChannelPartner.gstRegistrationType + an audit
   * row in one transaction.
   */
  async setParentGstRegistrationType(
    user: JwtPayload,
    parentId: string,
    dto: ParentGstRegistrationTypeDto,
  ): Promise<{
    parentId: string;
    gstRegistrationType: 'REGULAR' | 'COMPOSITE';
    previous: GstRegistrationType | null;
    /** Full text incl. every child list (API callers). */
    message: string;
    /** The short status line (no lists) the admin UI shows — the lists are rendered from the arrays. */
    headline: string;
    appliesFrom?: string;
    /** The group children whose GST Registration Type followed the parent in this save (empty = none). */
    updatedChildren: ParentTypeChildChange[];
    /** NOT changed, each LISTED (no silent pass-through) — see GROUP_CHILD_HEADINGS for the wording of each group. */
    unregisteredChildren: GroupChildRef[];
    invalidGstinChildren: Array<GroupChildRef & { gstinMasked: string }>;
    panMismatchChildren: GroupChildRef[];
    noTypeChildren: GroupChildRef[];
  }> {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');
    const picked = dto.gstRegistrationType;
    if (picked !== 'REGULAR' && picked !== 'COMPOSITE') {
      throw new BadRequestException('gstRegistrationType must be REGULAR or COMPOSITE');
    }
    const parent = await this.prisma.channelPartner.findFirst({
      where: { id: parentId, isParent: true, deletedAt: null, ...(platformWide(user) ? {} : { clientId: user.clientId }) },
      select: {
        id: true, clientId: true, gstNumber: true, gstRegistrationType: true, partnerCode: true,
        onboardedAt: true, isActive: true,
      },
    });
    if (!parent) throw new NotFoundException('Parent not found');
    const code = parent.partnerCode ?? parent.id;
    if (!(await this.govRegFlagFor(parent.clientId))) throw new BadRequestException(GOV_REG_NOT_ENABLED_MESSAGE);
    if (!validGstinOrNull(parent.gstNumber)) {
      throw new BadRequestException(
        `Parent ${code} has no valid GSTIN — a GST Registration Type can only be set on a parent with a GSTIN.`,
      );
    }
    // Round 3 #5: the group GSTIN only ever comes from an APPROVED, ACTIVE parent — on any other parent the type
    // would silently never take effect, so refuse and say why.
    if (parent.onboardedAt == null || parent.isActive !== true) {
      throw new BadRequestException(
        `Parent ${code} isn't approved and active yet — its GST Registration Type would not be used for invoicing until it is. Approve / activate the parent first.`,
      );
    }
    // A1 (dual audit): `previous` is RE-READ inside the transaction, after the group lock — never the pre-lock value.
    let previous = null as GstRegistrationType | null;
    const period = istDateKey(new Date()).slice(0, 7);
    let issuedThisMonth = 0;
    let cls: GroupChildClassification = { toChange: [], invalidGstin: [], panMismatch: [], unregistered: [], noType: [] };
    await this.prisma.$transaction(async (tx) => {
      // Round 3 #5: serialize with group approvals (the same group-classification lock) and RE-RESOLVE under it.
      // A5: gstDetails takes this SAME single lock first, so the two paths serialize without a deadlock.
      await acquireGroupClassificationLock(tx, parent.clientId, parent.id);
      const g = await resolveGroupGstin(tx, parent.clientId, parent.id);
      // KEPT (owner D2 + "own GSTIN wins"): a member outlet that holds the group's GSTIN with a type sets the group
      // type — the parent follows it, and that member's own type is never rewritten from here.
      if (g?.registrationType && g.registrationTypeSourcePartnerId && g.registrationTypeSourcePartnerId !== parent.id) {
        throw new BadRequestException(
          `The group's GST Registration Type is already ${GOV_REG_TYPE_LABELS[g.registrationType]} (set by the first outlet approved with the group GSTIN) — the parent follows it.`,
        );
      }
      const fresh = await tx.channelPartner.findFirst({
        where: { id: parent.id, clientId: parent.clientId, isParent: true, deletedAt: null },
        select: { gstRegistrationType: true },
      });
      if (!fresh) throw new NotFoundException('Parent not found');
      previous = fresh.gstRegistrationType ?? null;
      // Same type again → the parent row is not touched (no write, no audit row).
      if (previous !== picked) {
        await tx.channelPartner.update({ where: { id: parent.id }, data: { gstRegistrationType: picked } });
        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'CHANNEL_PARTNER',
            entityId: parent.id,
            actorId: user.sub,
            oldValues: { gstRegistrationType: previous },
            newValues: { gstRegistrationType: picked },
            metadata: { reason: 'Parent GST Registration Type (Government Registration Document, owner decision 2026-11-28)' },
          },
        });
      }
      // Owner decision 2026-11-29 ("Update children too"): every child of this group WITHOUT a GSTIN of its own that
      // carries the OTHER Regular/Composition type (it was classified with the group's earlier type and invoices on
      // the group GSTIN) follows the parent — in this same transaction, one audit row each, and LISTED in the response.
      // The SHARED selection (common/group-children.ts, also behind the Owner Groups attention read): own GSTIN (the
      // resolver's non-blank test) wins; malformed GSTIN / PAN ≠ group PAN / Unregistered / no type are NOT changed but
      // LISTED (owner rule: no silent pass-through).
      cls = await this.syncGroupChildrenGstType(
        tx, user, parent.clientId, parent.id, picked, g?.pan ?? validGstinOrNull(parent.gstNumber)!.slice(2, 12),
      );
      // Already-issued invoices this month for the group's children keep their snapshot type — say so (no silent
      // pass-through); the change still applies.
      const children = await tx.outlet.findMany({
        where: { clientId: parent.clientId, parentId: parent.id, deletedAt: null },
        select: { outletCode: true },
      });
      const codes = (children ?? []).map((o) => o.outletCode).filter((c): c is string => !!c);
      issuedThisMonth = codes.length
        ? await tx.autoInvoice.count({
            where: { clientId: parent.clientId, period, outletCode: { in: codes }, voidedAt: null },
          })
        : 0;
    });
    const label = GOV_REG_TYPE_LABELS[picked];
    const head =
      previous === picked
        ? `Parent ${code} GST Registration Type is already ${label} — nothing changed on the parent.`
        : `Parent ${code} GST Registration Type set to ${label}.`;
    const updatedChildren: ParentTypeChildChange[] = cls.toChange;
    const lists = parentTypeListsText(cls, label);
    const plural = (n: number) => `${n} child outlet${n === 1 ? '' : 's'}`;
    const attention = attentionCount(cls);
    // A10: the short status line for the UI (no lists — they are rendered from the arrays below).
    const short =
      head +
      (updatedChildren.length ? ` ${plural(updatedChildren.length)} updated — see below.` : '') +
      (attention ? ` ${plural(attention)} need attention — see below.` : '');
    // D1b month freeze (invoice-gst-identity.ts): an outlet already invoiced on the group GSTIN this month keeps that
    // invoice's type for the rest of the month — say so instead of implying the next invoice changes.
    const invoiceNote =
      issuedThisMonth > 0
        ? ` Applies from the next invoices — this month's ${issuedThisMonth} issued invoice(s) for the group keep their type, ` +
          `and outlets already invoiced on the group GSTIN this month stay on that type until the month ends.`
        : '';
    return {
      parentId: parent.id,
      gstRegistrationType: picked,
      previous,
      ...(issuedThisMonth > 0 ? { appliesFrom: "next invoices; this month's issued invoices keep their type" } : {}),
      // `message` (API callers): the full text incl. every list; `headline` (UI status line): no lists.
      message: `${head}${lists}${invoiceNote}`,
      headline: `${short}${invoiceNote}`,
      updatedChildren,
      unregisteredChildren: cls.unregistered,
      invalidGstinChildren: cls.invalidGstin,
      panMismatchChildren: cls.panMismatch,
      noTypeChildren: cls.noType,
    };
  }

  /**
   * "Update children too" (owner decision 2026-11-29) — inside the caller's transaction (after the group
   * classification lock). The children come from the SHARED selection (common/group-children.ts — the same helper the
   * Owner Groups attention read uses): live members only (resolveGroupGstin's filter, A4); own GSTIN = ANY non-blank
   * value (the invoice resolver's test, A2). Only `toChange` (no own GSTIN, PAN = the group GSTIN's PAN, the OTHER
   * Regular/Composition type) is written — one update + one audit row each. Malformed GSTIN, PAN mismatch, Unregistered
   * and no-type children are NOT changed and are returned for the response lists (no silent pass-through).
   */
  private async syncGroupChildrenGstType(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    clientId: string,
    parentId: string,
    picked: 'REGULAR' | 'COMPOSITE',
    groupPan: string | null,
  ): Promise<GroupChildClassification> {
    const rows = (await loadGroupChildren(tx, clientId, [parentId])).get(parentId) ?? [];
    const cls = classifyGroupChildren(rows, { picked, groupPan, parentId });
    for (const c of cls.toChange) {
      await tx.channelPartner.update({ where: { id: c.partnerId }, data: { gstRegistrationType: picked } });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'CHANNEL_PARTNER',
          entityId: c.partnerId,
          actorId: user.sub,
          oldValues: { gstRegistrationType: c.previous },
          newValues: { gstRegistrationType: picked },
          metadata: {
            reason: "Follows the parent's GST Registration Type (no GSTIN of its own; invoiced on the group GSTIN)",
            parentId,
            outletCode: c.outletCode ?? null,
          },
        },
      });
    }
    return cls;
  }

  async gstDetails(user: JwtPayload, id: string, dto: GstDetailsDto) {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');
    // Government Registration Document (dual audit A5): a flag-ON tenant's GROUPED outlet goes to the locked
    // transactional version; everything else (every flag-OFF tenant, incl. Deoleo) runs the 417fa905 code below,
    // VERBATIM. The routing costs ONE extra read (gstDetailsNeedsGroupLock).
    if (await this.gstDetailsNeedsGroupLock(user, id)) return this.gstDetailsGovRegLocked(user, id, dto);

    const { entityType, gstRegistrationType, gstLegalName, gstStatus } = dto;

    // Load submission — tenant-scoped. Also resolve the outlet's owner-GROUP (parentId) so the
    // group-classification lock below can enforce one-per-org.
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: {
        partner: {
          select: {
            id: true,
            clientId: true,
            // §6.5: the live GSTIN (the Government Registration Document guard's fallback when nothing is staged).
            gstNumber: true,
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
              select: { parentId: true },
            },
          },
        },
      },
    });

    if (!submission) throw new NotFoundException('KYC submission not found');
    if (!submission.partner) throw new NotFoundException('No ChannelPartner linked to this submission');
    await this.assertSsGstClearKeepsUnregistered(submission, dto);

    // C4: GROUP-CLASSIFICATION LOCK — a grouped outlet under an approved group classification may
    // only carry the group's (entityType, gstRegistrationType). This backstops the FE lock+prefill
    // so a direct API call / stale-prefill race can't set a divergent pair (one registration/entity
    // type per organization). No group or no approved classification yet → nothing to lock.
    const gstLockParentId = submission.partner.outlets?.[0]?.parentId ?? null;
    // Government Registration Document (flag ON): the SAME review state the approval gates use (departure-aware lock
    // parent, self-excluding group GSTIN, the exact allowed GST Registration Types). Flag OFF → the lock as today.
    const state = await this.govRegReviewState(this.prisma, {
      clientId: submission.partner.clientId,
      partnerId: submission.partner.id,
      parentId: gstLockParentId,
      proposedPartner: submission.proposedPartner,
      liveGstNumber: submission.partner.gstNumber,
    });
    if (!state.on) {
      // C4 unchanged for flag-OFF tenants.
      const lock = state.lock;
      if (lock && (entityType !== lock.entityType || gstRegistrationType !== lock.gstRegistrationType)) {
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
    } else {
      // §6.5 + owner 2026-11-28 + audits: Entity Type stays locked to the group; the GST Registration Type must be one
      // of `state.allowed` (own GSTIN → Regular/Composition, a Regular/Composition group lock binds, no GSTIN
      // anywhere → Unregistered).
      if (state.lock && entityType !== state.lock.entityType) {
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
      if (state.allowed && !state.allowed.includes(gstRegistrationType)) {
        if (!state.ownGstin && !state.groupGstin) throw new BadRequestException(GOV_REG_NO_GSTIN_UNREGISTERED_MESSAGE);
        if (state.ownGstin && gstRegistrationType === 'UNREGISTERED') {
          throw new BadRequestException(GOV_REG_GSTIN_NEEDS_REGULAR_MESSAGE);
        }
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
    }

    // Persist entityType + gstRegistrationType on the partner.
    await this.prisma.channelPartner.update({
      where: { id: submission.partner.id },
      data: { entityType, gstRegistrationType },
    });

    // If gstLegalName or gstStatus supplied, store in KycVerificationItem.evidence
    // for GST_VALIDATION (upsert so this is safe to call before or after field verify).
    if (gstLegalName !== undefined || gstStatus !== undefined) {
      const evidenceUpdate: Record<string, string | undefined> = {};
      if (gstLegalName !== undefined) evidenceUpdate.legalName = gstLegalName;
      if (gstStatus !== undefined) evidenceUpdate.status = gstStatus;

      await this.prisma.kycVerificationItem.upsert({
        where: {
          kycSubmissionId_fieldKey: { kycSubmissionId: id, fieldKey: 'GST_VALIDATION' },
        },
        create: {
          kycSubmissionId: id,
          fieldKey: 'GST_VALIDATION',
          decision: 'PENDING',
          evidence: evidenceUpdate,
        },
        update: {
          evidence: evidenceUpdate,
        },
      });
    }

    return {
      message: 'GST details captured successfully',
      submissionId: id,
      partnerId: submission.partner.id,
      entityType,
      gstRegistrationType,
    };
  }

  /**
   * Review F5: a Sub-Stockist KYC that removes the GST number stages `gstNumber: null` + UNREGISTERED (applied at
   * approval — applyStagedGovRegClassification). A different GST Registration Type sent for it is REFUSED with a clear
   * message instead of being silently snapped back at approval. Reads the policy ONLY when that staging is present
   * (STANDARD on a flag-OFF tenant — incl. Deoleo — never stages it → no extra read, behaviour unchanged).
   */
  private async assertSsGstClearKeepsUnregistered(
    submission: { proposedPartner?: Prisma.JsonValue | null; outletId?: string | null; partner: { clientId: string } | null },
    dto: GstDetailsDto,
  ): Promise<void> {
    if (!submission.partner || dto.gstRegistrationType === 'UNREGISTERED') return;
    const staged = proposedGovRegKeys(submission.proposedPartner ?? null);
    if (!staged.clearsGst || staged.gstRegistrationType !== 'UNREGISTERED') return;
    const policy = await this.kycPolicyForOutletId(submission.partner.clientId, submission.outletId ?? null);
    if (isSubstockistPolicy(policy)) throw new BadRequestException(SS_GST_CLEAR_UNREGISTERED_MESSAGE);
  }

  /**
   * gstDetails routing (ONE raw read): the record's tenant flag (`clients.features`, the partner's tenant — the same
   * source KycService.govRegFlagFor reads) and the outlet's group (primary live outlet's parentId, the same rule the
   * original body uses), tenant-scoped like kycTenantFilter. true only for flag ON + grouped. Record not found → false
   * (the original path then 404s exactly as before). A DB error → the same 503 as a failed flag read.
   */
  private async gstDetailsNeedsGroupLock(user: JwtPayload, id: string): Promise<boolean> {
    const scope = platformWide(user) ? Prisma.empty : Prisma.sql`AND u."clientId" = ${user.clientId}`;
    let rows: Array<{ features: unknown; parentId: string | null }> | undefined;
    try {
      rows = await this.prisma.$queryRaw<Array<{ features: unknown; parentId: string | null }>>(Prisma.sql`
        SELECT c."features" AS "features",
               (SELECT o."parentId" FROM "outlets" o
                 WHERE o."partnerId" = s."partnerId" AND o."deletedAt" IS NULL
                 ORDER BY o."isPrimary" DESC, o."createdAt" ASC LIMIT 1) AS "parentId"
          FROM "kyc_submissions" s
          JOIN "users" u ON u."id" = s."userId"
          JOIN "channel_partners" p ON p."id" = s."partnerId"
          JOIN "clients" c ON c."id" = p."clientId"
         WHERE s."id" = ${id} ${scope}
         LIMIT 1`);
    } catch (e) {
      this.logger.warn(`gstDetails routing read failed (${id}): ${String(e)}`);
      throw new ServiceUnavailableException(GOV_REG_FLAG_READ_FAILED_MESSAGE);
    }
    const r = Array.isArray(rows) ? rows[0] : undefined;
    return !!r && !!r.parentId && isGovRegistrationEnabled(r.features);
  }

  /**
   * gstDetails for a flag-ON tenant's GROUPED outlet (dual audit A5): validates + writes under the SAME group-
   * classification lock the parent-type save and the approvals take, as the FIRST statement of one transaction (one
   * key, one global order: group lock → partner rows → no lock cycle). Reached only via gstDetailsNeedsGroupLock.
   */
  private async gstDetailsGovRegLocked(user: JwtPayload, id: string, dto: GstDetailsDto) {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    // Load submission — tenant-scoped. Also resolve the outlet's owner-GROUP (parentId) so the
    // group-classification lock below can enforce one-per-org.
    const submission = await this.prisma.kycSubmission.findFirst({
      where: { id, ...this.kycTenantFilter(user) },
      include: {
        partner: {
          select: {
            id: true,
            clientId: true,
            // §6.5: the live GSTIN (the Government Registration Document guard's fallback when nothing is staged).
            gstNumber: true,
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
              select: { parentId: true },
            },
          },
        },
      },
    });

    if (!submission) throw new NotFoundException('KYC submission not found');
    if (!submission.partner) throw new NotFoundException('No ChannelPartner linked to this submission');
    await this.assertSsGstClearKeepsUnregistered(submission, dto);

    // C4: GROUP-CLASSIFICATION LOCK — a grouped outlet under an approved group classification may
    // only carry the group's (entityType, gstRegistrationType). This backstops the FE lock+prefill
    // so a direct API call / stale-prefill race can't set a divergent pair (one registration/entity
    // type per organization). No group or no approved classification yet → nothing to lock.
    const gstLockParentId = submission.partner.outlets?.[0]?.parentId ?? null;
    const partnerRef = submission.partner;
    const govRegOn = await this.govRegFlagFor(partnerRef.clientId);
    // Dual audit A5: a GROUPED outlet of a flag-ON tenant validates + writes under the SAME group-classification lock
    // the parent-type save and the approvals take — the lock is the FIRST statement of the transaction (one key, one
    // global order: group lock → partner rows), so the three paths serialize without a lock cycle. Ungrouped / flag
    // OFF (Deoleo) → exactly the old lock-free path.
    if (govRegOn && gstLockParentId) {
      return this.prisma.$transaction(async (tx) => {
        await acquireGroupClassificationLock(tx, partnerRef.clientId, gstLockParentId);
        return this.gstDetailsValidateAndWrite(tx, id, submission, dto, gstLockParentId, true);
      });
    }
    return this.gstDetailsValidateAndWrite(this.prisma, id, submission, dto, gstLockParentId, govRegOn);
  }

  /** gstDetails' validation + writes on `db` (the root client, or the locked transaction — A5). */
  private async gstDetailsValidateAndWrite(
    db: Prisma.TransactionClient,
    id: string,
    submission: {
      proposedPartner: Prisma.JsonValue | null;
      partner: { id: string; clientId: string; gstNumber: string | null } | null;
    },
    dto: GstDetailsDto,
    gstLockParentId: string | null,
    govRegOn: boolean,
  ) {
    const { entityType, gstRegistrationType, gstLegalName, gstStatus } = dto;
    if (!submission.partner) throw new NotFoundException('No ChannelPartner linked to this submission');
    // Government Registration Document (flag ON): the SAME review state the approval gates use (departure-aware lock
    // parent, self-excluding group GSTIN, the exact allowed GST Registration Types). Flag OFF → the lock as today.
    const state = await this.govRegReviewState(db, {
      clientId: submission.partner.clientId,
      partnerId: submission.partner.id,
      parentId: gstLockParentId,
      proposedPartner: submission.proposedPartner,
      liveGstNumber: submission.partner.gstNumber,
      govRegOn,
    });
    if (!state.on) {
      // C4 unchanged for flag-OFF tenants.
      const lock = state.lock;
      if (lock && (entityType !== lock.entityType || gstRegistrationType !== lock.gstRegistrationType)) {
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
    } else {
      // §6.5 + owner 2026-11-28 + audits: Entity Type stays locked to the group; the GST Registration Type must be one
      // of `state.allowed` (own GSTIN → Regular/Composition, a Regular/Composition group lock binds, no GSTIN
      // anywhere → Unregistered).
      if (state.lock && entityType !== state.lock.entityType) {
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
      if (state.allowed && !state.allowed.includes(gstRegistrationType)) {
        if (!state.ownGstin && !state.groupGstin) throw new BadRequestException(GOV_REG_NO_GSTIN_UNREGISTERED_MESSAGE);
        if (state.ownGstin && gstRegistrationType === 'UNREGISTERED') {
          throw new BadRequestException(GOV_REG_GSTIN_NEEDS_REGULAR_MESSAGE);
        }
        throw new BadRequestException(
          'Classification is locked to the group — one registration/entity type per organization.',
        );
      }
    }

    // Persist entityType + gstRegistrationType on the partner (on `db` — inside the locked tx when grouped, A5).
    await db.channelPartner.update({
      where: { id: submission.partner.id },
      data: { entityType, gstRegistrationType },
    });

    // If gstLegalName or gstStatus supplied, store in KycVerificationItem.evidence
    // for GST_VALIDATION (upsert so this is safe to call before or after field verify).
    if (gstLegalName !== undefined || gstStatus !== undefined) {
      const evidenceUpdate: Record<string, string | undefined> = {};
      if (gstLegalName !== undefined) evidenceUpdate.legalName = gstLegalName;
      if (gstStatus !== undefined) evidenceUpdate.status = gstStatus;

      await db.kycVerificationItem.upsert({
        where: {
          kycSubmissionId_fieldKey: { kycSubmissionId: id, fieldKey: 'GST_VALIDATION' },
        },
        create: {
          kycSubmissionId: id,
          fieldKey: 'GST_VALIDATION',
          decision: 'PENDING',
          evidence: evidenceUpdate,
        },
        update: {
          evidence: evidenceUpdate,
        },
      });
    }

    return {
      message: 'GST details captured successfully',
      submissionId: id,
      partnerId: submission.partner.id,
      entityType,
      gstRegistrationType,
    };
  }

  // ─── POST /v1/kyc/bulk-verify ────────────────────────────────────────────────
  /**
   * Lane A bulk upload: parse an xlsx, dry-run preview OR commit field-level
   * verification for all PENDING_GIFSY submissions in this tenant.
   *
   * apply=false (default) → parse only; return { updates, errors, summary }; 0 DB writes.
   * apply=true            → per-submission $transaction (§6); return per-row outcomes.
   *
   * Gifsy-admin only.  Tenant-scoped: only PENDING_GIFSY submissions for this
   * clientId are valid; the parser rejects any other submission ID.
   *
   * Failure-mode handling (reconcile §6):
   *   - Idempotency: step (a) re-asserts PENDING_GIFSY; the flip is a conditional
   *     updateMany (count===0 → skip) so a concurrent re-upload can't double-fire.
   *   - Partial-batch: per-submission tx → one row erroring leaves others committed.
   *   - No sync external side-effect: all DB writes happen inside the tx; notifications
   *     are enqueued (a NotificationQueue row, delivery is P7); no external call.
   */
  /**
   * Audit #5: preview warnings for rows that APPROVE (no field rejected) a submission whose approval would leave the
   * outlet with no payout method. Read-only; a read failure is LOUD (one warning per row saying it couldn't be checked),
   * never a silent pass.
   */
  private async bulkPayoutMissingWarnings(
    updates: KycVerifyUpdate[],
  ): Promise<Array<{ rowNumber: number; submissionId: string; message: string }>> {
    const approving = updates.filter(
      (u) => Object.keys(u.fields).length > 0 && !Object.values(u.fields).some((f) => f?.decision === 'REJECTED'),
    );
    if (!approving.length) return [];
    try {
      const subs = await this.prisma.kycSubmission.findMany({
        where: { id: { in: approving.map((u) => u.submissionId) } },
        select: {
          id: true,
          proposedPartner: true,
          partner: {
            select: {
              upiId: true, bankAccountNumber: true, ifscCode: true,
              outlets: {
                where: { deletedAt: null },
                select: { reKycFlags: true },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                take: 1,
              },
            },
          },
        },
      });
      const byId = new Map(subs.map((s) => [s.id, s]));
      return approving
        .filter((u) => {
          const s = byId.get(u.submissionId);
          return !!s?.partner &&
            payoutMissingAfterApproval(s.partner as unknown as Record<string, unknown>, s.proposedPartner, s.partner.outlets[0]?.reKycFlags);
        })
        .map((u) => ({ rowNumber: u.rowNumber, submissionId: u.submissionId, message: BULK_PAYOUT_MISSING_WARNING }));
    } catch (err) {
      this.logger.warn(`bulkVerify preview: payout check unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return approving.map((u) => ({
        rowNumber: u.rowNumber,
        submissionId: u.submissionId,
        message: "Couldn't check payment details — please verify before approving",
      }));
    }
  }

  async bulkVerify(
    user: JwtPayload,
    file: Express.Multer.File,
    apply: boolean,
  ): Promise<BulkVerifyResult | BulkVerifyDryRunResult> {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    if (!file?.buffer?.length) throw new BadRequestException('No file uploaded or file is empty');

    // ── Parse the xlsx ────────────────────────────────────────────────────────
    const wb = XLSX.read(file.buffer, { type: 'buffer' });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) throw new BadRequestException('Uploaded file has no sheets');
    const ws = wb.Sheets[sheetName];
    const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, {
      defval: '',
      raw: false, // all values as strings
    });

    // ── Load this tenant's valid PENDING_GIFSY submission IDs ─────────────────
    const pendingSubmissions = await this.prisma.kycSubmission.findMany({
      where: { status: 'PENDING_GIFSY', ...this.kycTenantFilter(user) },
      select: { id: true },
    });
    const validIds = new Set(pendingSubmissions.map((s) => s.id));

    const parseResult = parseKycApprovalSheet(rawRows, validIds);

    // ── Dry-run: no DB writes ─────────────────────────────────────────────────
    if (!apply) {
      const warnings = await this.bulkPayoutMissingWarnings(parseResult.updates);
      return {
        committed: false,
        updates: parseResult.updates,
        ...cappedParseErrors(parseResult.errors),
        summary: parseResult.summary,
        ...(warnings.length ? { warnings } : {}),
      };
    }

    // ── Commit: per-submission transactions ───────────────────────────────────
    const results: BulkVerifySubmissionResult[] = [];
    const now = new Date();
    let approved = 0;
    let reupload = 0;
    let recorded = 0;
    let skipped = 0;
    let commitErrors = 0;

    for (const update of parseResult.updates) {
      const { submissionId, fields } = update;
      try {
        const outcome = await this.commitSubmissionVerification(user, submissionId, fields, now);
        results.push({ submissionId, outcome: outcome.outcome, detail: outcome.detail });
        // Enqueue notifications ONLY after the tx has committed (audit B1) — a row
        // that threw never returns a notification, so a rolled-back approval can't notify.
        if (outcome.notification) {
          const n = outcome.notification;
          await this.notify(this.intentToNotifyOpts(n));
        }
        await this.applyHeldAfterCommit(outcome.heldPartner, user.sub);
        if (outcome.outcome === 'approved') approved++;
        else if (outcome.outcome === 'reupload') reupload++;
        else if (outcome.outcome === 'recorded') recorded++;
        else if (outcome.outcome === 'skipped') skipped++;
      } catch (err: unknown) {
        commitErrors++;
        results.push({
          submissionId,
          outcome: 'error',
          detail: err instanceof Error ? err.message : String(err),
          rowNumber: update.rowNumber,
        });
      }
    }

    // Commit failures name the outlet (not just the submission id) so the operator can act on them.
    // Best-effort: a lookup failure must never lose the commit result (the submission id is still shown).
    const failedIds = results.filter((r) => r.outcome === 'error').map((r) => r.submissionId);
    if (failedIds.length > 0) try {
      const subs = (await this.prisma.kycSubmission.findMany({
        where: { id: { in: failedIds }, ...this.kycTenantFilter(user) },
        select: { id: true, partnerId: true },
      })) ?? [];
      const partnerIds = [...new Set(subs.map((s) => s.partnerId).filter((x): x is string => !!x))];
      const outlets = partnerIds.length
        ? await this.prisma.outlet.findMany({
            where: { partnerId: { in: partnerIds }, deletedAt: null },
            select: { partnerId: true, outletCode: true, name: true },
            orderBy: { outletCode: 'asc' },
          })
        : [];
      const byPartner = new Map<string, { codes: string[]; names: string[] }>();
      for (const o of outlets) {
        if (!o.partnerId) continue;
        const e = byPartner.get(o.partnerId) ?? { codes: [], names: [] };
        e.codes.push(o.outletCode);
        e.names.push(o.name);
        byPartner.set(o.partnerId, e);
      }
      const partnerOf = new Map(subs.map((s) => [s.id, s.partnerId]));
      for (const r of results) {
        if (r.outcome !== 'error') continue;
        const pid = partnerOf.get(r.submissionId);
        const e = pid ? byPartner.get(pid) : undefined;
        if (e) {
          r.outletCode = e.codes.join(', ');
          r.outletName = e.names.join(', ');
        }
      }
    } catch (err: unknown) {
      this.logger.warn(`bulkVerify: could not attach outlet details to ${failedIds.length} failure(s): ${err instanceof Error ? err.message : String(err)}`);
    }

    return {
      committed: true,
      ...problemRowsEcho(results, (r) => r.outcome === 'error'),
      ...cappedParseErrors(parseResult.errors),
      summary: {
        rowsParsed: parseResult.summary.rowsParsed,
        fieldsSet: parseResult.summary.fieldsSet,
        parseErrors: parseResult.summary.errors,
        approved,
        reupload,
        recorded,
        skipped,
        commitErrors,
      },
    };
  }

  // ─── Shared bridge side-effect applier (Lane A + Lane B) ────────────────────
  /**
   * Apply the side-effects corresponding to a bridge outcome inside an already-open
   * transaction. Called by BOTH Lane A (bulk commit) and Lane B (portal single-record
   * verify + approve) so the two paths can never diverge (reconcile §5 DRY rule).
   *
   * Guarantees:
   *   B1 — does NOT enqueue notifications; returns a CommitNotifyIntent that the
   *        caller enqueues AFTER the tx commits. A rolled-back tx never notifies.
   *   S1 — for RE_UPLOAD_REQUIRED, resolves the primary outlet BEFORE the status flip
   *        and throws if none, rolling back the entire tx (no half-commit). item #1: the
   *        throw is a ConflictException (clean 409, no internal-id leak) — not a raw Error.
   *   item #2 — for APPROVED, also flips the partner's outlet(s) to isActive=true so they
   *        become visible to targets/credits/payouts (outlets are created isActive=false).
   *
   * @param tx         The open Prisma interactive-transaction client.
   * @param submission The full submission row (with user + partner.outlets[0]).
   * @param bridgeResult  Result from evaluateSubmission.
   * @param source     'EXCEL' (bulk) or 'PORTAL' (single-record) — written to audit.
   * @param actorId    The acting admin's user ID.
   * @param now        Timestamp for approvedAt / verifiedAt fields.
   * @returns { outcome, notification? } — the notification intent is absent for PENDING_GIFSY.
   */
  /**
   * C5 COMPULSORY CLASSIFICATION GATE (single choke point). Throws unless the partner carries BOTH
   * Entity Type + GST Registration Type. A null partner (structurally a parent owner — never a real
   * outlet owner reaching terminal approve) has no ChannelPartner to classify → no-op (the wallet /
   * activation block is likewise gated on a non-null partner). Kept tiny + private so every
   * terminal-approve path funnels through the SAME check via applyBridgeOutcome.
   */
  private assertClassificationSet(
    partner: { entityType: EntityType | null; gstRegistrationType: GstRegistrationType | null } | null,
  ): void {
    if (!partner) return;
    if (partner.entityType == null || partner.gstRegistrationType == null) {
      throw new BadRequestException('Set Entity Type and GST Registration Type before approving this KYC.');
    }
  }

  /**
   * §6.1 — a re-KYC that switched to a non-GST registration document stages `gstRegistrationType` on its proposal;
   * apply it to the IN-MEMORY partner before the classification gates (the re-KYC apply persists it). Idempotent;
   * a no-op for every legacy proposal (the key is never staged there) and for brand-new KYCs (no proposal).
   */
  private applyStagedGovRegClassification(submission: {
    proposedPartner?: Prisma.JsonValue | null;
    partner: { gstRegistrationType: GstRegistrationType | null } | null;
  }): void {
    if (!submission.partner || !submission.proposedPartner) return;
    const staged = proposedGovRegKeys(submission.proposedPartner).gstRegistrationType;
    if (staged) submission.partner.gstRegistrationType = staged;
  }

  /**
   * The approval gate (flag ON only; flag OFF → always null): the message when the outlet's current GST Registration
   * Type is not in govRegReviewState's `allowed` set — §6.6 (a GSTIN outlet set to UNREGISTERED), the audit's "no
   * GSTIN anywhere" Regular/Composition, or any other type the group / GSTIN rules reject now; else null. `govRegOn`
   * = the caller's single flag read for this request (round 3 #6); read here only when absent.
   */
  private async govRegApprovalBlock(
    submission: {
    partnerId?: string | null;
    proposedPartner?: Prisma.JsonValue | null;
    partner: {
      clientId: string;
      gstRegistrationType: GstRegistrationType | null;
      outlets?: Array<{ parentId: string | null }>;
    } | null;
    },
    govRegOn?: boolean,
    // Round 4: the APPROVAL transaction client — every read of the gate sees the transaction's own writes / locks.
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string | null> {
    const partner = submission.partner;
    if (!partner || partner.gstRegistrationType == null) return null; // unset → the classification gate asks
    if (govRegOn === false) return null;
    const current = partner.gstRegistrationType;
    const state = await this.govRegReviewState(db, {
      clientId: partner.clientId,
      partnerId: submission.partnerId ?? null,
      parentId: partner.outlets?.[0]?.parentId ?? null,
      proposedPartner: submission.proposedPartner,
      liveGstNumber: (partner as unknown as { gstNumber?: string | null }).gstNumber ?? null,
      govRegOn,
    });
    if (!state.on || !state.allowed || state.allowed.includes(current)) return null;
    // (a) §6.6 — a GSTIN outlet cannot be approved as UNREGISTERED.
    if (state.ownGstin && current === 'UNREGISTERED') return GOV_REG_GSTIN_NOT_UNREGISTERED_MESSAGE;
    // (b) audit — Regular/Composition with NO GSTIN anywhere (self excluded while cleared; departure = ungrouped).
    if (!state.ownGstin && !state.groupGstin) return GOV_REG_NO_GSTIN_ANYWHERE_MESSAGE;
    // (c) any other type the group / GSTIN rules do not accept right now.
    return govRegAllowedTypesMessage(state.allowed);
  }

  /**
   * Audit round 2 #4 / round 3 #3–#4 (flag ON, inside the approval tx; READS ONLY): the uniqueness args for the
   * submission's newest non-GST registration document with a number (Others: + name), with the authoritative
   * departure rule (a departing outlet is checked standalone). Null when there is nothing to check. The caller runs
   * the locked check (applyBridgeOutcome, after the identity locks) or the unlocked pre-check (verifyField hold).
   */
  private async govRegUniquenessArgsAtApproval(
    tx: Prisma.TransactionClient,
    submission: {
      id: string;
      partnerId: string | null;
      proposedPartner?: Prisma.JsonValue | null;
      partner: { clientId: string; outlets: Array<{ parentId: string | null }> } | null;
    },
  ): Promise<GovRegUniquenessArgs | null> {
    const partner = submission.partner;
    if (!partner || !submission.partnerId) return null;
    const docs = (await loadGovRegistrationDocs(tx, [submission.id])).get(submission.id) ?? [];
    const newest = docs[0]; // newest first
    if (!newest || !isNonGstGovRegType(newest.documentType)) return null;
    const meta = newest.metadata as Record<string, unknown> | null;
    const number = normalizeGovRegNumber(
      typeof meta?.[GOV_REG_META_NUMBER] === 'string' ? (meta[GOV_REG_META_NUMBER] as string) : null,
    );
    if (!number) return null;
    const name = typeof meta?.[GOV_REG_META_NAME] === 'string' ? (meta[GOV_REG_META_NAME] as string) : null;
    let groupId = partner.outlets[0]?.parentId ?? null;
    const prop = submission.proposedPartner;
    if (groupId && prop && typeof prop === 'object' && !Array.isArray(prop)) {
      const pan = (prop as Record<string, unknown>).panNumber as string | null | undefined;
      if (await this.isGroupDeparture(tx, partner.clientId, groupId, pan, submission.partnerId)) groupId = null;
    }
    return {
      clientId: partner.clientId,
      type: newest.documentType as GovRegistrationDocType,
      number,
      name,
      exceptPartnerId: submission.partnerId,
      effectiveGroupId: groupId,
    };
  }

  /**
   * Round 3 #2/#6: the tenant's Government Registration Document flag from a FRESH, uncached `client.features` read
   * (the same source create() uses). Unknown / inactive client → its stored value (absent → OFF), never an error; a
   * genuine DB error → a clear 503 "Couldn't load KYC settings — retry" (never a silent OFF).
   */
  private async govRegFlagFor(clientId: string): Promise<boolean> {
    try {
      const c = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
      return isGovRegistrationEnabled(c?.features);
    } catch (e) {
      this.logger.warn(`kycGovRegistrationDoc flag read failed (${clientId}): ${String(e)}`);
      throw new ServiceUnavailableException(GOV_REG_FLAG_READ_FAILED_MESSAGE);
    }
  }

  /**
   * The record tenant's Government Registration Document flag, read STRICTLY (audit round 2 #6 / round 3 #2): a FRESH
   * `client.features` read (govRegFlagFor — never the cached / throwing TenantService.resolveClient); only a genuine
   * DB error is a 503. Scope: the record's tenant; else a tenant-pinned caller's; else (un-assumed Gifsy, no record
   * tenant) whether ANY tenant has it.
   */
  private async strictGovRegFlag(user: JwtPayload, recordClientId: string | null): Promise<boolean> {
    const clientId = recordClientId || (platformWide(user) ? null : user.clientId);
    if (clientId) return this.govRegFlagFor(clientId);
    try {
      const clients = await this.prisma.client.findMany({ select: { features: true } });
      return Array.isArray(clients) && clients.some((c) => isGovRegistrationEnabled(c.features));
    } catch (e) {
      this.logger.warn(`kycGovRegistrationDoc flag read failed (${clientId ?? 'all tenants'}): ${String(e)}`);
      throw new ServiceUnavailableException(GOV_REG_FLAG_READ_FAILED_MESSAGE);
    }
  }

  /**
   * THE review state of a partner (flag ON) — one function behind gstDetails, ensureGroupClassification, the approval
   * block, getOne's classification signals and the create default (audit round 2 #1/#5 + UI audit A):
   *  - lock parent = the outlet's parentId, or NULL on a group departure (staged PAN ≠ group PAN — the same
   *    isGroupDeparture rule PAN/GST/bank/phone use at approval);
   *  - own effective GSTIN (staged first, null = cleared) + the group GSTIN with self excluded while being cleared;
   *  - the (GSTIN-following, D2) group classification lock;
   *  - `allowed` = the EXACT GST Registration Types gstDetails / approval accept now:
   *      own GSTIN            → the lock's type when it is Regular/Composition, else Regular or Composition;
   *      no own, group GSTIN  → the lock's type, else any of the three;
   *      no GSTIN anywhere    → Unregistered only.
   * Flag OFF → `{ on: false, lock: <today's lock> }`, nothing else resolved.
   */
  private async govRegReviewState(
    db: Parameters<typeof resolveGroupClassification>[0] &
      Parameters<typeof resolveGroupGstin>[0] &
      Parameters<KycService['isGroupDeparture']>[0],
    a: {
      clientId: string;
      partnerId: string | null;
      parentId: string | null;
      proposedPartner: Prisma.JsonValue | null | undefined;
      liveGstNumber: string | null | undefined;
      govRegOn?: boolean;
    },
  ): Promise<GovRegReviewState> {
    const on = a.govRegOn ?? (await this.govRegFlagFor(a.clientId));
    if (!on) {
      const lock = a.parentId ? (await this.groupClassificationLock(db, a.clientId, a.parentId, false)).lock : null;
      return { on: false, effectiveParentId: a.parentId, ownGstin: null, groupGstin: null, lock, allowed: null };
    }
    let effectiveParentId = a.parentId;
    const prop = a.proposedPartner;
    if (effectiveParentId && a.partnerId && prop && typeof prop === 'object' && !Array.isArray(prop)) {
      const pan = (prop as Record<string, unknown>).panNumber as string | null | undefined;
      if (await this.isGroupDeparture(db, a.clientId, effectiveParentId, pan, a.partnerId)) effectiveParentId = null;
    }
    const ctx = await this.govRegReviewContext(db, { ...a, parentId: effectiveParentId, govRegOn: true });
    const lock = effectiveParentId
      ? (await this.groupClassificationLock(db, a.clientId, effectiveParentId, true, ctx.groupGstin)).lock
      : null;
    const lockType = lock?.gstRegistrationType ?? null;
    let allowed: GstRegistrationType[];
    if (ctx.ownGstin) {
      allowed = lockType && lockType !== 'UNREGISTERED' ? [lockType] : ['REGULAR', 'COMPOSITE'];
    } else if (!ctx.groupGstin) {
      allowed = ['UNREGISTERED'];
    } else {
      allowed = lockType ? [lockType] : ['REGULAR', 'COMPOSITE', 'UNREGISTERED'];
    }
    return { on: true, effectiveParentId, ownGstin: ctx.ownGstin, groupGstin: ctx.groupGstin, lock, allowed };
  }

  /**
   * The GST Registration Type ensureGroupClassification writes. Flag OFF → the lock's type (today). Flag ON → the
   * current type when allowed; else the single allowed value only when it is the GROUP LOCK's own type (one-per-org,
   * as today) or nothing is set yet; otherwise the reviewer's pick is KEPT so the approval block refuses it loudly
   * (never a silent rewrite of a reviewed type, e.g. REGULAR with no GSTIN anywhere).
   */
  private imposedGstType(state: GovRegReviewState, current: GstRegistrationType | null): GstRegistrationType | null {
    if (!state.on) return state.lock?.gstRegistrationType ?? current;
    const allowed = state.allowed ?? [];
    if (current && allowed.includes(current)) return current;
    if (allowed.length !== 1) return current;
    return current == null || state.lock?.gstRegistrationType === allowed[0] ? allowed[0] : current;
  }

  /**
   * The group GSTIN for an outlet UNDER REVIEW (audit 2026-11-28 "self-reference"): the shared `resolveGroupGstin`
   * (single source of truth — its source ordering is not changed here) with `excludePartnerId` = the outlet itself
   * when its own GSTIN is being CLEARED by a staged `gstNumber: null`, i.e. "the group after this approval": a child
   * can never keep itself Regular on a GSTIN it is removing.
   */
  private async groupGstinFor(
    db: Parameters<typeof resolveGroupGstin>[0],
    clientId: string,
    parentId: string,
    excludePartnerId: string | null,
  ): Promise<GroupGstin | null> {
    return resolveGroupGstin(db, clientId, parentId, excludePartnerId ? { excludePartnerId } : {});
  }

  /**
   * The GST context of a partner under review (flag ON): its own effective GSTIN (staged proposal first, null =
   * cleared) and its group GSTIN evaluated with its OWN staged state (self excluded as a source while being cleared).
   * Flag OFF → `{ on: false }` with nothing resolved.
   */
  private async govRegReviewContext(
    db: Parameters<typeof resolveGroupGstin>[0],
    args: {
      clientId: string;
      partnerId: string | null;
      parentId: string | null;
      proposedPartner: Prisma.JsonValue | null | undefined;
      liveGstNumber: string | null | undefined;
      govRegOn?: boolean;
    },
  ): Promise<{ on: boolean; ownGstin: string | null; groupGstin: GroupGstin | null }> {
    const on =
      args.govRegOn ?? (await loadGovRegistrationFlags(this.prisma, [args.clientId])).get(args.clientId) === true;
    if (!on) return { on: false, ownGstin: null, groupGstin: null };
    const ownGstin = effectiveGstinOf(args.proposedPartner, args.liveGstNumber ?? null);
    const excluded = proposedGovRegKeys(args.proposedPartner).clearsGst ? args.partnerId : null;
    const groupGstin = args.parentId ? await this.groupGstinFor(db, args.clientId, args.parentId, excluded) : null;
    return { on: true, ownGstin, groupGstin };
  }

  /**
   * getOne's classification signals (audit #1 + UI audit A). Flag OFF → `{ lock: <today's lock>, signals: null }`.
   * Flag ON → the departure-aware GSTIN-following lock, and `signals` = the exact allowed GST Registration Types +
   * whether a group GSTIN exists (self excluded while being cleared, departure honoured) — the admin UI relies ONLY
   * on these. On the lock object (when there is one) the same two keys are added, plus the legacy override markers:
   * `ownGstinOverride` (own GSTIN under an UNREGISTERED lock) / `noGstinOverride` (no GSTIN anywhere under a
   * Regular/Composition lock).
   */
  private async classificationForReview(
    db: Parameters<typeof resolveGroupClassification>[0] &
      Parameters<typeof resolveGroupGstin>[0] &
      Parameters<KycService['isGroupDeparture']>[0],
    a: {
      clientId: string;
      partnerId: string | null;
      parentId: string | null;
      proposedPartner: Prisma.JsonValue | null | undefined;
      liveGstNumber: string | null;
      govRegOn: boolean;
    },
  ): Promise<{
    lock:
      | (NonNullable<Awaited<ReturnType<typeof resolveGroupClassification>>> & {
          ownGstinOverride?: true;
          noGstinOverride?: true;
          allowedGstRegistrationTypes?: GstRegistrationType[];
          groupGstinExists?: boolean;
        })
      | null;
    signals: { allowedGstRegistrationTypes: GstRegistrationType[]; groupGstinExists: boolean; entityTypeLocked: EntityType | null } | null;
    state: GovRegReviewState;
  }> {
    const state = await this.govRegReviewState(db, a);
    if (!state.on) return { lock: state.lock, signals: null, state };
    const allowed = state.allowed ?? [];
    const groupGstinExists = !!state.groupGstin;
    const signals = { allowedGstRegistrationTypes: allowed, groupGstinExists, entityTypeLocked: state.lock?.entityType ?? null };
    const lock = state.lock;
    if (!lock) return { lock: null, signals, state };
    const markers =
      lock.gstRegistrationType === 'UNREGISTERED' && state.ownGstin
        ? { ownGstinOverride: true as const }
        : !state.ownGstin && !state.groupGstin && lock.gstRegistrationType !== 'UNREGISTERED'
          ? { noGstinOverride: true as const }
          : {};
    return {
      lock: { ...lock, ...markers, allowedGstRegistrationTypes: allowed, groupGstinExists },
      signals,
      state,
    };
  }

  /**
   * The group's classification LOCK. Flag OFF (every tenant incl. Deoleo) → exactly `resolveGroupClassification`.
   * Flag ON (owner D1/D2, 2026-11-28): the lock FOLLOWS THE GROUP GSTIN from the shared `resolveGroupGstin` (the
   * parent's valid GSTIN first, else the member whose GSTIN was APPROVED FIRST). Its `registrationType` (set by the
   * first outlet approved holding that GSTIN with Regular/Composition) is the lock's type; a group GSTIN with no type
   * yet imposes no Regular/Composition (UNREGISTERED). No group GSTIN → `resolveGroupClassification` as today.
   * `govRegOn` may be passed when already known;
   * `groupGstin` (already resolved with the reviewed partner's own staged state) may be passed to reuse it.
   */
  private async groupClassificationLock(
    db: Parameters<typeof resolveGroupClassification>[0] & Parameters<typeof resolveGroupGstin>[0],
    clientId: string,
    parentId: string,
    govRegOn?: boolean,
    groupGstin?: GroupGstin | null,
  ): Promise<{ lock: Awaited<ReturnType<typeof resolveGroupClassification>>; govRegOn: boolean }> {
    const base = await resolveGroupClassification(db, clientId, parentId);
    const on = govRegOn ?? (await loadGovRegistrationFlags(this.prisma, [clientId])).get(clientId) === true;
    if (!on) return { lock: base, govRegOn: false };
    const g = groupGstin !== undefined ? groupGstin : await resolveGroupGstin(db, clientId, parentId);
    if (!g) return { lock: base, govRegOn: true };
    // Owner D2: the group's Regular / Composition is `registrationType` — set by the FIRST outlet approved holding the
    // group's GSTIN — never the GSTIN source partner's own column. The Entity Type comes from that same outlet
    // (else the existing lock's).
    if (g.registrationType) {
      const typeSrc = g.registrationTypeSourcePartnerId
        ? await db.channelPartner.findFirst({
            where: { id: g.registrationTypeSourcePartnerId, clientId },
            select: { entityType: true },
          })
        : null;
      const entityType = typeSrc?.entityType ?? base?.entityType ?? null;
      if (!entityType) return { lock: base, govRegOn: true };
      return {
        lock: {
          entityType,
          gstRegistrationType: g.registrationType,
          sourcePartnerId: g.registrationTypeSourcePartnerId ?? g.sourcePartnerId,
        },
        govRegOn: true,
      };
    }
    // A group GSTIN without a registration type yet → NO Regular/Composition lock: an existing Regular/Composition
    // lock (e.g. a legacy sibling's) is downgraded to UNREGISTERED (non-GST children default Unregistered; Lane D
    // flags them), while an own-GSTIN child may still pick Regular/Composition (govRegReviewState) and so set it.
    if (base && base.gstRegistrationType !== 'UNREGISTERED') {
      return { lock: { ...base, gstRegistrationType: 'UNREGISTERED' }, govRegOn: true };
    }
    return { lock: base, govRegOn: true };
  }

  /**
   * Resolve the owner-group's APPROVED classification lock and ENFORCE one-per-org on the partner:
   *  - partner classification NULL          → fill it from the lock;
   *  - partner classification DIVERGES       → OVERWRITE to the lock (first-approved-wins — the group
   *                                            lock is authoritative over a later child's divergent pick;
   *                                            without this two children set before any approval could
   *                                            leave the group with two classifications);
   *  - matches / no lock                     → leave as-is.
   * Persists to the DB AND mutates the in-memory partner (so a subsequent gate/read sees it). Returns
   * true when the partner ends CLASSIFIED (both fields set) OR the partner is null (defense-in-depth
   * no-op). Shared by every terminal-approve path so the gate + one-per-org invariant never diverge.
   */
  private async ensureGroupClassification(
    tx: Prisma.TransactionClient,
    submission: {
      partnerId: string | null;
      // Government Registration Document (flag ON): the staged proposal + live GSTIN decide "own GSTIN wins".
      proposedPartner?: Prisma.JsonValue | null;
      partner: {
        clientId: string;
        entityType: EntityType | null;
        gstRegistrationType: GstRegistrationType | null;
        gstNumber?: string | null;
        outlets: Array<{ parentId: string | null }>;
      } | null;
    },
    // Round 3 #6: the caller's single flag read (read here when absent).
    govRegOn?: boolean,
  ): Promise<boolean> {
    const partner = submission.partner;
    if (!partner) return true; // null partner → the gate no-ops (defense-in-depth)
    const lockParentId = partner.outlets[0]?.parentId ?? null;
    if (lockParentId && submission.partnerId) {
      // CONCURRENCY: serialize approvals of same-group siblings BEFORE the lock-free
      // resolveGroupClassification read + write, so two divergent children approved in overlapping
      // txns can't both read lock=null and commit divergent classifications. The xact lock auto-
      // releases at commit; the second txn then reads the first's committed lock and converges.
      // ONLY for a grouped child (real parentId) — ungrouped stays lock-free.
      await acquireGroupClassificationLock(tx, partner.clientId, lockParentId);
      // The shared review state (flag ON: departure-aware lock parent, self-excluding group GSTIN, allowed types;
      // flag OFF: today's lock). A departing outlet has no group lock (audit round 2 #1).
      const state = await this.govRegReviewState(tx, {
        clientId: partner.clientId,
        partnerId: submission.partnerId,
        parentId: lockParentId,
        proposedPartner: submission.proposedPartner,
        liveGstNumber: partner.gstNumber ?? null,
        govRegOn,
      });
      const lock = state.lock;
      // Flag ON: only a SINGLE allowed type is ever imposed (own GSTIN keeps its Regular/Composition pick; no GSTIN
      // anywhere → Unregistered, never a Regular/Composition lock — audit #4); flag OFF: the lock's type as today.
      const targetType = lock ? this.imposedGstType(state, partner.gstRegistrationType) : null;
      if (
        lock &&
        (partner.entityType !== lock.entityType || (targetType != null && partner.gstRegistrationType !== targetType))
      ) {
        await tx.channelPartner.update({
          where: { id: submission.partnerId },
          data: {
            entityType: lock.entityType,
            ...(targetType != null ? { gstRegistrationType: targetType } : {}),
          },
        });
        partner.entityType = lock.entityType;
        if (targetType != null) partner.gstRegistrationType = targetType;
      }
    }
    return partner.entityType != null && partner.gstRegistrationType != null;
  }

  private async applyBridgeOutcome(
    tx: Prisma.TransactionClient,
    submission: {
      id: string;
      userId: string;
      partnerId: string | null;
      // Re-KYC PROPOSED patch (stage-at-approval model): present only for a re-KYC draft; the live
      // partner AND the primary outlet's ADDRESS {addressLine1, city, state, pincode} are mutated
      // with these values HERE (approval) and nowhere else. Null for brand-new.
      proposedPartner?: Prisma.JsonValue | null;
      user: { name: string | null; phone: string | null };
      partner: {
        // Nullable since parent owners may be login-less; a real operating partner
        // (the only kind that reaches this approval path) always has one.
        userId: string | null;
        clientId: string;
        // Defense-in-depth: a PARENT owner (isParent) is approved via ParentsService and
        // never owns a KycSubmission, so it structurally never reaches here — but the
        // wallet/outlet-activation block below is gated on !isParent as money-path insurance.
        isParent: boolean;
        // The OUTLET OWNER's KYC contact identity (set from dto at submit) — the
        // WhatsApp recipient on approval. Distinct from `user` (the submitting rep).
        ownerName: string | null;
        phone: string | null;
        // KYC classification (set via gst-details). The COMPULSORY APPROVE GATE below reads these:
        // a submission may not reach APPROVED until BOTH are set (GIFSY-stage requirement).
        entityType: EntityType | null;
        gstRegistrationType: GstRegistrationType | null;
        // The LIVE payout routing columns (every caller loads the partner via `include`, i.e. all
        // scalars): a re-KYC proposal stages only EDITABLE payout fields, so whether its payoutRail
        // is complete (→ clears the other rail) is judged over these (effectiveProposedPayout).
        upiId?: string | null;
        bankAccountNumber?: string | null;
        ifscCode?: string | null;
        // The LIVE payout-verification status: an approval that WRITES a rail promotes a
        // NEEDS_RECAPTURE / UNVERIFIED partner to VERIFIED (reviewer approval = verification).
        paymentDetailsStatus?: PaymentDetailsStatus | null;
        outlets: Array<{
          id: string;
          // The outlet's GROUP key — its owner group (parentId) for the re-KYC apply's
          // group-aware uniqueness check at approval. Null = ungrouped.
          parentId: string | null;
          reKycFlags: Prisma.JsonValue | null;
          programName?: string | null;
        }>;
      } | null;
    },
    bridgeResult: BridgeResult,
    source: KycFieldSource,
    actorId: string,
    now: Date,
    // Round 3 #6: the caller's single flag read for this request (verifyField) — read here when absent.
    govRegOnIn?: boolean,
  ): Promise<{ outcome: 'approved' | 'reupload' | 'recorded' | 'skipped'; notification?: CommitNotifyIntent; heldPartner?: HeldPartnerRef }> {
    const submissionId = submission.id;
    const sourceLabel = source === 'EXCEL' ? 'EXCEL_BULK' : 'PORTAL';

    if (bridgeResult.next === 'APPROVED') {
      let heldPartner: HeldPartnerRef | undefined;
      // AUTO-INHERIT + one-per-org overwrite of classification from the owner-group lock (fills a null
      // classification / overwrites a divergent one), then the COMPULSORY GATE. This is the SINGLE
      // terminal-approve choke point — approve() and the bulk path reach APPROVED only through here and
      // THROW if still unclassified with no lock. verifyField pre-checks the SAME helper BEFORE calling
      // this so it can hold at PENDING_GIFSY without rolling back the just-committed field decision.
      // Government Registration Document (§6.1): a staged GST Registration Type (re-KYC to a non-GST document) is
      // applied BEFORE the gates — in memory here, persisted by the re-KYC apply's channelPartner.update below — so
      // the classification gate and the group lock see the post-approval value. Legacy proposals never stage it.
      // Round 3 #6: the tenant's Government Registration Document flag is read ONCE per approval, here, BEFORE any
      // write of this branch (a read failure → a clear 503, nothing written); every gate below reuses it.
      const govRegOn = submission.partner
        ? (govRegOnIn ?? (await this.govRegFlagFor(submission.partner.clientId)))
        : false;
      this.applyStagedGovRegClassification(submission);
      await this.ensureGroupClassification(tx, submission, govRegOn);
      this.assertClassificationSet(submission.partner);
      // §6.6 (flag ON): an outlet whose effective GSTIN is present cannot be approved as UNREGISTERED.
      const govRegBlock = await this.govRegApprovalBlock(submission, govRegOn, tx);
      if (govRegBlock) throw new BadRequestException(govRegBlock);
      // Owner D1: the GSTIN this approval makes live (staged proposal first, null = cleared / none), recorded on the
      // APPROVED status-history row for flag-ON tenants. `undefined` = flag OFF → nothing recorded (rows unchanged).
      let approvedGstinRecord: string | null | undefined;
      // Audit round 2 #4 / round 3 #4: the registration number is re-validated at approval with the authoritative
      // departure rule (standalone when departing). The args are resolved here (reads only); the LOCKED check runs
      // after the re-KYC apply's identity locks — one global lock order: partner row → identity → registration no.
      let govRegUniqArgs: GovRegUniquenessArgs | null = null;
      if (govRegOn && submission.partner) {
        const live = (submission.partner as unknown as { gstNumber?: string | null }).gstNumber ?? null;
        approvedGstinRecord = validGstinOrNull(effectiveGstinOf(submission.proposedPartner, live));
        govRegUniqArgs = await this.govRegUniquenessArgsAtApproval(tx, submission);
      }

      // Conditional flip — race hardening (§6 NIT #5): only one concurrent writer
      // can win; count===0 means we lost the race → skip side-effects.
      const { count } = await tx.kycSubmission.updateMany({
        where: { id: submissionId, status: 'PENDING_GIFSY' },
        data: { status: 'APPROVED', approvedAt: now },
      });
      if (count === 0) {
        return { outcome: 'skipped' };
      }

      // ── RE-KYC APPLY (stage-at-approval model) ────────────────────────────
      // A re-KYC stages its proposed identity/payout changes on KycSubmission.proposedPartner and
      // NEVER mutates the live ChannelPartner at draft time. APPROVAL is the ONLY place those
      // proposed values are written to the partner — so an already-approved partner never carries
      // unverified re-KYC values, even briefly. The AUTHORITATIVE lock + group-uniqueness run HERE
      // (create()'s check was a non-authoritative early-UX hint); any violation THROWS → the whole
      // approval tx rolls back → the re-KYC is NOT approved and the partner is left untouched.
      // Runs BEFORE the login-phone-sync below so that block reads the freshly-applied contact phone.
      if (submission.partnerId && submission.partner && submission.proposedPartner) {
        // VPA SAFEGUARD — what this re-KYC does to the payout columns (effectiveProposedPayout, the SAME
        // helper the reviewer overlay/detail use):
        //  • NEW draft with an explicit `payoutRail` (the rep set a routing field of that rail) that is
        //    COMPLETE merged over the LIVE partner: write the staged rail's fields and clear the OTHER
        //    rail; that rail is excluded from the uniqueness lock/check below (it will not exist).
        //  • NO payoutRail: nothing inferred, nothing cleared. A LEGACY draft's staged payout keys are
        //    kept only where the outlet's re-KYC flags (outlets[0].reKycFlags — still set until this
        //    approval clears them) say the rep could edit them; no field flags → unchanged write-back.
        //
        // F2 (race): never decide from the UNLOCKED snapshot `submission.partner` (loaded before this
        // point — a concurrent redemption self-capture can rewrite the payout columns / status in
        // between). Row-lock the partner FOR UPDATE inside this approval tx and read the payout routing
        // columns + paymentDetailsStatus FROM THE LOCKED ROW; every payout decision below (rail
        // completeness, the other-rail clear, the VERIFIED rule) uses these values. The lock is held to
        // commit, so the write below cannot interleave with a capture (whose own write is conditioned on
        // the values its gate read — partner.service capturePayoutDetails, F3).
        // A lock-conflict abort (P2034 / Postgres 40P01 deadlock / 40001) on the payout lock steps
        // below (partner row lock, identity advisory locks, the partner write) → the SAME clean 409 as
        // the payout-changed refusal, never a raw 500. Lock order = partner row FIRST, identity locks
        // SECOND (partner.service capturePayoutDetails takes them in the same order).
        const lockStep = <T>(p: Promise<T>): Promise<T> =>
          p.catch((e: unknown) => {
            if (isLockConflictError(e)) throw new ConflictException(PAYOUT_CHANGED_AFTER_SUBMIT_MESSAGE);
            throw e;
          });
        const lockedRows = await lockStep(
          tx.$queryRaw<
            Array<{
              upiId: string | null;
              bankAccountNumber: string | null;
              ifscCode: string | null;
              paymentDetailsStatus: string | null;
            }>
          >`SELECT "upiId", "bankAccountNumber", "ifscCode", "paymentDetailsStatus"::text AS "paymentDetailsStatus"
          FROM channel_partners WHERE id = ${submission.partnerId} FOR UPDATE`,
        );
        const lockedPayout = lockedRows?.[0];
        if (!lockedPayout) throw new NotFoundException('Outlet not found');
        const rawProposed = submission.proposedPartner as Record<string, unknown>;
        // Government Registration Document staged keys (§6.1) — both false/null for every legacy proposal.
        const govRegStaged = proposedGovRegKeys(submission.proposedPartner);
        // FIX 2 ("changed, not just vanished"): a routing value the draft CARRIED from the live partner
        // (a LOCKED field completing the staged rail — recorded as proposal.payoutCarried at create)
        // that now DIFFERS on the locked row means the outlet's payout details changed after this KYC
        // was submitted (e.g. a self-capture replaced the IFSC). Applying the staged account over the
        // new IFSC would route money to a beneficiary nobody reviewed → refuse the WHOLE approval (409,
        // tx rolls back). Legacy drafts without payoutCarried → no check (unchanged behaviour).
        if (payoutCarriedChanged(rawProposed, lockedPayout)) {
          throw new ConflictException(PAYOUT_CHANGED_AFTER_SUBMIT_MESSAGE);
        }
        // Approval race (owner 2027-01-01): this re-KYC captured payment because NOTHING (usable) was on file; a payout
        // saved on the partner since then (e.g. a redemption self-capture) must never be silently overwritten → refuse.
        if (payoutOnFileChangedSinceSubmit(rawProposed, lockedPayout)) {
          throw new ConflictException(PAYOUT_CHANGED_AFTER_SUBMIT_MESSAGE);
        }
        const payout = effectiveProposedPayout(rawProposed, submission.partner.outlets[0]?.reKycFlags, {
          ...(submission.partner as unknown as Record<string, unknown>),
          upiId: lockedPayout.upiId,
          bankAccountNumber: lockedPayout.bankAccountNumber,
          ifscCode: lockedPayout.ifscCode,
        });
        // F2: a staged explicit rail that is INCOMPLETE over the LOCKED live partner means the outlet's
        // payout details changed after this KYC was submitted (e.g. a locked IFSC vanished via a
        // self-capture). Never silently drop it (the old FIX-B path) — the reviewer approved something
        // that can no longer be applied as seen. Refuse the WHOLE approval (409 → tx rolls back: status
        // flip, identity, address — nothing is approved). The bulk Excel commit surfaces it as the row's error.
        if (resolveProposedPayoutRail(rawProposed) != null && payout.rail == null) {
          throw new ConflictException(PAYOUT_CHANGED_AFTER_SUBMIT_MESSAGE);
        }
        const proposed = payout.proposal;
        const payoutRail = payout.rail;
        const asStr = (v: unknown): string | undefined =>
          typeof v === 'string' && v.length > 0 ? v : undefined;
        const clientId = submission.partner.clientId;
        // The outlet's group (parentId) for the group-aware uniqueness check. A re-KYC partner owns
        // exactly the outlet under review; the loaded primary outlet carries its group key.
        const ourParentId = submission.partner.outlets[0]?.parentId ?? null;
        // M1: when this approval WRITES a UPI, read the settings UNCACHED so a just-enabled UPI
        // uniqueness policy is never skipped from a stale per-instance cache.
        const writesUpi = payoutRail !== 'bank' && normalizeIdentityValue('upi', asStr(proposed.upiId)) != null;
        const { uniquenessPolicy } = writesUpi
          ? await this.tenantSettings.getEffectiveSettings(clientId, { fresh: true })
          : await this.tenantSettings.getEffectiveSettings(clientId);

        // GROUP-LEAVE via re-KYC (Wave-4, Option A) — recomputed AUTHORITATIVELY here against the
        // LIVE group PAN (not the draft-time value): a grouped child whose proposed PAN != the group's
        // canonical PAN is departing. When departing we validate the proposed identity as a STANDALONE
        // shop (`effectiveParentId = null`) — this skips the pan-group-mismatch throw AND still enforces
        // that the new PAN/GST/bank/UPI don't collide with any outlet OUTSIDE (a collision throws
        // ConflictException → the whole approval tx rolls back → never a half-apply). We then DETACH the
        // outlet from the group (parentId=null) in this SAME tx after applying the identity/address (the
        // `outlet_group_id_sync` DB trigger clears groupId). A NON-departure approval is unchanged.
        const isDeparture = await this.isGroupDeparture(
          tx,
          clientId,
          ourParentId,
          asStr(proposed.panNumber),
          submission.partnerId,
        );
        const effectiveParentId = isDeparture ? null : ourParentId;

        // (i) PHONE re-validation. checkGroupUniqueness does NOT cover phone. If the proposed
        // contact phone changed since the draft, re-assert availability at approval (another KYC
        // could have claimed it in the window) so applying a now-taken number fails CLEANLY (a
        // 400 → tx rollback → re-KYC not approved, partner untouched) instead of a raw error.
        const proposedPhone = asStr(proposed.phone);
        if (
          proposedPhone &&
          this.phoneLast10(proposedPhone) !== this.phoneLast10(submission.partner.phone ?? '')
        ) {
          // Use effectiveParentId so a DEPARTING shop that also changes its phone is validated
          // STANDALONE (a phone shared with the group it is leaving must now be distinct), not
          // against the group it is exiting.
          await this.assertPhoneAvailable(clientId, proposedPhone, submission.partnerId, {
            ourParentId: effectiveParentId,
            phoneEnforced: uniquenessPolicy.phone,
          });
        }

        // (ii) AUTHORITATIVE identity lock + group-uniqueness on the PROPOSED values.
        const identityDetails = {
          gstNumber: asStr(proposed.gstNumber) ?? null,
          panNumber: asStr(proposed.panNumber) ?? null,
          bankAccountNumber: payoutRail === 'upi' ? null : (asStr(proposed.bankAccountNumber) ?? null),
          upiId: payoutRail === 'bank' ? null : (asStr(proposed.upiId) ?? null),
        };
        await lockStep(acquireIdentityLocks(tx, { clientId, details: identityDetails, policy: uniquenessPolicy }));
        const violation = await checkGroupUniqueness(tx, {
          clientId,
          // Departure → validate as STANDALONE (effectiveParentId=null) so the changed PAN is allowed
          // AND the new identity is proven collision-free against every outlet outside the group.
          ourParentId: effectiveParentId,
          details: identityDetails,
          policy: uniquenessPolicy,
          exceptPartnerId: submission.partnerId,
        });
        if (violation) throw new ConflictException(violation.message);

        // (iii) APPLY the proposed patch to the live partner. `undefined` (an absent JSON key) leaves
        // that field untouched — the exact semantics of the old draft-time in-place update.
        // WRITE-SIDE NORMALIZATION: the uniqueness identity fields (gst/pan/bank/upi) are persisted
        // through the SAME `normalizeIdentityValue` used by the lock/check above (:4634-4635), so the
        // stored value equals its canonical form (PAN/GST upper, UPI lower, bank trimmed). A re-KYC
        // staged with a mixed-case UPI BEFORE this normalizer change, approved AFTER, would otherwise
        // persist the raw mixed-case value while the check compared lowercase → divergence. A
        // normalized-empty value maps to `undefined` (not null) to preserve "undefined = untouched".
        // paymentDetailsStatus (owner decision): when this approval actually WRITES a payout rail
        // (payout.rail non-null ⇔ the staged chosen rail is COMPLETE merged over the live partner — the
        // same condition under which the other rail is cleared) AND the partner is currently
        // NEEDS_RECAPTURE / UNVERIFIED, promote it to VERIFIED: the reviewer approved the visible
        // proposed details, which counts as verification. Without this a stale "needs re-capture" mark
        // would let the partner's redemption self-capture (partner.service capturePayoutDetails gate)
        // overwrite reviewer-approved details. Never touched otherwise — no rail written (incl. an
        // incomplete rail, payout-locked or legacy drafts) or already VERIFIED → status unchanged.
        // F1: ONLY when EVERY routing field of the rail is in the STAGED proposal (rep-entered, hence
        // visible to the reviewer). A rail completed from a LOCKED live value (e.g. account number
        // staged, IFSC carried from the partner) is still written, but its approval does not verify the
        // beneficiary → status unchanged. The status is the LOCKED row's (F2), never the snapshot's.
        const liveStatus = lockedPayout.paymentDetailsStatus;
        const verifiesPayout =
          payoutRail != null &&
          isPayoutRailFullyStaged(payoutRail, rawProposed) &&
          (liveStatus === PaymentDetailsStatus.NEEDS_RECAPTURE || liveStatus === PaymentDetailsStatus.UNVERIFIED);
        await lockStep(tx.channelPartner.update({
          where: { id: submission.partnerId },
          data: {
            businessName: asStr(proposed.businessName),
            ownerName: asStr(proposed.ownerName),
            phone: asStr(proposed.phone),
            // §6.1: a PRESENT `gstNumber: null` (staged only by a flag-ON re-KYC to a non-GST registration
            // document) CLEARS the GSTIN; legacy proposals never contain null → unchanged ("absent = untouched").
            gstNumber: govRegStaged.clearsGst
              ? null
              : (normalizeIdentityValue('gst', asStr(proposed.gstNumber)) ?? undefined),
            panNumber: normalizeIdentityValue('pan', asStr(proposed.panNumber)) ?? undefined,
            // §6.1: the staged GST Registration Type, AFTER the group lock (the in-memory value the gates checked).
            ...(govRegStaged.gstRegistrationType && submission.partner.gstRegistrationType
              ? { gstRegistrationType: submission.partner.gstRegistrationType }
              : {}),
            bankName: asStr(proposed.bankName),
            bankAccountNumber: normalizeIdentityValue('bank', asStr(proposed.bankAccountNumber)) ?? undefined,
            bankAccountHolder: asStr(proposed.bankAccountHolder),
            ifscCode: asStr(proposed.ifscCode),
            upiId: normalizeIdentityValue('upi', asStr(proposed.upiId)) ?? undefined,
            // Present key (value or explicit null) → written; absent key → untouched.
            upiCaptureMethod:
              'upiCaptureMethod' in proposed ? asUpiCaptureMethod(proposed.upiCaptureMethod) : undefined,
            paymentMode: asStr(proposed.paymentMode),
            // EXCLUSIVE RAIL: setting UPI nulls the bank rail; setting bank nulls the UPI rail. Spread
            // LAST so a stale pinned value for the other rail in the proposal can never survive.
            // Payout-ROUTING columns only — KYC document / cheque evidence (incl. the redemption
            // payoutChequeFileKey) is untouched. Empty when no rail is set (legacy / payout-locked).
            ...payout.clears,
            ...(verifiesPayout ? { paymentDetailsStatus: PaymentDetailsStatus.VERIFIED } : {}),
          },
        }));

        // (iv) APPLY the staged OUTLET ADDRESS (stage-at-approval, same model as the identity/payout
        // fields above). The submitted address lives on the Outlet, not the ChannelPartner; a re-KYC
        // stages it on proposedPartner at draft and it is written to the PRIMARY outlet ONLY here.
        // outlets[0] is the primary outlet (loaded isPrimary-first). This runs in the SAME tx as —
        // and AFTER — the identity apply, so a uniqueness violation above (which throws before the
        // partner update) rolls the whole tx back and leaves the address untouched too (atomic). An
        // absent/empty proposed key leaves that column untouched (asStr → undefined), matching the
        // identity apply's "undefined = untouched" semantics; a brand-new outlet stages no address.
        const addressData = {
          addressLine1: asStr(proposed.addressLine1),
          city: asStr(proposed.city),
          state: asStr(proposed.state),
          pincode: asStr(proposed.pincode),
        };
        const primaryOutletId = submission.partner.outlets[0]?.id;
        if (primaryOutletId && Object.values(addressData).some((v) => v !== undefined)) {
          await tx.outlet.update({ where: { id: primaryOutletId }, data: addressData });
        }

        // (v) GROUP DETACH (Wave-4, Option A). When this re-KYC is a departure, clear the outlet's
        // parentId in the SAME tx — AFTER the standalone identity + address apply above — so the new
        // identity and the group-leave commit ATOMICALLY (a uniqueness violation earlier threw before
        // this point → the whole tx rolls back → the outlet stays grouped with its old identity). The
        // `outlet_group_id_sync` DB trigger auto-clears channel_partners.groupId when parentId→NULL, so
        // we do NOT touch groupId manually. If the departing child was the group's last member, its
        // parent simply becomes a childless (dormant) parent — no special handling (never deleted).
        if (isDeparture && primaryOutletId) {
          // (v.a) LOGIN PROVISIONING for a LOGIN-LESS departing shop (audit MED-1). A group's siblings
          // are login-less (`ChannelPartner.userId = null`), reachable ONLY via the group login's
          // picker (filtered by `groupId = own.groupId`). Once such a sibling LEAVES the group, no login
          // can reach it — not the old group's login (it left), and not its own (it has none). So a
          // login-less departing shop MUST get its OWN login here, or it becomes an orphaned standalone
          // outlet with a live wallet and no way in. An own-login partner (`userId != null`) keeps its
          // login unchanged — no provisioning.
          if (submission.partner.userId == null) {
            // Effective contact phone after the identity apply (proposed phone if it changed, else the
            // current partner phone — matching what step (iii) actually wrote).
            const departurePhone = asStr(proposed.phone) ?? submission.partner.phone ?? '';

            // A login-less shop can only get a login on a phone NO OTHER User holds — `User @@unique
            // ([clientId, phone])` means the SHARED group phone can never back a second login. This is
            // the PRIMARY guard and gives the clear, actionable error. It ALSO closes the phone-policy-
            // OFF gap: step (i)'s phone re-check is skipped when the phone is unchanged, so a login-less
            // sibling departing while KEEPING the shared group phone would otherwise slip through — but
            // that phone is still held by the group's login User, so this catches it. Fail-closed → the
            // whole approval tx rolls back, the shop stays grouped and reachable.
            const phoneTaken = await tx.user.findFirst({
              // Only an ACTIVE user reserves a phone (deactivate-frees-phone feature) — a
              // deactivated holder's freed number is available for the departing shop's login.
              where: { clientId, phone: { endsWith: this.phoneLast10(departurePhone) }, deletedAt: null, status: 'ACTIVE' },
              select: { id: true },
            });
            if (phoneTaken) {
              throw new ConflictException(
                'A shop leaving its group needs its own contact number to sign in — change the phone in this re-KYC.',
              );
            }
            // Belt-and-suspenders: also run the STANDALONE (ourParentId=null) availability check — the
            // same gate a genuinely-standalone outlet's phone passes (employee-clash always blocks;
            // no group-sibling exemption). After the User check above passes this never blocks a valid
            // distinct phone, but keeps the departing shop held to the exact standalone phone contract.
            await this.assertPhoneAvailable(clientId, departurePhone, submission.partnerId, {
              ourParentId: null,
              phoneEnforced: uniquenessPolicy.phone,
            });

            // Provision the departing shop's OWN login IN THIS TX — mirrors create()'s owner-User
            // creation + the shared outlet-type→owner-role derivation (deriveOwnerRole). The KYC is
            // being APPROVED right now, so the login is created ACTIVE (create()'s brand-new owner
            // starts PENDING and is flipped ACTIVE by the login-sync block below; here we start ACTIVE
            // directly since there is no prior PENDING owner row to flip).
            const typeRow = await tx.outlet.findUnique({
              where: { id: primaryOutletId },
              select: { outletType: { select: { code: true } } },
            });
            const departingOwner = await tx.user.create({
              data: {
                clientId,
                phone: departurePhone,
                name: submission.partner.ownerName ?? '',
                role: this.deriveOwnerRole(typeRow?.outletType?.code),
                status: 'ACTIVE',
              },
              select: { id: true },
            });
            await tx.channelPartner.update({
              where: { id: submission.partnerId },
              data: { userId: departingOwner.id },
            });
            // Keep the in-memory partner coherent so the login-sync block BELOW targets the NEW owner
            // (not the submitting rep via its `userId ?? submission.userId` fallback) and sees the
            // phone as already in sync (no spurious session-revoke). The user was created ACTIVE, so
            // that block's `user.update({ status: 'ACTIVE' })` is a harmless no-op.
            submission.partner.userId = departingOwner.id;
          }

          await tx.outlet.update({ where: { id: primaryOutletId }, data: { parentId: null } });
        }
      }

      // Round 3 #4: the authoritative registration-number check, AFTER the identity locks (global lock order). A clash
      // throws the §5.3 400 → the whole approval tx rolls back (status flip, identity, address — nothing approved).
      if (govRegUniqArgs) await withGovRegLockRetry(assertGovRegistrationUnique(tx, govRegUniqArgs));

      // Activate the OUTLET OWNER — NOT the submitter. For sales-assisted KYC the
      // submitter (submission.userId) is the REP, whose login must stay as-is;
      // the account that becomes login-able is the outlet owner = the submission's
      // partner's user. For self-enrolment partner.userId === submission.userId so
      // behavior is unchanged. Legacy rows with no partner fall back to the
      // submitter (no regression).
      const ownerUserId = submission.partner?.userId ?? submission.userId;

      // Login-identity change on approval: a re-KYC may have updated the partner's
      // number on the ChannelPartner (the contact phone). On approval the LOGIN phone
      // officially moves to that number — sync User.phone (the OTP login identity) and
      // REVOKE the partner's existing sessions so the old number can no longer log in
      // and they must re-authenticate on the new one (owner decision). A first-time
      // approval is a no-op here (the owner User was created with the same number, and
      // it has no sessions yet). Mirrors the admin user-edit "force re-login on phone
      // change" guarantee, which partners previously lacked.
      const ownerRow = await tx.user.findUnique({
        where: { id: ownerUserId },
        select: { phone: true, clientId: true },
      });
      const partnerRow = submission.partnerId
        ? await tx.channelPartner.findUnique({
            where: { id: submission.partnerId },
            select: { phone: true },
          })
        : null;
      const newPhone = partnerRow?.phone;
      let loginPhoneChanged = false;
      if (newPhone && ownerRow && newPhone !== ownerRow.phone) {
        // Never create two users sharing one login number in a tenant (the small
        // submit→approval window could let another account claim it). If taken, keep
        // the existing login and log it — the contact number still updated.
        const clash = await tx.user.findFirst({
          // Only an ACTIVE user reserves a phone (deactivate-frees-phone feature) — a
          // deactivated holder does not block syncing the login phone to the new number.
          where: { clientId: ownerRow.clientId, phone: newPhone, deletedAt: null, status: 'ACTIVE', id: { not: ownerUserId } },
          select: { id: true },
        });
        if (clash) {
          this.logger.warn(
            `KYC approval: login-phone sync skipped for user ${ownerUserId} — ${newPhone} already in use in tenant ${ownerRow.clientId}`,
          );
        } else {
          loginPhoneChanged = true;
        }
      }

      // Guard the ACTIVE-maker: approval flips the owner to ACTIVE, which now hits the partial
      // unique index (WHERE status='ACTIVE'). If ANOTHER active user already holds the owner's
      // effective phone (e.g. an admin created an active account on this number while the KYC
      // owner sat PENDING_VERIFICATION), the raw index P2002 would 500 and leave the outlet
      // permanently un-approvable. Pre-check and block with a clear message so the approver
      // resolves the conflict; the try/catch below is the race backstop.
      const effectivePhone = loginPhoneChanged && newPhone ? newPhone : ownerRow?.phone;
      if (ownerRow && effectivePhone) {
        const activeClash = await tx.user.findFirst({
          where: {
            clientId: ownerRow.clientId,
            phone: effectivePhone,
            status: 'ACTIVE',
            id: { not: ownerUserId },
          },
          select: { id: true },
        });
        if (activeClash) {
          throw new BadRequestException(
            "Cannot approve — the owner's phone number is already in use by another active user. Deactivate that user or change the phone before approving.",
          );
        }
      }

      try {
        await tx.user.update({
          where: { id: ownerUserId },
          data: { status: 'ACTIVE', ...(loginPhoneChanged && newPhone ? { phone: newPhone } : {}) },
        });
      } catch (e) {
        if (isActivePhoneConflict(e)) {
          throw new BadRequestException(
            "Cannot approve — the owner's phone number is already in use by another active user. Deactivate that user or change the phone before approving.",
          );
        }
        throw e;
      }
      if (loginPhoneChanged) {
        // AUTHORITATIVE (1b): STAMP BEFORE REVOKE. The owner's login identity (phone) just
        // changed, so every session of the OLD identity must die AND no concurrent refresh
        // may mint a surviving successor of it. NOTE (S2, 2026-11-19): the stamp is written
        // INSIDE this interactive transaction, so it is invisible to other sessions until
        // commit — a refresh's post-mint re-read alone could miss it. The race is closed by
        // auth.service.refreshToken taking a FOR SHARE lock on the user row inside its
        // claim+mint transaction: our stamp UPDATE either makes that refresh wait for our
        // commit and then refuse (predecessor.createdAt < stamp), or waits for the refresh to
        // commit first so its successor is inside the sweep's snapshot below. Keep the order
        // user-stamp → session-sweep (same lock order as refresh: no deadlock).
        await tx.user.update({
          where: { id: ownerUserId },
          data: { sessionsInvalidBefore: now },
        });
        await tx.userSession.updateMany({
          where: { userId: ownerUserId, revokedAt: null },
          data: { revokedAt: now },
        });
        this.logger.log(`KYC approval: login phone changed for user ${ownerUserId} → sessions revoked`);
      }

      // Create wallet if not exists.
      // Gated on !isParent (defense-in-depth): a parent owner never gets a spendable
      // wallet or an activated outlet. Parents are approved via ParentsService and never
      // reach this path, so this is insurance, not a live branch.
      if (submission.partnerId && !submission.partner?.isParent) {
        const existingWallet = await tx.wallet.findFirst({
          where: { partnerId: submission.partnerId },
        });
        if (!existingWallet) {
          // Employee Rewards Phase 1 — link the unified account owner at wallet birth.
          const accountId = await ensureOutletAccount(tx, submission.partnerId);
          await tx.wallet.create({ data: { partnerId: submission.partnerId, accountId } });
        }
        // HELD OPENING BALANCES (client migration): NOT applied in this transaction (fix round 2026-11-21) — the
        // caller runs it right AFTER this approval commits, in its own transaction (applyHeldAfterCommit), so a
        // held-balance error or slowness can never fail or slow the approval. The periodic sweep is the backstop.
        heldPartner = {
          partnerId: submission.partnerId,
          clientId:
            submission.partner?.clientId ??
            (await tx.channelPartner.findUniqueOrThrow({ where: { id: submission.partnerId }, select: { clientId: true } })).clientId,
        };

        // Activate the owning partner's outlet(s). Outlets are created PENDING
        // (isActive=false, see admin-outlets buildOutletCreate); KYC approval is the
        // event that brings them live so they become visible to targets/credits/payouts.
        // KYC owns this side-effect (distinct from the admin-outlets upsert path). Scope:
        //   - partnerId match (the approved partner's outlets only)
        //   - deletedAt: null (never resurrect a soft-deleted outlet)
        //   - kycIntent != NOT_INTERESTED (an outlet the agent explicitly declined stays
        //     deactivated — notInterested() set isActive=false deliberately)
        // Tenant-safe: outlets are reached via partnerId, and the partner itself was
        // already tenant-resolved by the submission load.
        await tx.outlet.updateMany({
          where: {
            partnerId: submission.partnerId,
            deletedAt: null,
            // kycIntent is nullable — a freshly-created outlet awaiting KYC has it NULL.
            // Prisma's `{ not: 'X' }` compiles to `<> 'X'`, which is NULL (not TRUE) for
            // NULL rows, so a bare `not` would SILENTLY EXCLUDE the common null-intent
            // outlets (approval no-op). Match null OR not-declined explicitly. NOTE: a
            // PARKED outlet (admin bulk "removed from queue") DOES match here — approval is
            // the authority, so approving its KYC promotes it to live AND clears the park
            // (see the kycIntent clear below); it must never end up active-but-still-PARKED.
            OR: [{ kycIntent: null }, { kycIntent: { not: 'NOT_INTERESTED' } }],
          },
          // reKycFlags: DbNull — CLEAR any re-KYC request on approval. A re-KYC (bulk-flag
          // upload, field rejection, or manual trigger) sets Outlet.reKycFlags; approval is
          // the event that RESOLVES it. Without this, isReKycPending() stays true forever, so
          // the outlet would read as RE_KYC_REQUIRED post-approval and the wizard would stay
          // locked to the flagged fields permanently.
          // kycIntent/By/At cleared too: approval promotes a PARKED outlet to live and MUST
          // un-park it — otherwise it would be active yet hidden from its rep (NOT_PARKED
          // filter) and mislabeled "Parked". The matched set is only null- or PARKED-intent
          // (NOT_INTERESTED is excluded above), so blanket-clearing to null is a no-op for
          // normal outlets and an un-park for a parked one.
          data: {
            isActive: true,
            reactivatedAt: now,
            reKycFlags: Prisma.DbNull,
            kycIntent: null,
            kycIntentBy: null,
            kycIntentAt: null,
          },
        });
      }

      // Audit + history.
      await tx.kycStatusHistory.create({
        data: {
          kycSubmissionId: submissionId,
          fromStatus: 'PENDING_GIFSY',
          toStatus: 'APPROVED',
          changedByUserId: actorId,
          notes:
            source === 'EXCEL'
              ? 'Bulk Excel approval — all 7 fields APPROVED'
              : 'Portal single-record approval — all 7 fields APPROVED',
          metadata: {
            stage: 'GIFSY',
            source: sourceLabel,
            // Owner D1 (flag-ON tenants only): the EFFECTIVE GSTIN this approval made live (null = none) — the durable
            // record group-gstin.ts reads to order a group's GSTIN sources by approval. Absent for flag-OFF tenants.
            ...(approvedGstinRecord !== undefined ? { [APPROVED_GSTIN_META_KEY]: approvedGstinRecord } : {}),
          },
        },
      });
      await tx.auditLog.create({
        data: {
          action: 'APPROVE',
          entityType: 'KYC_SUBMISSION',
          entityId: submissionId,
          actorId,
          oldValues: { status: 'PENDING_GIFSY' },
          newValues: { status: 'APPROVED' },
          metadata: { stage: 'GIFSY', source: sourceLabel, submissionId, userId: submission.userId },
        },
      });

      // Return the notification intent — the caller enqueues it AFTER the tx commits
      // (audit B1: enqueuing here would persist on a separate connection and could
      // survive a rolled-back approval).
      return {
        outcome: 'approved',
        heldPartner,
        notification: {
          userId: submission.userId,
          event: 'KYC_APPROVED',
          body: 'Your KYC has been approved.',
          // The owner-WhatsApp fields ride along in `variables` so the single
          // canonical notify() KYC_APPROVED hook can fire the WhatsApp send. The
          // recipient is the OUTLET OWNER (partner.ownerName/phone = KYC contact),
          // NOT the submitting rep. programName = the partner's primary outlet.
          variables: {
            name: submission.user.name ?? submission.user.phone,
            whatsappClientId: submission.partner?.clientId,
            whatsappOwnerName: submission.partner?.ownerName,
            whatsappOwnerPhone: submission.partner?.phone,
            whatsappProgramName: submission.partner?.outlets[0]?.programName ?? null,
          },
          phone: submission.user.phone ?? undefined,
        },
      };
    }

    if (bridgeResult.next === 'RE_UPLOAD_REQUIRED') {
      // Resolve the primary outlet FIRST — we must set reKycFlags, so if there is no
      // outlet we THROW (rolling back the whole tx) rather than flip status without the
      // flags that tell the partner what to fix (audit S1: no half-commit). The caller
      // counts the thrown row as 'error' and the status is never mutated.
      const primaryOutlet = submission.partner?.outlets[0] ?? null;
      if (!primaryOutlet) {
        // No active primary outlet to carry the reKycFlags. Fail with a clean 409
        // (not a raw Error → 500) and DO NOT leak the internal submission id or the
        // partner's internal field list in the client-facing message. The rejected
        // fields + submissionId are still recorded in the thrown context via the
        // status/audit rows? No — we throw BEFORE the status flip, so the whole tx
        // rolls back (audit S1: no half-commit). Operators see detail in server logs.
        throw new ConflictException(
          'Cannot record re-upload: this submission has no active outlet to attach the re-KYC flags to. Activate the outlet first.',
        );
      }

      // Round 3 #6: the flag (it widens GST_DOCUMENT's flags) is read ONCE, only when GST_DOCUMENT was rejected, and
      // BEFORE the status flip — a read failure is a clear 503 with nothing written.
      const govRegOnReject =
        bridgeResult.rejectedFields.includes('GST_DOCUMENT') && submission.partner
          ? await this.govRegFlagFor(submission.partner.clientId)
          : false;

      // Conditional flip — race hardening; count===0 means a concurrent writer won.
      const { count } = await tx.kycSubmission.updateMany({
        where: { id: submissionId, status: 'PENDING_GIFSY' },
        data: { status: 'RE_UPLOAD_REQUIRED' },
      });
      if (count === 0) {
        return { outcome: 'skipped' };
      }

      // Build the reKycFlags update: set all booleans for the rejected fields.
      const flagsUpdate: Record<string, boolean> = {};
      for (const rejectedField of bridgeResult.rejectedFields) {
        // §6.2: flag-ON record tenant → rejecting GST_DOCUMENT also reopens gstNumber + panNumber.
        for (const flag of reKycFlagsForField(rejectedField, govRegOnReject)) {
          flagsUpdate[flag] = true;
        }
      }

      // Merge into existing reKycFlags (if any) — last-write-wins per flag.
      const existing = (primaryOutlet.reKycFlags ?? {}) as Record<string, boolean>;
      const merged: Prisma.InputJsonValue = { ...existing, ...flagsUpdate };

      await tx.outlet.update({
        where: { id: primaryOutlet.id },
        data: { reKycFlags: merged },
      });

      // Audit + history.
      await tx.kycStatusHistory.create({
        data: {
          kycSubmissionId: submissionId,
          fromStatus: 'PENDING_GIFSY',
          toStatus: 'RE_UPLOAD_REQUIRED',
          changedByUserId: actorId,
          notes: `${source === 'EXCEL' ? 'Bulk Excel' : 'Portal'} — rejected fields: ${bridgeResult.rejectedFields.join(', ')}`,
          metadata: {
            stage: 'GIFSY',
            source: sourceLabel,
            rejectedFields: bridgeResult.rejectedFields,
            outletId: primaryOutlet.id,
          },
        },
      });
      await tx.auditLog.create({
        data: {
          action: 'REJECT',
          entityType: 'KYC_SUBMISSION',
          entityId: submissionId,
          actorId,
          oldValues: { status: 'PENDING_GIFSY' },
          newValues: { status: 'RE_UPLOAD_REQUIRED' },
          metadata: {
            stage: 'GIFSY',
            source: sourceLabel,
            rejectedFields: bridgeResult.rejectedFields,
            outletId: primaryOutlet.id,
          },
        },
      });

      // Notification intent — enqueued post-commit by the caller (audit B1).
      // TODO(P3.6): also notify the assigned sales owner (SalesUserAssignment lookup);
      // for now the partner (submission.userId) is told what to re-upload.
      return {
        outcome: 'reupload',
        notification: {
          userId: submission.userId,
          event: 'KYC_RE_UPLOAD_REQUIRED',
          body: `Your KYC requires re-upload for: ${bridgeResult.rejectedFields.join(', ')}`,
          variables: {
            name: submission.user.name ?? submission.user.phone,
            rejectedFields: bridgeResult.rejectedFields.join(', '),
          },
          phone: submission.user.phone ?? undefined,
        },
      };
    }

    // PENDING_GIFSY — partial progress recorded, no status change.
    return { outcome: 'recorded' };
  }

  /**
   * Commit one submission's field updates inside its own transaction.
   * Per §6: re-assert PENDING_GIFSY, upsert items, evaluate, branch.
   *
   * Returns the per-submission outcome.  Throws on unrecoverable DB error
   * so the caller can count it as 'error' without halting the batch.
   */
  private async commitSubmissionVerification(
    user: JwtPayload,
    submissionId: string,
    fields: KycVerifyUpdate['fields'],
    now: Date,
  ): Promise<CommitOutcome> {
    return this.prisma.$transaction(async (tx) => {
      // ── (a) Re-load + re-assert PENDING_GIFSY (idempotency guard) ─────────
      const submission = await tx.kycSubmission.findFirst({
        where: {
          id: submissionId,
          status: 'PENDING_GIFSY',
          ...this.kycTenantFilter(user),
        },
        include: {
          user: true,
          partner: {
            include: {
              // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
              outlets: {
                where: { deletedAt: null },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                take: 1,
              },
            },
          },
        },
      });

      // Not PENDING_GIFSY or not in this tenant → skip (idempotent)
      if (!submission) {
        return {
          submissionId,
          outcome: 'skipped' as const,
          detail: 'Submission is no longer PENDING_GIFSY or does not belong to this tenant',
        };
      }

      // ── (b) Upsert KycVerificationItem rows for fields in this update ────
      for (const [rawKey, fieldUpdate] of Object.entries(fields)) {
        const fieldKey = rawKey as KycFieldKey;
        if (!fieldUpdate) continue;
        await tx.kycVerificationItem.upsert({
          where: {
            kycSubmissionId_fieldKey: {
              kycSubmissionId: submissionId,
              fieldKey,
            },
          },
          create: {
            kycSubmissionId: submissionId,
            fieldKey,
            decision: fieldUpdate.decision,
            source: 'EXCEL',
            remark: fieldUpdate.remark ?? null,
            verifiedById: user.sub,
            verifiedAt: now,
          },
          update: {
            decision: fieldUpdate.decision,
            source: 'EXCEL',
            remark: fieldUpdate.remark ?? null,
            verifiedById: user.sub,
            verifiedAt: now,
          },
        });
      }

      // ── (c) Load all 7 items → bridge ─────────────────────────────────────
      const allItems = await tx.kycVerificationItem.findMany({
        where: { kycSubmissionId: submissionId },
        select: { fieldKey: true, decision: true },
      });

      const bridgeResult = evaluateSubmission(allItems, submission);

      // ── (d) Branch on bridge outcome via shared applyBridgeOutcome ────────
      const applied = await this.applyBridgeOutcome(tx, submission, bridgeResult, 'EXCEL', user.sub, now);
      return { submissionId, ...applied };
    });
  }

  // ─── GET /v1/kyc/review-queue ────────────────────────────────────────────────
  /**
   * Returns all PENDING_GIFSY submissions for this tenant with their 7-field
   * verification state (decision + remark + source per field, defaulting missing
   * fields to PENDING). Used by the approvals UI to show queue items with n/7
   * progress dots and per-field status without a detail fetch per row.
   *
   * Reuses the same query shape as reviewDump (primary outlet + partner identity)
   * and the dumpFieldStates helper so the two paths stay in sync.
   */
  async reviewQueue(user: JwtPayload) {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden — Gifsy Admin only');

    const submissions = await this.prisma.kycSubmission.findMany({
      where: { status: 'PENDING_GIFSY', ...this.kycTenantFilter(user) },
      include: {
        // clientId = the record's own tenant — surfaced so the cross-tenant Gifsy
        // queue can label/filter each row by brand (gap #38).
        user: { select: { name: true, phone: true, clientId: true } },
        partner: {
          select: {
            businessName: true,
            ownerName: true,
            phone: true,
            gstNumber: true,
            panNumber: true,
            // Government Registration Document (§6.7 / audit #7): the invoice-GSTIN source needs the type.
            gstRegistrationType: true,
            bankName: true,
            bankAccountNumber: true,
            bankAccountHolder: true,
            ifscCode: true,
            upiId: true,
            upiCaptureMethod: true,
            paymentMode: true,
            // JOB B: drives the hide-unless-VERIFIED payout gate on this emitter.
            paymentDetailsStatus: true,
            // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
              select: {
                outletCode: true,
                // Government Registration Document (§6.7): the group key for the GROUP invoice-GSTIN source.
                parentId: true,
                // VPA safeguard: the re-KYC flags filter a LEGACY draft's locked payout echoes in the overlay
                // (effectiveProposedPayout) exactly as the approval apply does.
                reKycFlags: true,
                name: true,
                addressLine1: true,
                addressLine2: true,
                city: true,
                state: true,
                pincode: true,
                programName: true,
                outletType: { select: { id: true, name: true } },
              },
            },
          },
        },
        verificationItems: {
          select: { fieldKey: true, decision: true, remark: true, source: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Per-tenant outlet-type display labels, scoped to each row's own tenant (Gifsy = cross-tenant).
    const typeDisplayByClient = await this.loadTypeDisplayByClient(submissions.map((s) => s.user.clientId));
    // GIFSY-reject fast-track markers for the whole queue in ONE query (no N+1).
    // D2: only when a tenant in the caller's scope has gifsyRejectFastTrack ON (else no query, no key).
    const fastTrackById = (await this.fastTrackInScope(user))
      ? await loadKycFastTrackMap(this.prisma, submissions.map((s) => s.id))
      : null;

    // Government Registration Document (§4.5 / §6.7): the key per row, decided by THAT row's tenant flag — one
    // flags query + one documents query for the whole queue (+ one group-GSTIN resolve per distinct group of a
    // flag-ON row without its own GSTIN). Rows of flag-OFF tenants carry no key (byte-identical).
    const govRegByRow = await this.govRegistrationForRows(
      submissions.map((s) => ({
        id: s.id,
        clientId: s.user.clientId,
        proposedPartner: s.proposedPartner,
        liveGstNumber: s.partner?.gstNumber ?? null,
        parentId: s.partner?.outlets[0]?.parentId ?? null,
        partnerId: s.partnerId,
        liveType: s.partner?.gstRegistrationType ?? null,
        livePan: s.partner?.panNumber ?? null,
        verificationItems: s.verificationItems,
      })),
      { perRowFlag: true },
    );
    // Round 5: `registrationHoldMessage` (the verifyField / getOne text) for rows that are all-fields-approved yet held
    // at PENDING_GIFSY because another outlet holds their registration number. Cheap by construction: only flag-ON
    // rows whose summary has a non-GST number AND every required field APPROVED are checked (a fully approved row
    // normally leaves the queue, so these are exactly the held rows); no locks. The classification-hold message is NOT
    // computed here — it needs the full per-row group review state (several group lookups per row); it stays on getOne.
    const registrationHoldById = new Map<string, string>();
    for (const s of submissions) {
      const g = govRegByRow.get(s.id);
      const number = g && g.type && !g.isGst ? normalizeGovRegNumber(g.number) : null;
      if (!g?.type || !number || evaluateSubmission(s.verificationItems, s).next !== 'APPROVED') continue;
      let groupId = s.partner?.outlets[0]?.parentId ?? null;
      const prop = s.proposedPartner;
      if (groupId && s.partnerId && prop && typeof prop === 'object' && !Array.isArray(prop)) {
        const pan = (prop as Record<string, unknown>).panNumber as string | null | undefined;
        if (await this.isGroupDeparture(this.prisma, s.user.clientId, groupId, pan, s.partnerId)) groupId = null;
      }
      const msg = await govRegistrationHolderMessage(this.prisma as unknown as Prisma.TransactionClient, {
        clientId: s.user.clientId,
        type: g.type,
        number,
        name: g.name,
        exceptPartnerId: s.partnerId,
        effectiveGroupId: groupId,
      });
      if (msg) registrationHoldById.set(s.id, msg);
    }

    const entries = submissions.map((s) => {
      // Overlay the re-KYC PROPOSED values (stage-at-approval) so the queue shows what's UNDER
      // REVIEW, not the stale live-partner values (which a re-KYC only overwrites at approval).
      // JOB B: null the LIVE payout rails unless VERIFIED (default VERIFIED → unchanged for every
      // existing/KYC-captured record + Deoleo; only redemption-captured-but-unpaid rows hide) BEFORE
      // overlaying — so the rep-entered PROPOSED payout values (R3: what the reviewer approves) still
      // show on an UNVERIFIED partner, while its self-captured live values stay hidden.
      const p = this.overlayProposedIdentity(this.hidePayoutUnlessVerified(s.partner), s.proposedPartner, s.partner);
      const o = p?.outlets[0];
      const typeDisplay = typeDisplayByClient.get(s.user.clientId) ?? EMPTY_TYPE_DISPLAY;
      const holder = p?.bankAccountHolder?.trim().toLowerCase();
      const owner = p?.ownerName?.trim().toLowerCase();

      return {
        submissionId: s.id,
        clientId: s.user.clientId,
        outletCode: o?.outletCode ?? '',
        outletName: o?.name ?? p?.businessName ?? '',
        ownerName: p?.ownerName ?? '',
        mobile: p?.phone ?? s.user.phone ?? '',
        partnerClass:
          (o?.outletType ? labelFor(typeDisplay, o.outletType.id, o.outletType.name) : undefined) ??
          o?.programName ??
          '',
        gstNumber: p?.gstNumber ?? '',
        panNumber: p?.panNumber ?? '',
        address: [o?.addressLine1, o?.addressLine2].filter(Boolean).join(', '),
        city: o?.city ?? '',
        state: o?.state ?? '',
        pincode: o?.pincode ?? '',
        paymentMode: p?.paymentMode ?? '',
        bankName: p?.bankName ?? null,
        accountHolderName: p?.bankAccountHolder ?? null,
        accountNumber: p?.bankAccountNumber ?? null,
        ifscCode: p?.ifscCode ?? null,
        upiId: p?.upiId ?? null,
        upiCaptureMethod: p?.upiCaptureMethod ?? null,
        // R10 — which rail approval will CLEAR ('upi' | 'bank'), or null when nothing on the LIVE
        // partner is actually removed. Computed from the RAW live partner (a rail name, not a value,
        // so it is exposed even when the live values themselves are hidden).
        removedRail: this.removedRailFor(s.partner, s.proposedPartner),
        boardGeo:
          s.boardPhotoLat != null && s.boardPhotoLng != null
            ? { lat: Number(s.boardPhotoLat), lng: Number(s.boardPhotoLng) }
            : null,
        nameMismatch: !!(holder && owner && holder !== owner),
        fields: this.dumpFieldStates(s.verificationItems),
        // { previousSubmissionId, previousRejectedAt } when resubmitted straight to Gifsy, else null.
        ...(fastTrackById ? { fastTrack: fastTrackById.get(s.id) ?? null } : {}),
        ...(govRegByRow.has(s.id) ? { govRegistration: govRegByRow.get(s.id) ?? null } : {}),
        ...(registrationHoldById.has(s.id) ? { registrationHoldMessage: registrationHoldById.get(s.id) } : {}),
      };
    });

    return { entries };
  }

  // ─── GET /v1/kyc/review-dump (export kind `kyc-review-dump`) ─────────────────
  /**
   * Lane A export, ONE PAGE: PENDING_GIFSY submissions in this caller's scope (kycTenantFilter — un-assumed Gifsy =
   * every tenant), oldest first, keyset (createdAt, id) after `after`, with every filled field, signed document links
   * and the per-field Decision/Remark state (so re-export round-trips). The `kyc-review-dump` export kind
   * (exports/kinds/batch1/kyc-dumps.ts) pages through this and streams kycReviewDumpCells() rows; `next` = the
   * keyset of the last row when the page was full, else null.
   */
  async reviewDumpPage(
    user: JwtPayload,
    after: KycExportCursor | null,
    take: number,
    /**
     * Bajaj Sub-D ASM declaration column (set by the export kind only when it is in scope): the API origin for its
     * view-token link. `undefined` → no `asmDeclaration` key on any entry (the established file).
     */
    asmDeclOrigin?: string | null,
  ): Promise<{ entries: KycReviewDumpEntry[]; next: KycExportCursor | null }> {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Gifsy Admin only');

    const base: Prisma.KycSubmissionWhereInput = { status: 'PENDING_GIFSY', ...this.kycTenantFilter(user) };
    const submissions = await this.prisma.kycSubmission.findMany({
      where: after ? { AND: [base, kycExportAfter(after)] } : base,
      take,
      include: {
        user: { select: { name: true, phone: true, clientId: true } },
        partner: {
          select: {
            businessName: true,
            ownerName: true,
            phone: true,
            gstNumber: true,
            panNumber: true,
            // Government Registration Document (§6.7 / audit #7): the invoice-GSTIN source needs the type.
            gstRegistrationType: true,
            bankName: true,
            bankAccountNumber: true,
            bankAccountHolder: true,
            ifscCode: true,
            upiId: true,
            paymentMode: true,
            // JOB B: drives the hide-unless-VERIFIED payout gate on this emitter.
            paymentDetailsStatus: true,
            // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
              select: {
                outletCode: true,
                // Government Registration Document (§6.7): the group key for the invoice-GSTIN source.
                parentId: true,
                // VPA safeguard: the re-KYC flags filter a LEGACY draft's locked payout echoes in the overlay
                // (effectiveProposedPayout) exactly as the approval apply does.
                reKycFlags: true,
                name: true,
                addressLine1: true,
                addressLine2: true,
                city: true,
                state: true,
                pincode: true,
                programName: true,
                outletType: { select: { id: true, name: true } },
              },
            },
          },
        },
        // createdAt: resolveDumpDocuments picks the NEWEST Government Registration Document (§6.7).
        documents: { select: { documentType: true, fileUrl: true, fileKey: true, fileName: true, createdAt: true } },
        verificationItems: { select: { fieldKey: true, decision: true, remark: true, source: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    // Per-tenant outlet-type display labels, scoped to each row's own tenant (Gifsy = cross-tenant).
    const typeDisplayByClient = await this.loadTypeDisplayByClient(submissions.map((s) => s.user.clientId));
    // GIFSY-reject fast-track markers for the page in ONE query (drives the "Routing" column).
    // D2: only when a tenant in the caller's scope has gifsyRejectFastTrack ON (else no query, no key).
    const fastTrackById = (await this.fastTrackInScope(user))
      ? await loadKycFastTrackMap(this.prisma, submissions.map((s) => s.id))
      : null;

    // Government Registration Document (§6.7): when ANY tenant in the caller's scope has the flag ON (decision 14 —
    // the export then shows the new columns for every row), every entry carries its summary; else no key at all.
    const govRegByRow = (await govRegistrationInScope(this.prisma, this.tenant, user))
      ? await this.govRegistrationForRows(
          submissions.map((s) => ({
            id: s.id,
            clientId: s.user.clientId,
            proposedPartner: s.proposedPartner,
            liveGstNumber: s.partner?.gstNumber ?? null,
            parentId: s.partner?.outlets[0]?.parentId ?? null,
            partnerId: s.partnerId,
            liveType: s.partner?.gstRegistrationType ?? null,
            livePan: s.partner?.panNumber ?? null,
            verificationItems: s.verificationItems,
          })),
          { perRowFlag: false },
        )
      : null;

    // Bajaj Sub-D "ASM Declaration" column: which rows' OWN outlet is a Sub-Stockist one (ONE batched read per page;
    // only when the column is on). A read error propagates — the export fails loudly rather than mislabel rows.
    const dumpSsOutlets =
      asmDeclOrigin !== undefined ? await this.substockistOutletIdSet(submissions.map((s) => s.outletId)) : new Set<string>();
    const entries: KycReviewDumpEntry[] = [];
    for (const s of submissions) {
      // Overlay the re-KYC PROPOSED values (stage-at-approval) so the export reflects what's UNDER
      // REVIEW, not the stale live-partner values (a re-KYC only overwrites the partner at approval).
      // JOB B: null the LIVE payout rails unless VERIFIED (default VERIFIED → unchanged for every
      // existing/KYC-captured record + Deoleo; only redemption-captured-but-unpaid rows hide) BEFORE
      // overlaying — so the rep-entered PROPOSED payout values (R3: what the reviewer approves) still
      // show on an UNVERIFIED partner, while its self-captured live values stay hidden.
      const p = this.overlayProposedIdentity(this.hidePayoutUnlessVerified(s.partner), s.proposedPartner, s.partner);
      const o = p?.outlets[0];
      const typeDisplay = typeDisplayByClient.get(s.user.clientId) ?? EMPTY_TYPE_DISPLAY;
      const holder = p?.bankAccountHolder?.trim().toLowerCase();
      const owner = p?.ownerName?.trim().toLowerCase();
      entries.push({
        submissionId: s.id,
        outletCode: o?.outletCode ?? '',
        outletName: o?.name ?? p?.businessName ?? '',
        ownerName: p?.ownerName ?? '',
        mobile: p?.phone ?? s.user.phone ?? '',
        outletType:
          (o?.outletType ? labelFor(typeDisplay, o.outletType.id, o.outletType.name) : undefined) ??
          o?.programName ??
          '',
        gstNumber: p?.gstNumber ?? '',
        panNumber: p?.panNumber ?? '',
        address: [o?.addressLine1, o?.addressLine2].filter(Boolean).join(', '),
        city: o?.city ?? '',
        state: o?.state ?? '',
        pincode: o?.pincode ?? '',
        paymentMode: p?.paymentMode ?? '',
        bankName: p?.bankName ?? undefined,
        accountHolderName: p?.bankAccountHolder ?? undefined,
        accountNumber: p?.bankAccountNumber ?? undefined,
        ifscCode: p?.ifscCode ?? undefined,
        upiId: p?.upiId ?? undefined,
        boardGeo:
          s.boardPhotoLat != null && s.boardPhotoLng != null
            ? { lat: Number(s.boardPhotoLat), lng: Number(s.boardPhotoLng) }
            : undefined,
        nameMismatch: !!(holder && owner && holder !== owner),
        documents: await this.resolveDumpDocuments(s.documents),
        fields: this.dumpFieldStates(s.verificationItems),
        ...(fastTrackById ? { fastTrack: fastTrackById.get(s.id) ?? null } : {}),
        ...(govRegByRow ? { govRegistration: govRegByRow.get(s.id) ?? null } : {}),
        ...(asmDeclOrigin !== undefined ? { asmDeclaration: this.asmDeclarationExportCell(s, asmDeclOrigin, dumpSsOutlets) } : {}),
      });
    }

    return { entries, next: kycExportNext(submissions, take) };
  }

  /**
   * The review-dump "ASM Declaration" cell of one row: null for a non-Sub-D row; `{ signed:false }` for a Bajaj Sub-D
   * KYC with no declaration on file; `{ signed:true, url }` = the PDF's 30-day view-token link (the same token the
   * Outlet Master export uses), `url` absent only when no API origin is known (the cell then says so).
   */
  private asmDeclarationExportCell(
    s: {
      kycPolicy?: string | null; outletId?: string | null; approverDeclaration?: Prisma.JsonValue | null;
      user: { clientId: string };
    },
    origin: string | null,
    ssOutlets: Set<string>,
  ): { signed: boolean; url?: string } | null {
    const snap = asDeclSnapshot(s.approverDeclaration);
    if (!snap && !this.asmDeclarationExpectedForRow(s.user.clientId, s, ssOutlets)) return null;
    if (!snap?.signedAt) return { signed: false };
    const docId = typeof snap.pdfDocumentId === 'string' ? snap.pdfDocumentId : null;
    return docId && origin
      ? { signed: true, url: `${origin}/v1/kyc/documents/view?token=${this.signDocViewToken(docId, s.user.clientId)}` }
      : { signed: true };
  }

  // ─── GET /v1/kyc/rejected-export (export kind `kyc-rejected`) ────────────────
  /**
   * "Rejected outlets" export, ONE PAGE (keyset (createdAt, id) after `after`; `holidays` = loadHolidaySet, read once
   * per export by the caller): one row per REJECTED submission, with the full
   * KYC payload PLUS exactly which fields the Gifsy admin rejected and the per-field
   * remark. Scoped EXACTLY like the on-screen list (`kycTenantFilter`) so the rows
   * match what the admin sees on the Rejected filter (Gifsy = cross-tenant; a tenant
   * admin = own tenant only). Pure layout in kyc-review-dump.ts; this assembles rows.
   *
   * Rejected-date + rejected-by come from the KycStatusHistory row whose
   * toStatus = REJECTED (the most recent such transition); the actor name is resolved
   * from changedByUserId. Overall reason = KycSubmission.rejectionReason.
   */
  async rejectedExportPage(
    user: JwtPayload,
    after: KycExportCursor | null,
    take: number,
    holidays: Awaited<ReturnType<typeof loadHolidaySet>>,
  ): Promise<{ rows: RejectedKycRow[]; next: KycExportCursor | null }> {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Gifsy Admin only');

    // `holidays`: the "SLA Age (hrs)" column counts BUSINESS hours (Mon–Fri minus the national holiday
    // calendar), matching the KYC list badge + slaMetrics — otherwise the export would disagree
    // with every other SLA surface by the excluded weekend.
    const base: Prisma.KycSubmissionWhereInput = { status: 'REJECTED', ...this.kycTenantFilter(user) };
    const submissions = await this.prisma.kycSubmission.findMany({
      where: after ? { AND: [base, kycExportAfter(after)] } : base,
      take,
      include: {
        // clientId: the row's tenant (Government Registration Document group lookups, §6.7).
        user: { select: { name: true, phone: true, clientId: true } },
        partner: {
          select: {
            businessName: true,
            ownerName: true,
            phone: true,
            gstNumber: true,
            panNumber: true,
            // Government Registration Document (§6.7 / audit #7): the invoice-GSTIN source needs the type.
            gstRegistrationType: true,
            bankName: true,
            bankAccountNumber: true,
            bankAccountHolder: true,
            ifscCode: true,
            upiId: true,
            paymentMode: true,
            // JOB B: drives the hide-unless-VERIFIED payout gate on this emitter.
            paymentDetailsStatus: true,
            // real outlets are isPrimary=false → prefer primary if flagged, else first outlet (avoids an empty outlets[]).
            outlets: {
              where: { deletedAt: null },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
              take: 1,
              select: {
                outletCode: true,
                // Government Registration Document (§6.7): the group key for the invoice-GSTIN source.
                parentId: true,
                // VPA safeguard: the re-KYC flags filter a LEGACY draft's locked payout echoes in the overlay
                // (effectiveProposedPayout) exactly as the approval apply does.
                reKycFlags: true,
                name: true,
                addressLine1: true,
                addressLine2: true,
                city: true,
                state: true,
                pincode: true,
                programName: true,
                outletType: { select: { name: true } },
              },
            },
          },
        },
        verificationItems: { select: { fieldKey: true, decision: true, remark: true, source: true } },
        // Rejected-date + actor: the (latest) transition INTO the REJECTED status.
        statusHistory: {
          where: { toStatus: 'REJECTED' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true, changedByUserId: true },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    // Resolve the rejecter names in one round-trip (avoid an N+1 user lookup).
    const actorIds = Array.from(
      new Set(submissions.map((s) => s.statusHistory[0]?.changedByUserId).filter((v): v is string => !!v)),
    );
    const actors = actorIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
      : [];
    const actorName = new Map(actors.map((a) => [a.id, a.name]));
    // GIFSY-reject fast-track markers for the page in ONE query (drives the "Routing" column).
    // D2: only when a tenant in the caller's scope has gifsyRejectFastTrack ON (else no query, no key).
    const fastTrackById = (await this.fastTrackInScope(user))
      ? await loadKycFastTrackMap(this.prisma, submissions.map((s) => s.id))
      : null;

    // Government Registration Document (§6.7) — same scope rule as the review dump.
    const govRegByRow = (await govRegistrationInScope(this.prisma, this.tenant, user))
      ? await this.govRegistrationForRows(
          submissions.map((s) => ({
            id: s.id,
            clientId: s.user.clientId,
            proposedPartner: s.proposedPartner,
            liveGstNumber: s.partner?.gstNumber ?? null,
            parentId: s.partner?.outlets[0]?.parentId ?? null,
            partnerId: s.partnerId,
            liveType: s.partner?.gstRegistrationType ?? null,
            livePan: s.partner?.panNumber ?? null,
            verificationItems: s.verificationItems,
          })),
          { perRowFlag: false },
        )
      : null;

    const rows: RejectedKycRow[] = submissions.map((s) => {
      // A rejected re-KYC's proposed values were never applied to the live partner; the reviewer
      // rejected the PROPOSED payload, so overlay it here to show what was actually submitted/rejected.
      // JOB B: null the LIVE payout rails unless VERIFIED (default VERIFIED → unchanged for every
      // existing/KYC-captured record + Deoleo; only redemption-captured-but-unpaid rows hide) BEFORE
      // overlaying — so the rep-entered PROPOSED payout values (R3: what the reviewer approves) still
      // show on an UNVERIFIED partner, while its self-captured live values stay hidden.
      const p = this.overlayProposedIdentity(this.hidePayoutUnlessVerified(s.partner), s.proposedPartner, s.partner);
      const o = p?.outlets[0];
      const hist = s.statusHistory[0];
      const rejectedAt = hist?.createdAt ?? s.reviewedAt ?? null;
      const submittedAt = s.submittedAt ?? s.createdAt;
      // SLA age = submitted → rejected, in whole BUSINESS hours (Mon–Fri minus holidays);
      // omit when either is missing. Matches the KYC list badge + slaMetrics clock.
      const slaAgeHrs =
        submittedAt && rejectedAt
          ? Math.max(0, Math.round(businessHoursBetween(submittedAt.getTime(), rejectedAt.getTime(), holidays)))
          : undefined;
      const fieldStates = this.dumpFieldStates(s.verificationItems);
      const fields = {} as RejectedKycRow['fields'];
      for (const k of KYC_FIELD_KEYS) {
        fields[k] = { decision: fieldStates[k].decision, remark: fieldStates[k].remark };
      }
      return {
        outletCode: o?.outletCode ?? '',
        outletName: o?.name ?? p?.businessName ?? '',
        ownerName: p?.ownerName ?? '',
        mobile: p?.phone ?? s.user.phone ?? '',
        salesRep: s.user.name ?? '',
        submittedDate: submittedAt ? istDateKey(submittedAt) : '',
        rejectedDate: rejectedAt ? istDateKey(rejectedAt) : '',
        rejectedBy: (hist?.changedByUserId && actorName.get(hist.changedByUserId)) || '',
        rejectionReason: s.rejectionReason ?? '',
        slaAgeHrs,
        fields,
        gstNumber: p?.gstNumber ?? '',
        panNumber: p?.panNumber ?? '',
        address: [o?.addressLine1, o?.addressLine2].filter(Boolean).join(', '),
        city: o?.city ?? '',
        state: o?.state ?? '',
        pincode: o?.pincode ?? '',
        bankName: p?.bankName ?? undefined,
        accountHolderName: p?.bankAccountHolder ?? undefined,
        accountNumber: p?.bankAccountNumber ?? undefined,
        ifscCode: p?.ifscCode ?? undefined,
        upiId: p?.upiId ?? undefined,
        ...(fastTrackById ? { fastTrack: fastTrackById.get(s.id) ?? null } : {}),
        ...(govRegByRow ? { govRegistration: govRegByRow.get(s.id) ?? null } : {}),
      };
    });

    return { rows, next: kycExportNext(submissions, take) };
  }

  /**
   * Per-tenant outlet-type display maps for a set of (possibly cross-tenant, Gifsy) submissions,
   * keyed clientId → (outletType.id → displayName). The Gifsy KYC queues span tenants, so each
   * row must resolve its label against ITS OWN tenant's config. Tenants with no displayName
   * contribute an empty inner map ⇒ `labelFor` falls back to the original name ⇒ byte-identical.
   */
  /**
   * §6.7 — Government Registration Document summaries for a page of rows (review queue / dump / rejected export):
   * ONE flags query (only with `perRowFlag` — the queue decides per row by that row's tenant) + ONE documents query.
   * `inherited` = the GST_DOCUMENT item was seeded GROUP_INHERITED at create (no extra query). `invoiceGstinSource`:
   * OWN with an own effective GSTIN; with `resolveGroup`, GROUP when grouped under a group GSTIN (one resolve per
   * distinct group); else NONE. Unmasked — these readers are Gifsy operators (the exports follow GSTIN, §8.4).
   */
  private async govRegistrationForRows(
    rows: {
      id: string;
      clientId: string | null;
      proposedPartner: Prisma.JsonValue | null;
      liveGstNumber: string | null;
      parentId: string | null;
      partnerId: string | null;
      liveType: string | null;
      livePan: string | null;
      verificationItems: { fieldKey: KycFieldKey; source: string | null }[];
    }[],
    opts: { perRowFlag: boolean },
  ): Promise<Map<string, GovRegistrationSummary>> {
    const out = new Map<string, GovRegistrationSummary>();
    let target = rows;
    if (opts.perRowFlag) {
      const flags = await loadGovRegistrationFlags(
        this.prisma,
        rows.map((r) => r.clientId).filter((c): c is string => !!c),
      );
      target = rows.filter((r) => !!r.clientId && flags.get(r.clientId) === true);
    }
    if (target.length === 0) return out;
    const docsById = await loadGovRegistrationDocs(this.prisma, target.map((r) => r.id));
    const groupGstinCache = new Map<string, GroupGstin | null>();
    for (const r of target) {
      const gstin = effectiveGstinOf(r.proposedPartner, r.liveGstNumber);
      const docs = docsById.get(r.id) ?? [];
      // Audit #7: the invoice resolver's real answer (one group lookup per distinct group, self-exclusion per row).
      const invoiceGstinSource: GovRegistrationSummary['invoiceGstinSource'] = r.clientId
        ? await this.invoiceGstinSourceFor(
            this.prisma,
            {
              clientId: r.clientId,
              partnerId: r.partnerId,
              parentId: r.parentId,
              proposedPartner: r.proposedPartner,
              liveGstNumber: r.liveGstNumber,
              liveType: r.liveType,
              livePan: r.livePan,
            },
            groupGstinCache,
          )
        : gstin
          ? 'OWN'
          : 'NONE';
      const isGstType = govRegistrationFromDocs(docs, gstin).type === 'GST_CERTIFICATE';
      const inherited =
        isGstType && r.verificationItems.some((i) => i.fieldKey === 'GST_DOCUMENT' && i.source === 'GROUP_INHERITED');
      out.set(r.id, govRegistrationFromDocs(docs, gstin, { inherited, invoiceGstinSource }));
    }
    return out;
  }

  private async loadTypeDisplayByClient(clientIds: (string | null | undefined)[]): Promise<Map<string, Map<string, string>>> {
    const distinct = Array.from(new Set(clientIds.filter((c): c is string => !!c)));
    const byClient = new Map<string, Map<string, string>>();
    for (const cid of distinct) {
      byClient.set(cid, await loadOutletTypeDisplayNames(this.prisma, cid));
    }
    return byClient;
  }

  /** Build the 7-field state map, defaulting any field with no item to PENDING. */
  private dumpFieldStates(
    items: { fieldKey: KycFieldKey; decision: string; remark: string | null; source: string | null }[],
  ): Record<KycFieldKey, KycReviewDumpFieldState> {
    const out = {} as Record<KycFieldKey, KycReviewDumpFieldState>;
    for (const k of KYC_FIELD_KEYS) out[k] = { decision: 'PENDING' };
    for (const it of items) {
      out[it.fieldKey] = {
        decision: it.decision as KycReviewDumpFieldState['decision'],
        remark: it.remark ?? undefined,
        source: (it.source as KycReviewDumpFieldState['source']) ?? undefined,
      };
    }
    return out;
  }

  /**
   * Map KycDocument rows → the 6 dump doc columns, signing GCS objects for clickable
   * links. NOTE: the submission form overloads documentType 'OTHER' for both the store
   * board photo and the self-declaration, so those two are split best-effort by file
   * name — the proper fix is distinct KycDocumentType values (tracked follow-up).
   *
   * KNOWN RESIDUAL (2026-06-25): this export still uses V4 getSignedUrl, which fails
   * on Cloud Run here (same root cause that made the portal-review images blank — see
   * resolveDocumentViewUrl, now switched to inline reads). So these Excel doc links
   * come back blank in that environment. Not switched to data: URLs because an Excel
   * cell can't carry a multi-MB data URL as a clickable link — the proper fix is at
   * the IAM/signing layer (or a per-doc redirect endpoint). Fails CLOSED meanwhile.
   */
  private async resolveDumpDocuments(
    docs: { documentType: string; fileUrl: string; fileKey: string; fileName: string | null; createdAt?: Date }[],
  ): Promise<KycReviewDumpEntry['documents']> {
    const sign = async (
      d?: { fileUrl: string; fileKey: string },
    ): Promise<string | undefined> => {
      if (!d) return undefined;
      if (d.fileKey && d.fileUrl?.startsWith('https://storage.googleapis.com/')) {
        try {
          return await this.storage.getSignedUrl(d.fileKey);
        } catch {
          // Fail CLOSED — never emit a raw private-object URL into the export.
          return undefined;
        }
      }
      return d.fileUrl && !d.fileUrl.startsWith('pending://') ? d.fileUrl : undefined;
    };
    const byType = (t: string) => docs.find((d) => d.documentType === t);

    // Prefer the distinct doc types (P3 doctype split); fall back to the legacy OTHER
    // filename heuristic for documents uploaded before the split (non-overlapping,
    // no guess when nothing matches).
    const others = docs.filter((d) => d.documentType === 'OTHER');
    const legacyBoard = others.find((d) => /board|store/i.test(d.fileName ?? ''));
    const legacyDecl = others.find((d) => d !== legacyBoard && /declar|self/i.test(d.fileName ?? ''));

    // Government Registration Document (§6.7): the GST certificate column = GST_CERTIFICATE ?? the NEWEST GOVREG_*
    // document. Flag-OFF tenants never hold a GOVREG_* row (§5.1) → identical output.
    const newestGovReg = docs
      .filter((d) => isNonGstGovRegType(d.documentType))
      .reduce<(typeof docs)[number] | undefined>(
        (best, d) => (!best || (d.createdAt?.getTime() ?? 0) >= (best.createdAt?.getTime() ?? 0) ? d : best),
        undefined,
      );

    return {
      gstCertificateUrl: await sign(byType('GST_CERTIFICATE') ?? newestGovReg),
      addressDocUrl: await sign(byType('SHOP_ESTABLISHMENT') ?? byType('TRADE_LICENSE')),
      selfDeclarationUrl: await sign(byType('SELF_DECLARATION') ?? legacyDecl),
      boardPhotoUrl: await sign(byType('STORE_BOARD_PHOTO') ?? legacyBoard),
      ownerPhotoUrl: await sign(byType('SELFIE')),
      chequeUrl: await sign(byType('CANCELLED_CHEQUE')),
    };
  }
}

/**
 * Maps a wallet transaction type to the LEGACY ledger view's coarse type (`transactions` only).
 * TODO(2026-11-19): remove with `transactions` after the next release.
 */
function mapTxType(type: string): 'earn' | 'redeem' | 'hold' | 'expire' | 'credit' {
  switch (type) {
    case 'CREDIT_POINTS_EARNED':
      return 'earn';
    case 'CREDIT_BONUS':
    case 'CREDIT_ADJUSTMENT':
    case 'CREDIT_REVERSAL':
    case 'UNLOCK_HOLDING':
      return 'credit';
    case 'DEBIT_REDEMPTION':
    case 'DEBIT_ADJUSTMENT':
      return 'redeem';
    case 'DEBIT_EXPIRY':
      return 'expire';
    case 'LOCK_HOLDING':
      return 'hold';
    default:
      return 'credit';
  }
}

/**
 * Wrong / expired consent OTP → 400 (was 401). 401 is reserved for SESSION authentication: SessionExpiryGuard
 * treats a marked 401 as session expiry (refresh / resend / login), which a business OTP failure must never
 * trigger (auth refresh round, 2026-11-20). The messages are unchanged.
 */
class UnauthorizedOtp extends HttpException {
  constructor(message: string) {
    super(message, 400);
  }
}
