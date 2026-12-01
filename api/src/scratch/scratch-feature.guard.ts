import { BadRequestException, CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { scratchFlagsOf } from './campaign-live';

export const SCRATCH_MODULE_OFF_MESSAGE = 'Scratch cards are not switched on for this brand.';
export const SCRATCH_ASSUME_FIRST_MESSAGE = 'Choose a brand to work in first (assume a brand), then open scratch cards.';

/**
 * ScratchFeatureGuard (SCRATCH-CARD-MODULE-DESIGN.md §5) — TENANT-SCOPED. Applied with @UseGuards on every scratch
 * STAFF controller (never on the landing endpoint, §5.0). Runs after the global JWT/Roles/Tenant guards.
 *
 * - Tenant = `user.clientId` from the JWT only. An UN-assumed Gifsy operator has no tenant context ⇒ 400
 *   "assume a brand first" (§5).
 * - `features.scratchCards` must be EXACTLY `true` and the client not INACTIVE, else **404** with a clear message
 *   (design §5 + §9.1 "flag off ⇒ 404 staff"). Read UNCACHED (one PK lookup) so switching the module off takes
 *   effect at once on every instance — TenantService's 5-minute cache would leave it on for up to 5 min.
 * - Fails CLOSED: a read error is a 404, never an admit.
 * Stamps `req.scratchFeatures` for handlers that need the flags (e.g. the live predicate).
 */
@Injectable()
export class ScratchFeatureGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ user?: JwtPayload; scratchFeatures?: unknown }>();
    const user = req.user;
    if (!user?.clientId) throw new NotFoundException(SCRATCH_MODULE_OFF_MESSAGE);
    if ((user.role === 'GIFSY_ADMIN' || user.role === 'GIFSY_STAFF') && user.assumed !== true) {
      throw new BadRequestException(SCRATCH_ASSUME_FIRST_MESSAGE);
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
    if (!row || row.status === 'INACTIVE') throw new NotFoundException(SCRATCH_MODULE_OFF_MESSAGE);
    const flags = scratchFlagsOf(row.features);
    if (!flags.scratchCards) throw new NotFoundException(SCRATCH_MODULE_OFF_MESSAGE);
    req.scratchFeatures = flags;
    return true;
  }
}
