/**
 * Spin-the-Wheel — the claim status everyone must use (SPIN-WHEEL-MODULE-PLAN.md §14.1).
 *
 * A stored WON in a stopped campaign IS FORFEITED, in every read, count, filter, export and write check. Nobody else may
 * compare dates or a raw `WON`:
 *   - rows already loaded  → `effectiveClaimStatus`
 *   - a Prisma `where`     → `storedClaimStatusesFor` (one campaign, already loaded)
 *   - raw SQL              → `effectiveClaimStatusSql` / `spinStoppedSql`
 */
import { Prisma, type SpinClaimStatus } from '@prisma/client';
import { sqlUtc } from '../../sales-import/sql-time';
import { isCampaignStopped, type SpinStopTimes } from './campaign-state';

export function effectiveClaimStatus(stored: SpinClaimStatus, campaign: SpinStopTimes, now: Date): SpinClaimStatus {
  return stored === 'WON' && isCampaignStopped(campaign, now) ? 'FORFEITED' : stored;
}

/** Stored values to filter on so a Prisma query returns exactly the wins whose EFFECTIVE status is `wanted`. */
export function storedClaimStatusesFor(wanted: SpinClaimStatus, campaign: SpinStopTimes, now: Date): SpinClaimStatus[] {
  if (!isCampaignStopped(campaign, now)) return [wanted];
  if (wanted === 'WON') return [];
  return wanted === 'FORFEITED' ? ['FORFEITED', 'WON'] : [wanted];
}

/** Table alias as SQL. Lower-case identifiers only, so it can never carry user text. */
function alias(name: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a valid SQL alias`);
  return Prisma.raw(`"${name}"`);
}

/**
 * SQL boolean (never NULL): is this spin_campaigns row stopped? `at` = the clock read after the locks; leave it out in a
 * plain read. The clock sits in a sub-select so one list cannot straddle the end instant row by row.
 */
export function spinStoppedSql(campaignAlias: string, at?: Date): Prisma.Sql {
  const c = alias(campaignAlias);
  const clock = at ? sqlUtc(at) : Prisma.sql`(SELECT clock_timestamp() AT TIME ZONE 'UTC')`;
  return Prisma.sql`(${c}."closedAt" IS NOT NULL OR (${c}.status <> 'DRAFT' AND COALESCE(${clock} >= ${c}."endAt", FALSE)))`;
}

/** SQL text: the effective claim status of a spin_wins row joined to its spin_campaigns row. Compare it with plain text. */
export function effectiveClaimStatusSql(winAlias: string, campaignAlias: string, at?: Date): Prisma.Sql {
  const w = alias(winAlias);
  return Prisma.sql`(CASE WHEN ${w}."claimStatus" = 'WON' AND ${spinStoppedSql(campaignAlias, at)} THEN 'FORFEITED' ELSE ${w}."claimStatus"::text END)`;
}
