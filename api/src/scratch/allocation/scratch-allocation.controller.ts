import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';
import { ScratchAllocationService } from './scratch-allocation.service';
import { ScratchAllocateDto, ScratchRetrieveDto, ScratchRetrievePreviewQueryDto } from './dto/scratch-allocation.dto';

/**
 * Movers (design §5.2): SALES (any rung — the downline check refuses a rep with no team), HO, assumed GIFSY, and the
 * zonal admin (ZTMSE — gives from their own stock to anyone in their zone, takes back from anyone in it; the service
 * refuses outside the zone).
 */
const MOVER_ROLES = [...SCRATCH_SALES_ROLES, ...SCRATCH_ZONAL_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES] as const;
/** Readers of the balances / removed-holders tile: the movers + MIS (read-only, OQ-10). */
const READER_ROLES = [...MOVER_ROLES, ...SCRATCH_MIS_ROLES] as const;

/**
 * /v1/scratch/campaigns/:campaignId — allocate / retrieve / team balances / removed holders (WP-W4, design §4.6, §5.2).
 * ScratchFeatureGuard: tenant flag on (404 otherwise), un-assumed Gifsy ⇒ 400. Tenant = JWT clientId only.
 * Allocation + retrieval refuse after end, and for the sales team also while switched off / not started (OQ-14) with a 409 naming the reason. No GET changes state (M6).
 */
@Controller('scratch/campaigns/:campaignId')
@UseGuards(ScratchFeatureGuard)
export class ScratchAllocationController {
  constructor(private readonly svc: ScratchAllocationService) {}

  @Get('team')
  @Roles(...READER_ROLES)
  team(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.team(user, campaignId);
  }

  @Get('removed-holders')
  @Roles(...READER_ROLES)
  removedHolders(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.removedHolders(user, campaignId);
  }

  @Post('allocations')
  @HttpCode(HttpStatus.OK)
  @Roles(...MOVER_ROLES)
  allocate(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchAllocateDto) {
    return this.svc.allocate(user, campaignId, dto);
  }

  @Get('retrievals/preview')
  @Roles(...MOVER_ROLES)
  previewRetrieval(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchRetrievePreviewQueryDto) {
    return this.svc.previewRetrieval(user, campaignId, q);
  }

  @Post('retrievals')
  @HttpCode(HttpStatus.OK)
  @Roles(...MOVER_ROLES)
  retrieve(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchRetrieveDto) {
    return this.svc.retrieve(user, campaignId, dto);
  }
}

/** GET /v1/scratch/allocation/campaigns — the allocate screen's campaign picker (reader roles, tenant-scoped). */
@Controller('scratch/allocation')
@UseGuards(ScratchFeatureGuard)
export class ScratchAllocationCampaignsController {
  constructor(private readonly svc: ScratchAllocationService) {}

  @Get('campaigns')
  @Roles(...READER_ROLES)
  campaigns(@CurrentUser() user: JwtPayload) {
    return this.svc.campaigns(user);
  }
}
