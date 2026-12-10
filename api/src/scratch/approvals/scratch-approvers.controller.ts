import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES } from '../scratch.types';
import { ScratchApproversService } from './scratch-approvers.service';

/** Who manages approver grants: head office (CLIENT_ADMIN) + assumed GIFSY_ADMIN. Never MIS / SALES / GIFSY_STAFF. */
export const SCRATCH_APPROVER_MANAGER_ROLES = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES] as const;

export class ScratchApproverSetDto {
  @IsBoolean({ message: 'Say whether this person can approve (true or false).' }) canApprove!: boolean;
}

/**
 * /v1/scratch/approvers (owner 2026-12-07 — "MIS user + approve right"). ScratchFeatureGuard: module flag on (404),
 * un-assumed Gifsy ⇒ 400. The service re-checks role + tenant.
 */
@Controller('scratch/approvers')
@UseGuards(ScratchFeatureGuard)
export class ScratchApproversController {
  constructor(private readonly svc: ScratchApproversService) {}

  @Get()
  @Roles(...SCRATCH_APPROVER_MANAGER_ROLES)
  list(@CurrentUser() user: JwtPayload) {
    return this.svc.list(user);
  }

  @Put(':userId')
  @Roles(...SCRATCH_APPROVER_MANAGER_ROLES)
  set(@CurrentUser() user: JwtPayload, @Param('userId') userId: string, @Body() dto: ScratchApproverSetDto) {
    return this.svc.set(user, userId, dto.canApprove);
  }
}
