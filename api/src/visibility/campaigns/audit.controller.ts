import { Body, Controller, Delete, Get, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { streamObjectResponse } from '../../common/stream-object';
import { VisibilityAuditService } from './audit.service';
import { VisibilityAuditGrantsService } from './audit-grants.service';
import {
  AuditApproveDto,
  AuditHoldDto,
  AuditQueueQueryDto,
  AuditRejectDto,
  GrantAuditorDto,
  RevokeAuditorDto,
} from './audit.dto';

/**
 * /v1/visibility/audit/* — the client Visibility Auditor (VISIBILITY-CAMPAIGNS-DESIGN.md). DORMANT: every route 403s
 * unless the tenant has visibility on + PHOTO_APPROVAL + the lasting campaign marker (hasCampaignScopeConfig — switch on,
 * campaignHistory or recorded periods; owner 2027-01-02: review continues after a switch-off) (VisibilityAuditGate).
 * @Roles is the coarse floor; the service re-checks the role (assumed Gifsy only), the tenant and, for an MIS user, the
 * live auditor grant on EVERY call. No @RequirePermission: GIFSY_STAFF is not admitted (same as scratch approvals).
 *
 * Route order: the static `captures/media` is declared BEFORE `captures/:id` so `media` is never read as an id.
 */
@Controller('visibility/audit')
export class VisibilityAuditController {
  constructor(private readonly audit: VisibilityAuditService) {}

  /** May THIS caller open the visibility audit? `{ canAudit, role, reason? }` — never a 403 for the three roles. */
  @Get('me')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  me(@CurrentUser() user: JwtPayload) {
    return this.audit.selfCheck(user);
  }

  /** Campaign names for the queue filter (read-only, this tenant; same gate as the queue). */
  @Get('campaigns')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  campaigns(@CurrentUser() user: JwtPayload) {
    return this.audit.listCampaigns(user);
  }

  @Get('captures')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  list(@CurrentUser() user: JwtPayload, @Query() query: AuditQueueQueryDto) {
    return this.audit.listCaptures(user, query);
  }

  @Get('captures/media')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  async media(
    @CurrentUser() user: JwtPayload,
    @Query('key') key: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, size, contentType, inline } = await this.audit.viewMedia(user, key);
    const disposition = inline ? 'inline' : 'attachment; filename="media"';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Access is re-checked on every request (grant can be turned off) → never cached anywhere.
    res.setHeader('Cache-Control', 'private, no-store');
    return streamObjectResponse(res, { stream, size }, { type: contentType, disposition });
  }

  @Get('captures/:id')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  getOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.audit.getCapture(user, id);
  }

  @Post('captures/:id/approve')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto?: AuditApproveDto) {
    return this.audit.approve(user, id, dto?.expectedVersion);
  }

  @Post('captures/:id/reject')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  reject(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: AuditRejectDto) {
    return this.audit.reject(user, id, dto.reasonCode, dto.reason, dto.expectedVersion);
  }

  @Post('captures/:id/hold')
  @Roles('MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN')
  hold(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: AuditHoldDto) {
    return this.audit.hold(user, id, dto?.reason, dto?.expectedVersion);
  }
}

/** /v1/visibility/audit/grants — the "Auditor access" screen (head office + assumed Gifsy only). */
@Controller('visibility/audit/grants')
export class VisibilityAuditGrantsController {
  constructor(private readonly grants: VisibilityAuditGrantsService) {}

  @Get()
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  list(@CurrentUser() user: JwtPayload) {
    return this.grants.list(user);
  }

  @Post()
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  grant(@CurrentUser() user: JwtPayload, @Body() dto: GrantAuditorDto) {
    return this.grants.grant(user, dto.userId);
  }

  @Delete(':userId')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  revoke(@CurrentUser() user: JwtPayload, @Param('userId') userId: string, @Body() dto?: RevokeAuditorDto) {
    return this.grants.revoke(user, userId, dto?.reason);
  }
}
