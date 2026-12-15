/**
 * "One redemption per outlet per campaign" (owner-approved 2026-12-15, TENANT-SCOPED — Pladis first).
 *
 * A per-client switch in `clients.features.scratchOneRedemptionPerOutlet`, edited by Gifsy only (Gifsy console → client
 * → "Scratch cards module" sub-switches; the console PATCH audits every change). Default OFF: an absent key, `false` or
 * any non-boolean is OFF — a strict no-op for every other tenant (redeem behaves exactly as before).
 *
 * When ON, a SHOP may receive only ONE redemption per campaign (its cards are still worked out from its cases in that
 * one redemption). A second redemption for the same shop in the same campaign is refused at send-OTP, quote and inside
 * the submit transaction (under the outlet + mobile + shop locks) — even when its cumulative cases rose into a higher
 * band. A NEW campaign can include the shop again.
 *
 * The shop (ScratchRedeemService.onceAlreadyGiven):
 *  - an outlet with an ID: its outlet ID (`outletCodeKey`, case / space normalised) — its row in the campaign — plus any
 *    rep-added NO-ID outlet with exactly the same name + beat keys (uploaded under its ID without its "New outlet ref");
 *  - an outlet added without an ID: its name + beat (`nameKey` / `beatKey`, the canonical `outletTextKey`);
 *  - plus Gifsy's "same shop as X" group (`tdsSameAsOutletId`, one level: a no-ID outlet → an outlet with an ID).
 *
 * A redemption Gifsy deleted (soft delete, redemptions-admin — `deletedAt`) never counts: onceAlreadyGiven and the
 * outlet-upload warning (scratch-outlets.service.ts warnRedeemedNoIdTwins) skip it, and so does the Gifsy "move to
 * another outlet" check (redemption-admin.service.ts onceGivenElsewhere) — after a delete the outlet can redeem again.
 */
export const SCRATCH_ONE_REDEMPTION_PER_OUTLET_FEATURE = 'scratchOneRedemptionPerOutlet';

/** The tenant switch — only an explicit boolean `true` counts. */
export function scratchOneRedemptionPerOutletOn(features: unknown): boolean {
  const f = features && typeof features === 'object' && !Array.isArray(features) ? (features as Record<string, unknown>) : {};
  return f[SCRATCH_ONE_REDEMPTION_PER_OUTLET_FEATURE] === true;
}

/** The refusal (a field error on `outlet`) — plain words, never a club / tier. */
export const ONE_REDEMPTION_PER_OUTLET_MESSAGE = 'This outlet has already been given cards in this campaign — one redemption per outlet.';

/** The client switches could not be read (DB error) — the once-only rule is never guessed as OFF. */
export const ONCE_CHECK_FAILED_MESSAGE = "Couldn't check this outlet — try again.";

/** Outlet upload preview (switch ON): a row that looks like a rep-added outlet already given cards. A warning only. */
export const NO_ID_TWIN_UPLOAD_WARNING =
  "Same name and beat as a rep-added outlet that already has cards — put its New outlet ref here if it's the same shop.";

/**
 * Advisory-lock key: the shop's canonical name + beat (switch ON). The per-outlet lock of a new outlet uses
 * `pendingNewOutletKey` (spacing / case only) and a no-ID outlet and its ID twin have different rows, so without this
 * "Ravi-Kirana" / "Ravi Kirana" / the uploaded "R002 Ravi Kirana" would not wait for each other.
 */
export function oneRedemptionNameLockKey(campaignId: string, nameKey: string, beatKey: string | null): string {
  return `scratch:once:${campaignId}:${nameKey}|${beatKey ?? ''}`;
}

/** Advisory-lock key: the shop's same-shop root (`tdsSameAsOutletId ?? id`) — a no-ID outlet and the X it is marked as. */
export function oneRedemptionRootLockKey(campaignId: string, rootOutletId: string): string {
  return `scratch:once-root:${campaignId}:${rootOutletId}`;
}
