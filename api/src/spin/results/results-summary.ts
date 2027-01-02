/**
 * Spin-the-Wheel results — the counting behind the summary screen and the Summary and Gift stock sheets. Pure.
 */
import type { SpinClaimStatus, SpinFulfilmentStatus } from '@prisma/client';
import { textKeyOf } from '../core';
import type { outletRow, winnerRow } from './results-rows';

type OutletRow = ReturnType<typeof outletRow>;
type WinnerRow = ReturnType<typeof winnerRow>;

/** Name of each effective claim status in the summary. They always add up to `wins`. */
export const COUNT_KEY = {
  WON: 'notChosen',
  CHOSEN: 'chosen',
  SUBMITTED: 'submitted',
  CHECKED: 'checked',
  SENT_BACK: 'sentBack',
  FORFEITED: 'forfeited',
  CANCELLED: 'cancelled',
} as const satisfies Record<SpinClaimStatus, string>;

export const noCounts = () => ({
  outletsListed: 0,
  outletsSpun: 0,
  spinsTotal: 0,
  spinsUsed: 0,
  spinsUnused: 0,
  wins: 0,
  notChosen: 0,
  chosen: 0,
  submitted: 0,
  checked: 0,
  sentBack: 0,
  forfeited: 0,
  cancelled: 0,
});
export type SpinCounts = ReturnType<typeof noCounts>;

function sum<T extends Record<string, number>>(empty: T, rows: NoInfer<T>[]): T {
  const total: Record<string, number> = { ...empty };
  for (const r of rows) for (const k of Object.keys(empty)) total[k] += r[k];
  return total as T;
}
export const addUp = (rows: SpinCounts[]): SpinCounts => sum(noCounts(), rows);

function groups<R>(rows: R[], keyOf: (r: R) => string): R[][] {
  const found = new Map<string, R[]>();
  for (const r of rows) {
    const key = keyOf(r);
    const group = found.get(key);
    if (group) group.push(r);
    else found.set(key, [r]);
  }
  return [...found.values()];
}

export const groupUp = <R extends SpinCounts, L>(rows: R[], keyOf: (r: R) => string, labelOf: (r: R) => L): (L & SpinCounts)[] =>
  groups(rows, keyOf).map((g) => ({ ...labelOf(g[0]), ...addUp(g) }));

/** Adds the money and the deliveries. A cancelled claim's gift went back to the stock, so its value counts nowhere. */
const noReport = () => ({ ...noCounts(), giftValuePaise: 0, sent: 0, delivered: 0, deliveredValuePaise: 0 });
type ReportCounts = ReturnType<typeof noReport>;
export type SummaryLine = ReportCounts & { split: 'Total' | 'By tier' | 'By zone' | 'By tier and zone'; tier: string; zone: string };

/** Counted from the rows of the file itself, so the Summary sheet always agrees with the Outlets and Winners sheets. */
export function summaryLines(outlets: OutletRow[], winners: WinnerRow[], tierOrder: ReadonlyMap<string, number>): SummaryLine[] {
  type Cell = ReportCounts & { tierId: string; tier: string; zoneKey: string; zone: string };
  const cells = new Map<string, Cell>();
  const zoneNames = new Map<string, string>();
  // Typed in more than one way ("North", "NORTH"): one name for all, chosen like the summary screen does.
  for (const { zoneName } of outlets) {
    const key = textKeyOf(zoneName);
    const best = zoneNames.get(key);
    if (best === undefined || zoneName.localeCompare(best) < 0) zoneNames.set(key, zoneName);
  }
  const cellOf = (r: OutletRow | WinnerRow): Cell => {
    const zoneKey = textKeyOf(r.zoneName);
    const key = JSON.stringify([r.tier.id, zoneKey]);
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { tierId: r.tier.id, tier: r.tier.name, zoneKey, zone: zoneNames.get(zoneKey) ?? r.zoneName, ...noReport() }));
    return cell;
  };
  for (const o of outlets) {
    const c = cellOf(o);
    c.outletsListed += 1;
    c.outletsSpun += o.spinsUsed > 0 ? 1 : 0;
    c.spinsTotal += o.spinsTotal;
    c.spinsUsed += o.spinsUsed;
    c.spinsUnused += o.spinsUnused;
  }
  for (const w of winners) {
    const c = cellOf(w);
    c.wins += 1;
    c[COUNT_KEY[w.claimStatus]] += 1;
    if (w.claimStatus === 'CANCELLED') continue;
    const value = Number(w.prizeValuePaise ?? 0);
    c.giftValuePaise += value;
    if (w.fulfilmentStatus !== 'NOT_SENT') c.sent += 1;
    if (w.fulfilmentStatus === 'DELIVERED') {
      c.delivered += 1;
      c.deliveredValuePaise += value;
    }
  }
  const order = (c: Cell) => tierOrder.get(c.tierId) ?? 0;
  const rows = [...cells.values()].sort((a, b) => order(a) - order(b) || a.tier.localeCompare(b.tier) || a.zone.localeCompare(b.zone));
  const total = (list: Cell[]): ReportCounts => sum(noReport(), list);
  return [
    { split: 'Total', tier: 'All', zone: 'All', ...total(rows) },
    ...groups(rows, (r) => r.tierId).map((g): SummaryLine => ({ split: 'By tier', tier: g[0].tier, zone: 'All', ...total(g) })),
    ...groups(rows, (r) => r.zoneKey)
      .map((g): SummaryLine => ({ split: 'By zone', tier: 'All', zone: g[0].zone, ...total(g) }))
      .sort((a, b) => a.zone.localeCompare(b.zone)),
    ...rows.map((r): SummaryLine => ({ split: 'By tier and zone', tier: r.tier, zone: r.zone, ...total([r]) })),
  ];
}

export interface GiftIn {
  id: string;
  name: string;
  valuePaise: bigint;
  stock: number;
  reserved: number;
  lostUnits: number;
  retiredAt: Date | null;
  tier: { name: string };
}

/**
 * One gift of the whole campaign. A lost unit never comes back, and its winner is sent another one, so always
 *   loaded = won + lost - waiting for a replacement + left
 */
export function giftLine(p: GiftIn, wins: { prizeId: string | null; fulfilmentStatus: SpinFulfilmentStatus; count: number }[], waiting: number) {
  const mine = wins.filter((w) => w.prizeId === p.id);
  const count = (keep: (s: SpinFulfilmentStatus) => boolean) => mine.reduce((n, w) => n + (keep(w.fulfilmentStatus) ? w.count : 0), 0);
  return {
    tier: p.tier.name,
    gift: p.name,
    valuePaise: Number(p.valuePaise),
    loaded: p.stock,
    won: count(() => true),
    sent: count((s) => s !== 'NOT_SENT'),
    delivered: count((s) => s === 'DELIVERED'),
    onTheWay: count((s) => s === 'DISPATCHED'),
    lost: p.lostUnits,
    waiting,
    left: p.stock - p.reserved,
    retired: p.retiredAt != null,
  };
}
export type GiftLine = ReturnType<typeof giftLine>;
