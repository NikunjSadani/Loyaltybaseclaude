import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { ListLeaderboardQueryDto } from './dto/leaderboard.dto';
import { resolveActivePartnerId } from '../common/partner-group.helper';

/**
 * Leaderboard — ported from platform/src/app/api/leaderboard/* onto /v1.
 * Tenant-scoped by clientId (from the session-bound JWT): only the latest
 * published snapshot for a config owned by the caller's tenant is returned.
 * Business logic lives here; the controller is a thin HTTP adapter.
 */
/** Display unit for a board's score: SALES_VALUE → 'INR' (₹, whole); GROWTH_PERCENTAGE → '%' (1 decimal);
 *  POINTS_EARNED / REDEMPTION_COUNT → null (a bare count, whole). Exported for tests. */
export function leaderboardScoreUnit(type?: string | null): 'INR' | '%' | null {
  if (type === 'SALES_VALUE') return 'INR';
  if (type === 'GROWTH_PERCENTAGE') return '%';
  return null;
}

@Injectable()
export class LeaderboardService {
  constructor(private readonly prisma: PrismaService) {}

  /** GET /v1/leaderboard — the latest published leaderboard for the caller's tenant. */
  async list(user: JwtPayload, q: ListLeaderboardQueryDto, requestedPartnerId?: string) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    const skip = (page - 1) * limit;

    // Resolve which outlet's row is "ME" (Wave 3 login picker). Absent/own selector →
    // the login's own partner; a valid same-group same-phone sibling → that sibling;
    // anything else → Forbidden (the shared access boundary is the sole authority).
    const active = await resolveActivePartnerId(this.prisma, {
      clientId: user.clientId,
      userSub: user.sub,
      phone: user.phone,
      requestedPartnerId,
    });
    if (active.forbidden) throw new ForbiddenException('You cannot act on that outlet.');

    // Get the latest published snapshot for a config in the caller's tenant.
    const snapshot = await this.prisma.leaderboardSnapshot.findFirst({
      where: { isPublished: true, config: { clientId: user.clientId } },
      orderBy: { snapshotDate: 'desc' },
      include: { config: { select: { leaderboardType: true } } },
    });

    if (!snapshot) {
      return {
        leaderboard: [],
        currentPartnerId: null,
        unit: null,
        snapshotDate: null,
        pagination: { page, limit, total: 0, pages: 0 },
      };
    }

    const [entries, total] = await Promise.all([
      this.prisma.leaderboardEntry.findMany({
        where: { snapshotId: snapshot.id },
        include: {
          partner: { select: { id: true, businessName: true } },
        },
        orderBy: { rank: 'asc' },
        skip,
        take: limit,
      }),
      this.prisma.leaderboardEntry.count({ where: { snapshotId: snapshot.id } }),
    ]);

    const currentPartnerId = active.partnerId;

    const ranked = entries.map((e) => ({
      rank: e.rank,
      partnerId: e.partnerId,
      partnerName: e.partner?.businessName ?? 'Unknown',
      // Decimal → number (a Prisma Decimal serialises as a STRING, which the app's number formatter shows as "—").
      score: e.score === null || e.score === undefined ? null : Number(e.score),
      rankChange: e.rankChange,
    }));

    return {
      leaderboard: ranked,
      currentPartnerId,
      // round-9 #8: the score's display unit, from the board type, so the app formats it by the shared rules
      // (₹ whole, counts whole, growth % to 1 decimal) instead of always as a bare count.
      unit: leaderboardScoreUnit(snapshot.config?.leaderboardType),
      snapshotDate: snapshot.snapshotDate,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }
}
