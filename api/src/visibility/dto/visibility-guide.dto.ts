import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/**
 * visibility-guide.dto.ts — request DTOs for the Visibility GUIDE editor API (`/v1/visibility/guide`).
 * Shape-level checks only; the business rules (month format, locks, grid validation, image keys in the
 * caller's own guide folder) live in VisibilityGuideService so they return plain-word messages.
 *
 * Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §2 + §4.
 */

/** PUT /guide/settings */
export class SetGuideSettingsDto {
  @IsBoolean()
  enabled!: boolean;

  /** REQUIRED: the guide row's `updatedAt` the editor loaded (GET / → updatedAt), or null when there was no row yet. */
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  expectedUpdatedAt!: string | null;
}

/** POST /guide/versions */
export class CreateGuideVersionDto {
  @IsString()
  validFromMonth!: string;

  @IsOptional()
  @IsString()
  copyFromVersionId?: string;
}

/** PUT /guide/versions/:id */
export class UpdateGuideVersionDto {
  /** The full VisibilityGuideGrid snapshot (validated by validateGuideGrid in the service). */
  @IsObject()
  grid!: Record<string, unknown>;

  @IsString()
  expectedUpdatedAt!: string;
}

/** POST /guide/campaigns */
export class CreateGuideCampaignDto {
  @IsString()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @MaxLength(60)
  brandCode?: string | null;

  @IsString()
  @MaxLength(120)
  brandLabel!: string;

  @IsString()
  startMonth!: string;

  @IsString()
  endMonth!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  states?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  subPrograms?: string[];

  /** `{ WINDOW?: mediaKey, SELF_TALKER?: mediaKey }` — keys must be in this client's guide folder. */
  @IsOptional()
  @IsObject()
  images?: Record<string, unknown>;

  /**
   * D5a "Can replace": the photo slot (1-based) the campaign POSM can be photographed instead of; null = any photo.
   * Absent on create = Photo 1. The service checks it against the guide's photo slot count.
   */
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(99)
  replaceSlot?: number | null;
}

/**
 * PUT /guide/campaigns/:id — every field optional (a field left out keeps its stored value).
 * Once a campaign has started only `endMonth` (>= current month) and `replaceSlot` (display only, D5a) may change,
 * or `endNow: true`.
 */
export class UpdateGuideCampaignDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @MaxLength(60)
  brandCode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  brandLabel?: string;

  @IsOptional()
  @IsString()
  startMonth?: string;

  @IsOptional()
  @IsString()
  endMonth?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  states?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  subPrograms?: string[];

  @IsOptional()
  @IsObject()
  images?: Record<string, unknown>;

  /**
   * D5a "Can replace": the photo slot (1-based) the campaign POSM can be photographed instead of; null = any photo.
   * Absent = unchanged. Editable even after the campaign started (display only). The service checks it against the guide's photo slot count.
   */
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(99)
  replaceSlot?: number | null;

  /** "End now": endMonth = current IST month — still shown this month, stops from next month. */
  @IsOptional()
  @IsBoolean()
  endNow?: boolean;

  @IsString()
  expectedUpdatedAt!: string;
}

/** GET /guide/outlet-values */
export class GuideOutletValuesQueryDto {
  @IsOptional()
  @IsString()
  versionId?: string;
}

/** GET /guide/preview — either an outlet code, or state + programme values. */
export class GuidePreviewQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  outletCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  state?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  programName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subProgram?: string;

  /** 'YYYY-MM'; absent = current IST month. */
  @IsOptional()
  @IsString()
  month?: string;
}

/** GET /guide/history */
export class GuideHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;
}
