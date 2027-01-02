import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const LIST = /^[A-Z_]+(,[A-Z_]+)*$/;

/** Filters shared by the outlet list, the winner list and the Excel export. */
export class SpinResultFiltersDto {
  /** Outlet name, outlet ID or mobile (contains, any case). */
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @IsString() @MaxLength(64) tierId?: string;
  /** Zone name or key from the uploaded list (any case). Narrows the list; never decides access. */
  @IsOptional() @IsString() @MaxLength(120) zone?: string;
  /** EFFECTIVE claim status; comma-separated list allowed, e.g. `WON,CHOSEN,SENT_BACK`. */
  @IsOptional() @IsString() @MaxLength(100) @Matches(LIST, { message: 'claimStatus must be a comma-separated list.' }) claimStatus?: string;
  /** Comma-separated list allowed. */
  @IsOptional() @IsString() @MaxLength(60) @Matches(LIST, { message: 'fulfilmentStatus must be a comma-separated list.' }) fulfilmentStatus?: string;
}

export class SpinOutletFiltersDto extends SpinResultFiltersDto {
  /** NOT_STARTED = no spin yet; UNUSED = at least one spin left; FINISHED = no spin left. */
  @IsOptional() @IsIn(['NOT_STARTED', 'UNUSED', 'FINISHED']) spins?: 'NOT_STARTED' | 'UNUSED' | 'FINISHED';
  @IsOptional() @IsIn(['yes', 'no']) won?: 'yes' | 'no';
  /** `none` = not mapped to any employee. Gifsy, client admin and MIS only. */
  @IsOptional() @IsIn(['none']) mapping?: 'none';
}

export class SpinOutletListQueryDto extends SpinOutletFiltersDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class SpinWinnerListQueryDto extends SpinResultFiltersDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class SpinPanPhotoQueryDto {
  @IsString() @MaxLength(2000) token!: string;
}
