import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsISO8601, IsString, MaxLength } from 'class-validator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PayoutTrackerRecipientsService } from './payout-tracker.recipients.service';

/** Request-size guard only — the real ceiling (MAX_TOTAL_RECIPIENTS distinct To + CC) is enforced, with a readable
 *  message, by the shared recipient rules in the service. */
const MAX_ENTRIES_PER_LIST = 5000;

export class UpdatePayoutTrackerRecipientsDto {
  @IsArray()
  @ArrayMaxSize(MAX_ENTRIES_PER_LIST)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  recipients!: string[];

  @IsArray()
  @ArrayMaxSize(MAX_ENTRIES_PER_LIST)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  cc!: string[];

  /** The row's updatedAt as loaded by GET — the write is refused (409) if the row changed since. */
  @IsISO8601({ strict: true }, { message: 'expectedUpdatedAt must be the updatedAt value returned by GET' })
  expectedUpdatedAt!: string;
}

/**
 * Gifsy console → client page → "Daily payout-tracker email" (per-tenant tracker To / CC).
 *   GET /v1/gifsy/clients/:slug/payout-tracker             — tenancy:read  (the client page itself needs it)
 *   PUT /v1/gifsy/clients/:slug/payout-tracker/recipients  — tenancy:write (benign tenant config incl. report
 *                                                            recipients; same key as the platform digest recipients)
 * @Roles('GIFSY_ADMIN') + @RequirePermission → GIFSY_ADMIN, or GIFSY_STAFF whose role holds the key (RolesGuard defers
 * to the always-on staff PermissionGuard). The service re-checks role + permission and the staff tenant grant.
 */
@Controller('gifsy/clients/:slug/payout-tracker')
export class PayoutTrackerRecipientsController {
  constructor(private readonly svc: PayoutTrackerRecipientsService) {}

  @Get()
  @Roles('GIFSY_ADMIN')
  @RequirePermission('tenancy:read')
  get(@CurrentUser() user: JwtPayload, @Param('slug') slug: string) {
    return this.svc.get(user, slug);
  }

  @Put('recipients')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('tenancy:write')
  update(@CurrentUser() user: JwtPayload, @Param('slug') slug: string, @Body() dto: UpdatePayoutTrackerRecipientsDto) {
    return this.svc.update(user, slug, dto);
  }
}
