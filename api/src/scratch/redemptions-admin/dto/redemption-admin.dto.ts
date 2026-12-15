import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * POST /v1/scratch/campaigns/:campaignId/redemptions/:redemptionId/delete (Gifsy admin). The service checks the reason
 * (5..500 characters) and the request id shape with plain messages; the DTO only bounds the sizes.
 */
export class ScratchRedemptionDeleteDto {
  @IsString() @MaxLength(600) reason!: string;
  @IsString() @MaxLength(100) requestId!: string;
}

/** POST …/redemptions/:redemptionId/edit — mobile and/or ONE outlet target (cases are never editable). */
export class ScratchRedemptionEditDto extends ScratchRedemptionDeleteDto {
  @IsOptional() @IsString() @MaxLength(20) mobile?: string;
  @IsOptional() @IsString() @MaxLength(40) outletId?: string;
  @IsOptional() @IsString() @MaxLength(100) outletCode?: string;
  @IsOptional() @IsString() @MaxLength(100) newOutletName?: string;
  @IsOptional() @IsString() @MaxLength(120) newOutletBeat?: string;
}
