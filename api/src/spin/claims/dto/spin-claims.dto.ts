import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { SpinVersionTextDto } from '../../setup/dto/spin-setup.dto';
import { CLAIM_VIEWS, type ClaimView } from '../claim-rows';

export class SpinClaimListQueryDto {
  @IsOptional() @IsIn(CLAIM_VIEWS) view?: ClaimView;
  /** Outlet name, outlet ID or current mobile (contains, any case). */
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @IsString() @MaxLength(64) tierId?: string;
  @IsOptional() @IsString() @MaxLength(120) zone?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
  /** A win id: go on behind this claim's place, also when it has left the view. Not with `page`. */
  @IsOptional() @IsString() @MaxLength(64) after?: string;
  /** Its `waitingSince` as the queue gave it. Without it the place is worked out from the claim as it is now. */
  @IsOptional() @Matches(/^20\d\d-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?Z$/, { message: 'afterSince must be the waitingSince of the claim' }) @IsISO8601({ strict: true }) afterSince?: string;
}

/** One line of text. Not sent = leave alone; sent blank = clear it (null). */
const Line = (max: number): PropertyDecorator => (target, name) => {
  Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim() || null;
  })(target, name);
  IsOptional()(target, name);
  IsString()(target, name);
  MaxLength(max)(target, name);
};

/** Multipart form. Files: `panPhoto`, `otherImage`. */
export class EditSpinClaimDto extends SpinVersionTextDto {
  @IsOptional() @IsString() @MaxLength(500)
  reason?: string;

  @Line(120) claimantName?: string | null;
  @Line(500) address?: string | null;
  @Line(100) city?: string | null;
  @Line(100) state?: string | null;

  @Line(10) @Matches(/^[1-9]\d{5}$/, { message: 'The pincode must have 6 digits' })
  pincode?: string | null;

  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '').toUpperCase() || null : value))
  @IsOptional() @IsString() @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]$/, { message: 'The PAN number must look like ABCDE1234F' })
  panNumber?: string | null;

  /** Take the PAN number and a copy of the PAN card from the outlet's approved KYC. Not together with `panNumber` or `panPhoto`. */
  @IsOptional() @IsIn(['true'])
  useKycPan?: 'true';

  /** A sent-back claim whose details are right as they are. Only with `version` and `reason`. */
  @IsOptional() @IsIn(['true'])
  confirmUnchanged?: 'true';

  @Line(60) otherImageLabel?: string | null;

  /** The file id of one other image. */
  @Line(64) removeOtherImage?: string | null;
}

export class SpinClaimFileLinkDto {
  @IsString() @MaxLength(64) fileId!: string;
}

export class SpinClaimFileQueryDto {
  @IsString() @MaxLength(2000) token!: string;
}
