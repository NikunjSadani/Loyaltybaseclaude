/**
 * Fill of scratch_outlets.nameKey / beatKey (audit 2026-12-08) for rows written before the columns existed — in JS,
 * with THE one rule (outlet-mapping.ts outletTextKey), per campaign. Every write since stores the keys itself (all
 * clients — cheap columns, never stale), so this only ever sees pre-migration rows, and after the first complete fill
 * of a campaign it finds nothing.
 *
 * Locking (final NIT1 — chosen over SKIP LOCKED / an in-check JS fallback): plain FOR UPDATE in ONE consistent order
 * (ORDER BY id), so it never returns early while unkeyed rows exist (SKIP LOCKED could) and two fills cannot deadlock
 * (same order). It runs ONLY (a) at the outlet-list upload confirm, under the campaign's EXCLUSIVE upload lock (no
 * redemption is mid-flight then), and (b) in its OWN short transaction BEFORE the redeem send-OTP / quote / submit check
 * — never inside the redemption transaction, so it holds no lock a redemption could be waiting behind while it waits on
 * that redemption (no cycle; at worst a short wait on one outlet row). It loops until no unkeyed row is left and FAILS
 * LOUDLY if that never happens. Rows whose name / beat has no key (only punctuation) get '' so they are not picked
 * again. Tenant + campaign scoped.
 */
import { Prisma } from '@prisma/client';
import { outletNameKey, outletTextKey } from './outlet-mapping';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
const BATCH = 1000;
const MAX_ROUNDS = 200; // 200k pre-migration rows per campaign — far above any real campaign

export async function fillOutletKeys(db: Db, clientId: string, campaignId: string): Promise<number> {
  let filled = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const rows = await db.$queryRaw<{ id: string; name: string | null; beatName: string | null }[]>`
      SELECT id, name, "beatName" FROM scratch_outlets
      WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId}
        AND (("nameKey" IS NULL AND name IS NOT NULL) OR ("beatKey" IS NULL AND "beatName" IS NOT NULL))
      ORDER BY id
      LIMIT ${BATCH}
      FOR UPDATE`;
    if (!Array.isArray(rows) || !rows.length) return filled;
    const ids = rows.map((r) => r.id);
    const nks = rows.map((r) => (r.name == null ? null : (outletNameKey(r.name) ?? '')));
    const bks = rows.map((r) => (r.beatName == null ? null : (outletTextKey(r.beatName) ?? '')));
    await db.$executeRaw`
      UPDATE scratch_outlets AS o SET "nameKey" = v.nk, "beatKey" = v.bk
      FROM unnest(${ids}::text[], ${nks}::text[], ${bks}::text[]) AS v(id, nk, bk)
      WHERE o.id = v.id AND o."clientId" = ${clientId} AND o."campaignId" = ${campaignId}`;
    filled += rows.length;
    if (rows.length < BATCH) return filled;
  }
  throw new Error(`Outlet name keys could not be filled for campaign ${campaignId} (more than ${MAX_ROUNDS * BATCH} rows) — nothing was saved; tell Gifsy.`);
}
