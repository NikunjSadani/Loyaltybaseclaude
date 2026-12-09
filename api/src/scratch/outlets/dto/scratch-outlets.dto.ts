import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** GET /v1/scratch/setup/campaigns/:campaignId/outlets */
export class ScratchOutletListQueryDto {
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @IsIn(['ALL', 'IN_LIST', 'NOT_IN_LIST']) list?: 'ALL' | 'IN_LIST' | 'NOT_IN_LIST';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) pageSize?: number;
}

/**
 * GET /v1/scratch/campaigns/:campaignId/outlets/lookup?code= — or ?outletId= (the internal id the search dropdown
 * returned; honoured only when the client's "Outlet beats + ISR mapping" switch is on). The service refuses a request
 * with neither ("Enter the outlet ID.").
 */
export class ScratchOutletLookupQueryDto {
  @IsOptional() @IsString() @MaxLength(100) code?: string;
  @IsOptional() @IsString() @MaxLength(40) outletId?: string;
}

/**
 * GET /v1/scratch/campaigns/:campaignId/outlets/search?q=&limit= — both switch modes (one-screen redeem, 2026-12-09).
 * q: outlet ID prefix or part of the name (switch OFF: required, an empty q returns no rows). limit: clamped to 20
 * (a larger value is accepted and clamped, for older callers).
 *
 * Reply: { q, mapping: boolean, hasMore: boolean, exactNameMatch: boolean (any row), rows: ScratchOutletSearchRow[] }
 * ScratchOutletSearchRow = {
 *   id: string;                 // the outlet row id (same as outletId — kept for older callers)
 *   outletId: string;           // the outlet row id — send as `outletId` to send-otp / quote / redeem when the switch is ON
 *   outletCode: string | null;  // null = a new outlet with no ID yet (switch ON only)
 *   noIdYet: boolean;
 *   name: string | null;
 *   beatId: string | null;
 *   beatName: string | null;
 *   inList: boolean;
 *   mapped: 'YOU' | 'TEAM' | 'UNMAPPED' | null;  // older field; null when the switch is OFF
 *   tag: 'MINE' | 'TEAM' | 'OPEN' | null;        // null when the switch is OFF
 *   mobileHint: string | null;  // switch ON: masked "••••3210" (registered, else linked); full number via lookup. OFF: null
 *   exactNameMatch: boolean;    // canonical name equals q exactly (or, key not filled yet, name equals q any case) — first
 *   cumulativeCases: string | null;  // null when the switch is OFF (data minimisation)
 *   cardsIssued: number | null;      // null when the switch is OFF
 * }
 */
export class ScratchOutletSearchQueryDto {
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
}

/** POST …/outlets/:outletId/same-shop (Gifsy) */
export class ScratchOutletSameShopDto {
  @IsString() @MaxLength(100) outletCode!: string;
  @IsString() @MaxLength(500) reason!: string;
}

/** POST …/outlets/:outletId/undo-id (Gifsy) */
export class ScratchOutletUndoIdDto {
  @IsString() @MaxLength(500) reason!: string;
}
