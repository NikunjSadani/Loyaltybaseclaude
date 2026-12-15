import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { externalOrigin } from '../../exports/exports.service';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { REDEMPTION_ADMIN_ROLE } from './redemption-admin.rules';
import { ScratchRedemptionAdminService } from './redemption-admin.service';
import { ScratchRedemptionDeleteDto, ScratchRedemptionEditDto } from './dto/redemption-admin.dto';

/**
 * Gifsy "Edit / Delete an unpaid redemption" (owner 2026-12-15). An ASSUMED GIFSY_ADMIN only (GIFSY_STAFF, head office,
 * MIS and sales never). ScratchFeatureGuard: module flag on (404), un-assumed Gifsy ⇒ 400. The service re-checks role +
 * tenant. Works after switch-off / end date (a fix-up action, like payments) — no campaign-live check.
 */
@Controller('scratch/campaigns/:campaignId/redemptions/:redemptionId')
@Roles(REDEMPTION_ADMIN_ROLE)
@UseGuards(ScratchFeatureGuard)
export class ScratchRedemptionAdminController {
  constructor(private readonly svc: ScratchRedemptionAdminService) {}

  @Get('manage')
  manage(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('redemptionId') redemptionId: string) {
    return this.svc.manage(user, campaignId, redemptionId);
  }

  @Post('delete')
  @HttpCode(HttpStatus.OK)
  remove(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('redemptionId') redemptionId: string,
    @Body() dto: ScratchRedemptionDeleteDto,
  ) {
    return this.svc.remove(user, campaignId, redemptionId, dto);
  }

  @Post('edit')
  @HttpCode(HttpStatus.OK)
  edit(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('redemptionId') redemptionId: string,
    @Body() dto: ScratchRedemptionEditDto,
    @Req() req: Request,
  ) {
    return this.svc.edit(user, campaignId, redemptionId, dto, externalOrigin(req));
  }
}

