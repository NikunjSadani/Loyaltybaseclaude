import { Type } from 'class-transformer';
import { IsInt, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

/** Max cards moved by one request (a whole club's stock in one go is fine; a typo like 1,000,000 is not). */
export const SCRATCH_MOVE_MAX = 10_000;

/** Client request id — a UUID from the form; replaying the same id returns the first result (per user). */
const KEY = /^[A-Za-z0-9_-]+$/;
/** `bulk-…` is reserved for the bulk-allocation run's campaign-wide row keys (re-audit B1). */
const NOT_BULK = /^(?!bulk-)/;
const NOT_BULK_MSG = { message: 'This request id is reserved — reload the page and try again.' };

/** POST /v1/scratch/campaigns/:campaignId/allocations (design §4.6) */
export class ScratchAllocateDto {
  @IsString() @MinLength(8) @MaxLength(100) @Matches(KEY) @Matches(NOT_BULK, NOT_BULK_MSG) idempotencyKey!: string;
  @IsString() @MaxLength(64) clubId!: string;
  @IsString() @MaxLength(64) toSalesUserId!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(SCRATCH_MOVE_MAX) count!: number;
}

/** POST /v1/scratch/campaigns/:campaignId/retrievals (design §4.6, OQ-2′, OQ-13, M3) */
export class ScratchRetrieveDto {
  @IsString() @MinLength(8) @MaxLength(100) @Matches(KEY) @Matches(NOT_BULK, NOT_BULK_MSG) idempotencyKey!: string;
  @IsString() @MaxLength(64) clubId!: string;
  @IsString() @MaxLength(64) fromSalesUserId!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(SCRATCH_MOVE_MAX) count!: number;
}

/** GET /v1/scratch/campaigns/:campaignId/retrievals/preview — read-only (no locks, no writes — M6). */
export class ScratchRetrievePreviewQueryDto {
  @IsString() @MaxLength(64) clubId!: string;
  @IsString() @MaxLength(64) fromSalesUserId!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(SCRATCH_MOVE_MAX) count!: number;
}
