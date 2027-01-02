import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { SPIN_GIFSY_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinHistoryQueryDto, SpinMessageListQueryDto, SpinResendDto } from './dto/spin-messages.dto';
import { SpinHistoryService } from './spin-history.service';
import { SpinMessagesService } from './spin-messages.service';

/** /v1/spin/messages — GIFSY_ADMIN working inside a client only (plan §15). */
@Controller('spin/messages/campaigns/:campaignId')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinMessagesController {
  constructor(private readonly messages: SpinMessagesService) {}

  @Get()
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinMessageListQueryDto) {
    return this.messages.list(user, campaignId, q);
  }

  @Post('send-waiting')
  @HttpCode(HttpStatus.OK)
  sendWaiting(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.messages.sendWaiting(user, campaignId);
  }

  @Post(':messageId/resend')
  @HttpCode(HttpStatus.OK)
  resend(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('messageId') messageId: string, @Body() dto: SpinResendDto) {
    return this.messages.resend(user, campaignId, messageId, dto);
  }
}

/** /v1/spin/history — GIFSY_ADMIN working inside a client only: it can hold PAN numbers. */
@Controller('spin/history/campaigns/:campaignId')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinHistoryController {
  constructor(private readonly history: SpinHistoryService) {}

  @Get()
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinHistoryQueryDto) {
    return this.history.list(user, campaignId, q);
  }
}
