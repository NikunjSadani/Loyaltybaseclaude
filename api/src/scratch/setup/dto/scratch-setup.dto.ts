import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateBy,
  ValidateNested,
  type ValidationOptions,
} from 'class-validator';
import { SCRATCH_MEASURES, type ScratchMeasure } from '../../measure';

/** Shapes only — the business rules (ladder, bands, format, settings) live in club-rules / outlet-id-format /
 *  campaign-settings so they return every problem at once with human wording. */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const MEASURE_MESSAGE = 'Measure must be CASES (cumulative cases) or VALUE_INR (total purchase value in rupees).';

/**
 * A club / band threshold. The DTO can't know the campaign's measure, so it only refuses what EVERY measure refuses,
 * with the EXACT message the old `@IsNumber({ allowNaN: false, allowInfinity: false })` gave (CASES is live — Bajaj):
 *  - a finite number, a string, or a boolean pass (the old implicit conversion turned a string / boolean into
 *    `Number(x)`; the SERVICE now does that for CASES — and a non-numeric string becomes the same 400 there — or
 *    reads a typed rupee amount such as "1,00,000" / "₹ 15,000.50" for VALUE_INR);
 *  - anything else (null on a required field, an array, an object, a missing value) ⇒
 *    "<path> must be a number conforming to the specified constraints", as before.
 * Typed `number | string` on purpose: a `number` design type would make the implicit conversion turn "1,00,000"
 * into NaN before the service could read it.
 */
function IsThreshold(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isThreshold',
      validator: {
        validate: (v: unknown) =>
          (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' || typeof v === 'boolean',
        defaultMessage: (args) => `${args?.property ?? 'minCases'} must be a number conforming to the specified constraints`,
      },
    },
    options,
  );
}

export class CreateScratchCampaignDto {
  @IsString() @Matches(/^[A-Z0-9]{2,12}$/, { message: 'Code must be 2–12 capital letters or digits (e.g. PL25).' })
  code!: string;

  @IsString() @MinLength(1) @MaxLength(120)
  name!: string;

  @Matches(DATE, { message: 'Start date must be YYYY-MM-DD.' })
  startDate!: string;

  @Matches(DATE, { message: 'End date must be YYYY-MM-DD.' })
  endDate!: string;

  @IsString() @Matches(/^[A-Z]{2,4}$/, { message: 'Card prefix must be 2–4 capital letters (e.g. PL).' })
  cardPrefix!: string;

  @IsOptional() @IsString() @MaxLength(100)
  outletIdPattern?: string | null;

  @IsOptional() @IsInt()
  outletIdMinLen?: number | null;

  @IsOptional() @IsInt()
  outletIdMaxLen?: number | null;

  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true })
  outletIdSamples?: string[];

  @IsOptional() @IsObject()
  settings?: Record<string, unknown>;

  /** What the outlet's cumulative number measures (scratch/measure.ts). Absent ⇒ CASES. */
  @IsOptional() @IsIn(SCRATCH_MEASURES as unknown as string[], { message: MEASURE_MESSAGE })
  measure?: ScratchMeasure;
}

export class UpdateScratchCampaignDto {
  @IsOptional() @IsString() @Matches(/^[A-Z0-9]{2,12}$/, { message: 'Code must be 2–12 capital letters or digits (e.g. PL25).' })
  code?: string;

  @IsOptional() @IsString() @MinLength(1) @MaxLength(120)
  name?: string;

  @IsOptional() @Matches(DATE, { message: 'Start date must be YYYY-MM-DD.' })
  startDate?: string;

  @IsOptional() @Matches(DATE, { message: 'End date must be YYYY-MM-DD.' })
  endDate?: string;

  @IsOptional() @IsString() @Matches(/^[A-Z]{2,4}$/, { message: 'Card prefix must be 2–4 capital letters (e.g. PL).' })
  cardPrefix?: string;

  /** null clears the pattern. */
  @IsOptional() @IsString() @MaxLength(100)
  outletIdPattern?: string | null;

  @IsOptional() @IsInt()
  outletIdMinLen?: number | null;

  @IsOptional() @IsInt()
  outletIdMaxLen?: number | null;

  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true })
  outletIdSamples?: string[];

  /** Full replacement of the settings object (the templates page always sends the whole object). */
  @IsOptional() @IsObject()
  settings?: Record<string, unknown>;

  /** Change the measure — refused (409) once the campaign has cards; the same value is a no-op. */
  @IsOptional() @IsIn(SCRATCH_MEASURES as unknown as string[], { message: MEASURE_MESSAGE })
  measure?: ScratchMeasure;
}

export class ScratchBandDto {
  @IsThreshold()
  minCases!: number | string;

  @IsInt() @Min(1) @Max(6)
  cards!: number;
}

export class CreateScratchClubDto {
  @IsString() @MinLength(1) @MaxLength(60)
  name!: string;

  @IsInt() @Min(1) @Max(100)
  sortOrder!: number;

  @IsThreshold()
  minCases!: number | string;

  @IsInt() @Min(1) @Max(6)
  capPerOutlet!: number;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ScratchBandDto)
  bands!: ScratchBandDto[];
}

export class UpdateScratchClubDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60)
  name?: string;

  @IsOptional() @IsInt() @Min(1) @Max(100)
  sortOrder?: number;

  @IsOptional() @IsThreshold()
  minCases?: number | string;

  @IsOptional() @IsInt() @Min(1) @Max(6)
  capPerOutlet?: number;
}

export class UpdateScratchBandDto {
  @IsOptional() @IsThreshold()
  minCases?: number | string;

  @IsOptional() @IsInt() @Min(1) @Max(6)
  cards?: number;
}

export class ScratchSwitchDto {
  @IsBoolean()
  on!: boolean;
}
