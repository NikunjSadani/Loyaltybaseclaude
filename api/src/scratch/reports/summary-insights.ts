/**
 * Scratch Summary — rates, per-person / per-zone tables and chart series (owner decision 2026-12-09). TENANT-SCOPED.
 * PURE: no DB access — ScratchReportsService.dashboard loads the inputs and calls these. COUNTS ONLY, never money.
 *
 * ONE definition, shared with the Allocate screen's Card Distribution Overview (allocation.rules `computeBalances`,
 * read through ScratchAllocationService.distributionBalances — the same `balanceMap` the tree's `GET …/team` uses):
 *   Cards received (person) = `received`                      = the tree's "Allocated" (cards that reached the person,
 *                                                               incl. cards they passed on to their team)
 *   Redeemed (person)       = `selfRedeemed + teamRedeemed`   = the tree's "Redeemed" (by them or anyone below them,
 *                                                               removed people included)
 *   Scratched (person)      = cards with `revealedAt` on redemptions by them or anyone below them — rolled up with the
 *                             SAME `teamRedeemedTotals` walk the tree's Redeemed uses.
 *   Brand (HO / Gifsy / MIS): received = cards allocated OUT of the campaign pool (pool `allocated`), redeemed = every
 *                             redeemed card, scratched = every scratched card.
 *   Redeemed rate  = redeemed ÷ received;  Scratched rate = scratched ÷ redeemed.  Nothing to divide by ⇒ `pct: null`
 *                    (the screen shows "—", never 0 % or NaN).
 */
