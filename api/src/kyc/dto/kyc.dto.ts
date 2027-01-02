import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MinLength,
  Min,
  ValidateNested,
  Length,
  ValidateIf,
  Max,
  MaxLength,
} from 'class-validator';
import { KYC_LIST_MAX_LIMIT } from '../../common/validators/page-size';
import { GOV_REG_DOC_TYPES, type GovRegistrationDocType } from '../../common/gov-registration';
import { KycStatus, KycDocumentType, KycFieldKey, EntityType, GstRegistrationType } from '@prisma/client';

// ─── Geo capture sub-schema ───────────────────────────────────────────────────
export class GeoDto {
  @IsNumber()
  lat!: number;

  @IsNumber()
  lng!: number;

  @IsNumber()
  accuracy!: number;

  @IsString()
  ts!: string;
}

// ─── Document sub-schema ─────────────────────────────────────────────────────
// A document is referenced one of two ways, in preference order:
//   1. fileKey + fileUrl — the object was uploaded to GCS via POST /v1/kyc/documents
//      (the production path; the bytes live in object storage, not the DB).
//   2. dataUrl — a base64 data URL inlined in the JSON (legacy/demo fallback).
export class KycDocumentDto {
  @IsEnum(KycDocumentType, { message: 'Invalid document type' })
  type!: KycDocumentType; // validated against the Prisma enum

  @IsOptional()
  @IsString()
  fileKey?: string; // GCS object key returned by the upload endpoint (preferred)

  @IsOptional()
  @IsString()
  fileUrl?: string; // GCS object URL returned by the upload endpoint

  @IsOptional()
  @IsString()
  dataUrl?: string; // legacy inline base64 fallback

  @IsOptional()
  @IsString()
  fileName?: string;

  @IsOptional()
  @IsString()
  mimeType?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  fileSizeBytes?: number;
}

// ─── POST /v1/kyc/documents — multipart single-file upload to GCS ──────────────
// The file rides as multipart field `file`; this DTO is the accompanying text field.
export class UploadKycDocumentDto {
  @IsEnum(KycDocumentType, { message: 'Invalid documentType' })
  documentType!: KycDocumentType;
}

// ─── Government Registration Document (per-tenant flag `kycGovRegistrationDoc`) ───
// KYC-GOV-REGISTRATION-DESIGN.md §4.4. Shape-only here; every format / requirement / uniqueness rule is enforced in
// KycService.create (server authoritative). The document itself rides in `documents[]` with `type` = this `type`.
// A flag-OFF tenant sending this object gets a 400 from the service (§5.1).
export class GovRegistrationDto {
  @IsIn(GOV_REG_DOC_TYPES as readonly string[], { message: 'Invalid Government Registration Document type' })
  type!: GovRegistrationDocType;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;
}

// ─── Full KYC submission schema ───────────────────────────────────────────────
// Declaration-only fields for the SO Declaration KYC variant (Bajaj). Required (non-empty)
// only when kycVariant === 'SO_DECLARATION'; enforced in KycService.create. See SO-DECLARATION-KYC.md.
export class SoDeclarationDto {
  @IsString()
  @MinLength(2)
  ownerFatherName!: string;

  @IsString()
  @MinLength(5)
  ownerResidence!: string;

  // GCS fileKey of the SO's declaration signature (uploaded via POST /v1/kyc/documents).
  @IsString()
  @MinLength(1)
  soSignatureFileKey!: string;
}

export class CreateKycDto {
  // Target outlet (Prisma CUID — the outlet `id`, NOT the human outletCode). The
  // submission is FILED BY the rep but is ABOUT this outlet/owner. Required so a
  // sales rep can enrol an outlet they don't personally own.
  @IsString()
  @MinLength(1, { message: 'outletId is required' })
  outletId!: string;

  // Partner / outlet owner identity
  @IsString()
  @MinLength(2)
  partnerName!: string;

  @Matches(/^[6-9]\d{9}$/, { message: 'Invalid mobile number' })
  mobile!: string;

  @IsOptional()
  @IsString()
  partnerClass?: string = 'SSS';

