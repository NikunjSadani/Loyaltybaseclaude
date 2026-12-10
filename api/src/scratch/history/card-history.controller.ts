import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';
import { ScratchCardHistoryService } from './card-history.service';
import { CardActionsQueryDto, CardHistoryQueryDto } from './dto/card-history.dto';

/**
 * Card History (old app `CardHistory.tsx`) — READ-ONLY. HO, assumed Gifsy, MIS, SALES managers and the zonal admin (their
 * zone, like a ZNM; the service refuses one whose zone is not set). The service refuses a
 * SALES user with nobody below them, and scopes SALES to cards that are / were in their team. No GIFSY_STAFF.
 */
const READERS = [...SCRATCH_SALES_ROLES, ...SCRATCH_ZONAL_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;

@Controller('scratch/campaigns/:campaignId/card-history')
@UseGuards(ScratchFeatureGuard)
export class ScratchCardHistoryController {
  constructor(private readonly svc: ScratchCardHistoryService) {}

  /** Search cards: `q` (card number / person name or code / outlet ID / outlet name / ref), `clubId`, `stage`, paging. */
  @Get()
  @Roles(...READERS)
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: CardHistoryQueryDto) {
    return this.svc.list(user, campaignId, q);
  }

  /** All actions (owner decision B): one row per card per action, newest first. Declared BEFORE `:cardId`. */
  @Get('actions')
  @Roles(...READERS)
  actions(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: CardActionsQueryDto) {
    return this.svc.actions(user, campaignId, q);
  }

  /** One card: summary + its whole trail, oldest first. */
  @Get(':cardId')
  @Roles(...READERS)
  detail(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('cardId') cardId: string) {
    return this.svc.detail(user, campaignId, cardId);
  }
}
