import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { externalOrigin } from '../../exports/exports.service';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchSetupService } from './scratch-setup.service';
import {
  CreateScratchCampaignDto,
  CreateScratchClubDto,
  ScratchBandDto,
  ScratchSwitchDto,
  UpdateScratchBandDto,
  UpdateScratchCampaignDto,
  UpdateScratchClubDto,
} from './dto/scratch-setup.dto';

/**
 * /v1/scratch/setup — campaign / club / band setup + switch (SCRATCH-CARD-MODULE-DESIGN.md §5.1, WP-W1).
 * GIFSY_ADMIN ONLY for reads AND writes (D8, OQ-4). GIFSY_STAFF is refused by RolesGuard (no @RequirePermission ⇒ no
 * staff defer). ScratchFeatureGuard: tenant flag must be on, and an UN-assumed Gifsy admin gets 400 "assume a brand".
 * Tenant = the JWT clientId (the assumed brand) only. No GET changes state (M6).
 */
@Controller('scratch/setup')
@UseGuards(ScratchFeatureGuard)
@Roles('GIFSY_ADMIN')
export class ScratchSetupController {
  constructor(private readonly setup: ScratchSetupService) {}

  @Get('campaigns')
  list(@CurrentUser() user: JwtPayload) {
    return this.setup.listCampaigns(user.clientId);
  }

  @Get('campaigns/:id')
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Req() req: Request) {
    return this.setup.getCampaign(user.clientId, id, externalOrigin(req));
  }

  @Post('campaigns')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateScratchCampaignDto) {
    return this.setup.createCampaign(user, dto);
  }

  @Patch('campaigns/:id')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateScratchCampaignDto, @Req() req: Request) {
    return this.setup.updateCampaign(user, id, dto, externalOrigin(req));
  }

  @Post('campaigns/:id/switch')
  switch(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ScratchSwitchDto, @Req() req: Request) {
    return this.setup.switchCampaign(user, id, dto.on, externalOrigin(req));
  }

  @Post('campaigns/:id/clubs')
  createClub(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CreateScratchClubDto) {
    return this.setup.createClub(user, id, dto);
  }

  @Patch('clubs/:clubId')
  updateClub(@CurrentUser() user: JwtPayload, @Param('clubId') clubId: string, @Body() dto: UpdateScratchClubDto) {
    return this.setup.updateClub(user, clubId, dto);
  }

  @Delete('clubs/:clubId')
  deleteClub(@CurrentUser() user: JwtPayload, @Param('clubId') clubId: string) {
    return this.setup.deleteClub(user, clubId);
  }

  @Post('clubs/:clubId/bands')
  addBand(@CurrentUser() user: JwtPayload, @Param('clubId') clubId: string, @Body() dto: ScratchBandDto) {
    return this.setup.addBand(user, clubId, dto);
  }

  @Patch('bands/:bandId')
  updateBand(@CurrentUser() user: JwtPayload, @Param('bandId') bandId: string, @Body() dto: UpdateScratchBandDto) {
    return this.setup.updateBand(user, bandId, dto);
  }

  @Delete('bands/:bandId')
  deleteBand(@CurrentUser() user: JwtPayload, @Param('bandId') bandId: string) {
    return this.setup.deleteBand(user, bandId);
  }
}
