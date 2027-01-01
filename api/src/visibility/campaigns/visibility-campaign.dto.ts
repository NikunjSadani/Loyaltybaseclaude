/**
 * Request DTOs for /v1/visibility/campaigns/* (shapes: campaigns.contract.ts). The DTOs only check TYPES; every business
 * rule (name required / length, month format, end ≥ start, image count, …) is checked by the service so the caller gets
 * the contract's plain-words message rather than a generic validation error.
 */
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { CampaignStatus } from './campaigns.contract';

const STATUSES: CampaignStatus[] = ['SCHEDULED', 'LIVE', 'ENDED', 'ARCHIVED'];

export class CreateVisibilityCampaignDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  startMonth?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  endMonth?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20_000)
  instructions?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  sampleImageKeys?: string[];
}

/** Every key optional; an ABSENT key is unchanged. */
export class UpdateVisibilityCampaignDto extends CreateVisibilityCampaignDto {}

export class VisibilityCampaignListQueryDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: CampaignStatus;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class CampaignOutletFilterDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  states?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  zones?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  outletTypes?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  programs?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  subPrograms?: string[];
}

export class CampaignOutletConfirmDto {
  @IsString()
  @MaxLength(100)
  previewId!: string;
}

/** "Select all N matching" (audit U3): the list's search term; the service resolves the matching memberships. */
export class CampaignOutletRemoveMatchingDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;
}

/**
 * EITHER `outletIds` (the rows picked on the page) OR `matching` + `expectedTotal` (every removable outlet matching the
 * list's search — U3). The service refuses a body with neither / both in plain words.
 */
export class CampaignOutletRemoveDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10_000)
  @IsString({ each: true })
  outletIds?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => CampaignOutletRemoveMatchingDto)
  matching?: CampaignOutletRemoveMatchingDto;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  expectedTotal?: number;
}

export class CampaignOutletListQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  // Query strings: only the literal "true" turns it on (implicit conversion would make "false" true).
  @IsOptional()
  @Transform(({ obj }) => (obj as Record<string, unknown>).includeRemoved === 'true' || (obj as Record<string, unknown>).includeRemoved === true)
  @IsBoolean()
  includeRemoved?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
