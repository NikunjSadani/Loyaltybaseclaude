/**
 * Spin-the-Wheel — what each uploaded or picked row would do (SPIN-WHEEL-MODULE-PLAN.md §4.2, §14.5). Pure: the preview and
 * the confirm run this SAME function, the confirm on data read under the campaign lock.
 *
 * Every row gets exactly one outcome. Nothing is dropped. Entry numbers (spins, chance, tier + zone freeze) are decided by
 * the core rules; this file decides only WHICH outlet a row means.
 */
import { createHash } from 'node:crypto';
import { checkChance, checkSpinsEdit, checkTierZoneEdit, mobileOutletKey, textKeyOf, type RuleCheck, type SpinStopTimes } from '../core';
import { knownMobiles } from './known-mobile';
import { bareDigits, CHANCE_DEFAULT_WORD, outletIdKey, type SpinListRow } from './spin-list.parse';

export type SpinSpinsMode = 'ADD' | 'SET';
export type SpinRowOutcome = 'NEW' | 'UPDATED' | 'UNCHANGED' | 'HELD' | 'REJECTED' | 'SKIPPED';
export type SpinRowWarning = 'STAFF_MOBILE' | 'FULL_CHANCE';

export const ROW_WARNING_TEXT: Record<SpinRowWarning, string> = {
  STAFF_MOBILE: 'This mobile belongs to an active staff member of this client.',
  FULL_CHANCE: 'A 100% win chance means every spin wins while gifts and the winner limit last.',
};

/** What the uploader decided for a held row. */
export type SpinRowChoice =
  | { action: 'SAME_OUTLET'; type: 'ENTRY' | 'OUTLET'; id: string }
  | { action: 'NEW_ID'; outletCode: string }
  /** Really another outlet, although the mobile is known. */
  | { action: 'DIFFERENT_OUTLET' }
  | { action: 'SKIP' };

export interface ListedEntry {
  id: string;
  outletKey: string;
  outletCode: string | null;
  outletId: string | null;
  partnerId: string | null;
  name: string;
  /** As stored. */
  mobile: string;
  /** From core `entryMobile`; null = blocked. */
  currentMobile: string | null;
  /** Why nobody can sign in for this outlet now. For staff only. */
  blocked: string | null;
  /** Every number it holds now: all its numbers in Loyaltybase, else (or while blocked, too) the stored one. */
  heldMobiles: readonly string[];
  /** Numbers it had before "Change mobile", "Link to outlet" or a change in Loyaltybase. */
  earlierMobiles: readonly string[];
  tierId: string;
  zoneName: string;
  zoneKey: string;
  state: string | null;
  email: string | null;
  cases: string | null;
  spinsTotal: number;
  spinsUsed: number;
  winChanceBp: number | null;
  employeeCode: string | null;
  salesUserId: string | null;
  staffMobileAccepted: boolean;
  hasWon: boolean;
}

export interface RegisteredOutlet {
  id: string;
  code: string;
  name: string;
  state: string;
  partnerId: string | null;
  /** From core `outletMobile`; null = Loyaltybase holds none, or it is blocked. */
  mobile: string | null;
  /** Why its number cannot be used. For staff only. */
  blocked: string | null;
  /** Every number of the outlet, its partner and the login, also those it does not sign in with. */
  knownMobiles: readonly string[];
  isActive: boolean;
}

export interface ListEmployee {
  id: string;
  code: string;
  isActive: boolean;
  removed: boolean;
  zonal: boolean;
}

export interface SpinListContext {
  campaign: SpinStopTimes;
  now: Date;
  spinsMode: SpinSpinsMode;
  /** `hasStock` false = the tier has no active gift in stock. */
  tiers: ReadonlyArray<{ id: string; name: string; nameKey: string; hasStock?: boolean }>;
  rules: ReadonlyArray<{ tierId: string; zoneKey: string; zoneName: string }>;
  /** Every entry of the campaign. */
  entries: readonly ListedEntry[];
  /** Registered outlets that any row's ID or mobile matches, plus the picked ones. */
  outlets: readonly RegisteredOutlet[];
  /** Mobiles of active client staff, 10 digits. */
  staffMobiles: ReadonlySet<string>;
  employees: readonly ListEmployee[];
}

/** The columns an upload may write. */
export interface EntryValues {
  outletKey: string;
  outletCode: string | null;
  outletId: string | null;
  partnerId: string | null;
  name: string;
  mobile: string;
  tierId: string;
  zoneName: string;
  zoneKey: string;
  state: string | null;
  email: string | null;
  cases: string | null;
  spinsTotal: number;
  winChanceBp: number | null;
  employeeCode: string | null;
  salesUserId: string | null;
}

export interface RowCandidate {
  type: 'ENTRY' | 'OUTLET';
  id: string;
  outletCode: string | null;
  name: string;
  /** Its current mobile; the stored one when it is blocked. */
  mobile: string;
  /** It had the row's mobile only earlier. */
  usedEarlier: boolean;
  /** Why it cannot sign in now, or null. */
  blocked: string | null;
  /** Why "same outlet" for it could not be saved for this row, or null. Filled for blocked outlets too. */
  cannotSave: string | null;
}

