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

/** GET /v1/scratch/campaigns/:campaignId/outlets/search?q=&limit= (mapping switch only). */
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