  // GSTIN format: 2-digit state code + 10-char PAN + entity digit + 'Z' + check char.
  // Aligns with invoice.helpers.ts (state code = first 2 digits, 15-char GSTIN).
  // The field stays optional (many outlets have no GST). @IsOptional() skips the
  // remaining validators for undefined/null; @ValidateIf additionally treats an
  // empty/whitespace-only string as "no GST" so a blank value does not 400.
  // @Matches therefore runs ONLY for a non-empty provided value.
  @IsOptional()
  @ValidateIf((o: CreateKycDto) => o.gstNumber != null && o.gstNumber.trim() !== '')
  @IsString()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/, {
    message: 'gstNumber must be a valid 15-character GSTIN',
  })
  gstNumber?: string;

  @IsOptional()
  @IsString()
  panNumber?: string;

  // Address
  @IsString()
  @MinLength(5)
  address!: string;

  @IsString()
  @MinLength(2)
  city!: string;

  @IsString()
  @MinLength(2)
  state!: string;

  @Matches(/^\d{6}$/, { message: 'Invalid pincode' })
  pincode!: string;

  // Bank / UPI
  @IsOptional()
  @IsEnum(['bank', 'upi'])
  paymentMode?: 'bank' | 'upi';

  @IsOptional()
  @IsString()
  bankName?: string;

  @IsOptional()
  @IsString()
  accountNumber?: string;

  @IsOptional()
  @IsString()
  accountHolderName?: string;

  @IsOptional()
  @IsString()
  ifscCode?: string;

  @IsOptional()
  @ValidateIf((o: CreateKycDto) => !!o.upiId && o.upiId.trim() !== '')
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]{2,}@[a-zA-Z][a-zA-Z0-9]{1,}$/, {
    message: 'upiId must be a valid UPI ID (e.g. name@bank)',
  })
  upiId?: string;

  // How the UPI ID was captured: 'QR' (scanned) | 'MANUAL' (typed). Persisted alongside upiId
  // (staged on proposedPartner for a re-KYC); absent → NULL (legacy/unknown).
  @IsOptional()
  @IsIn(['QR', 'MANUAL'])
  upiCaptureMethod?: 'QR' | 'MANUAL';

  // Geo captures
  @IsOptional()
  @ValidateNested()
  @Type(() => GeoDto)
  boardPhotoGeo?: GeoDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GeoDto)
  paymentGeo?: GeoDto;

  // Instrumentation (geo-fence tenants only — Bajaj): milliseconds the capture FE spent
  // acquiring the board-photo GPS fix via the timed high-accuracy acquire (lock time). Sent
  // ONLY by a geo-fence tenant's capture FE; persisted for UAT benchmarking. Ignored (left
  // null) on the non-gated path, so Deoleo / every other tenant is byte-identical.
  @IsOptional()
  @IsInt()
  @Min(0)
  boardPhotoLockMs?: number;

  // Location gate (requireLocation tenants): the phone's clock at submit (ISO). Lets the server judge the board-photo
  // fix's age on the phone's own clock (bounded to ±24 h of the server clock). Ignored otherwise.
  @IsOptional()
  @IsString()
  clientNow?: string;

  // Documents (including signature)
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => KycDocumentDto)
  documents?: KycDocumentDto[];

  @IsOptional()
  @IsString()
  signatureDataUrl?: string;

  // Shop-board name vs address-proof name mismatch, declared by the submitting rep.
  // For a tenant with the `kycAddressProofWaiver` feature, declaring this drops the extra
  // signed self-declaration document — the Address Proof upload itself stays required
  // either way. The boolean is persisted as the audit trail. Document requirements are
  // gated on the FE (the new-KYC form); the backend accepts the flag on any tenant.
  @IsOptional()
  @IsBoolean()
  addressNameMismatch?: boolean;

  // Re-KYC "nothing on file": what the WIZARD opened by that rule (from the outlets list it loaded) — text dtoFields
  // and document types it lets the rep supply although not flagged. The server re-derives the rule itself; these only
  // let it REFUSE LOUDLY (400) when the list was stale (something is now on file), instead of silently dropping what
  // the rep typed / uploaded. Never widens what is accepted.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  reKycOpenedFields?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  reKycOpenedDocTypes?: string[];

  // Consent
  @IsOptional()
  @IsBoolean()
  agreedToTerms?: boolean;

  @IsOptional()
  @IsBoolean()
  agreedToComms?: boolean;

  // Legacy / admin fields
  @IsOptional()
  @IsString()
  reviewerNotes?: string;

  // ── SO Declaration variant (Bajaj) ── see platform/docs/plans/SO-DECLARATION-KYC.md.
  // Defaults to STANDARD when omitted so every existing caller is unaffected.
  @IsOptional()
  @IsEnum(['STANDARD', 'SO_DECLARATION'])
  kycVariant?: 'STANDARD' | 'SO_DECLARATION';

  // Required (service-enforced) only when kycVariant === 'SO_DECLARATION'.
  @IsOptional()
  @ValidateNested()
  @Type(() => SoDeclarationDto)
  declaration?: SoDeclarationDto;

  // Government Registration Document choice (flag-ON tenants only; §4.4 / §5).
  @IsOptional()
  @ValidateNested()
  @Type(() => GovRegistrationDto)
  govRegistration?: GovRegistrationDto;
}