export interface EvaluatedRow {
  rowNumber: number;
  outletCode: string | null;
  mobile: string;
  name: string | null;
  outcome: SpinRowOutcome;
  /** Why it is held or rejected. */
  reasons: string[];
  warnings: SpinRowWarning[];
  /** For information only. */
  notes: string[];
  /** HELD: what "same outlet" may mean. NEW after a decision: the outlets it was decided against. At most `MAX_SHOWN`. */
  candidates: RowCandidate[];
  /** How many there are in all. Everything is decided on all of them. */
  candidatesTotal: number;
  /** Internal, only when some are not shown: stands for the whole set (rowFingerprint). */
  candidateSet?: string;
  /** HELD: may the uploader give a different outlet ID instead? Only when that could be saved. */
  canGiveId: boolean;
  /** HELD: may the uploader say it is really a different outlet (DIFFERENT_OUTLET)? Only when that could be saved. */
  canBeDifferent: boolean;
  entryId: string | null;
  before: Partial<EntryValues> | null;
  /** NEW: all values. UPDATED: only what changes. */
  after: Partial<EntryValues> | null;
  /** Internal: all spins of the outlet once this row is saved. */
  resultSpins?: number;
}

/** Internal: with the full values to write. */
export interface EvaluatedRowFull extends EvaluatedRow {
  values: EntryValues | null;
}

const FIELDS = [
  'outletKey', 'outletCode', 'outletId', 'partnerId', 'name', 'mobile', 'tierId', 'zoneName', 'zoneKey',
  'state', 'email', 'cases', 'spinsTotal', 'winChanceBp', 'employeeCode', 'salesUserId',
] as const satisfies ReadonlyArray<keyof EntryValues>;

function groupBy<T>(items: Iterable<T>, keyOf: (t: T) => string | null): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of items) {
    const k = keyOf(x);
    if (k == null) continue;
    const g = out.get(k);
    if (g) g.push(x);
    else out.set(k, [x]);
  }
  return out;
}

/** Known outlets shown on one row. More would make a file with one crowded phone too big and too slow for everybody. */
export const MAX_SHOWN = 10;
/** Of a bigger crowd, so many are tried per row to show those that can be saved first. */
const MAX_TRIED = 50;

/** Known outlets that share a mobile, worked out once for all rows. */
interface Crowd {
  items: Map<string, RowCandidate>;
  /** Of `items`: how many hold it now (listed, or registered only), and whether one of those has no ID. */
  holdNow: number;
  noIdNow: boolean;
  hash: bigint;
}
/** What one row may mean. `first` are the first few of `total`. */
interface Found {
  first(n: number): RowCandidate[];
  total: number;
  has(type: RowCandidate['type'], id: string): boolean;
  set(): string;
}
const keyOf = (c: RowCandidate) => `${c.type}:${c.id}`;
/** Combined with XOR, so a set of outlets gives the same value in any order. */
const hashOf = (key: string): bigint => BigInt(`0x${createHash('sha256').update(key).digest('hex').slice(0, 32)}`);

/** Which outlet a row means. */
interface RowId {
  outletCode: string;
  outlet: RegisteredOutlet | null;
}
type Target =
  /** `rekeyTo`: the entry had no ID and takes the row's. `ignoredId`: the entry keeps its own ID. */
  | { kind: 'ENTRY'; entry: ListedEntry; rekeyTo?: RowId; ignoredId?: RowId }
  | { kind: 'NEW'; outletCode: string | null; outlet: RegisteredOutlet | null; decidedAgainst?: Found };

type Resolved = { target: Target } | { held: string; found: Found; id: RowId | null; canGiveId: boolean; canBeDifferent: boolean } | { rejected: string };

const entryCandidate = (e: ListedEntry, usedEarlier: boolean): RowCandidate => ({
  type: 'ENTRY',
  id: e.id,
  outletCode: e.outletCode,
  name: e.name,
  mobile: e.currentMobile ?? e.mobile,
  usedEarlier,
  blocked: e.blocked,
  cannotSave: null,
});
const outletCandidate = (o: RegisteredOutlet, mobile: string): RowCandidate => ({
  type: 'OUTLET',
  id: o.id,
  outletCode: o.code,
  name: o.name,
  mobile: o.mobile ?? mobile,
  usedEarlier: false,
  blocked: o.blocked,
  cannotSave: null,
});
const blockedText = (reason: string) => `This outlet cannot use the wheel now. ${reason}`;
export const noGiftText = (tier: string) => `Tier "${tier}" has no gift in stock, so this outlet cannot win yet.`;
const NAME_REQUIRED = 'Outlet name is required.';
const NO_ANSWER = 'Whatever you choose, this row cannot be saved: ';
const NOT_DIFFERENT = 'It cannot be saved as a different outlet: ';
/** On a held row: why no choice at all, or no choice that makes a new outlet, can be saved. */
export const whyNoAnswer = (r: EvaluatedRow) => r.reasons.find((t) => t.startsWith(NO_ANSWER));
export const whyNotDifferent = (r: EvaluatedRow) => r.reasons.find((t) => t.startsWith(NOT_DIFFERENT));
const WRONG_MOBILE = 'The mobile is different from the one registered in Loyaltybase for this outlet. Correct the row, or change the mobile in Loyaltybase.';

