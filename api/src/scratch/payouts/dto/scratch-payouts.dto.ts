import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { PAYOUT_EXPORT_MAX_ROWS, UPI_CORRECTION_REASON_MAX } from '../payouts.rules';

/** POST /v1/scratch/campaigns/:id/payouts/exports — optional filters narrow the claim (design §5.2a). */
export class ScratchCreatePayoutExportDto {
  @IsOptional() @IsString() @MaxLength(64) clubId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(PAYOUT_EXPORT_MAX_ROWS) maxRows?: number;
}

/** POST …/payouts/import/confirm — multipart: the SAME file + the preview's fileSha256 (stale-tab guard). */
export class ScratchPayoutImportConfirmDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/, { message: 'Preview the file again before applying it.' }) fileSha256!: string;
}

/** POST …/outlets/:outletId/upi-correction (M5, §5.2b). Reason length (≥ 5) + UPI format are checked in the service. */
export class ScratchUpiCorrectionDto {
  @IsString() @MaxLength(100) newUpiId!: string;
  @IsString() @MaxLength(UPI_CORRECTION_REASON_MAX) reason!: string;
}

/** GET …/payouts/outlets?code= — find an outlet of the campaign by its ID (for the UPI-correction form). */
export class ScratchPayoutOutletQueryDto {
  @IsString() @MaxLength(60) code!: string;
}
