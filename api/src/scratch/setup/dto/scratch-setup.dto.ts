import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Shapes only — the business rules (ladder, bands, format, settings) live in club-rules / outlet-id-format /
 *  campaign-settings so they return every problem at once with human wording. */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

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
}

export class ScratchBandDto {
  @IsNumber({ allowNaN: false, allowInfinity: false })
  minCases!: number;

  @IsInt() @Min(1) @Max(6)
  cards!: number;
}

export class CreateScratchClubDto {
  @IsString() @MinLength(1) @MaxLength(60)
  name!: string;

  @IsInt() @Min(1) @Max(100)
  sortOrder!: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  minCases!: number;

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

  @IsOptional() @IsNumber({ allowNaN: false, allowInfinity: false })
  minCases?: number;

  @IsOptional() @IsInt() @Min(1) @Max(6)
  capPerOutlet?: number;
}

export class UpdateScratchBandDto {
  @IsOptional() @IsNumber({ allowNaN: false, allowInfinity: false })
  minCases?: number;

  @IsOptional() @IsInt() @Min(1) @Max(6)
  cards?: number;
}

export class ScratchSwitchDto {
  @IsBoolean()
  on!: boolean;
}
