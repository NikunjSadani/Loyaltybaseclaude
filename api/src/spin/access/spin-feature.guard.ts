import { BadRequestException, CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { spinFlagsOf } from '../../scratch/campaign-live';

export const SPIN_MODULE_OFF_MESSAGE = 'Spin the Wheel is not switched on for this brand.';
export const SPIN_ASSUME_FIRST_MESSAGE = 'Choose a brand to work in first (assume a brand), then open Spin the Wheel.';

/**
 * SpinFeatureGuard (SPIN-WHEEL-MODULE-PLAN.md §9 P1) — TENANT-SCOPED, modelled on ScratchFeatureGuard. Applied with
 * @UseGuards on every wheel controller that needs a login (staff and partner). Runs after the global JWT / Roles / Tenant guards.
 *
 * - Tenant = `user.clientId` from the JWT only. An UN-assumed Gifsy operator has no tenant ⇒ 400 "assume a brand first".
 * - `features.spinWheel` must be EXACTLY `true` and the client not INACTIVE, else 404 with a clear message. Read UNCACHED
 *   (one primary-key lookup) so switching the wheel off takes effect at once on every instance.
 * - Fails CLOSED: a read error is a 404, never an admit.
 * Stamps `req.spinFeatures` for handlers that need the flags.
 */
@Injectable()
export class SpinFeatureGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ user?: JwtPayload; spinFeatures?: unknown }>();
    const user = req.user;
    if (!user?.clientId) throw new NotFoundException(SPIN_MODULE_OFF_MESSAGE);
    if ((user.role === 'GIFSY_ADMIN' || user.role === 'GIFSY_STAFF') && user.assumed !== true) {
      throw new BadRequestException(SPIN_ASSUME_FIRST_MESSAGE);
    }
    let row: { features: unknown; status: string } | null = null;
    try {
      row = await this.prisma.client.findUnique({
        where: { id: user.clientId },
        select: { features: true, status: true },
      });
    } catch {
      row = null;
    }
    if (!row || row.status === 'INACTIVE') throw new NotFoundException(SPIN_MODULE_OFF_MESSAGE);
    const flags = spinFlagsOf(row.features);
    if (!flags.spinWheel) throw new NotFoundException(SPIN_MODULE_OFF_MESSAGE);
    req.spinFeatures = flags;
    return true;
  }
}
