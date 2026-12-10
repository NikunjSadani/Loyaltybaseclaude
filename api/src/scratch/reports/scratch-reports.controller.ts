import { Controller, Get, Param, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';
import { ScratchReportsService } from './scratch-reports.service';
import { ScratchHistoryService } from './scratch-history.service';
import { ScratchRedemptionFiltersDto, ScratchRedemptionListQueryDto } from './dto/scratch-reports.dto';

/**
 * Every staff reader (design §5.2): SALES, the zonal admin (their zone only — like a ZNM), HO, assumed GIFSY, MIS
 * (read-only — GET only, OQ-10). No GIFSY_STAFF.
 */
const READERS = [...SCRATCH_SALES_ROLES, ...SCRATCH_ZONAL_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;
/** The zone list (UNZONED visibility, §3.2): HO, Gifsy, MIS. */
const ZONE_READERS = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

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
  constructor(
    private readonly svc: ScratchReportsService,
    private readonly history: ScratchHistoryService,
  ) {}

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

  /**
   * 1b B3 — redemption history, ONE ROW PER CARD (.xlsx). HO / Gifsy / MIS (brand); SALES only at ZNM / NSM (team,
   * unrevealed amounts written as "Hidden until scratched"); every other SALES rung → 403 (the service refuses).
   */
  @Get('reports/redemption-history.xlsx')
  @Roles(...READERS)
  async redemptionHistory(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRedemptionFiltersDto) {
    const { buffer, filename } = await this.history.historyXlsx(user, campaignId, q);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** 1b B4 — unclaimed links (LINK_SENT / OPENED / UPI_CAPTURED), cursor paging. SALES = team; others = brand. */
  @Get('unclaimed')
  @Roles(...READERS)
  unclaimed(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRedemptionListQueryDto) {
    return this.history.unclaimed(user, campaignId, q);
  }

  /** 1b B4 — unclaimed links as Excel: ZNM / NSM (team), HO, Gifsy, MIS (the service refuses other SALES). */
  @Get('unclaimed.xlsx')
  @Roles(...READERS)
  async unclaimedXlsx(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRedemptionFiltersDto) {
    const { buffer, filename } = await this.history.unclaimedXlsx(user, campaignId, q);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  @Get('zones')
  @Roles(...ZONE_READERS)
  zones(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.zones(user, campaignId);
  }
}
