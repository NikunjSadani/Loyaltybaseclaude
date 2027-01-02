import { Controller, Get } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { TenantService } from '../tenant/tenant.service';
import { scratchFlagsOf, spinFlagsOf } from './campaign-live';
import { SCRATCH_LANDING_ROLES, ScratchLandingResponse } from './scratch.types';

/**
 * GET /v1/scratch/landing (SCRATCH-CARD-MODULE-DESIGN.md §5.0, M1) — TENANT-SCOPED read.
 *
 * Every staff role (SALES…, CLIENT_ADMIN, MIS_USER, GIFSY_ADMIN, GIFSY_STAFF) may call it — MIS_USER gets 403 on
 * the shared /admin/settings/features, which is why this exists; that shared endpoint is NOT changed. NOT behind
 * ScratchFeatureGuard: it must answer for every tenant (flag-less tenants get false/false).
 *
 * Response (inside the global `{ success, data }` envelope): EXACTLY four booleans `{ scratchCards, scratchOnly,
 * spinWheel, spinOnly }` (the two wheel ones added by SPIN-WHEEL-MODULE-PLAN.md §14.6; false for every client without the
 * wheel) for `user.clientId` (JWT only — no tenant input), read from the tenant config cache (TenantService.resolveClient).
 * Only an explicit boolean `true` counts. The two flags are returned as stored (no derivation between them).
 * A resolve error is NOT swallowed: it propagates as an error status so the shared layouts fail CLOSED (§7.3).
 */
@Controller('scratch')
export class ScratchLandingController {
  constructor(private readonly tenant: TenantService) {}

  @Get('landing')
  @Roles(...SCRATCH_LANDING_ROLES)
  async landing(@CurrentUser() user: JwtPayload): Promise<ScratchLandingResponse> {
    const config = await this.tenant.resolveClient(user.clientId);
    const { scratchCards, scratchOnly } = scratchFlagsOf(config.features);
    const { spinWheel, spinOnly } = spinFlagsOf(config.features);
    return { scratchCards, scratchOnly, spinWheel, spinOnly };
  }
}