export function evaluateSpinList(rows: readonly SpinListRow[], ctx: SpinListContext, choices: ReadonlyMap<number, SpinRowChoice> = new Map()): EvaluatedRowFull[] {
  const entryById = new Map(ctx.entries.map((e) => [e.id, e]));
  const entryByKey = new Map(ctx.entries.map((e) => [e.outletKey, e]));
  const entryByOutlet = new Map(ctx.entries.filter((e) => e.outletId).map((e) => [e.outletId!, e]));
  const entriesByMobile = groupBy(ctx.entries, (e) => e.currentMobile);
  const outletById = new Map(ctx.outlets.map((o) => [o.id, o]));
  const outletsByKey = groupBy(ctx.outlets, (o) => (o.code.trim() ? outletIdKey(o.code) : null));
  const entriesByDigits = groupBy(ctx.entries, (e) => bareDigits(e.outletCode));
  const outletsByDigits = groupBy(ctx.outlets, (o) => bareDigits(o.code));
  const known = knownMobiles(ctx.entries, ctx.outlets);
  const tierByKey = new Map(ctx.tiers.map((t) => [t.nameKey, t]));
  const tierById = new Map(ctx.tiers.map((t) => [t.id, t]));
  const ruleOf = new Map(ctx.rules.map((r) => [`${r.tierId}|${r.zoneKey}`, r]));
  const employeesByKey = groupBy(ctx.employees, (e) => textKeyOf(e.code));

  const codeOf = (row: SpinListRow): string | null => {
    const c = choices.get(row.rowNumber);
    return row.outletCode ?? (c?.action === 'NEW_ID' ? c.outletCode : null);
  };
  const skipped = (row: SpinListRow) => choices.get(row.rowNumber)?.action === 'SKIP';

  // ── Repeats inside the file, before anything else ─────────────────────────────────────────────
  const live = rows.filter((r) => !skipped(r));
  const byCode = groupBy(live, (r) => (codeOf(r) ? outletIdKey(codeOf(r)!) : null));
  const byMobile = groupBy(live, (r) => r.mobile);
  /** Rows of this file that are not in the list yet, by mobile and by ID number without leading zeros. */
  const unlisted = live.filter((r) => {
    const code = codeOf(r);
    if (!code) return false;
    const key = outletIdKey(code);
    return !entryByKey.has(key) && !(outletsByKey.get(key) ?? []).some((o) => entryByOutlet.has(o.id));
  });
  const unlistedByMobile = groupBy(unlisted, (r) => r.mobile);
  const unlistedByDigits = groupBy(unlisted, (r) => bareDigits(codeOf(r)));
  /** The first few names and the number of the rest. */
  const firstOf = (names: string[], total: number) => names.join(', ') + (total > names.length ? ` and ${total - names.length} more` : '');
  /** Other new rows that may be the same shop as this one, for the uploader to read. */
  const alike = (row: SpinListRow, digits: string | null): string | null => {
    const sameMobile = unlistedByMobile.get(row.mobile) ?? [];
    // One number can be written with leading zeros in few ways, so this group is small.
    const sameNumber = (digits ? (unlistedByDigits.get(digits) ?? []) : []).filter((r) => r.mobile !== row.mobile);
    const total = sameMobile.length - 1 + sameNumber.length;
    if (total === 0) return null;
    const first = [...sameMobile.slice(0, 6), ...sameNumber].filter((r) => r !== row).slice(0, 5);
    return firstOf(first.map((r) => `row ${r.rowNumber} (${codeOf(r)})`), total);
  };
  const others = (row: SpinListRow, group: SpinListRow[]) =>
    firstOf(group.slice(0, 6).filter((r) => r !== row).slice(0, 5).map((r) => String(r.rowNumber)), group.length - 1);
  const repeatedInFile = (row: SpinListRow): string | null => {
    const code = codeOf(row);
    if (code) {
      const same = byCode.get(outletIdKey(code))!;
      return same.length > 1 ? `Outlet ID "${code}" is also in row ${others(row, same)}. Keep one row.` : null;
    }
    const same = byMobile.get(row.mobile)!;
    return same.length > 1 ? `This mobile is also in row ${others(row, same)}. Outlets that share a mobile each need their own outlet ID.` : null;
  };

  // ── Which outlet ──────────────────────────────────────────────────────────────────────────────
  // Only outlets that EACH have their own registered ID may share a phone unasked, so a row with a registered ID (`own`) asks
  // only about entries whose ID is not registered.
  const asks = (e: ListedEntry, own: boolean) => !(own && known.hasRegisteredId(e));
  const crowds = new Map<string, Crowd>();
  /** Everyone with this mobile that a row asks about. Kept, because thousands of rows may carry one mobile. */
  function crowdOf(mobile: string, own: boolean): Crowd {
    const name = `${own}|${mobile}`;
    let crowd = crowds.get(name);
    if (!crowd) {
      const h = known.holdersOf(mobile);
      const now = h.now.filter((e) => asks(e, own));
      const outlets = own ? [] : h.outlets;
      const all = [...now.map((e) => entryCandidate(e, false)), ...h.earlier.filter((e) => asks(e, own)).map((e) => entryCandidate(e, true)), ...outlets.map((o) => outletCandidate(o, mobile))];
      // A crowd too big to try in full: first those that most rows could be saved for.
      const unlikely = (x: RowCandidate) => {
        const e = x.type === 'ENTRY' ? entryById.get(x.id) : undefined;
        return x.blocked ? 2 : e && (e.hasWon || e.spinsUsed > 0) ? 1 : 0;
      };
      if (all.length > MAX_TRIED) all.sort((a, b) => unlikely(a) - unlikely(b));
      const items = new Map(all.map((x) => [keyOf(x), x]));
      crowd = { items, holdNow: now.length + outlets.length, noIdNow: now.some((e) => e.outletCode == null), hash: [...items.keys()].reduce((sum, k) => sum ^ hashOf(k), 0n) };
      crowds.set(name, crowd);
    }
    return crowd;
  }
  /** Big crowds joined, kept as well. */
  const joined = new Map<string, Crowd>();
  function join(big: Crowd[], name: string): Crowd | undefined {
    if (big.length < 2) return big[0];
    let all = joined.get(name);
    if (!all) {
      const items = new Map(big.flatMap((x) => [...x.items]));
      joined.set(name, (all = { items, holdNow: 0, noIdNow: false, hash: [...items.keys()].reduce((sum, k) => sum ^ hashOf(k), 0n) }));
    }
    return all;
  }

  /** `near` first, then everyone with one of these mobiles, each once. Never walks through a big crowd. */
  function find(near: readonly RowCandidate[], mobiles: readonly string[], own: boolean): Found {
    const all = mobiles.map((m) => ({ m, crowd: crowdOf(m, own) }));
    const isBig = (x: { crowd: Crowd }) => x.crowd.items.size > MAX_SHOWN;
    const big = join(all.filter(isBig).map((x) => x.crowd), `${own}|${all.filter(isBig).map((x) => x.m).sort().join()}`);
    const few = new Map(near.map((x) => [keyOf(x), x]));
    for (const x of all) if (!isBig(x)) x.crowd.items.forEach((v, k) => few.set(k, v));
    const extra = [...few.keys()].filter((k) => !big?.items.has(k));
    return {
      first: (n) => {
        const list = [...few].slice(0, n).map(([k, x]) => big?.items.get(k) ?? x);
        for (const [k, x] of big?.items ?? []) {
          if (list.length >= n) break;
          if (!few.has(k)) list.push(x);
        }
        return list;
      },
      total: extra.length + (big?.items.size ?? 0),
      has: (type, id) => few.has(`${type}:${id}`) || (big?.items.has(`${type}:${id}`) ?? false),
      set: () => extra.reduce((sum, k) => sum ^ hashOf(k), big?.hash ?? 0n).toString(16),
    };
  }

  const strangers = new Map<string, RowCandidate | undefined>();
  /** Someone with mobile `m` who does not also have `shownFor`, the row's mobile. */
  function strangerOn(m: string, shownFor: string): RowCandidate | undefined {
    const name = `${m}|${shownFor}`;
    if (!strangers.has(name)) {
      const seen = crowdOf(shownFor, true).items;
      strangers.set(name, [...crowdOf(m, true).items].find(([k]) => !seen.has(k))?.[1]);
    }
    return strangers.get(name);
  }

  /** Known outlets whose ID is the same number, apart from leading zeros. A registered outlet in the list is shown as its entry. */
  function nearIds(digits: string | null, own: boolean): RowCandidate[] {
    if (!digits) return [];
    const listed = new Set(entriesByDigits.get(digits));
    const outlets: RegisteredOutlet[] = [];
    for (const o of own ? [] : (outletsByDigits.get(digits) ?? [])) {
      const e = entryByOutlet.get(o.id) ?? entryByKey.get(outletIdKey(o.code));
      if (e) listed.add(e);
      else outlets.push(o);
    }
    return [...[...listed].filter((e) => asks(e, own)).map((e) => entryCandidate(e, false)), ...outlets.map((o) => outletCandidate(o, ''))];
  }

  /** "Same outlet": this entry, whatever ID or earlier mobile the row carries. */
  function sameEntry(entry: ListedEntry, id: RowId | null): Resolved {
    if (entry.blocked) return { rejected: blockedText(entry.blocked) };
    if (!id) return { target: { kind: 'ENTRY', entry } };
    if (entry.outletCode != null) return { target: { kind: 'ENTRY', entry, ignoredId: id } };
    if (id.outlet?.mobile && id.outlet.mobile !== entry.currentMobile) {
      return { rejected: `Registered outlet ${id.outlet.code} has another mobile than "${entry.name}" in the list. An upload never changes a mobile: use "Link to outlet".` };
    }
    return { target: { kind: 'ENTRY', entry, rekeyTo: id } };
  }

  /** `forced`: the outlet that was picked, or chosen as "same outlet". `c`: the row's choice. */
  function resolveWithCode(row: SpinListRow, c: SpinRowChoice | undefined, outletCode: string, forced: RegisteredOutlet | null): Resolved {
    const key = outletIdKey(outletCode);
    const registered = forced ? [forced] : (outletsByKey.get(key) ?? []);
    if (registered.length > 1) {
      return { rejected: `${registered.length} registered outlets have the ID "${outletCode}", differing only in capital letters or spaces. Correct that in Loyaltybase first.` };
    }
    const outlet = registered[0] ?? null;
    const linked = outlet ? entryByOutlet.get(outlet.id) : undefined;
    const keyed = entryByKey.get(key);
    if (linked && keyed && linked.id !== keyed.id) return { rejected: `Two outlets already in the list match ID "${outletCode}". Correct them first.` };

    const entry = linked ?? keyed;
    const blocked = entry?.blocked ?? outlet?.blocked;
    if (blocked) return { rejected: blockedText(blocked) };
    if (entry) {
      if (outlet && entry.outletId && entry.outletId !== outlet.id) return { rejected: `ID "${outletCode}" is already in the list for another registered outlet.` };
      if (row.mobile !== entry.currentMobile) {
        return { rejected: entry.outletId ? WRONG_MOBILE : 'This outlet is already in the list with a different mobile. An upload never changes a mobile: use "Change mobile".' };
      }
      return { target: { kind: 'ENTRY', entry } };
    }
    // Chosen as "same outlet", it is listed with the number it signs in with (valuesFor), whatever number the row carries.
    const chosen = forced != null && !row.pickedOutletId;
    if (!chosen && outlet?.mobile && outlet.mobile !== row.mobile) return { rejected: WRONG_MOBILE };

    // A new entry, unless its mobile or its ID number is known.
    const own = outlet != null;
    const digits = bareDigits(outletCode);
    const h = crowdOf(row.mobile, own);
    const near = nearIds(digits, own);
    const otherMobiles = outlet ? outlet.knownMobiles.filter((m) => m !== row.mobile) : [];
    const peers = outlet ? null : alike(row, digits);
    if (chosen) {
      // Reached through "same outlet": what this outlet's own ID and other numbers bring up was never shown to the uploader.
      const unseen =
        otherMobiles.map((m) => strangerOn(m, row.mobile)).find((x) => x) ?? (bareDigits(row.outletCode) === digits ? undefined : near.find((x) => !h.items.has(keyOf(x))));
      if (unseen) {
        return { rejected: `"${unseen.name}" in the list may already be registered outlet ${forced.code}. If it is, use "Link to outlet" on it. If not, upload this row with ID ${forced.code}${forced.mobile ? ` and mobile ${forced.mobile}` : ''}.` };
      }
    }
    const found = find(near, [...otherMobiles, row.mobile], own);
    const id = { outletCode, outlet };
    if (found.total === 0 && !peers) return { target: { kind: 'NEW', outletCode, outlet } };

    if (c?.action === 'NEW_ID' && (near.length || peers)) {
      const same = [...near.map((x) => x.outletCode), ...(peers ? [peers] : [])].join(', ');
      return {
        held: `Outlet ID "${outletCode}" is the same number as ${same}, apart from leading zeros. Type another ID, or leave this row out and upload it with its full ID.`,
        found: find([], [row.mobile], own),
        id,
        canGiveId: true,
        canBeDifferent: false,
      };
    }
    if (c?.action === 'SAME_OUTLET') {
      const chosenEntry = c.type === 'ENTRY' && found.has('ENTRY', c.id) ? entryById.get(c.id) : undefined;
      if (chosenEntry) return sameEntry(chosenEntry, id);
      const chosenOutlet = !outlet && c.type === 'OUTLET' && found.has('OUTLET', c.id) ? outletById.get(c.id) : undefined;
      if (chosenOutlet) return resolveWithCode(row, c, chosenOutlet.code, chosenOutlet);
    }
    // An outlet without an ID is known by its mobile alone, so nobody can share it.
    const noId = h.noIdNow;
    const different = c?.action === 'DIFFERENT_OUTLET' || c?.action === 'NEW_ID' || (c?.action === 'SAME_OUTLET' && c.type === 'OUTLET' && c.id === outlet?.id);
    if (different && !noId) return { target: { kind: 'NEW', outletCode, outlet, decidedAgainst: found } };
    if (noId) {
      return {
        held: 'An outlet without an ID already uses this mobile. Is it the same outlet? If not, that outlet needs its own ID or mobile first.',
        found,
        id,
        canGiveId: false,
        canBeDifferent: false,
      };
    }
    const why = [
      h.items.size ? 'its mobile already belongs to a known outlet' : '',
      otherMobiles.some((m) => crowdOf(m, own).items.size) ? 'another of its registered mobiles belongs to a listed outlet' : '',
      near.length ? 'its ID is the same number as a known outlet ID, apart from leading zeros' : '',
      peers ? `${peers} of this file has the same mobile, or the same ID number apart from leading zeros` : '',
    ].filter(Boolean);
    return {
      held: `${outlet ? 'This outlet is not in the list yet' : `No registered or listed outlet has the ID "${outletCode}"`}, but ${why.join(', and ')}. Is it the same outlet, or really a different one?${peers ? ' If two rows mean one outlet, leave one out.' : ''}`,
      found,
      id,
      canGiveId: false,
      canBeDifferent: true,
    };
  }

  function resolve(row: SpinListRow, c: SpinRowChoice | undefined): Resolved {
    if (row.pickedOutletId) {
      const o = outletById.get(row.pickedOutletId);
      return o ? resolveWithCode(row, c, o.code, o) : { rejected: 'This outlet is no longer in Loyaltybase.' };
    }
    const code = row.outletCode ?? (c?.action === 'NEW_ID' ? c.outletCode : null);
    if (code) return resolveWithCode(row, c, code, null);

    const h = crowdOf(row.mobile, false);
    const found = find([], [row.mobile], false);
    if (found.total === 0) return { target: { kind: 'NEW', outletCode: null, outlet: null } };
    if (c?.action === 'SAME_OUTLET') {
      const entry = c.type === 'ENTRY' && found.has('ENTRY', c.id) ? entryById.get(c.id) : undefined;
      if (entry) return sameEntry(entry, null);
      const outlet = c.type === 'OUTLET' && found.has('OUTLET', c.id) ? outletById.get(c.id) : undefined;
      if (outlet) return resolveWithCode(row, c, outlet.code, outlet);
    }
    // Without an ID it is known by its mobile alone, so nobody else may hold that mobile now.
    const canBeDifferent = h.holdNow === 0;
    if (c?.action === 'DIFFERENT_OUTLET' && canBeDifferent) return { target: { kind: 'NEW', outletCode: null, outlet: null, decidedAgainst: found } };
    return {
      held: 'This row has no outlet ID, and its mobile already belongs to a known outlet. Is it the same outlet, or does it have its own ID?',
      found,
      id: null,
      canGiveId: !h.noIdNow,
      canBeDifferent,
    };
  }

  // ── What it would write ───────────────────────────────────────────────────────────────────────
  /** `faults`: those of `reasons` that lie in the row itself, whatever outlet it means. */
  function valuesFor(row: SpinListRow, target: Target): { values: EntryValues; reasons: string[]; faults: string[]; warnings: SpinRowWarning[]; notes: string[] } {
    const reasons: string[] = [];
    const faults: string[] = [];
    const fault = (...texts: string[]) => {
      reasons.push(...texts);
      faults.push(...texts);
    };
    const notes: string[] = [];
    const warnings: SpinRowWarning[] = [];
    const check = <T extends object>(c: RuleCheck<T>): T | null => {
      if (c.ok) return c;
      reasons.push(...c.reasons);
      return null;
    };
    const old = target.kind === 'ENTRY' ? target.entry : null;
    const outlet = target.kind === 'NEW' ? target.outlet : (target.rekeyTo?.outlet ?? null);
    // A new linked outlet: the registered number. It differs from the row's only after "same outlet".
    const mobile = old?.currentMobile ?? outlet?.mobile ?? row.mobile;

    // Tier + zone.
    let tier = old ? tierById.get(old.tierId) : undefined;
    if (row.tier) {
      tier = tierByKey.get(textKeyOf(row.tier));
      if (!tier) fault(`This campaign has no tier called "${row.tier}".`);
    } else if (!old) reasons.push('Tier is required.');
    if (!row.zone && !old) reasons.push('Zone is required.');
    const zoneKey = row.zone ? textKeyOf(row.zone) : (old?.zoneKey ?? '');
    const rule = tier && zoneKey ? ruleOf.get(`${tier.id}|${zoneKey}`) : undefined;
    if (tier && zoneKey && !rule) (row.tier && row.zone ? fault : (text: string) => reasons.push(text))(`Tier "${tier.name}" has no win chance and winner limit for zone "${row.zone ?? old?.zoneName}" yet. Set them first.`);
    if (tier?.hasStock === false && tier.id !== old?.tierId) notes.push(noGiftText(tier.name));
    if (old && tier) check(checkTierZoneEdit({ spinsUsed: old.spinsUsed, current: old, next: { tierId: tier.id, zoneKey } }));

    // Spins.
    let spinsTotal = old?.spinsTotal ?? 0;
    if (row.spins != null) {
      const r = check(
        checkSpinsEdit({ campaign: ctx.campaign, now: ctx.now, mode: old ? ctx.spinsMode : 'SET', n: row.spins, spinsTotal, spinsUsed: old?.spinsUsed ?? 0, hasWon: old?.hasWon ?? false }),
      );
      if (r) spinsTotal = r.spinsTotal;
    } else if (!old) reasons.push('Spins is required.');

    // Win chance.
    let winChanceBp = old?.winChanceBp ?? null;
    if (row.winChance === CHANCE_DEFAULT_WORD) winChanceBp = null;
    else if (row.winChance != null) {
      const r = checkChance(row.winChance);
      if (!r.ok) fault(...r.reasons);
      else if (r.warnings.length && row.winChance !== winChanceBp) warnings.push('FULL_CHANCE');
      winChanceBp = row.winChance;
    }

    // Employee.
    let employeeCode = old?.employeeCode ?? null;
    let salesUserId = old?.salesUserId ?? null;
    if (row.employeeCode) {
      const r = findEmployee(employeesByKey.get(textKeyOf(row.employeeCode)) ?? [], row.employeeCode);
      if ('error' in r) fault(r.error);
      else {
        if (r.employee.id !== salesUserId) employeeCode = r.employee.code;
        salesUserId = r.employee.id;
        if (!r.employee.isActive) notes.push(`Employee ${r.employee.code} is not active, so nobody in sales may see this outlet.`);
      }
    }

    const name = row.name ?? old?.name ?? outlet?.name ?? '';
    if (!name) reasons.push(NAME_REQUIRED);
    if (ctx.staffMobiles.has(mobile) && !old?.staffMobileAccepted) warnings.push('STAFF_MOBILE');

    if (outlet) {
      notes.push('Will be linked to the registered outlet.');
      if (!old && mobile !== row.mobile) notes.push(`It is listed with its Loyaltybase mobile ${mobile}, not ${row.mobile} from this row.`);
      if (!old && row.outletCode && outletIdKey(row.outletCode) !== outletIdKey(outlet.code)) notes.push(`It is listed under its Loyaltybase ID ${outlet.code}, not ${row.outletCode}.`);
      if (!outlet.isActive) notes.push('The registered outlet is not active in Loyaltybase.');
      if (!outlet.mobile) notes.push('The registered outlet has no mobile in Loyaltybase, so the uploaded one is used.');
    }
    const code = target.kind === 'NEW' ? target.outletCode : (target.rekeyTo?.outletCode ?? null);
    if (old && !old.outletId && old.outletCode && outletsByKey.has(outletIdKey(old.outletCode))) {
      notes.push('This outlet is now registered in Loyaltybase. An upload does not link it: use "Link to outlet".');
    }
    if (old && mobile !== row.mobile) notes.push(`This outlet keeps its current mobile ${mobile}, not the one in this row.`);
    const ignoredId = target.kind === 'ENTRY' ? target.ignoredId : undefined;
    if (ignoredId) {
      const how = ignoredId.outlet && !old?.outletId ? ' To use the registered one, use "Link to outlet".' : '';
      notes.push(`This outlet keeps ID ${old?.outletCode}, not ${ignoredId.outletCode}.${how}`);
    }
    const sharing = (entriesByMobile.get(mobile)?.length ?? 0) - (old ? 1 : 0); // `mobile` is `old`'s own current one
    if (sharing) notes.push(`${sharing} other outlet(s) in the list use this mobile.`);

    const identity = code
      ? { outletKey: outletIdKey(outlet?.code ?? code), outletCode: outlet?.code ?? code, outletId: outlet?.id ?? null, partnerId: outlet?.partnerId ?? null }
      : old
        ? { outletKey: old.outletKey, outletCode: old.outletCode, outletId: old.outletId, partnerId: old.partnerId }
        : { outletKey: mobileOutletKey(row.mobile), outletCode: null, outletId: null, partnerId: null };
    return {
      reasons,
      faults,
      warnings,
      notes,
      values: {
        ...identity,
        name,
        mobile: old?.mobile ?? mobile,
        tierId: tier?.id ?? '',
        zoneKey,
        // The rule's spelling, so one zone never shows under two spellings.
        zoneName: old && old.zoneKey === zoneKey ? old.zoneName : (rule?.zoneName ?? row.zone ?? ''),
        state: row.state ?? old?.state ?? outlet?.state ?? null,
        email: row.email ?? old?.email ?? null,
        cases: row.cases ?? old?.cases ?? null,
        spinsTotal,
        winChanceBp,
        employeeCode,
        salesUserId,
      },
    };
  }

  interface Answer { candidate: RowCandidate; why: string[]; decided: boolean }
  /** Answers by what they depend on in the row, then by outlet. Thousands of rows with one phone mostly ask the same. */
  const answered = new Map<string, Map<string, Answer>>();
  /** Which outlet "same outlet" ends on, for a registered one. Apart from the row's ID (`special`), only its mobile matters. */
  const resolvedAs = new Map<string, Resolved>();
  function asOutlet(row: SpinListRow, o: RegisteredOutlet, special: boolean): Resolved {
    const name = `${row.mobile}|${o.id}`;
    let r = special ? undefined : resolvedAs.get(name);
    if (!r) {
      r = resolveWithCode(row, { action: 'SAME_OUTLET', type: 'OUTLET', id: o.id }, o.code, o);
      if (!special) resolvedAs.set(name, r);
    }
    return r;
  }
  /** "Same outlet" tried for each: `cannotSave`, and its reasons one by one. Those that can be saved come first. */
  function tried(row: SpinListRow, found: Found, most = MAX_TRIED): Answer[] {
    const picked = row.pickedOutletId ? outletById.get(row.pickedOutletId) : undefined;
    const outlet = picked ?? ((row.outletCode && outletsByKey.get(outletIdKey(row.outletCode))?.[0]) || null);
    const code = picked?.code ?? row.outletCode;
    const id = code ? { outletCode: code, outlet } : null;
    const digits = bareDigits(row.outletCode);
    const like = JSON.stringify([row.mobile, row.tier, row.zone, row.spins, row.winChance, row.employeeCode, !row.name, !id]);
    let same = answered.get(like);
    if (!same) answered.set(like, (same = new Map()));
    const answers = found.first(most).map((x): Answer => {
      const key = keyOf(x);
      const entry = x.type === 'ENTRY' ? entryById.get(x.id)! : null;
      // These two depend on the row's own ID as well.
      const special = entry ? entry.outletCode == null && outlet != null : digits != null && digits === bareDigits(x.outletCode);
      const before = special ? undefined : same.get(key);
      // `usedEarlier` belongs to the mobile the outlet was found by.
      if (before) return before.candidate.usedEarlier === x.usedEarlier ? before : { ...before, candidate: { ...x, cannotSave: before.candidate.cannotSave } };
      const r = entry ? sameEntry(entry, id) : asOutlet(row, outletById.get(x.id)!, special);
      const why = 'rejected' in r ? [r.rejected] : 'held' in r ? [r.held] : valuesFor(row, r.target).reasons;
      const answer = { candidate: { ...x, cannotSave: why.length ? why.join(' ') : null }, why, decided: 'target' in r };
      if (!special) same.set(key, answer);
      return answer;
    });
    return [...answers.filter((x) => !x.why.length), ...answers.filter((x) => x.why.length)];
  }
  const hiddenText = (found: Found) => `${found.total - MAX_SHOWN} more known outlets match and are not shown.`;

  /** A row that waits for a choice, with everything that would go wrong after it said beforehand. */
  function heldRow(base: EvaluatedRowFull, row: SpinListRow, r: Extract<Resolved, { held: string }>): EvaluatedRowFull {
    const { found, id } = r;
    // An ID can be given only to a row without one, and only one such row per mobile gets here: trying them all stays cheap.
    const answers = tried(row, found, r.canGiveId ? found.total : MAX_TRIED);
    const asNew = valuesFor(row, { kind: 'NEW', outletCode: id?.outletCode ?? null, outlet: id?.outlet ?? null });
    // Why no ID would help. An ID may bring a registered outlet's name, or mean a listed outlet that needs less than a new one.
    const listedWithId = answers.some(({ candidate: x, why }) => x.type === 'ENTRY' && x.outletCode != null && x.mobile === row.mobile && why.length === 0);
    const withId = listedWithId ? [] : asNew.reasons.filter((t) => t !== NAME_REQUIRED);
    // What stops every answer stops the row. When no answer gets that far, only the row's own faults.
    const ways = [...answers.filter((x) => x.decided).map((x) => x.why), ...(r.canBeDifferent ? [asNew.reasons] : []), ...(r.canGiveId ? [withId] : [])];
    const always = ways.length ? asNew.reasons.filter((t) => ways.every((w) => w.includes(t))) : asNew.faults;
    const canBeDifferent = r.canBeDifferent && asNew.reasons.length === 0;
    const canGiveId = r.canGiveId && withId.length === 0;
    const reasons = [r.held];
    if (always.length) reasons.push(NO_ANSWER + always.join(' '));
    const rest = asNew.reasons.filter((t) => !always.includes(t));
    if (rest.length && (canBeDifferent !== r.canBeDifferent || canGiveId !== r.canGiveId)) reasons.push(NOT_DIFFERENT + rest.join(' '));
    if (found.total > MAX_SHOWN) reasons.push(`${hiddenText(found)} If it is one of those, leave this row out and upload it with that outlet's ID.`);
    return { ...base, outcome: 'HELD', reasons, ...candidatesOf(found, answers), canGiveId, canBeDifferent };
  }
  const candidatesOf = (found: Found, answers: { candidate: RowCandidate }[]) => ({
    candidates: answers.slice(0, MAX_SHOWN).map((x) => x.candidate),
    candidatesTotal: found.total,
    ...(found.total > MAX_SHOWN ? { candidateSet: found.set() } : {}),
  });

  function evaluate(row: SpinListRow): EvaluatedRowFull {
    const base: EvaluatedRowFull = {
      rowNumber: row.rowNumber,
      outletCode: codeOf(row),
      mobile: row.mobile,
      name: row.name,
      outcome: 'REJECTED',
      reasons: [],
      warnings: [],
      notes: [],
      candidates: [],
      candidatesTotal: 0,
      canGiveId: false,
      canBeDifferent: false,
      entryId: null,
      before: null,
      after: null,
      values: null,
    };
    if (skipped(row)) return { ...base, outcome: 'SKIPPED', reasons: ['Left out by the uploader.'] };
    const repeated = repeatedInFile(row);
    if (repeated) return { ...base, reasons: [repeated] };
    const r = resolve(row, choices.get(row.rowNumber));
    if ('rejected' in r) return { ...base, reasons: [r.rejected] };
    if ('held' in r) return heldRow(base, row, r);

    const { values, reasons, warnings, notes } = valuesFor(row, r.target);
    const entry = r.target.kind === 'ENTRY' ? r.target.entry : null;
    const against = r.target.kind === 'NEW' ? r.target.decidedAgainst : undefined;
    if (against && against.total > MAX_SHOWN) notes.push(`Decided against all ${against.total} known outlets: ${hiddenText(against)}`);
    const out = { ...base, name: values.name || row.name, outletCode: values.outletCode, entryId: entry?.id ?? null, notes, ...(against ? candidatesOf(against, tried(row, against)) : {}) };
    if (reasons.length) return { ...out, reasons };
    const saved = { ...out, resultSpins: values.spinsTotal, values };
    if (!entry) return { ...saved, outcome: 'NEW', warnings, after: values };
    const changed = FIELDS.filter((f) => entry[f] !== values[f]);
    if (changed.length === 0) return { ...saved, outcome: 'UNCHANGED' };
    const pick = (o: EntryValues): Partial<EntryValues> => Object.fromEntries(changed.map((f) => [f, o[f]]));
    return { ...saved, outcome: 'UPDATED', warnings, before: pick(entry), after: pick(values) };
  }

  // ── Two rows that end on one outlet (possible through a choice or a renamed outlet code) ──────
  const result = rows.map(evaluate);
  const applying = result.filter((r) => r.values);
  const clash = new Set<EvaluatedRowFull>();
  for (const same of [groupBy(applying, (r) => r.entryId), groupBy(applying, (r) => r.values!.outletKey), groupBy(applying, (r) => r.values!.outletId)]) {
    for (const g of same.values()) if (g.length > 1) g.forEach((r) => clash.add(r));
  }
  return result.map((r) =>
    clash.has(r)
      ? { ...r, outcome: 'REJECTED', reasons: ['Another row of this upload means the same outlet. Keep one row.'], warnings: [], candidates: [], candidatesTotal: 0, candidateSet: undefined, before: null, after: null, values: null }
      : r,
  );
}

