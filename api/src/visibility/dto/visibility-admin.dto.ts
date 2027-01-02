import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { validateFormSchema } from '../visibility-form.helper';

/**
 * visibility-admin.dto.ts — GIFSY_ADMIN authoring DTOs for the Visibility (POSM)
 * feature: the per-tenant capture CONFIG (outlet scope / frequency / allowed sales
 * levels / geo-fence) and the versioned capture FORM.
 *
 * Design: docs/plans/VISIBILITY-POSM-DESIGN.md §1 (D5/D6/D8/D10), §6.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Config (D5/D6/D8/D10)
// ─────────────────────────────────────────────────────────────────────────────

export class GeoFenceDto {
  @IsBoolean()
  enabled!: boolean;

  /** Geo-fence radius in metres. Positive integer 1..5000 (design suggests 50). */
  @IsInt()
  @Min(1)
  @Max(5000)
  radiusMeters!: number;
}

export class SetVisibilityConfigDto {
  /** Outlet scope = list of OutletType.code (e.g. ["SSS","SSS_TOT"]); may be empty. */
  @IsArray()
  @IsString({ each: true })
  outletScope!: string[];

  /** Captures required per calendar month → windows. Integer 1..4. */
  @IsInt()
  @Min(1)
  @Max(4)
  frequencyPerMonth!: number;

  /** SalesHierarchyLevel.code values that may capture; may be empty. */
  @IsArray()
  @IsString({ each: true })
  allowedSalesLevels!: string[];

  @IsObject()
  @ValidateNested()
  @Type(() => GeoFenceDto)
  geoFence!: GeoFenceDto;

  /**
   * APPLIES-TO (D12): Outlet.programName values that narrow `outletScope` further; empty = all
   * programs. OPTIONAL — an ABSENT key carries over the stored list (stale-tab safety, plan §4).
   * Validated ⊆ (tenant outletPrograms ∪ live values), case-insensitive, by the service.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  programs?: string[];

  /** Outlet.programCategory values (independent of `programs`, D11). Same rules as `programs`. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  subPrograms?: string[];

  /**
   * Sales photo view (TENANT-SCOPED): SalesHierarchyLevel.code values whose users may see this month's capture photos of
   * their team's outlets in the sales app. OPTIONAL — an ABSENT key carries over the stored list (a stale editor never
   * wipes it); an empty list turns the feature OFF (the key is then not stored at all).
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  salesPhotoViewLevels?: string[];

  /**
   * Approve-override (TENANT-SCOPED): let reviewers approve a capture whose photo(s) were rejected. OPTIONAL — an ABSENT
   * key carries over the stored value (a stale editor never flips it); stored only when `true`.
   */
  // Strict boolean: the RAW value (the global implicit conversion would turn the string "false" into true).
  @IsOptional()
  @Transform(({ obj }) => (obj as Record<string, unknown>).allowApproveOverride)
  @IsBoolean()
  allowApproveOverride?: boolean;

  /**
   * Approve-override GRACE (TENANT-SCOPED, owner 2027-01-01): whole IST days after a window closes during which the
   * override is still allowed. Integer 0–10 (0 = none). OPTIONAL — an ABSENT key carries over the stored value; stored
   * only when > 0. Strict integer: the RAW value (a string "3" is refused, never implicitly converted).
   */
  @IsOptional()
  @Transform(({ obj }) => (obj as Record<string, unknown>).overrideGraceDays)
  @IsInt()
  @Min(0)
  @Max(10)
  overrideGraceDays?: number;

  /**
   * Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md): only outlets in a live campaign are capturable + the client
   * Visibility Auditor flow. OPTIONAL — an ABSENT key carries over the stored value; stored only when `true`. A change is
   * GIFSY_ADMIN-only and needs frequencyPerMonth 1 (checked in the service with plain messages).
   */
  // Strict boolean: the RAW value (the global implicit conversion would turn the string "false" into true).
  @IsOptional()
  @Transform(({ obj }) => (obj as Record<string, unknown>).campaigns)
  @IsBoolean()
  campaigns?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Versioned capture form (D9/D11/D16)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Custom class-validator decorator: validates the formSchema structure using the pure
 * `validateFormSchema` helper. Each structural error is concatenated into a single
 * validation message.
 */
function IsValidVisibilityFormSchema(validationOptions?: ValidationOptions) {
  // eslint-disable-next-line @typescript-eslint/ban-types
  return function (object: Object, propertyName: string) {
    registerDecorator({
      name: 'isValidVisibilityFormSchema',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          return validateFormSchema(value).length === 0;
        },
        defaultMessage(args: ValidationArguments): string {
          return validateFormSchema(args.value).join(' | ');
        },
      },
    });
  };
}

export class UpsertVisibilityFormDto {
  @IsObject()
  @IsValidVisibilityFormSchema()
  formSchema!: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Outlets-in-scope listing (admin)
// ─────────────────────────────────────────────────────────────────────────────

export class ScopeOutletsQueryDto {
  /** Optional free-text filter over outlet name / code. */
  @IsOptional()
  @IsString()
  q?: string;

  @IsOptional()
  @IsString()
  zone?: string;

  @IsOptional()
  @IsString()
  state?: string;
}
