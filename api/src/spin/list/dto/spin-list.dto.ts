import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { PAGE_SIZE_MAX } from '../../../common/validators/page-size';
import { AsSent, IfSent, SpinVersionDto } from '../../setup/dto/spin-setup.dto';
import { OUTLET_CODE_MAX, SPIN_LIST_MAX_ROWS } from '../spin-list.parse';

const SPINS_MODES = ['ADD', 'SET'] as const;
const OUTCOMES = ['NEW', 'UPDATED', 'UNCHANGED', 'HELD', 'REJECTED', 'SKIPPED', 'WARNING'] as const;
export const UPLOAD_WARNINGS = ['STAFF_MOBILE', 'FULL_CHANCE', 'REPEAT_FILE'] as const;
export type UploadWarningCode = (typeof UPLOAD_WARNINGS)[number];

export class SpinPageDto {
  @IsOptional() @IsInt() @Min(1) @Max(100_000)
  page?: number;

  @IsOptional() @IsInt() @Min(1) @Max(PAGE_SIZE_MAX)
  pageSize?: number;
}

export class SpinEntryListQueryDto extends SpinPageDto {
  /** Part of the name, outlet ID or mobile. */
  @IsOptional() @IsString() @MaxLength(100)
  q?: string;

  @IsOptional() @IsString() @MaxLength(64)
  tierId?: string;

  @IsOptional() @IsString() @MaxLength(100)
  zone?: string;

  /** Text, because the app turns every non-empty query text into true for a boolean field. */
  @IsOptional() @IsIn(['true', 'false'])
  linked?: string;

  @IsOptional() @IsIn(['true', 'false'])
  won?: string;
}

export class SpinUploadFileDto {
  /** ADD = the Spins column is added to the current total; SET = it becomes the total. New outlets: always the total. */
  @IsIn(SPINS_MODES)
  spinsMode!: 'ADD' | 'SET';
}

export class SpinPickFilterDto {
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(64, { each: true })
  outletTypeIds?: string[];

  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(200, { each: true })
  zones?: string[];

  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(200, { each: true })
  states?: string[];

  /** Upper / lower case does not matter. */
  @IsOptional() @IsArray() @ArrayMaxSize(SPIN_LIST_MAX_ROWS) @IsString({ each: true }) @MaxLength(OUTLET_CODE_MAX, { each: true })
  outletCodes?: string[];
}

export class SpinPickDto extends SpinUploadFileDto {
  /** Filters of different kinds are combined with AND. At least one is needed. */
  @IsObject() @ValidateNested() @Type(() => SpinPickFilterDto)
  filter!: SpinPickFilterDto;

  @IsString() @MaxLength(64)
  tierId!: string;

  @IsString() @MinLength(1) @MaxLength(100)
  zoneName!: string;

  @AsSent() @IsInt() @Min(0)
  spins!: number;

  /** Own win chance for every picked outlet, basis points. Leave out to use the tier + zone chance. */
  @AsSent() @IfSent() @IsInt()
  winChanceBp?: number;
}

export class SpinUploadRowsQueryDto extends SpinPageDto {
  /** WARNING = rows with a warning, whatever their outcome. */
  @IsOptional() @IsIn(OUTCOMES)
  outcome?: (typeof OUTCOMES)[number];
}

export class SpinRowChoiceDto {
  @AsSent() @IsInt() @Min(1)
  rowNumber!: number;

  /** DIFFERENT_OUTLET = really another outlet, although the mobile is known. UNDO clears an earlier choice. */
  @IsIn(['SAME_OUTLET', 'NEW_ID', 'DIFFERENT_OUTLET', 'SKIP', 'UNDO'])
  action!: 'SAME_OUTLET' | 'NEW_ID' | 'DIFFERENT_OUTLET' | 'SKIP' | 'UNDO';

  /** SAME_OUTLET: the chosen candidate. */
  @IfSent() @IsIn(['ENTRY', 'OUTLET'])
  type?: 'ENTRY' | 'OUTLET';

  @IfSent() @IsString() @MaxLength(64)
  id?: string;

  /** NEW_ID: this outlet's own ID. */
  @IfSent() @IsString() @MaxLength(OUTLET_CODE_MAX)
  outletCode?: string;
}

export class SpinChoicesDto {
  @IfSent() @IsArray() @ArrayMaxSize(2_000) @ValidateNested({ each: true }) @Type(() => SpinRowChoiceDto)
  choices?: SpinRowChoiceDto[];

  /** "Same outlet" for every undecided row that has exactly one candidate. */
  @AsSent() @IfSent() @IsBoolean()
  sameOutletForAll?: boolean;
}

export class SpinConfirmUploadDto {
  @IfSent() @IsArray() @ArrayMaxSize(10) @IsIn(UPLOAD_WARNINGS, { each: true })
  acceptWarnings?: UploadWarningCode[];
}

/** Only the fields sent are changed; null clears an optional one. */
export class UpdateSpinEntryDto extends SpinVersionDto {
  @IfSent() @IsString() @MinLength(1) @MaxLength(200)
  name?: string;

  @IsOptional() @IsString() @MaxLength(100)
  state?: string | null;

  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || null : value))
  @IsOptional() @IsEmail() @MaxLength(200)
  email?: string | null;

  @AsSent() @IsOptional()
  casesPurchased?: number | null;

  @IsOptional() @IsString() @MaxLength(64)
  employeeCode?: string | null;

  @IfSent() @IsString() @MaxLength(64)
  tierId?: string;

  @IfSent() @IsString() @MinLength(1) @MaxLength(100)
  zoneName?: string;

  /** Basis points; 0 is a real 0; null = use the tier + zone chance. */
  @AsSent() @IsOptional() @IsInt()
  winChanceBp?: number | null;

  @AsSent() @IfSent() @IsBoolean()
  acceptFullChance?: boolean;

  @IsOptional() @IsString() @MaxLength(500)
  reason?: string | null;
}

export class SpinEntrySpinsDto extends SpinVersionDto {
  @IsIn(SPINS_MODES)
  mode!: 'ADD' | 'SET';

  @AsSent() @IsInt() @Min(0)
  n!: number;

  @IsOptional() @IsString() @MaxLength(500)
  reason?: string | null;
}

export class SpinEntryMobileDto extends SpinVersionDto {
  @IsString() @MaxLength(20)
  mobile!: string;

  @IsString() @MinLength(1) @MaxLength(500)
  reason!: string;

  /** Accepts the warning shown by the first call. */
  @AsSent() @IfSent() @IsBoolean()
  accept?: boolean;
}

export class SpinEntryLinkDto extends SpinVersionDto {
  /** The Loyaltybase outlet ID (code); upper / lower case does not matter. */
  @IsString() @MinLength(1) @MaxLength(OUTLET_CODE_MAX)
  outletCode!: string;

  @IsString() @MinLength(1) @MaxLength(500)
  reason!: string;

  @AsSent() @IfSent() @IsBoolean()
  accept?: boolean;
}
