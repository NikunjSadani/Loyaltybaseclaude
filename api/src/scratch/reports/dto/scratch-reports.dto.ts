import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const PROGRESS = ['LINK_SENT', 'OPENED', 'UPI_CAPTURED', 'SCRATCHING', 'SCRATCHED'] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Filters shared by the transactions list and its Excel export (design §5.2, §7.1). */
export class ScratchRedemptionFiltersDto {
  /** SALES: `team` (default) or `mine`. HO / Gifsy / MIS: `all` (default). */
  @IsOptional() @IsIn(['mine', 'team', 'all']) scope?: 'mine' | 'team' | 'all';
  /** Outlet progress; comma-separated list allowed, e.g. `LINK_SENT,OPENED`. */
  @IsOptional() @IsString() @MaxLength(80) @Matches(/^[A-Z_]+(,[A-Z_]+)*$/, { message: 'progress must be a comma-separated list.' })
  progress?: string;
  @IsOptional() @IsString() @MaxLength(64) clubId?: string;
  @IsOptional() @Matches(DATE, { message: 'from must be YYYY-MM-DD.' }) from?: string;
  @IsOptional() @Matches(DATE, { message: 'to must be YYYY-MM-DD.' }) to?: string;
  /** Outlet ID / outlet name / redemption ref (contains, any case). */
  @IsOptional() @IsString() @MaxLength(100) q?: string;
  /** `false` = only outlets NOT in the uploaded list (D6). */
  @IsOptional() @IsIn(['true', 'false']) inList?: 'true' | 'false';
  /** `problem` = the current link failed or was never sent on a channel. */
  @IsOptional() @IsIn(['problem']) delivery?: 'problem';
  /** One rep (must be inside the caller's scope). */
  @IsOptional() @IsString() @MaxLength(64) redeemedBy?: string;
  /** `true` = only redemptions with a self-dealing flag (HO / Gifsy / MIS only — refused for SALES). */
  @IsOptional() @IsIn(['true']) flagged?: 'true';
}

export const SCRATCH_PROGRESS_VALUES: readonly string[] = PROGRESS;

export class ScratchRedemptionListQueryDto extends ScratchRedemptionFiltersDto {
  @IsOptional() @IsString() @MaxLength(64) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
