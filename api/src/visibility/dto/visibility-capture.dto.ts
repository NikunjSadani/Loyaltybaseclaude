import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Max, Min, MinLength } from 'class-validator';

/**
 * visibility-capture.dto.ts — Stream-B DTOs for the Visibility (POSM) feature:
 * sales capture submit/resubmit, the GIFSY admin review queue filters + reject
 * reason, and the report/export query.
 *
 * Design: docs/plans/VISIBILITY-POSM-DESIGN.md §6/§7 (D7/D8/D10/D11/D12/D15).
 */

// ─────────────────────────────────────────────────────────────────────────────
// Controlled reject-reason codes (D12)
//
// The single source of truth for the review reject-reason vocabulary. Held here
// (not in the service) so BOTH the DTO validator and the service reference the
// same list without a service↔DTO import cycle; VisibilityReviewService re-exports
// it as VISIBILITY_REJECT_REASONS.
// ─────────────────────────────────────────────────────────────────────────────
export const VISIBILITY_REJECT_REASON_CODES = [
  'BLURRY',
  'WRONG_OUTLET',
  'POSM_NOT_VISIBLE',
  'GEO_MISMATCH',
  'DUPLICATE_PHOTO',
  'INCORRECT_POSM', // owner 2026-11-24 — the wrong POSM material is installed / photographed
  'MOBILE_SCREEN_PHOTO', // owner 2026-11-28 — a photo of a phone screen showing an image, not the real POSM
  'OTHER',
] as const;
export type VisibilityRejectReasonCode = (typeof VISIBILITY_REJECT_REASON_CODES)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Sales capture (D8/D10/D11)
// ─────────────────────────────────────────────────────────────────────────────

/** POST /v1/visibility/capture — a sales rep submits a capture for one in-scope outlet. */
export class SubmitCaptureDto {
  /** The `Outlet.id` being captured. Re-authorized (level + reach) in the service. */
  @IsString()
  @MinLength(1)
  outletId!: string;

  /**
   * Submitted form values keyed by formField.id. CAMERA fields carry a stored object
   * key (from POST media); the GPS_POINT field carries a `{lat,lng,accuracy,capturedAt}`
   * blob used for the geo-fence check.
   */
  @IsOptional()
  @IsObject()
  formValues?: Record<string, unknown>;
  /**
   * Location gate (tenant `features.requireLocation`; LOCATION-GATE.md): the phone's fix taken at SUBMIT time,
   * `{ lat, lng, accuracy?, capturedAt? }`. Counts as this request's fresh fix (e.g. a partial re-capture of a photo
   * without a geotag). Ignored for tenants with the switch off. Validated as a real fix in the service.
   */
  @IsOptional()
  @IsObject()
  captureGeo?: Record<string, unknown>;

  /** Location gate: the phone's clock at submit (ISO) — fix ages are judged on the phone's own clock (±24 h bound). */
  @IsOptional()
  @IsString()
  clientNow?: string;

  /**
   * Visibility campaigns (owner 2027-01-01, two capture streams): the STREAM this capture is for — absent / null = the
   * STANDING capture (tenant form); a campaign id = that campaign's capture (its published form; the outlet must be a
   * live member of that campaign for the month). Tenants without the campaigns switch: must be absent / null (else 400).
   */
  @IsOptional()
  @IsString()
  @MinLength(1)
  campaignId?: string | null;
}

/**
 * POST /v1/visibility/sales/fence-distance — DISPLAY ONLY: the fence's distance for one phone fix at an outlet
 * (the rep's "Distance from outlet" line). Writes nothing; submit re-runs the fence.
 */
export class FenceDistanceDto {
  @IsString()
  @MinLength(1)
  outletId!: string;

  @IsNumber()
  lat!: number;

  @IsNumber()
  lng!: number;

  /** The phone's reported accuracy (metres) — only used for the fence's accuracy buffer, never shown. */
  @IsOptional()
  @IsNumber()
  accuracy?: number;
}

/** POST /v1/visibility/captures/:id/resubmit — re-capture after a rejection (D11). */
export class ResubmitCaptureDto {
  @IsOptional()
  @IsObject()
  formValues?: Record<string, unknown>;
  /**
   * Location gate (tenant `features.requireLocation`; LOCATION-GATE.md): the phone's fix taken at SUBMIT time,
   * `{ lat, lng, accuracy?, capturedAt? }`. Counts as this request's fresh fix (e.g. a partial re-capture of a photo
   * without a geotag). Ignored for tenants with the switch off. Validated as a real fix in the service.
   */
  @IsOptional()
  @IsObject()
  captureGeo?: Record<string, unknown>;

