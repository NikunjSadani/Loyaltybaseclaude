import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** GET /v1/scratch/setup/campaigns/:campaignId/outlets */
export class ScratchOutletListQueryDto {
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @IsIn(['ALL', 'IN_LIST', 'NOT_IN_LIST']) list?: 'ALL' | 'IN_LIST' | 'NOT_IN_LIST';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) pageSize?: number;
}

/** GET /v1/scratch/campaigns/:campaignId/outlets/lookup?code= */
export class ScratchOutletLookupQueryDto {
  @IsString() @MaxLength(100) code!: string;
}
