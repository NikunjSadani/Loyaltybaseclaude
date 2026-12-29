import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { SpinPageDto } from '../../list/dto/spin-list.dto';
import { AsSent, IfSent, SpinVersionDto, SpinVersionTextDto } from '../../setup/dto/spin-setup.dto';
import { COURIER_MAX, NOTE_MAX, TRACKING_MAX } from '../delivery-rules';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = '$property must be a date like 2027-01-05';
export const DELIVERY_FILE_TYPES = ['DISPATCH', 'OUTCOME'] as const;
export type DeliveryFileType = (typeof DELIVERY_FILE_TYPES)[number];
export const DELIVERY_ROW_STATUSES = ['READY', 'NOT_FILLED', 'REJECTED', 'SAVED', 'NOT_SAVED'] as const;
export type DeliveryRowStatus = (typeof DELIVERY_ROW_STATUSES)[number];
export const DELIVERY_WARNINGS = ['REPEAT_FILE', 'ADDRESS_CHANGED', 'ADDRESS_NOT_COMPARED'] as const;
export type DeliveryWarningCode = (typeof DELIVERY_WARNINGS)[number];

export class SpinDispatchDto extends SpinVersionDto {
  /** Made by the browser once per form. A repeat returns the saved result. No ":" (kept for uploads). */
  @IsString() @Matches(/^[A-Za-z0-9_-]{8,100}$/)
  requestKey!: string;

  @IsString() @MinLength(1) @MaxLength(COURIER_MAX)
  courier!: string;

  @IsOptional() @IsString() @MaxLength(TRACKING_MAX)
  trackingNumber?: string | null;

  @IsString() @Matches(DAY, { message: DAY_MESSAGE })
  dispatchedOn!: string;
}

export class SpinDispatchEditDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(COURIER_MAX)
  courier?: string;

  /** null or "" clears it. */
  @IsOptional() @IsString() @MaxLength(TRACKING_MAX)
  trackingNumber?: string | null;

  @IsString() @MinLength(1) @MaxLength(NOTE_MAX)
  reason!: string;
}

/** Multipart, so `version` arrives as text. */
export class SpinOutcomeDto extends SpinVersionTextDto {
  @IsIn(['DELIVERED', 'FAILED'])
  outcome!: 'DELIVERED' | 'FAILED';

  @IsString() @Matches(DAY, { message: DAY_MESSAGE })
  outcomeOn!: string;

  @IsOptional() @IsString() @MaxLength(NOTE_MAX)
  note?: string | null;
}

export class SpinParcelDto extends SpinVersionDto {
  @IsIn(['RETURNED', 'LOST'])
  failedParcel!: 'RETURNED' | 'LOST';
}

export class SpinUndoOutcomeDto extends SpinVersionDto {
  @IsString() @MinLength(1) @MaxLength(NOTE_MAX)
  reason!: string;
}

export class SpinTaxDto extends SpinVersionDto {
  @IsString() @MinLength(1) @MaxLength(200)
  treatment!: string;

  @IsString() @MinLength(1) @MaxLength(2_000)
  note!: string;

  @AsSent() @IfSent() @IsBoolean()
  confirm?: boolean;
}

export class SpinDeliveryUploadDto {
  @IsIn(DELIVERY_FILE_TYPES)
  type!: DeliveryFileType;
}

export class SpinDeliveryUploadQueryDto extends SpinPageDto {
  @IsOptional() @IsIn(DELIVERY_ROW_STATUSES)
  status?: DeliveryRowStatus;
}

export class SpinDeliveryConfirmDto {
  @IfSent() @IsArray() @ArrayMaxSize(10) @IsIn(DELIVERY_WARNINGS, { each: true })
  acceptWarnings?: DeliveryWarningCode[];
}
