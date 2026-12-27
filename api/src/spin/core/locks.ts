/**
 * Spin-the-Wheel — row locks (SPIN-WHEEL-MODULE-PLAN.md §14.2). Every wheel write goes through `lockSpinRows`, so there is
 * ONE order and no two writers can wait for each other:
 *
 *   campaign queue → campaign → entry → rule(s) by id → prizes by id → win
 *
 * The campaign queue is an advisory lock that only adds fairness: Postgres lets new FOR SHARE locks pass a waiting FOR UPDATE,
 * so under steady traffic a Close would never get its turn. An advisory lock makes later writes wait behind it. The row locks
 * still protect the data.
 *
 * Campaign: 'SHARE' for outlet writes and work on one claim; 'UPDATE' for close, pause, resume, uploads and every date, cap,
 * stock or gift edit. Call it ONCE per transaction, first thing, at the default READ COMMITTED level. A second call could
 * break the order.
 *
 * `now` is the database clock read by its own statement after the last lock was granted. Decide open / stopped from it and
 * store it as playedAt / chosenAt / submittedAt… `now()` in SQL is the transaction's START and must not be used.
 */
import { Prisma, type SpinCampaign, type SpinEntry, type SpinPrize, type SpinRule, type SpinWin } from '@prisma/client';
import { effectiveClaimStatusSql } from './claim-status';

type Tx = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface SpinLockRequest {
  clientId: string;
  campaignId: string;
  mode: 'SHARE' | 'UPDATE';
  /** Locks this entry and its win, if it has one. */
  entryId?: string;
  /** Locks this win (Gifsy work on one claim). Its entry is not locked unless `entryId` is given too. */
  winId?: string;
  /** Tier for 'TIER' below; by default the tier of the entry, else of the win. */
  tierId?: string;
  /** 'ENTRY' = the one rule of the entry's tier + zone. */
  rules?: 'ENTRY' | 'TIER' | 'ALL';
  prizes?: 'TIER' | 'ALL';
}

export interface SpinLockedRows {
  campaign: SpinCampaign;
  entry: SpinEntry | null;
  rules: SpinRule[];
  prizes: SpinPrize[];
  win: SpinWin | null;
  /** Database clock after all locks, to the millisecond. */
  now: Date;
}

/** The row does not exist in this client + campaign. Callers answer "not found". */
export class SpinLockTargetMissingError extends Error {
  constructor(readonly target: 'CAMPAIGN' | 'ENTRY' | 'WIN') {
    super(`Spin ${target.toLowerCase()} not found`);
    this.name = 'SpinLockTargetMissingError';
  }
}

