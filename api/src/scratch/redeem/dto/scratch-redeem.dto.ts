import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

/** Client request id — a UUID from the form; replaying the same id returns the first result (per user). */
const KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Outlet target (one of): `outletCode` (typed ID — always); or, with the client's "Outlet beats + ISR mapping" switch ON,
 * `outletId` (picked in the search dropdown) or `newOutletName` + `newOutletBeat` (a NEW outlet with no ID yet). With the
 * switch OFF only `outletCode` is read (the service answers "Enter the outlet ID." when it is missing).
 */
class OutletTargetDto {
  @IsOptional() @IsString() @MaxLength(100) outletCode?: string;
  @IsOptional() @IsString() @MaxLength(40) outletId?: string;
  @IsOptional() @IsString() @MaxLength(200) newOutletName?: string;
  @IsOptional() @IsString() @MaxLength(200) newOutletBeat?: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem/send-otp (design §4.2) */
export class ScratchSendOtpDto extends OutletTargetDto {
  @IsString() @MaxLength(20) mobile!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem/verify-otp */
export class ScratchVerifyOtpDto extends OutletTargetDto {
  @IsString() @MaxLength(20) mobile!: string;
  @IsString() @Matches(/^\d{4,8}$/, { message: 'Enter the OTP the outlet received.' }) otp!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem/quote — reads only (a POST so nothing lands in URLs / logs). */
export class ScratchQuoteDto extends OutletTargetDto {
  @IsString() @MaxLength(20) mobile!: string;
  @IsString() @MaxLength(20) cumulativeCases!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem (design §4.3) */
export class ScratchRedeemDto extends OutletTargetDto {
  @IsString() @MinLength(8) @MaxLength(100) @Matches(KEY) idempotencyKey!: string;
  @IsOptional() @IsString() @MaxLength(200) outletName?: string;
  @IsString() @MaxLength(20) mobile!: string;
  @IsString() @MaxLength(64) otpRef!: string;
  @IsString() @MaxLength(20) cumulativeCases!: string;
}

/** POST /v1/scratch/redemptions/:redemptionId/resend — new link, old link stops (OQ-7). */
export class ScratchResendDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @IsIn(['WHATSAPP', 'SMS'], { each: true })
  channels?: Array<'WHATSAPP' | 'SMS'>;
}

/** GET /v1/scratch/campaigns/:campaignId/redemptions/mine */
export class ScratchMyRedemptionsQueryDto {
  @IsOptional() @IsString() @MaxLength(64) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
