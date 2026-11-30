import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

/** Client request id — a UUID from the form; replaying the same id returns the first result (per user). */
const KEY = /^[A-Za-z0-9_-]+$/;

/** POST /v1/scratch/campaigns/:campaignId/redeem/send-otp (design §4.2) */
export class ScratchSendOtpDto {
  @IsString() @MaxLength(100) outletCode!: string;
  @IsString() @MaxLength(20) mobile!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem/verify-otp */
export class ScratchVerifyOtpDto {
  @IsString() @MaxLength(100) outletCode!: string;
  @IsString() @MaxLength(20) mobile!: string;
  @IsString() @Matches(/^\d{4,8}$/, { message: 'Enter the OTP the outlet received.' }) otp!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem/quote — reads only (a POST so nothing lands in URLs / logs). */
export class ScratchQuoteDto {
  @IsString() @MaxLength(100) outletCode!: string;
  @IsString() @MaxLength(20) mobile!: string;
  @IsString() @MaxLength(20) cumulativeCases!: string;
}

/** POST /v1/scratch/campaigns/:campaignId/redeem (design §4.3) */
export class ScratchRedeemDto {
  @IsString() @MinLength(8) @MaxLength(100) @Matches(KEY) idempotencyKey!: string;
  @IsString() @MaxLength(100) outletCode!: string;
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