export async function lockSpinRows(tx: Tx, req: SpinLockRequest): Promise<SpinLockedRows> {
  const { clientId, campaignId } = req;
  const strength = req.mode === 'UPDATE' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`;
  const scope = Prisma.sql`"clientId" = ${clientId} AND "campaignId" = ${campaignId}`;

  // The two-number form never meets the one-number advisory locks used elsewhere, and its first number is the wheel's own. Two
  // campaigns whose ids hash alike would only wait for each other a little longer. (void cannot be read, hence the subquery.)
  const queue = req.mode === 'UPDATE' ? Prisma.sql`pg_advisory_xact_lock` : Prisma.sql`pg_advisory_xact_lock_shared`;
  await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT ${queue}(hashtext('spin_campaign_queue'), hashtext(${campaignId}))) AS q`;

  const [campaign] = await tx.$queryRaw<SpinCampaign[]>`
    SELECT * FROM spin_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} ${strength}`;
  if (!campaign) throw new SpinLockTargetMissingError('CAMPAIGN');

  let entry: SpinEntry | null = null;
  if (req.entryId) {
    [entry = null] = await tx.$queryRaw<SpinEntry[]>`
      SELECT * FROM spin_entries WHERE id = ${req.entryId} AND ${scope} FOR UPDATE`;
    if (!entry) throw new SpinLockTargetMissingError('ENTRY');
  }

  let tierId = req.tierId ?? entry?.tierId;
  if (!tierId && req.winId && (req.rules === 'TIER' || req.prizes === 'TIER')) {
    // A win's tier never changes, so it may be read before the win is locked (the win comes last in the order).
    const [w] = await tx.$queryRaw<{ tierId: string }[]>`SELECT "tierId" FROM spin_wins WHERE id = ${req.winId} AND ${scope}`;
    if (!w) throw new SpinLockTargetMissingError('WIN');
    tierId = w.tierId;
  }
  const inTier = (): Prisma.Sql => {
    if (!tierId) throw new Error("lockSpinRows: 'TIER' needs an entry, a win or a tierId");
    return Prisma.sql`AND "tierId" = ${tierId}`;
  };

  let rules: SpinRule[] = [];
  if (req.rules) {
    if (req.rules === 'ENTRY' && !entry) throw new Error("lockSpinRows: rules 'ENTRY' needs entryId");
    const which =
      req.rules === 'ALL'
        ? Prisma.empty
        : req.rules === 'TIER'
          ? inTier()
          : Prisma.sql`AND "tierId" = ${entry!.tierId} AND "zoneKey" = ${entry!.zoneKey}`;
    rules = await tx.$queryRaw<SpinRule[]>`SELECT * FROM spin_rules WHERE ${scope} ${which} ORDER BY id FOR UPDATE`;
  }

  let prizes: SpinPrize[] = [];
  if (req.prizes) {
    const which = req.prizes === 'ALL' ? Prisma.empty : inTier();
    prizes = await tx.$queryRaw<SpinPrize[]>`SELECT * FROM spin_prizes WHERE ${scope} ${which} ORDER BY id FOR UPDATE`;
  }

  let win: SpinWin | null = null;
  if (req.winId || entry) {
    const which = req.winId
      ? entry
        ? Prisma.sql`id = ${req.winId} AND "entryId" = ${entry.id}`
        : Prisma.sql`id = ${req.winId}`
      : Prisma.sql`"entryId" = ${entry!.id}`;
    [win = null] = await tx.$queryRaw<SpinWin[]>`SELECT * FROM spin_wins WHERE ${which} AND ${scope} FOR UPDATE`;
    if (req.winId && !win) throw new SpinLockTargetMissingError('WIN');
  }

  return { campaign, entry, rules, prizes, win, now: await readDbClock(tx) };
}

/** clock_timestamp() as a Date. Sent as epoch milliseconds, so no session time zone can shift it; rounded DOWN. */
export async function readDbClock(tx: Tx): Promise<Date> {
  const [row] = await tx.$queryRaw<{ ms: bigint }[]>`
    SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms`;
  return new Date(Number(row.ms));
}

/**
 * Winners who have not chosen (effective status WON), by tier; a tier with none is absent. Call it after `lockSpinRows` with
 * the tier's prizes locked, and pass its `now`. Always empty once the campaign is stopped.
 */
export async function countUnchosenByTier(
  tx: Tx,
  q: { clientId: string; campaignId: string; tierId?: string; now: Date },
): Promise<Map<string, number>> {
  const tier = q.tierId ? Prisma.sql`AND w."tierId" = ${q.tierId}` : Prisma.empty;
  const rows = await tx.$queryRaw<{ tierId: string; n: number }[]>`
    SELECT w."tierId", count(*)::int AS n
      FROM spin_wins w JOIN spin_campaigns c ON c.id = w."campaignId"
     WHERE w."clientId" = ${q.clientId} AND w."campaignId" = ${q.campaignId} ${tier}
       AND ${effectiveClaimStatusSql('w', 'c', q.now)} = 'WON'
     GROUP BY w."tierId"`;
  return new Map(rows.map((r) => [r.tierId, r.n]));
}
