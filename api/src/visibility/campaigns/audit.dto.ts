/**
 * Request DTOs for /v1/visibility/audit/* (Visibility campaigns — client Visibility Auditor). Shapes mirror the
 * contract (campaigns.contract.ts AuditQueueQuery / AuditRejectRequest / HoldCaptureRequest / GrantAuditorRequest).
 * Validation that has its own plain-words contract message (hold reason, month, status) is done in the service so the
 * caller always gets that exact message — the DTOs here only type and whitelist the fields.
 */
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export const AUDIT_QUEUE_MAX_LIMIT = 200;

export class AuditQueueQueryDto {
  @IsOptional() @IsString() month?: string;
  @IsOptional() @IsString() campaignId?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() zone?: string;
  /** PENDING | ON_HOLD | APPROVED | REJECTED | CHANGES_REQUESTED (checked in the service). */
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(AUDIT_QUEUE_MAX_LIMIT) limit?: number;
}

export class AuditApproveDto {
  /** The capture version the reviewer was looking at — when sent and no longer current → 409 (reload). */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) expectedVersion?: number;
}

export class AuditRejectDto {
  /** One of the existing visibility reject-reason codes (checked in the service against VISIBILITY_REJECT_REASONS). */
  @IsString({ message: 'Choose a reason for the rejection.' }) reasonCode!: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) expectedVersion?: number;
}

export class AuditHoldDto {
  /** Required + ≤ HOLD_REASON_MAX — checked in the service (contract messages). */
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) expectedVersion?: number;
}

export class GrantAuditorDto {
  @IsString({ message: 'Choose the MIS user to give Visibility Auditor access to.' }) userId!: string;
}

export class RevokeAuditorDto {
  /** Optional note for the audit log ("why access was turned off"). */
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}
