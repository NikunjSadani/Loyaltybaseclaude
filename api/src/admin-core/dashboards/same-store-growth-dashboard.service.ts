import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  loadSameStoreGrowth,
  parseSameStoreFilters,
  type SameStoreGrowthOptions,
  summarizeSameStoreGrowth,
} from './same-store-growth';

/**
 * Same-store sales growth for the admin Overview. Tenant scope = `user.clientId` only (identical to billing-progress:
 * the assumed tenant for a Gifsy operator). No cache: one request = ≤ 8 parallel set-based reads (+ ≤ 3 small ones).
 */
@Injectable()
export class SameStoreGrowthDashboardService {
  /** Loader overrides (tests only: the first day-data month / retention length); production uses the defaults. */
  options: SameStoreGrowthOptions = {};

  constructor(private readonly prisma: PrismaService) {}

  /** GET /v1/admin/dashboard/same-store-growth */
  async summary(user: JwtPayload, rawQuery: unknown) {
    const now = new Date();
    const f = parseSameStoreFilters(rawQuery, now);
    return summarizeSameStoreGrowth(await loadSameStoreGrowth(this.prisma, user.clientId, f, now, this.options));
  }
}
