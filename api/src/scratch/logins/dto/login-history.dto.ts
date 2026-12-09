import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { LOGIN_HISTORY_MAX_PAGE_SIZE, LOGIN_SORT_KEYS, type LoginSortKey } from '../login-history.rules';

/** Query-string booleans: only "true" / "1" are true. */
const bool = () => Transform(({ value }) => value === true || value === 'true' || value === '1');

/** Filters + sort shared by the list and the Excel. */
export class LoginHistoryFiltersDto {
  /** Role / level filter key from the list's `roles` (e.g. `ROLE:CLIENT_ADMIN`, `LEVEL:ISR`). */
  @IsOptional() @IsString() @MaxLength(80) @Matches(/^(ROLE|LEVEL):[A-Za-z0-9_ -]+$/, { message: 'role must be one of the listed roles.' }) role?: string;
  /** Name / employee ID (contains) or the last digits of the mobile. */
  @IsOptional() @IsString() @MaxLength(60) q?: string;
  /** Include removed / left people (default false — the screen's "Hide removed / left people" is on). */
  @IsOptional() @bool() @IsBoolean() showLeft?: boolean;
  @IsOptional() @bool() @IsBoolean() neverSignedIn?: boolean;
  @IsOptional() @bool() @IsBoolean() notActive30?: boolean;
  @IsOptional() @IsIn(LOGIN_SORT_KEYS as unknown as string[]) sort?: LoginSortKey;
  @IsOptional() @IsIn(['asc', 'desc']) dir?: 'asc' | 'desc';
}

export class LoginHistoryListQueryDto extends LoginHistoryFiltersDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(LOGIN_HISTORY_MAX_PAGE_SIZE) pageSize?: number;
}