// PATCH /v1/kyc/:id — admin (GIFSY) status/notes update
const PATCH_STATUSES = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'APPROVED',
  'REJECTED',
  'RE_UPLOAD_REQUIRED',
  'PENDING_PENNY_DROP',
  'PENDING_AGREEMENT',
  'SUSPENDED',
] as const;

export class UpdateKycDto {
  @IsOptional()
  @IsEnum(PATCH_STATUSES)
  status?: (typeof PATCH_STATUSES)[number];

  @IsOptional()
  @IsString()
  rejectionReason?: string;

  @IsOptional()
  @IsString()
  reviewerNotes?: string;
}

// POST /v1/kyc/:id/first-approve
export class FirstApproveKycDto {
  @IsOptional()
  @IsString()
  remarks?: string;

  // ── SO Declaration variant ── the ASM signs the declaration at first-approve.
  // Required (service-enforced) when the submission is kycVariant SO_DECLARATION.
  // GCS fileKey of the ASM signature (uploaded via POST /v1/kyc/documents).
  @IsOptional()
  @IsString()
  asmSignatureFileKey?: string;

  // GCS fileKey of the final dual-signed declaration PDF (rendered on the FE with jsPDF).
  @IsOptional()
  @IsString()
  declarationPdfFileKey?: string;

  // ── Bajaj Sub-D ASM declaration (platform/docs/plans/SUBSTOCKIST-KYC.md §5.4) ──
  // Required (service-enforced) ONLY on the manager step that hands a Bajaj Sub-D KYC to Gifsy; ignored on every other
  // step / tenant. The server builds the PDF — the client sends the signature key, what it showed, the OTP and the place.
  @IsOptional()
  @IsString()
  @MaxLength(512)
  approverSignatureFileKey?: string;

  // SHA-256 hex of the declaration text from POST /v1/kyc/:id/approver-declaration (proves what was signed).
  @IsOptional()
  @IsString()
  @MaxLength(128)
  declarationTextHash?: string;

  // The OTP sent to the approver's OWN registered mobile (POST /v1/kyc/:id/approver-declaration/otp).
  @IsOptional()
  @IsString()
  @MaxLength(12)
  declarationOtp?: string;

  // The approver's GPS fix at approval (→ the suggested Place = city; always recorded when sent). Omitted when location
  // is unavailable / denied.
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  declarationLat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  declarationLng?: number;

  // The typed Place — WINS over the GPS city when sent (the approver corrected it; the fix is kept with it), and is
  // required when no city can be taken from the fix.
  @IsOptional()
  @IsString()
  @MaxLength(80)
  declarationPlace?: string;
}

// POST /v1/kyc/:id/approver-declaration and POST …/approver-declaration/otp — body { lat?, lng?, place? }: the same place
// inputs as first-approve, so the text (and its hash) the approver reads / confirms by OTP is exactly what the approval
// re-renders. A body, not a query string, so the approver's exact location never lands in URLs / access logs.
export class ApproverDeclarationPlaceDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  place?: string;
}

// POST /v1/kyc/:id/reject
const REJECT_STATUSES = ['REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED'] as const;

export class RejectKycDto {
  @IsString()
  @MinLength(1, { message: 'Reason is required' })
  reason!: string;

  @IsOptional()
  @IsString()
  requiredAction?: string;

