import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PayoutTrackerRecipientsService } from './payout-tracker.recipients.service';

/** Request-size guard only — the real ceiling (MAX_TOTAL_RECIPIENTS distinct To + CC) is enforced, with a readable
 *  message, by the shared recipient rules in the service. */
const MAX_ENTRIES_PER_LIST = 5000;

/** Trim each string entry BEFORE @MaxLength, so a padded but otherwise fine entry is judged on its real length. */
const trimEach = ({ value }: { value: unknown }) =>
  Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v.trim() : v)) : value;

export class UpdatePayoutTrackerRecipientsDto {
  @Transform(trimEach)
  @IsArray()
  @ArrayMaxSize(MAX_ENTRIES_PER_LIST)
  @IsString({ each: true })
  @MaxLength(320, { each: true, message: 'Each address must be at most 320 characters' })
  recipients!: string[];

  @Transform(trimEach)
  @IsArray()
  @ArrayMaxSize(MAX_ENTRIES_PER_LIST)
  @IsString({ each: true })
  @MaxLength(320, { each: true, message: 'Each address must be at most 320 characters' })
  cc!: string[];

  /** The `version` returned by GET — the write is refused (409) if the row changed in any way since. */
  @IsString()
  @MinLength(1, { message: 'expectedVersion must be the version value returned by GET' })
  @MaxLength(200)
  expectedVersion!: string;
}

/**
 * Gifsy console → client page → "Daily payout-tracker email".
 *   GET /v1/gifsy/clients/:slug/payout-tracker             — GIFSY_ADMIN; GIFSY_STAFF read-only (tenancy:read + grant)
 *   PUT /v1/gifsy/clients/:slug/payout-tracker/recipients  — GIFSY_ADMIN ONLY: deliberately NO @RequirePermission, so
 *       the RolesGuard never defers a GIFSY_STAFF past @Roles (same posture as the ticket-remarks email routes).
 * The service re-checks role / permission / grant.
 */
@Controller('gifsy/clients/:slug/payout-tracker')
export class PayoutTrackerRecipientsController {
  constructor(private readonly svc: PayoutTrackerRecipientsService) {}

  @Get()
  @Roles('GIFSY_ADMIN')
  @RequirePermission('tenancy:read')
  get(@CurrentUser() user: JwtPayload, @Param('slug') slug: string) {
    return this.svc.getForConsole(user, slug);
  }

  @Put('recipients')
  @Roles('GIFSY_ADMIN')
  update(@CurrentUser() user: JwtPayload, @Param('slug') slug: string, @Body() dto: UpdatePayoutTrackerRecipientsDto) {
    return this.svc.updateForConsole(user, slug, dto);
  }
}

/**
 * Client admin portal → Settings → "Daily payout-tracker email" — the caller's OWN tenant, taken from the session
 * (there is no client id in the path or body, so a client admin can never reach another client's list).
 *   GET /v1/admin/payout-tracker             — CLIENT_ADMIN, or a GIFSY_ADMIN assumed into the tenant
 *   PUT /v1/admin/payout-tracker/recipients  — same
 * No @RequirePermission: GIFSY_STAFF is never admitted (owner decision: staff may not change it), and the per-tenant
 * legacy RBAC flag must not hide a client admin's own email list. The service re-checks the role.
 */
@Controller('admin/payout-tracker')
export class AdminPayoutTrackerRecipientsController {
  constructor(private readonly svc: PayoutTrackerRecipientsService) {}

  @Get()
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  get(@CurrentUser() user: JwtPayload) {
    return this.svc.getForTenant(user);
  }

  @Put('recipients')
  @Roles('CLIENT_ADMIN', 'GIFSY_ADMIN')
  update(@CurrentUser() user: JwtPayload, @Body() dto: UpdatePayoutTrackerRecipientsDto) {
    return this.svc.updateForTenant(user, dto);
  }
}
