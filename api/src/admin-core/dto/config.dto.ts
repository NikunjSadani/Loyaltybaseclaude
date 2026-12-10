import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * DTOs for the JSON-blob config sub-domains — hierarchy-config, task-config,
 * kpi-config, gift-config. Ported from the corresponding Next routes.
 *
 * kpi-config and gift-config PUT bodies are raw arrays in the source; NestJS
 * cannot bind a top-level array to a DTO class, so those controllers accept the
 * array directly and the service validates `Array.isArray(...)` (mirrors source).
 */

// ── hierarchy-config ──────────────────────────────────────────────────────────
// PUT body: { employees: HierarchyEmployee[] }. The source only checks
// Array.isArray(employees); employee shape is validated by the persistence layer.
export class HierarchyConfigDto {
  @IsArray()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  employees!: any[];
}

// ── zonal admin (ZTMSE, owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) ─────────────
/** POST /admin/hierarchy-config/zonal-level — turn the zonal side level on, or rename it. */
export class ZonalLevelDto {
  /** The client's name for the role (e.g. "ZTMSE"). Blank / absent → "Zonal admin". */
  @IsOptional()
  @IsString()
  @MaxLength(40, { message: 'The name can be at most 40 characters' })
  label?: string;
}

/** PUT /admin/hierarchy-config/zonal-zone — link a zonal admin to a ZNM's zone (null = no zone). */
export class ZonalZoneDto {
  @IsString()
  @MinLength(1)
  zonalEmployeeCode!: string;

  @IsOptional()
  @IsString()
  znmEmployeeCode?: string | null;

  /** Preview only: return the warning (cards / NSM table) without saving — the panel confirms first. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

/** POST /admin/hierarchy-config/zonal-employee — add a zonal admin (position + ZONAL_ADMIN login). */
export class CreateZonalEmployeeDto {
  @IsString()
  @MinLength(1, { message: 'Employee ID is required' })
  @MaxLength(64)
  employeeCode!: string;

  @IsString()
  @MinLength(1, { message: 'Name is required' })
  @MaxLength(120)
  name!: string;

  @Matches(/^\d{10}$/, { message: 'Phone must be 10 digits' })
  phone!: string;

  @IsOptional()
  @IsString()
  znmEmployeeCode?: string | null;
}

// ── task-config ───────────────────────────────────────────────────────────────
export class CustomTaskItemDto {
  @IsString()
  id!: string;

  @IsString()
  title!: string;

  @IsString()
  subtitle!: string;

  @IsIn(['high', 'medium', 'low'])
  priority!: 'high' | 'medium' | 'low';

  @IsOptional()
  @IsString()
  startsAt?: string;

  @IsOptional()
  @IsString()
  endsAt?: string;
}

export class TaskConfigDto {
  @IsString()
  @MinLength(1, { message: 'Label is required' })
  customTaskLabel!: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomTaskItemDto)
  customTaskItems!: CustomTaskItemDto[];
}
