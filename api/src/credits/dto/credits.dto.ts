import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsEnum,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { CreditAwardType } from '@prisma/client';

/**
 * Credits & Payouts DTOs — ported from the zod schemas in
 * platform/src/app/api/admin/credits/*. class-validator mirrors each zod rule
 * (regex, enum, min, defaults). Prisma's CreditAwardType is reused for the
 * POINTS/PAYOUT enum so the persisted value matches the schema exactly.
 */

const PERIOD_RE = /^\d{4}-\d{2}$/;

/** Row-status enum from the upload-row zod schema (OK | ERROR | SKIP). */
export enum UploadRowStatus {
  OK = 'OK',
  ERROR = 'ERROR',
  SKIP = 'SKIP',
}

/** A single parsed upload row stored on CreditBatch.rows (Json). */
export class UploadRowDto {
  @IsNumber()
  rowNum!: number;

  @IsString()
  outletId!: string;

  @IsString()
  outletName!: string;

  // Non-empty (re-audit 2026-12-21): the server re-resolves every OK row's award type from this field — a row naming no
  // field must be refused, never skipped by the check.
  @IsString()
  @IsNotEmpty({ message: 'Every upload row must name its field (fieldId). Nothing was saved.' })
  fieldId!: string;

  @IsString()
  fieldName!: string;

  /**
   * Payout or points amount for this outlet+field row.
   * PAYOUT rows: integer paise (e.g. 10000 = ₹100.00).
   * POINTS rows: whole points (a count, NOT money — no ×100).
   */
  @IsInt()
  amount!: number;

  /**
   * The amount exactly as typed in the upload (points, or RUPEES for PAYOUT rows), before
   * the parser rounded it half-up to a whole unit. Display/audit only — every money path
   * reads `amount`. Optional: absent on rows from older clients and the points engine.
   * Negative only on an upload DEDUCTION row (tenant switch ON) — the former `@Min(0)` is enforced in
   * CreditsService.createBatch for every other case (UPLOAD-NEGATIVE-DEDUCTIONS-DESIGN.md).
   */
  @IsOptional()
  @IsNumber()
  originalAmount?: number;

  @IsOptional()
  @IsString()
  narration: string = '';

  @IsEnum(CreditAwardType)
  awardType!: CreditAwardType;

  @IsEnum(UploadRowStatus)
  status!: UploadRowStatus;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  errors: string[] = [];

  /**
   * Human-readable reason a row was SKIP'd (e.g. NA for its outlet type, or a
   * blank/zero value). Optional, display-only — carried through to the upload
   * report; not used by any money-path logic.
   */
  @IsOptional()
  @IsString()
  skipReason?: string;
}

/** One deduction line of the upload preview (repeat check). */
export class UploadPreviewLineDto {
  @IsString()
  outletCode!: string;

  @IsString()
  fieldId!: string;
}

/** One PAYOUT line of the upload preview (already-invoiced check; the amount decides the re-payment exception). */
export class UploadPreviewPayoutLineDto extends UploadPreviewLineDto {
  /** Integer paise, as the save would store it. */
  @IsOptional()
  @IsInt()
  @Min(0)
  amountPaise?: number;
}

/** POST /admin/credits/upload-preview — what the confirm would do to each POINTS outlet (every tenant). */
export class UploadPreviewDto {
  @IsArray()
  @ArrayMaxSize(20000)
  @IsString({ each: true })
  outletCodes!: string[];

