import { Controller, Get, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES } from '../scratch.types';
import { ScratchLoginHistoryService } from './login-history.service';
import { LoginHistoryFiltersDto, LoginHistoryListQueryDto } from './dto/login-history.dto';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Login history (owner 2026-12-09): head office (CLIENT_ADMIN) + assumed GIFSY_ADMIN only. Never MIS / SALES / GIFSY_STAFF. */
export const SCRATCH_LOGIN_HISTORY_ROLES = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES] as const;

/**
 * /v1/scratch/login-history. ScratchFeatureGuard: module flag on (404), un-assumed Gifsy ⇒ 400. The service re-checks
 * role + assumed + tenant. Responses are `Cache-Control: private, no-store` (global no-store-by-default middleware).
 */
@Controller('scratch/login-history')
@UseGuards(ScratchFeatureGuard)
export class ScratchLoginHistoryController {
  constructor(private readonly svc: ScratchLoginHistoryService) {}

  @Get()
  @Roles(...SCRATCH_LOGIN_HISTORY_ROLES)
  list(@CurrentUser() user: JwtPayload, @Query() q: LoginHistoryListQueryDto) {
    return this.svc.list(user, q);
  }

  /** Every filtered row (same filters + sort as the screen) as Excel. Audited (EXPORT). */
  @Get('export.xlsx')
  @Roles(...SCRATCH_LOGIN_HISTORY_ROLES)
  async export(@CurrentUser() user: JwtPayload, @Query() q: LoginHistoryFiltersDto): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.exportXlsx(user, q);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }
}
