import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { APPROVAL_REMARK_MAX } from '../approvals.rules';

export const APPROVAL_STATUS_FILTERS = ['PENDING', 'APPROVED', 'REJECTED', 'ALL'] as const;
export type ApprovalStatusFilter = (typeof APPROVAL_STATUS_FILTERS)[number];

/** Filters shared by the approvals list and its Excel export (design §5.2 *1b*). */
export class ScratchApprovalFiltersDto {
  /** Default PENDING on the list, ALL on the export. */
  @IsOptional() @IsIn(APPROVAL_STATUS_FILTERS as unknown as string[]) status?: ApprovalStatusFilter;
  /** `false` = only outlets NOT in the uploaded list (D6). */
  @IsOptional() @IsIn(['true', 'false']) inList?: 'true' | 'false';
  @IsOptional() @IsString() @MaxLength(64) clubId?: string;
  /** Card number / redemption ref / outlet ID / outlet name (contains, any case). */
  @IsOptional() @IsString() @MaxLength(100) q?: string;
}

export class ScratchApprovalListQueryDto extends ScratchApprovalFiltersDto {
  @IsOptional() @IsString() @MaxLength(64) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

/** POST /v1/scratch/cards/:cardId/approve */
export class ScratchApproveDto {
  /** The redemption the approver was looking at — a card re-issued after a Gifsy delete is refused (audit 2026-12-15). */
  @IsString({ message: 'This page is out of date — reload approvals.' }) @MaxLength(64) redemptionId!: string;
  @IsOptional() @IsString() @MaxLength(APPROVAL_REMARK_MAX) remark?: string;
}

/** POST /v1/scratch/cards/:cardId/reject — a remark is required (checked in the service so the message is plain). */
export class ScratchRejectDto {
  /** The redemption the approver was looking at — a card re-issued after a Gifsy delete is refused (audit 2026-12-15). */
  @IsString({ message: 'This page is out of date — reload approvals.' }) @MaxLength(64) redemptionId!: string;
  @IsOptional() @IsString() @MaxLength(APPROVAL_REMARK_MAX) remark?: string;
}

/** POST …/approvals/import/confirm — multipart: the SAME file + the preview's fileSha256 + previewId (the server-side
 * preview record; stale-tab guard). */
export class ScratchApprovalConfirmDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/, { message: 'Preview the file again before applying it.' }) fileSha256!: string;
  @IsString({ message: 'Preview the file again before applying it.' }) @MaxLength(64) previewId!: string;
}
