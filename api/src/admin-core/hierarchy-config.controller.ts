import { Body, Controller, Delete, Get, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AdminCoreService } from './admin-core.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { CreateZonalEmployeeDto, HierarchyConfigDto, ZonalLevelDto, ZonalZoneDto } from './dto/config.dto';
import { ScratchOnlyAllowed } from '../scratch/scratch-only/scratch-only-allowed.decorator';

/**
 * Employee-hierarchy config — re-homed from
 * platform/src/app/api/admin/hierarchy-config/route.ts onto
 * /v1/admin/hierarchy-config. GIFSY_ADMIN or CLIENT_ADMIN.
 *
 * GET returns the denormalized JSON snapshot. PUT stores the snapshot AND
 * persists the authoritative relational tree (levels + Users + SalesUsers).
 */
@Controller('admin/hierarchy-config')
@Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
export class AdminHierarchyConfigController {
  constructor(private readonly svc: AdminCoreService) {}

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: Employee Hierarchy page (load)
  @ScratchOnlyAllowed()
  @Get()
  @RequirePermission('sales_org:read')
  get(@CurrentUser() user: JwtPayload) {
    return this.svc.getHierarchyConfig(user);
  }

  /**
   * PUT reads the RAW Express body instead of a `@Body()`-bound DTO on purpose.
   *
   * The `employees` array is a denormalized passthrough blob (the FE round-trips it via the
   * ProgramSetting JSON snapshot; the relational shape is validated by the persistence layer). The
   * GLOBAL ValidationPipe runs `whitelist:true` + `transform:true` + `enableImplicitConversion`,
   * which mangles each untyped (`any`) employee object two ways:
   *   (a) `transform` coerces the object into an Array instance → the JSON snapshot then serializes
   *       every employee to `[]` (stored `[[],[]]`), so the page shows 0 rows after a refresh; and
   *   (b) `whitelist` strips the object's (undeclared) props (`roleCode`, …) so the relational
   *       persist throws on `undefined.trim()`.
   * A method-level `@UsePipes` does NOT fix this — NestJS pipes STACK, so the global pipe still runs.
   * Reading `req.body` (the raw Express-parsed JSON, untouched by the pipe) is the reliable bypass.
   * `saveHierarchyConfig` validates `Array.isArray(employees)`; `persistHierarchy` validates shape.
   */
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: Employee Hierarchy page (save)
  @ScratchOnlyAllowed()
  @Put()
  @RequirePermission('sales_org:manage_hierarchy')
  save(@CurrentUser() user: JwtPayload, @Req() req: Request) {
    return this.svc.saveHierarchyConfig(user, (req.body ?? {}) as HierarchyConfigDto);
  }

  // ── Zonal admin (ZTMSE, owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) — same roles + permission as the save ──

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-10) — called by: Employee Hierarchy page (zonal panel: turn on / rename)
  @ScratchOnlyAllowed()
  @Post('zonal-level')
  @RequirePermission('sales_org:manage_hierarchy')
  enableZonalLevel(@CurrentUser() user: JwtPayload, @Body() dto: ZonalLevelDto) {
    return this.svc.enableZonalLevel(user, dto);
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-10) — called by: Employee Hierarchy page (zonal panel: turn off)
  @ScratchOnlyAllowed()
  @Delete('zonal-level')
  @RequirePermission('sales_org:manage_hierarchy')
  disableZonalLevel(@CurrentUser() user: JwtPayload) {
    return this.svc.disableZonalLevel(user);
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-10) — called by: Employee Hierarchy page (zonal panel: add)
  @ScratchOnlyAllowed()
  @Post('zonal-employee')
  @RequirePermission('sales_org:manage_hierarchy')
  createZonalEmployee(@CurrentUser() user: JwtPayload, @Body() dto: CreateZonalEmployeeDto) {
    return this.svc.createZonalEmployee(user, dto);
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-10) — called by: Employee Hierarchy page (zonal panel: change zone)
  @ScratchOnlyAllowed()
  @Put('zonal-zone')
  @RequirePermission('sales_org:manage_hierarchy')
  setZonalZone(@CurrentUser() user: JwtPayload, @Body() dto: ZonalZoneDto) {
    return this.svc.setZonalZone(user, dto);
  }
}
