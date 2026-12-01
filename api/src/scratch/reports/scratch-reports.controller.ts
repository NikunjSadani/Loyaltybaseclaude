import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES } from '../scratch.types';
import { ScratchReportsService } from './scratch-reports.service';
import { ScratchRedemptionFiltersDto, ScratchRedemptionListQueryDto } from './dto/scratch-reports.dto';

/** Every staff reader (design §5.2): SALES, HO, assumed GIFSY, MIS (read-only — GET only, OQ-10). No GIFSY_STAFF. */
const READERS = [...SCRATCH_SALES_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;
/** The zone list (UNZONED visibility, §3.2): HO, Gifsy, MIS. */
const ZONE_READERS = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;

/**
 * GET /v1/scratch/me (WP-W7) — role, hierarchy level, which menu items apply, campaigns + live state.
 * ScratchFeatureGuard: tenant flag on (404 otherwise); un-assumed Gifsy ⇒ 400. Tenant = JWT clientId only.
 */
@Controller('scratch')
@UseGuards(ScratchFeatureGuard)
export class ScratchMeController {
  constructor(private readonly svc: ScratchReportsService) {}

  @Get('me')
  @Roles(...READERS)
  me(@CurrentUser() user: JwtPayload) {
    return this.svc.me(user);
  }
}

/**
 * /v1/scratch/campaigns/:campaignId — dashboard, transactions (+ Excel rows), zones (WP-W7, design §5.2, §7.1).
 * Read-only; SALES never receive an unrevealed amount (masked in the service — D1′ scope).
 */
@Controller('scratch/campaigns/:campaignId')
@UseGuards(ScratchFeatureGuard)
export class ScratchReportsController {
  constructor(private readonly svc: ScratchReportsService) {}

  @Get('dashboard')
  @Roles(...READERS)
  dashboard(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.dashboard(user, campaignId);
  }

  @Get('redemptions')
  @Roles(...READERS)
  redemptions(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRedemptionListQueryDto) {
    return this.svc.redemptions(user, campaignId, q);
  }

  /** Excel rows — SALES only at ZNM / NSM (OQ-19), masked like the screen; HO / Gifsy / MIS always. */
  @Get('redemptions/export')
  @Roles(...READERS)
  exportRedemptions(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRedemptionFiltersDto) {
    return this.svc.exportRedemptions(user, campaignId, q);
  }

  @Get('zones')
  @Roles(...ZONE_READERS)
  zones(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.zones(user, campaignId);
  }
}
