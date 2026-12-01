import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * POST /v1/public/scratch/:token/upi (design §5.3). Shape only — the UPI format, the terms/consent acceptance and the
 * locked-UPI rules are checked in ScratchPublicService so every refusal is counted against the token (publicAttempts)
 * and comes back with a human message.
 * `upiId` may be omitted when the outlet's UPI is already saved from an earlier redemption (confirms the saved one).
 */
export class ScratchUpiCaptureDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  upiId?: string;

  @IsIn(['QR', 'MANUAL'])
  method!: 'QR' | 'MANUAL';

  @IsBoolean()
  acceptTerms!: boolean;

  @IsBoolean()
  acceptConsent!: boolean;
}