import { ClubBalance, POOL_KEY, teamRedeemedTotals } from '../allocation/allocation.rules';
import type { SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import { IST_OFFSET_MIN } from '../../common/ist-date';

export interface Rate {
  count: number;
  of: number;
  /** count ÷ of as a percentage, 1 decimal; null when `of` is 0 (shown as "—"). */
  pct: number | null;
}

export function rateOf(count: number, of: number): Rate {
  return { count, of, pct: of > 0 ? Math.round((count / of) * 1000) / 10 : null };
}

export interface Figures {
  received: number;
  redeemed: number;
  scratched: number;
}

export interface RateFigures extends Figures {
  redeemedRate: Rate;
  scratchedRate: Rate;
}

export function withRates(f: Figures): RateFigures {
  return { ...f, redeemedRate: rateOf(f.redeemed, f.received), scratchedRate: rateOf(f.scratched, f.redeemed) };
}

export type Balances = Map<string, Map<string, ClubBalance>>;
export interface CountRow {
  salesUserId: string;
  clubId: string;
  count: number;
}

/**
 * Scratched cards per person per club INCLUDING everyone below them (removed people too) — own + `teamRedeemedTotals`
 * over the same edges, so it rolls up exactly like the tree's Redeemed.
 */
export function scratchedTotals(edges: SalesUserEdge[], rows: CountRow[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  const add = (u: string, club: string, n: number) => {
    let m = out.get(u);
    if (!m) out.set(u, (m = new Map()));
    m.set(club, (m.get(club) ?? 0) + n);
  };
  for (const r of rows) add(r.salesUserId, r.clubId, r.count);
  if (rows.length) for (const [u, m] of teamRedeemedTotals(edges, rows)) for (const [c, n] of m) add(u, c, n);
  return out;
}

/** Figure readers over the balances + scratched totals. */
export function figureReader(balances: Balances, scratched: Map<string, Map<string, number>>, scratchedRows: CountRow[]) {
  const person = (id: string, clubId?: string): Figures => {
    let received = 0;
    let redeemed = 0;
    let s = 0;
    for (const [c, b] of balances.get(id) ?? []) {
      if (clubId && c !== clubId) continue;
      received += b.received;
      redeemed += b.selfRedeemed + b.teamRedeemed;
    }
    for (const [c, n] of scratched.get(id) ?? []) if (!clubId || c === clubId) s += n;
    return { received, redeemed, scratched: s };
  };
  const brand = (clubId?: string): Figures => {
    let received = 0;
    let redeemed = 0;
    for (const [u, m] of balances) {
      for (const [c, b] of m) {
        if (clubId && c !== clubId) continue;
        if (u === POOL_KEY) received += b.allocated;
        else redeemed += b.selfRedeemed;
      }
    }
    const s = scratchedRows.reduce((n, r) => n + (!clubId || r.clubId === clubId ? r.count : 0), 0);
    return { received, redeemed, scratched: s };
  };
  /**
   * The person's OWN figures, downline left out: cards received and kept (`received − allocated` — held or redeemed by
   * them), their own redemptions, and cards scratched on their own redemptions. For a removed manager's "own cards" row,
   * and for every zonal admin (ZTMSE) row — its cards PASS THROUGH the ZNM, so only its own kept cards are its row's.
   * `clubId` narrows to one club (the club chart).
   */
  const own = (id: string, clubId?: string): Figures => {
    let received = 0;
    let redeemed = 0;
    for (const [c, b] of balances.get(id) ?? []) {
      if (clubId && c !== clubId) continue;
      received += b.received - b.allocated;
      redeemed += b.selfRedeemed;
    }
    const s = scratchedRows.reduce((n, r) => n + (r.salesUserId === id && (!clubId || r.clubId === clubId) ? r.count : 0), 0);
    return { received, redeemed, scratched: s };
  };
  return { person, brand, own };
}

export interface InsightPerson {
  id: string;
  name: string;
  employeeCode: string | null;
  reportingToId: string | null;
  isActive: boolean;
  removed: boolean;
  levelCode: string | null;
  levelName: string | null;
  level: number | null;
}

const byLevelThenName = (a: InsightPerson, b: InsightPerson) =>
  (a.level ?? 99) - (b.level ?? 99) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/**
 * The rows of the per-person table:
 *   - `me` given (a manager): their DIRECT reports (reportingToId = me);
 *   - no `me` (HO / Gifsy / MIS): the top of the brand — the SAME roots the Card Distribution Overview draws
 *     (distribution-tree.tsx `buildDistributionTree`): people with no manager, or whose manager is not a person of this
 *     brand; then anyone a reporting loop makes unreachable from a top is added as an extra top (one per loop group —
 *     `teamRedeemedTotals` gives each loop member the whole loop, so it is never counted twice).
 * A row is never a removed MANAGER (audit 2026-12-09): a removed person with people below is replaced by its reports,
 * recursively, until live people are reached — each promoted row keeps its own whole-downline figures (a vacant
 * position gets no allocation hop, so its own "received" would read 0 and hide the branch). A removed person with
 * nobody below stays as its own row ("(removed)") when it carries a figure; with no figure it is left out.
 * A removed manager that is replaced but has OWN figures (`ownOf` — cards it kept, its own redemptions / scratches)
 * also gets an `ownOnly` row carrying only those, placed after its reports.
 * A manager viewer's own cards (kept + own redemptions) are one last `self` row ("You — own cards") when non-zero.
 * A zonal admin (ZTMSE — `ownOnlyOf`, ZTMSE 2026-12-10) is ALWAYS an `ownOnly` row (live: always; removed: when it has
 * own figures): the cards it gave PASS THROUGH the ZNM into the zone and are already in the ZNM's row, so its row
 * carries only what it kept — ZNM (m + k) + ZTMSE own (n − k) = what the NSM passed on. Nobody reports to a ZTMSE.
 * A reporting loop (bad data) is ONE row for the whole group — a live member carries it (else the first member, as a
 * removed row); `teamRedeemedTotals` already gives every member the whole group plus everything hanging off it, so the
 * group is never descended into and no loop member ever gets an own-only row (it would count twice).
 * The rows then always add up to the scope's Received and Redeemed, unless people moved between teams.
 */
export interface TopRow {
  id: string;
  /** A removed manager's own cards only (its downline is in the rows promoted in its place). */
  ownOnly: boolean;
  /** The manager viewer's own cards ("You — own cards"). */
  self?: boolean;
  /** The zonal admin viewer's ZNM's own cards ("<ZNM> — own cards") — set only by `zonalTopRows`. */
  zoneHead?: boolean;
}

const NO_FIGURES: Figures = { received: 0, redeemed: 0, scratched: 0 };

export function topLevelIds(
  people: InsightPerson[],
  me: string | null,
  figuresOf: (id: string) => Figures,
  ownOf: (id: string) => Figures = () => NO_FIGURES,
  /** Side-level people (the zonal admin / ZTMSE) — always an own-cards-only row (see above). Absent ⇒ none. */
  ownOnlyOf: (id: string) => boolean = () => false,
): TopRow[] {
  const sorted = [...people].sort(byLevelThenName);
  const byId = new Map(sorted.map((p) => [p.id, p]));
  const kids = new Map<string, string[]>();
  for (const p of sorted) {
    const mgr = p.reportingToId;
    if (!mgr || mgr === p.id || !byId.has(mgr)) continue;
    const l = kids.get(mgr);
    if (l) l.push(p.id);
    else kids.set(mgr, [p.id]);
  }

  let start: string[];
  if (me) start = kids.get(me)?.filter((id) => id !== me) ?? [];
  else {
    const roots = sorted.filter((p) => !p.reportingToId || p.reportingToId === p.id || !byId.has(p.reportingToId)).map((p) => p.id);
    const seen = new Set<string>();
    start = [];
    const attach = (root: string) => {
      if (seen.has(root)) return;
      start.push(root);
      seen.add(root);
      const queue = [root];
      for (let i = 0; i < queue.length; i++) {
        for (const c of kids.get(queue[i]) ?? []) {
          if (seen.has(c)) continue;
          seen.add(c);
          queue.push(c);
        }
      }
    };
    for (const r of roots) attach(r);
    for (const p of sorted) attach(p.id);
  }

  // Loop groups (functional graph over reportingToId inside the list): member → the group's members, display order.
  const loopOf = new Map<string, string[]>();
  {
    const state = new Map<string, 1 | 2>();
    for (const p0 of sorted) {
      if (state.has(p0.id)) continue;
      const path: string[] = [];
      let cur: string | null = p0.id;
      while (cur && byId.has(cur) && !state.has(cur)) {
        state.set(cur, 1);
        path.push(cur);
        cur = byId.get(cur)!.reportingToId;
      }
      if (cur && state.get(cur) === 1) {
        const group = path.slice(path.indexOf(cur));
        const ordered = sorted.filter((x) => group.includes(x.id)).map((x) => x.id);
        for (const m of group) loopOf.set(m, ordered);
      }
      for (const id of path) state.set(id, 2);
    }
  }

  // Replace every removed manager by its reports (depth-first, display order kept); `visited` makes a loop safe.
  const out: TopRow[] = [];
  const visited = new Set<string>(me ? [me] : []);
  const nonZero = (f: Figures) => f.received !== 0 || f.redeemed !== 0 || f.scratched !== 0;
  const place = (id: string) => {
    if (visited.has(id)) return;
    const group = loopOf.get(id);
    if (group) {
      // ONE row for the whole loop group (its figures already include everything hanging off it) — never descended.
      for (const m of group) visited.add(m);
      const live = group.find((m) => !byId.get(m)!.removed);
      const rep = live ?? group[0];
      if (live || nonZero(figuresOf(rep))) out.push({ id: rep, ownOnly: false });
      return;
    }
    visited.add(id);
    const p = byId.get(id)!;
    if (ownOnlyOf(id)) {
      if (!p.removed || nonZero(ownOf(id))) out.push({ id, ownOnly: true });
      return;
    }
    const below = (kids.get(id) ?? []).filter((c) => c !== id);
    if (!p.removed) out.push({ id, ownOnly: false });
    else if (below.length) {
      for (const c of below) place(c);
      if (nonZero(ownOf(id))) out.push({ id, ownOnly: true });
    } else if (nonZero(figuresOf(id))) out.push({ id, ownOnly: false });
  };
  for (const id of start) place(id);
  if (me && !loopOf.has(me) && nonZero(ownOf(me))) out.push({ id: me, ownOnly: true, self: true });
  return out;
}

/**
 * The zonal admin's (ZTMSE) own Summary table (owner 2026-12-10): the ZNM's DIRECT reports (removed managers replaced by
 * their reports, exactly like a ZNM's own table), then "<ZNM> — own cards" (`zoneHead`, when non-zero) and "You — own
 * cards" (`self`, when non-zero). They add up to the ZTMSE's headline: person(ZNM) + own(ZTMSE). Pure.
 */
export function zonalTopRows(
  people: InsightPerson[],
  znmId: string,
  meId: string,
  figuresOf: (id: string) => Figures,
  ownOf: (id: string) => Figures,
  ownOnlyOf: (id: string) => boolean = () => false,
): TopRow[] {
  const nonZero = (f: Figures) => f.received !== 0 || f.redeemed !== 0 || f.scratched !== 0;
  const rows = topLevelIds(people, znmId, figuresOf, ownOf, ownOnlyOf).map((r) =>
    r.id === znmId ? { id: znmId, ownOnly: true, zoneHead: true } : r,
  );
  if (nonZero(ownOf(meId))) rows.push({ id: meId, ownOnly: true, self: true });
  return rows;
}

export interface PersonRateRow extends RateFigures {
  salesUserId: string;
  name: string;
  employeeCode: string | null;
  levelCode: string | null;
  levelName: string | null;
  removed: boolean;
  inactive: boolean;
  /** A removed manager's own cards only — shown "(removed) — own cards only". */
  ownOnly: boolean;
  /** The viewer's own cards — shown "You — own cards". */
  self: boolean;
  /** Zonal admin viewer only: the ZNM's own cards — shown "<name> — own cards". Absent for everyone else. */
  zoneHead?: boolean;
}

export function personRows(
  people: InsightPerson[],
  rows: TopRow[],
  figuresOf: (id: string) => Figures,
  ownOf: (id: string) => Figures = () => NO_FIGURES,
): PersonRateRow[] {
  const byId = new Map(people.map((p) => [p.id, p]));
  return rows.map(({ id, ownOnly, self, zoneHead }) => {
    const p = byId.get(id)!;
    return {
      ...(zoneHead ? { zoneHead: true } : {}),
      salesUserId: id,
      name: p.name,
      employeeCode: p.employeeCode,
      levelCode: p.levelCode,
      levelName: p.levelName,
      removed: p.removed,
      inactive: !p.removed && !p.isActive,
      ownOnly,
      self: self === true,
      ...withRates(ownOnly ? ownOf(id) : figuresOf(id)),
    };
  });
}

export interface ZoneRateRow {
  zoneKey: string;
  zoneLabel: string;
  redeemed: number;
  scratched: number;
  /** scratched ÷ redeemed */
  scratchedRate: Rate;
}

/**
 * Per-zone figures (HO / Gifsy / MIS) — ONLY by the zone STORED on each redemption (fixed when the redemption was made;
 * the same as the Zones list). A card is not tied to a zone until it is redeemed, so there is no zone "received" and no
 * zone redeemed rate. Zones with nothing are left out; "No zone" sorts last.
 */
export function zoneRows(input: {
  labelOf: (zoneKey: string) => string;
  redeemedByZone: Map<string, number>;
  scratchedByZone: Map<string, number>;
  unzonedKey: string;
}): ZoneRateRow[] {
  const keys = new Set<string>([...input.redeemedByZone.keys(), ...input.scratchedByZone.keys()]);
  return [...keys]
    .map((zoneKey) => {
      const redeemed = input.redeemedByZone.get(zoneKey) ?? 0;
      const scratched = input.scratchedByZone.get(zoneKey) ?? 0;
      return { zoneKey, zoneLabel: input.labelOf(zoneKey), redeemed, scratched, scratchedRate: rateOf(scratched, redeemed) };
    })
    .filter((r) => r.redeemed !== 0 || r.scratched !== 0)
    .sort((a, b) => (a.zoneKey === input.unzonedKey ? 1 : b.zoneKey === input.unzonedKey ? -1 : a.zoneLabel.localeCompare(b.zoneLabel)));
}

// ── Redemptions per day (IST calendar days) ─────────────────────────────────────────────────────────

export const DAILY_MAX_DAYS = 90;
const DAY_MS = 86_400_000;

/** The IST calendar day of an instant, "YYYY-MM-DD". */
export function istDay(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export interface DailyWindow {
  /** First / last IST day shown; null when the campaign has not started yet. */
  from: string | null;
  to: string | null;
  /** SQL bounds: from 00:00 IST of `from` (inclusive) to 00:00 IST of the day after `to` (exclusive). */
  startsAt: Date;
  endsBefore: Date;
  /** The campaign ran longer than the window — only its last `maxDays` days are shown. */
  capped: boolean;
  /** Started and not yet ended — the window ends today ("Campaign so far"). */
  running: boolean;
}

const istMidnight = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MIN * 60_000);

/**
 * The chart window (audit 2026-12-09): the last `maxDays` days of the campaign, ENDING at the earlier of today and the
 * campaign end — so a campaign that ended long ago still shows its final days. Starts no earlier than the campaign start.
 */
export function dailyWindow(opts: { startsAt: Date; endsAt: Date; now: Date; maxDays?: number }): DailyWindow {
  const maxDays = opts.maxDays ?? DAILY_MAX_DAYS;
  const today = istDay(opts.now);
  const startDay = istDay(opts.startsAt);
  const endDay = istDay(opts.endsAt);
  const to = endDay < today ? endDay : today;
  const earliest = addDays(to, -(maxDays - 1));
  const from = startDay > earliest ? startDay : earliest;
  if (from > to) {
    const now = istMidnight(today);
    return { from: null, to: null, startsAt: now, endsBefore: now, capped: false, running: false };
  }
  return { from, to, startsAt: istMidnight(from), endsBefore: istMidnight(addDays(to, 1)), capped: startDay < earliest, running: endDay >= today };
}

export interface DayPoint {
  day: string;
  cards: number;
  redemptions: number;
}

/** One point per IST day of the window (`dailyWindow`) — missing days are 0; rows outside the window are ignored. */
export function dailySeries(
  rows: DayPoint[],
  opts: { startsAt: Date; endsAt: Date; now: Date; maxDays?: number },
): { days: DayPoint[]; capped: boolean; running: boolean; maxDays: number; from: string | null; to: string | null } {
  const maxDays = opts.maxDays ?? DAILY_MAX_DAYS;
  const w = dailyWindow({ ...opts, maxDays });
  const days: DayPoint[] = [];
  if (w.from && w.to) {
    const byDay = new Map(rows.map((r) => [r.day, r]));
    for (let d = w.from; d <= w.to; d = addDays(d, 1)) {
      const r = byDay.get(d);
      days.push({ day: d, cards: r?.cards ?? 0, redemptions: r?.redemptions ?? 0 });
    }
  }
  return { days, capped: w.capped, running: w.running, maxDays, from: w.from, to: w.to };
}