  /** Location gate: the phone's clock at submit (ISO) — fix ages are judged on the phone's own clock (±24 h bound). */
  @IsOptional()
  @IsString()
  clientNow?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin review queue (D12)
// ─────────────────────────────────────────────────────────────────────────────

/** GET /v1/visibility/captures — GIFSY admin review-queue filters. */
export class AdminListCapturesQueryDto {
  /** Filter to a single window (`YYYY-MM-Pn`). */
  @IsOptional()
  @IsString()
  windowKey?: string;

  /** SUBMITTED | APPROVED | REJECTED | CHANGES_REQUESTED. */
  @IsOptional()
  @IsIn(['SUBMITTED', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED'])
  status?: 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';

  /** Filter by outlet code (exact). */
  @IsOptional()
  @IsString()
  outletCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 50;
}

/**
 * POST /v1/visibility/captures/:id/photo-review (GIFSY_ADMIN) — approve/reject ONE CAMERA
 * field. A REJECTED decision requires a controlled reasonCode (same vocabulary as reject-ALL).
 */
export class PhotoReviewDto {
  /**
   * Approve-over-rejection only (tenant override switch ON): the view the reviewer saw — version, updatedAt (ISO) and
   * the rejected photo field ids shown. Required for that case (else 409); ignored for every other decision.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  expectedRejectedFieldIds?: string[];

  /** The CAMERA form-field id being reviewed. */
  @IsString()
  @MinLength(1)
  fieldId!: string;

  /** APPROVED or REJECTED for this one photo. */
  @IsIn(['APPROVED', 'REJECTED'])
  decision!: 'APPROVED' | 'REJECTED';

  /** Required when decision=REJECTED; must be one of VISIBILITY_REJECT_REASON_CODES. */
  @IsOptional()
  @IsString()
  @IsIn(VISIBILITY_REJECT_REASON_CODES as unknown as string[], {
    message: `reasonCode must be one of: ${VISIBILITY_REJECT_REASON_CODES.join(', ')}`,
  })
  reasonCode?: VisibilityRejectReasonCode;

  /** Optional free-text detail stored alongside the code. */
  @IsOptional()
  @IsString()
  reason?: string;
}

/**
 * POST /captures/:id/approve — optional body. Empty (today's `{}`) = a normal approve-all. `overrideRejected: true`
 * asks to approve over a rejection — honoured ONLY when the tenant's `visibilityConfig.allowApproveOverride` is ON, and
 * only for exactly what the reviewer was looking at: `expectedVersion` + `expectedUpdatedAt` + the rejected photo field
 * ids shown (stale-page guard — another reviewer's rejection never gets overridden unseen).
 */
export class ApproveCaptureDto {
  // Strict: the RAW value (bypasses the global implicit conversion, which would turn the string "false" into true);
  // only the boolean `true` is accepted.
  @IsOptional()
  @Transform(({ obj }) => (obj as Record<string, unknown>).overrideRejected)
  @IsIn([true], { message: 'overrideRejected must be the boolean true when sent.' })
  overrideRejected?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  /** The capture's `updatedAt` as shown (ISO). Required with overrideRejected. */
  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  /** The CAMERA field ids the reviewer saw as REJECTED. Required with overrideRejected. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  expectedRejectedFieldIds?: string[];
}

/** POST /v1/visibility/captures/:id/reject (GIFSY_ADMIN). */
export class RejectCaptureDto {
  /** Controlled reject reason code — must be one of VISIBILITY_REJECT_REASON_CODES. */
  @IsString()
  @IsIn(VISIBILITY_REJECT_REASON_CODES as unknown as string[], {
    message: `reasonCode must be one of: ${VISIBILITY_REJECT_REASON_CODES.join(', ')}`,
  })
  reasonCode!: VisibilityRejectReasonCode;

  /** Optional free-text detail stored alongside the code. */
  @IsOptional()
  @IsString()
  reason?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reports (D15)
// ─────────────────────────────────────────────────────────────────────────────

/** GET /v1/visibility/report[/tenant|/export] — optional window scoping. */
export class VisibilityReportQueryDto {
  /** Window key (`YYYY-MM-Pn`); defaults to the current window when omitted. */
  @IsOptional()
  @IsString()
  windowKey?: string;

  /** Report export only: the IST month `YYYY-MM` (default = the current month). Validated by the export kind. */
  @IsOptional()
  @IsString()
  month?: string;
}
