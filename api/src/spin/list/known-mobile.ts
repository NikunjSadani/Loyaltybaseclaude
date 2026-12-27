/**
 * Spin-the-Wheel — "does this mobile already belong to a known outlet?" (SPIN-WHEEL-MODULE-PLAN.md §4.2). The ONE check used by
 * the upload preview, the confirm, "Link to outlet" and "Change mobile". Pure; `spin-list.context.ts` loads the facts.
 *
 * EVERY number of a registered outlet counts here, also the ones it does not sign in with. Which one signs in is decided by core
 * `entryMobile` alone.
 */
import type { ListedEntry, RegisteredOutlet } from './spin-list.evaluate';
import { outletIdKey } from './spin-list.parse';

export interface MobileHolders {
  /** Listed outlets that hold it now: uploaded, or registered in Loyaltybase for their link or their ID. */
  now: ListedEntry[];
  /** Listed outlets that only had it before "Change mobile" or "Link to outlet". */
  earlier: ListedEntry[];
  /** Registered outlets with this mobile that are not in the list. */
  outlets: RegisteredOutlet[];
}

const NOBODY: MobileHolders = { now: [], earlier: [], outlets: [] };

export interface KnownMobiles {
  holdersOf(mobile: string): MobileHolders;
  /** Does the entry have its own ID that is registered in Loyaltybase? Such outlets may share a phone. */
  hasRegisteredId(e: ListedEntry): boolean;
}

export function knownMobiles(entries: readonly ListedEntry[], outlets: readonly RegisteredOutlet[]): KnownMobiles {
  const registeredKeys = new Set(outlets.flatMap((o) => (o.code ? [outletIdKey(o.code)] : [])));
  const listedOutlets = new Set(entries.map((e) => e.outletId));
  const unlinkedByKey = new Map(entries.filter((e) => !e.outletId).map((e) => [e.outletKey, e]));
  const registeredTo = new Map<string, string[]>();
  const byMobile = new Map<string, MobileHolders>();
  const at = (mobile: string): MobileHolders => {
    const h = byMobile.get(mobile) ?? { now: [], earlier: [], outlets: [] };
    byMobile.set(mobile, h);
    return h;
  };
  const unlisted: RegisteredOutlet[] = [];
  for (const o of outlets) {
    if (listedOutlets.has(o.id)) continue;
    // Listed under this ID but not linked yet: the numbers are that entry's, so a row points to it and not to a second outlet.
    const listed = o.code ? unlinkedByKey.get(outletIdKey(o.code)) : undefined;
    if (listed) registeredTo.set(listed.id, [...(registeredTo.get(listed.id) ?? []), ...o.knownMobiles]);
    else unlisted.push(o);
  }
  for (const e of entries) {
    const now = new Set([...e.heldMobiles, ...(registeredTo.get(e.id) ?? [])]);
    now.forEach((m) => at(m).now.push(e));
    new Set(e.earlierMobiles).forEach((m) => {
      if (!now.has(m)) at(m).earlier.push(e);
    });
  }
  for (const o of unlisted) new Set(o.knownMobiles).forEach((m) => at(m).outlets.push(o));
  return {
    holdersOf: (mobile) => byMobile.get(mobile) ?? NOBODY,
    hasRegisteredId: (e) => e.outletId != null || (e.outletCode != null && registeredKeys.has(outletIdKey(e.outletCode))),
  };
}