  @IsOptional()
  @Matches(PERIOD_RE, { message: 'Period must be YYYY-MM' })
  period?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20000)
  @ValidateNested({ each: true })
  @Type(() => UploadPreviewLineDto)
  lines?: UploadPreviewLineDto[];

  /** Credit / payout lines (amount > 0) — the REPEAT_CREDIT check (same outlet + field + period in another batch). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100000)
  @ValidateNested({ each: true })
  @Type(() => UploadPreviewLineDto)
  creditLines?: UploadPreviewLineDto[];

  /** PAYOUT lines (amount > 0) — the invoice check (outlet already has this month's live SERVICE invoice → refused). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100000)
  @ValidateNested({ each: true })
  @Type(() => UploadPreviewPayoutLineDto)
  payoutLines?: UploadPreviewPayoutLineDto[];

  /** The batch this preview already saved (re-check after save) — excluded from its own repeat-credit list. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  excludeBatchId?: string;
}

/** POST /admin/credits/batches/:id/discard — why a waiting manual-upload batch is being discarded (2026-12-21). */
export class DiscardBatchDto {
  @IsString()
  @MinLength(3, { message: 'Say briefly why this batch is being discarded (at least 3 characters).' })
  @MaxLength(500)
  reason!: string;
}

/** POST /admin/credits/batches/:id/confirm — the preview categories the admin acknowledged (owner rule 2026-11-25). */
export class ConfirmBatchDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  acknowledged?: string[];

  /**
   * Per category, the exact item keys the admin ticked (U1 round 3 — a tick binds to the items). Keys are
   * strings; the server compares them with the items it would apply now.
   */
  @IsOptional()
  @IsObject()
  ackItems?: Record<string, string[]>;

  /** Blank / zero rows of the file (they are never saved — recorded as reported). */
  @IsOptional()
  @IsInt()
  @Min(0)
  skippedRows?: number;
}

/** POST /admin/credits/batches — create a new batch. */
export class CreateBatchDto {
  @Matches(PERIOD_RE, { message: 'Period must be YYYY-MM' })
  period!: string;

  @IsInt()
  @Min(0)
  totalOutlets!: number;

  /** Whole points (a count, NOT money — no ×100 conversion). */
  @IsInt()
  @Min(0)
  totalPoints!: number;

  /** Total payout in integer paise (e.g. 1000000 = ₹10,000.00). */
  @IsInt()
  @Min(0)
  totalPayoutPaise!: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UploadRowDto)
  rows!: UploadRowDto[];
}

/**
 * GET /admin/credits/batches — server-side period filter + pagination.
 * `period` (YYYY-MM) was previously filtered CLIENT-SIDE in
 * platform/.../credits-payouts/status/page.tsx; it is now applied in the service
 * `where` (still tenant-scoped). page/limit mirror the canonical
 * channel-partners pagination pattern.
 */
export class ListBatchesQueryDto {
  @IsOptional()
  @Matches(PERIOD_RE, { message: 'Period must be YYYY-MM' })
  period?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100) // cap page size — prevents ?limit=99999999 fetching a whole tenant
  limit?: number = 50;
}

/** GET /admin/credits/fields — optional ?active=true filter. */
export class ListFieldsQueryDto {
  @IsOptional()
  @IsString()
  active?: string;
}

/** POST /admin/credits/fields — create a credit field definition. */
export class CreateFieldDto {
  @IsString()
  @MinLength(1, { message: 'Name is required' })
  name!: string;

  @IsOptional()
  @IsBoolean()
  isSeparatePayout: boolean = false;

  @IsOptional()
  @IsObject()
  outletTypeAwards: Record<string, string> = {};
}

/** Field activate/deactivate action. */
export enum FieldAction {
  activate = 'activate',
  deactivate = 'deactivate',
}

/**
 * Award value for a field's per-outlet-type map. POINTS → credited to the
 * partner wallet; PAYOUT → routed to the bank payout file; NA → row is skipped
 * for that outlet type. (NA is NOT a Prisma CreditAwardType — it is a "skip"
 * sentinel that lives only in the field's outletTypeAwards map.)
 */
export enum FieldAwardValue {
  POINTS = 'POINTS',
  PAYOUT = 'PAYOUT',
  NA = 'NA',
}

/**
 * PATCH /admin/credits/fields/:id — either flip active state (`action`) OR set
 * the per-outlet-type award map (`outletTypeAwards`). Both are optional; the
 * service rejects an empty body and validates each award value.
 */
export class PatchFieldDto {
  @IsOptional()
  @IsEnum(FieldAction)
  action?: FieldAction;

