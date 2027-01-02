import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { sqlUtc } from '../../sales-import/sql-time';
import { withOutletSlot, type SpinRateScope } from '../core';
import { scrub, sha256, SpinRefusal } from './play-rules';

export interface SpinHit {
  clientId: string;
  campaignId: string;
  scope: SpinRateScope;
  /** Hashed here; '*' = the whole campaign. */
  subject: string;
  limit: number;
  windowMs: number;
  /** Also refuse a second hit within this time. */
  coolOffMs?: number;
  /** Logged as an error, once per window, when the limit is passed. Never put a mobile or an IP in it. */
  alert?: string;
}

const KEEP_MS = 2 * 24 * 3_600_000;
/** The cool-off lives in its own row with this fixed window, so it also holds when a new counting window starts. */
const COOL_OFF_ROW = new Date(0);

/** Fixed-window counters in the database, so they hold across API instances (SPIN-WHEEL-MODULE-PLAN.md §10). */
@Injectable()
export class SpinRateLimitService {
  private readonly logger = new Logger(SpinRateLimitService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Counts one hit and returns the count so far; throws 429 when it is over the limit. Each count is one statement, so
   * parallel hits cannot slip past.
   */
  async take(hit: SpinHit, now = new Date()): Promise<number> {
    if (hit.coolOffMs) {
      const free = await this.count(hit, COOL_OFF_ROW, now, new Date(now.getTime() + hit.coolOffMs));
      if (free == null) throw tooMany(hit.coolOffMs / 1000);
    }
    const start = windowStart(hit, now);
    const count = (await this.count(hit, start, now, null))!;
    if (count === hit.limit + 1 && hit.alert) {
      this.logger.error(`ALERT ${hit.scope}: ${hit.alert} Limit ${hit.limit} in ${hit.windowMs / 60_000} minutes; client ${hit.clientId}, campaign ${hit.campaignId}.`);
    }
    if (count > hit.limit) throw tooMany(Math.ceil((start.getTime() + hit.windowMs - now.getTime()) / 1000));
    return count;
  }

  /** The new count of one row, or null when the row is blocked. */
  private async count(hit: SpinHit, start: Date, now: Date, blockedUntil: Date | null): Promise<number | null> {
    const at = sqlUtc(now);
    // A new row waits for a staff lock on the campaign (foreign key).
    const rows = await withOutletSlot(this.prisma, hit.clientId, () => this.prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO spin_rate_limits (id, "clientId", "campaignId", scope, subject, "windowStart", count, "blockedUntil", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${hit.clientId}, ${hit.campaignId}, ${hit.scope}, ${subjectOf(hit)}, ${sqlUtc(start)}, 1, ${blockedUntil ? sqlUtc(blockedUntil) : Prisma.sql`NULL`}, ${at}, ${at})
      ON CONFLICT ("campaignId", scope, subject, "windowStart") DO UPDATE
        SET count = spin_rate_limits.count + 1, "blockedUntil" = EXCLUDED."blockedUntil", "updatedAt" = EXCLUDED."updatedAt"
        WHERE spin_rate_limits."blockedUntil" IS NULL OR spin_rate_limits."blockedUntil" <= ${at}
      RETURNING count`);
    return rows.length ? Number(rows[0].count) : null;
  }

  /** Takes a hit back. `now` must be the time given to `take`. */
  async giveBack(hit: SpinHit, now: Date): Promise<void> {
    await this.prisma.spinRateLimit.updateMany({
      where: { campaignId: hit.campaignId, scope: hit.scope, subject: subjectOf(hit), windowStart: windowStart(hit, now), count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
  }

  /** Counters of windows that ended long ago are worth nothing. `updatedAt` spares a cool-off row that is still in use. */
  @Interval(3_600_000)
  async cleanUp(): Promise<void> {
    const old = { lt: new Date(Date.now() - KEEP_MS) };
    try {
      await this.prisma.spinRateLimit.deleteMany({ where: { windowStart: old, updatedAt: old } });
    } catch (e) {
      this.logger.warn(`Old wheel counters were not cleaned up: ${scrub(e)}`);
    }
  }
}

const windowStart = (hit: SpinHit, now: Date): Date => new Date(Math.floor(now.getTime() / hit.windowMs) * hit.windowMs);
const subjectOf = (hit: SpinHit): string => (hit.subject === '*' ? '*' : sha256(hit.subject));

function tooMany(seconds: number): SpinRefusal {
  const wait = seconds < 60 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minute(s)`;
  return new SpinRefusal(HttpStatus.TOO_MANY_REQUESTS, 'TOO_MANY', `Too many tries. Please wait ${wait} and try again.`, { retryAfterSeconds: seconds });
}
