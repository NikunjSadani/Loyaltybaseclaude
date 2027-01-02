import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { SPIN_LOOK_IMAGES, type SpinLookImageSlot } from '../spin-images';

/**
 * The value exactly as sent. The app's ValidationPipe converts types on its own, which would turn a blank chance ("") into
 * 0 and the text "false" into true. Used on every number and yes / no of a JSON body.
 */
export const AsSent = (): PropertyDecorator => Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key]);

/** Absent = leave alone; null is NOT accepted (plain IsOptional would let it through). */
export const IfSent = (): PropertyDecorator => ValidateIf((_o, v) => v !== undefined);

/** With a time zone, so the server's own zone can never shift it. */
const HAS_ZONE = /T.*(Z|[+-]\d{2}:\d{2})$/;
const ZONE_MESSAGE = '$property must be a date and time with a time zone, e.g. 2027-01-05T18:30:00.000Z';
const INT4_MAX = 2_147_483_647;
/** ₹1 crore for one gift: anything above is a typing mistake. */
const MAX_GIFT_PAISE = 1_000_000_000;

export class SpinVersionDto {
  /** The `version` the screen loaded. A different one now = 409 STALE. */
  @AsSent() @IsInt() @Min(0)
  version!: number;
}

export class SpinTemplatesDto {
  @IsOptional() @IsString() @MaxLength(200)
  otp?: string | null;

  @IsOptional() @IsString() @MaxLength(200)
  claimSubmitted?: string | null;

  @IsOptional() @IsString() @MaxLength(200)
  sentBack?: string | null;

  @IsOptional() @IsString() @MaxLength(200)
  dispatched?: string | null;
}

export class CreateSpinCampaignDto {
  @IsString() @MinLength(1) @MaxLength(120)
  name!: string;

  @IsString() @MaxLength(60)
  code!: string;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(HAS_ZONE, { message: ZONE_MESSAGE })
  startAt?: string | null;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(HAS_ZONE, { message: ZONE_MESSAGE })
  endAt?: string | null;
}

/** Only the fields sent are changed. */
export class UpdateSpinCampaignDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(120)
  name?: string;

  @IfSent() @IsString() @MaxLength(60)
  code?: string;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(HAS_ZONE, { message: ZONE_MESSAGE })
  startAt?: string | null;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(HAS_ZONE, { message: ZONE_MESSAGE })
  endAt?: string | null;

  /** { name: "#RRGGBB" } — replaces all colours. */
  @IfSent() @IsObject()
  colours?: Record<string, unknown>;

  /** { name: text } — replaces all wheel labels. */
  @IfSent() @IsObject()
  labels?: Record<string, unknown>;

  /** Only the templates sent are changed; null or "" clears one. */
  @IfSent() @IsObject() @ValidateNested() @Type(() => SpinTemplatesDto)
  templates?: SpinTemplatesDto;

  @IsOptional() @IsString() @MaxLength(20_000)
  terms?: string | null;

  @IsOptional() @IsString() @MaxLength(2_000)
  consentText?: string | null;

  /** Needed when the end moves earlier. */
  @AsSent() @IfSent() @IsBoolean()
  confirmShorten?: boolean;

  @IsOptional() @IsString() @MaxLength(500)
  reason?: string | null;
}

export class SpinReasonDto extends SpinVersionDto {
  @IsOptional() @IsString() @MaxLength(500)
  reason?: string | null;
}

export class CloseSpinCampaignDto extends SpinReasonDto {
  @AsSent() @IfSent() @IsBoolean()
  confirm?: boolean;
}

/** `version` arriving as text (multipart form or query string), so it is converted. */
export class SpinVersionTextDto {
  @IsInt() @Min(0)
  version!: number;
}

export class SpinCampaignImageDto extends SpinVersionTextDto {
  @IsIn(Object.keys(SPIN_LOOK_IMAGES))
  slot!: SpinLookImageSlot;
}

export class CreateSpinTierDto {
  @IsString() @MinLength(1) @MaxLength(60)
  name!: string;

  @AsSent() @IfSent() @IsInt() @Min(0) @Max(1000)
  sortOrder?: number;

  @IfSent() @IsObject()
  colours?: Record<string, unknown>;
}

export class UpdateSpinTierDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(60)
  name?: string;

  @AsSent() @IfSent() @IsInt() @Min(0) @Max(1000)
  sortOrder?: number;

  @IfSent() @IsObject()
  colours?: Record<string, unknown>;
}

export class CreateSpinRuleDto {
  @IsString() @MinLength(1) @MaxLength(100)
  zoneName!: string;

  /** Basis points: 10000 = 100%, 50 = 0.5%. Range checked by the core rule. */
  @AsSent() @IsInt()
  winChanceBp!: number;

  @AsSent() @IsInt()
  cap!: number;

  @AsSent() @IfSent() @IsBoolean()
  acceptFullChance?: boolean;
}

export class UpdateSpinRuleDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(100)
  zoneName?: string;

  @AsSent() @IfSent() @IsInt()
  winChanceBp?: number;

  @AsSent() @IfSent() @IsInt()
  cap?: number;

  @AsSent() @IfSent() @IsBoolean()
  acceptFullChance?: boolean;
}

export class CreateSpinPrizeDto {
  @IsString() @MinLength(1) @MaxLength(120)
  name!: string;

  @IsOptional() @IsString() @MaxLength(1000)
  description?: string | null;

  @AsSent() @IsInt() @Min(1) @Max(MAX_GIFT_PAISE)
  valuePaise!: number;

  @AsSent() @IsInt() @Min(0) @Max(INT4_MAX)
  stock!: number;

  @AsSent() @IfSent() @IsInt() @Min(0) @Max(1000)
  sortOrder?: number;
}

export class UpdateSpinPrizeDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(120)
  name?: string;

  @IsOptional() @IsString() @MaxLength(1000)
  description?: string | null;

  @AsSent() @IfSent() @IsInt() @Min(1) @Max(MAX_GIFT_PAISE)
  valuePaise?: number;

  /** Units ever supplied (not units left). */
  @AsSent() @IfSent() @IsInt()
  stock?: number;

  @AsSent() @IfSent() @IsInt() @Min(0) @Max(1000)
  sortOrder?: number;

  @IsOptional() @IsString() @MaxLength(500)
  reason?: string | null;
}

export class SpinImageQueryDto {
  @IsString() @MaxLength(300)
  key!: string;
}