/** The employee an uploaded code means. Zonal admins are refused (§14.6). Also used when one outlet is edited. */
export function findEmployee(matches: readonly ListEmployee[], code: string): { employee: ListEmployee } | { error: string } {
  const present = matches.filter((e) => !e.removed);
  if (present.length === 0) return { error: matches.length ? `Employee "${code}" has been removed.` : `There is no employee with code "${code}".` };
  if (present.length > 1) return { error: `${present.length} employees have the code "${code}", differing only in capital letters.` };
  if (present[0].zonal) return { error: `Employee "${code}" is a zonal admin. Use the code of the sales person who looks after the outlet.` };
  return { employee: present[0] };
}

/** Would "same outlet for all" decide this row? Only one outlet matches in all, and that answer can be saved. */
export const hasOneAnswer = (r: EvaluatedRow): boolean => r.outcome === 'HELD' && r.candidatesTotal === 1 && r.candidates[0].cannotSave === null;

/**
 * Changes when, and only when, what the uploader was shown for this row changes, including the outlets a decision was made
 * against. Values are taken in a fixed field order:
 * a preview read back from its jsonb column has its keys in another order.
 */
export function rowFingerprint(r: EvaluatedRow): string {
  const inOrder = (v: Partial<EntryValues> | null) => v && FIELDS.map((f) => (f in v ? [f, v[f]] : null));
  const candidates = r.candidateSet ?? r.candidates.map(keyOf).sort();
  return createHash('sha256').update(JSON.stringify([r.outcome, r.entryId, inOrder(r.before), inOrder(r.after), [...r.warnings].sort(), candidates])).digest('hex').slice(0, 24);
}
