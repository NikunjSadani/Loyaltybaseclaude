import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { externalOrigin } from '../../exports/exports.service';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_SALES_ROLES } from '../scratch.types';
import { ScratchRedeemService } from './scratch-redeem.service';
import { RedeemFieldErrorInterceptor } from './redeem-field-errors';
import {
  ScratchMyRedemptionsQueryDto,
  ScratchQuoteDto,
  ScratchRedeemDto,
  ScratchResendDto,
  ScratchSendOtpDto,
  ScratchVerifyOtpDto,
} from './dto/scratch-redeem.dto';

/** Per-user throttle on the redeem steps (design §5.2) — keyed by IdentityThrottlerGuard. */
// RedeemFieldErrorInterceptor (send-otp / verify-otp / quote / redeem): every 400 / 409 / 422 carries `details.field`
// (one-screen redeem, 2026-12-09) — body-validation errors included; scoped to these handlers only.
const REDEEM_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

/**
 * Redeem to an outlet (WP-W5, design §4.2–4.3, §5.2) — SALES only (OQ-3). ScratchFeatureGuard: tenant flag on
 * (404 otherwise). Tenant = JWT clientId. No GET changes state (M6): quote is a POST because it carries the outlet
 * mobile, and every state change is a POST.
 */
@Controller('scratch/campaigns/:campaignId')
@UseGuards(ScratchFeatureGuard)
export class ScratchRedeemController {
  constructor(private readonly svc: ScratchRedeemService) {}

  @Post('redeem/send-otp')
  @UseInterceptors(RedeemFieldErrorInterceptor)
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(REDEEM_THROTTLE)
  sendOtp(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchSendOtpDto) {
    return this.svc.sendOtp(user, campaignId, dto);
  }

  @Post('redeem/verify-otp')
  @UseInterceptors(RedeemFieldErrorInterceptor)
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(REDEEM_THROTTLE)
  verifyOtp(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchVerifyOtpDto) {
    return this.svc.verifyOtp(user, campaignId, dto);
  }

  @Post('redeem/quote')
  @UseInterceptors(RedeemFieldErrorInterceptor)
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(REDEEM_THROTTLE)
  quote(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchQuoteDto) {
    return this.svc.quote(user, campaignId, dto);
  }

  @Post('redeem')
  @UseInterceptors(RedeemFieldErrorInterceptor)
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(REDEEM_THROTTLE)
  redeem(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchRedeemDto, @Req() req: Request) {
    return this.svc.redeem(user, campaignId, dto, externalOrigin(req));
  }

  /** The rep's own redemptions (newest first, cursor paging). Never an amount (D1′ scope). */
  @Get('redemptions/mine')
  @Roles(...SCRATCH_SALES_ROLES)
  mine(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchMyRedemptionsQueryDto) {
    return this.svc.mine(user, campaignId, q);
  }

  /** Gifsy only: rotate and return the new link once (M6). */
  @Post('redemptions/:redemptionId/link')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_GIFSY_ROLES)
  rotateLink(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('redemptionId') redemptionId: string,
    @Req() req: Request,
  ) {
    return this.svc.rotateLink(user, campaignId, redemptionId, externalOrigin(req));
  }
}

/** Campaign picker for the redeem screen + resend (design §5.2). */
@Controller('scratch')
@UseGuards(ScratchFeatureGuard)
export class ScratchRedeemMiscController {
  constructor(private readonly svc: ScratchRedeemService) {}

  @Get('redeem/campaigns')
  @Roles(...SCRATCH_SALES_ROLES)
  campaigns(@CurrentUser() user: JwtPayload) {
    return this.svc.campaigns(user);
  }

  /** New link, old link stops (OQ-7). The redeemer, their upline, HO, Gifsy — the service checks the downline. */
  @Post('redemptions/:redemptionId/resend')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_SALES_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES)
  @Throttle(REDEEM_THROTTLE)
  resend(@CurrentUser() user: JwtPayload, @Param('redemptionId') redemptionId: string, @Body() dto: ScratchResendDto, @Req() req: Request) {
    return this.svc.resend(user, redemptionId, dto, externalOrigin(req));
  }
}