  /**
   * Maps outlet type code → award value (POINTS | PAYOUT | NA). A missing key is
   * treated as NA by the parser. Values are validated against FieldAwardValue in
   * the service so a malformed map can never misroute money.
   */
  @IsOptional()
  @IsObject()
  outletTypeAwards?: Record<string, string>;
}

/** GET /admin/credits/payout-downloads — optional ?period filter. */
export class ListPayoutDownloadsQueryDto {
  @IsOptional()
  @IsString()
  period?: string;
}

/** Payout-download group type. */
export enum PayoutGroupType {
  STANDARD = 'STANDARD',
  SEPARATE = 'SEPARATE',
}

/** POST /admin/credits/payout-downloads — generate a bank payout file. */
export class CreatePayoutDownloadDto {
  @Matches(PERIOD_RE)
  period!: string;

  @IsEnum(PayoutGroupType)
  groupType!: PayoutGroupType;

  @IsOptional()
  @IsString()
  fieldId?: string;

  @IsOptional()
  @IsString()
  fieldName?: string;

  /**
   * Owner 2026-11-26 (double-payment guard): the payout entry ids the admin acknowledged as matching a recorded
   * off-portal payment (same outlet + amount, same month or within 3 days). Every match must be listed, else the
   * download is refused with the list.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20000)
  @IsString({ each: true })
  acknowledgedOffPortalMatches?: string[];
}

/** GET /admin/credits/reversals — optional ?status / ?period filters + pagination. */
export class ListReversalsQueryDto {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  period?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100) // cap page size — prevents ?limit=99999999 fetching a whole tenant
  limit?: number = 50;
}

/** POST /admin/credits/batches/:id/reversals — initiate a reversal request. */
export class CreateReversalDto {
  @IsString()
  outletId!: string;

  @IsString()
  outletName!: string;

  @IsString()
  fieldId!: string;

  @IsString()
  fieldName!: string;

  @IsEnum(CreditAwardType)
  awardType!: CreditAwardType;

  /** Original awarded amount in integer paise (PAYOUT rows) or whole points (POINTS rows). */
  @IsInt()
  @IsPositive()
  originalPaise!: number;

  /** Requested reversal amount in integer paise (PAYOUT) or whole points (POINTS). */
  @IsInt()
  @IsPositive()
  requestedPaise!: number;

  /**
   * WP5: the WHOLE payout entries this PAYOUT reversal covers (required for every PAYOUT reversal, every tenant —
   * one engine since 2026-11-21); requestedPaise must equal their sum. Refused for POINTS.
   */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  payoutEntryIds?: string[];

  /** Fix round B (owner D5, every tenant): what the requester typed — saved as CreditReversal.requestRemarks. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  remarks?: string;
}

/** GET /admin/credits/batches/:id/payout-reversal-entries — the entries a PAYOUT reversal may select (WP5). */
export class PayoutReversalEntriesQueryDto {
  @IsString()
  @IsNotEmpty()
  outletId!: string;

  @IsString()
  @IsNotEmpty()
  fieldId!: string;
}

/** Reversal approve/reject action. */
export enum ReversalAction {
  approve = 'approve',
  reject = 'reject',
}

/** PATCH /admin/credits/reversals/:id — approve or reject. */
export class PatchReversalDto {
  @IsEnum(ReversalAction)
  action!: ReversalAction;

  /** Approved reversal amount in integer paise (PAYOUT) or whole points (POINTS). */
  @IsOptional()
  @IsInt()
  @IsPositive()
  approvedPaise?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  remarks?: string;
}

/** GET /admin/credits/payout-downloads/latest-summary — this user's latest download for the scope (fix round B). */
export class PayoutDownloadSummaryQueryDto {
  @Matches(PERIOD_RE)
  period!: string;

  @IsOptional()
  @IsEnum(PayoutGroupType)
  groupType?: PayoutGroupType;

  @IsOptional()
  @IsString()
  fieldId?: string;
}

/** Query flag for the UTR upload — ?apply=true applies, otherwise preview. */
export class UtrUploadQueryDto {
  @IsOptional()
  @IsString()
  apply?: string;
}