  @IsOptional()
  @IsEnum(REJECT_STATUSES)
  status?: (typeof REJECT_STATUSES)[number] = 'REJECTED';
}

// POST /v1/kyc/consent
export class ConsentKycDto {
  @IsString()
  @MinLength(1)
  submissionId!: string;

  @Matches(/^\d{10}$/, { message: 'Mobile must be 10 digits' })
  mobile!: string;

  @IsString()
  @Length(6, 6, { message: 'OTP must be 6 digits' })
  otp!: string;

  /**
   * Programme T&C (2026-12-14): id of the terms document the page OFFERED with the consent checkbox; absent/null when
   * no link was shown. Must equal the tenant's current document (else 409, OTP not consumed).
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  programTermsId?: string | null;
}

// POST /v1/kyc/consent-otp — send the outlet-owner consent OTP
export class SendConsentOtpDto {
  @IsString()
  @MinLength(1)
  submissionId!: string;

  @Matches(/^\d{10}$/, { message: 'Mobile must be 10 digits' })
  mobile!: string;
}

// POST /v1/kyc/not-interested
export class NotInterestedKycDto {
  @IsString()
  @MinLength(1, { message: 'outletId is required' })
  outletId!: string;
}

// POST /v1/kyc/bulk-verify — ?apply=true|false (default false = dry-run)
export class BulkVerifyQueryDto {
  @IsOptional()
  @IsString()
  apply?: string; // string, not boolean — HTTP query params are always strings
}

// GET /v1/kyc — list query
export class ListKycQueryDto {
  @IsOptional()
  @IsEnum(KycStatus)
  status?: KycStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(KYC_LIST_MAX_LIMIT)
  limit?: number = 20;

  /**
   * Live hierarchy (2026-12-22): 'true' → ONLY the field-stage KYCs with no live manager above the rep (the admin KYC
   * "No active manager" filter). Tenant-wide readers only (ignored for a sales / partner caller).
   */
  @IsOptional()
  @IsIn(['true', 'false'])
  noActiveApprover?: 'true' | 'false';
}

// POST /v1/kyc/:id/verify — per-field portal verification (Lane B, Gifsy-only)
export class VerifyKycFieldDto {
  @IsEnum(KycFieldKey, { message: 'Invalid fieldKey' })
  fieldKey!: KycFieldKey;

  @IsEnum(['APPROVED', 'REJECTED'], { message: 'decision must be APPROVED or REJECTED' })
  decision!: 'APPROVED' | 'REJECTED';

  // remark is required when decision === REJECTED
  @ValidateIf((o: VerifyKycFieldDto) => o.decision === 'REJECTED')
  @IsString()
  @MinLength(1, { message: 'remark is required when rejecting a field' })
  remark?: string;
}

// POST /v1/kyc/:id/re-kyc — manual re-KYC trigger (Task 3.6, Gifsy-only)
export class ReKycDto {
  @IsString()
  @MinLength(1, { message: 'reason is required' })
  reason!: string;

  @IsOptional()
  @IsArray()
  @IsEnum(KycFieldKey, { each: true, message: 'Invalid fieldKey in fieldKeys' })
  fieldKeys?: KycFieldKey[];
}

// POST /v1/kyc/parents/:parentId/gst-registration-type — owner decision 2026-11-28 (parent type): Gifsy sets the
// PARENT's Regular / Composition when the group's GSTIN is the parent's and no member holds it with a type.
export class ParentGstRegistrationTypeDto {
  @IsIn(['REGULAR', 'COMPOSITE'], { message: 'gstRegistrationType must be REGULAR or COMPOSITE' })
  gstRegistrationType!: 'REGULAR' | 'COMPOSITE';
}

// POST /v1/kyc/:id/gst-details — capture entityType + gstRegistrationType (Task 3.4e, Gifsy-only)
export class GstDetailsDto {
  @IsEnum(EntityType, { message: 'Invalid entityType' })
  entityType!: EntityType;

  @IsEnum(GstRegistrationType, { message: 'Invalid gstRegistrationType' })
  gstRegistrationType!: GstRegistrationType;

  // Optional: stored in KycVerificationItem.evidence for GST_VALIDATION (read by P6 invoicing)
  @IsOptional()
  @IsString()
  gstLegalName?: string;

  @IsOptional()
  @IsString()
  gstStatus?: string;
}
