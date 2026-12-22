import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { SetCreditDeductionsDto } from './dto/gifsy.dto';
import { CreditDeductionsService } from './credit-deductions.service';

/**
 * Gifsy console → client page → "Credits upload deductions" (the `creditUploadNegativeDeductions` money switch).
 *   GET /v1/gifsy/clients/:slug/credit-deductions — GIFSY_ADMIN; GIFSY_STAFF read-only (tenancy:read + tenant grant)
 *   PUT /v1/gifsy/clients/:slug/credit-deductions — GIFSY_ADMIN ONLY: deliberately NO @RequirePermission, so the
 *       RolesGuard never defers a GIFSY_STAFF past @Roles. Body { enabled: boolean } (strict).
 * The service re-checks role / permission / grant (same posture as the payout-tracker recipients routes).
 */
@Controller('gifsy/clients/:slug/credit-deductions')
export class CreditDeductionsController {
  constructor(private readonly svc: CreditDeductionsService) {}

  @Get()
  @Roles('GIFSY_ADMIN')
  @RequirePermission('tenancy:read')
  get(@CurrentUser() user: JwtPayload, @Param('slug') slug: string) {
    return this.svc.get(user, slug);
  }

  @Put()
  @Roles('GIFSY_ADMIN')
  set(@CurrentUser() user: JwtPayload, @Param('slug') slug: string, @Body() dto: SetCreditDeductionsDto) {
    return this.svc.set(user, slug, dto);
  }
}
