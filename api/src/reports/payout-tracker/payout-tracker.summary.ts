/**
 * Bajaj payout tracker — SUMMARY (email body + Summary sheet). PURE: no DB / IO.
 *
 * Owner definitions 2026-11-27 (see payout-tracker.types.ts):
 *  - Only APPROVED outlets (meta.approved === true) count in every count / sum, EXCEPT totals.retailPayout and
 *    totals.wsPoints, which sum over ALL rows.
 *  - Total lines recompute their ratios from the summed counts (never an average of the group ratios).
 *  - rank = 1 + number of sibling (non-Total) lines with a strictly higher score; ties share a rank.
 */
import {
  BSC_RANK_WEIGHTS,
  BscLine,
  NotBillingLine,
  RANK_WEIGHTS,
  RetailRow,
  RlpLine,
  TrackerRows,
  TrackerSummary,
  WsRow,
  ZoneRlpLine,
} from './payout-tracker.types';

export const TOTAL_LABEL = 'Total';
const ZONE_ORDER = ['NORTH', 'EAST', 'WEST', 'SOUTH'];
const BOTTOM_ASM_COUNT = 10;

/** Numeric cell value; anything non-numeric (null, '', text, NaN) → 0. */
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function ratio(n: number, d: number): number | null {
  return d === 0 ? null : n / d;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** Visibility eligibility: Program Unnati with Sub-Program Unnati (not Lite), or Program SAMT. */
function isVisEligible(r: RetailRow): boolean {
  const program = str(r.cells['Program']).toUpperCase();
  const sub = str(r.cells['Sub- Program']).toUpperCase();
  return (program === 'UNNATI' && sub === 'UNNATI') || program === 'SAMT';
}

function linesOver100(r: RetailRow): boolean {
  const t = r.cells['Line Target'];
  const a = r.cells['Line Ach'];
  return typeof t === 'number' && Number.isFinite(t) && t > 0 && typeof a === 'number' && Number.isFinite(a) && a >= t;
}

/** RlpLine for a group of (already approved-filtered) retail rows; rank filled later. */
export function rlpLine(label: string, rows: RetailRow[]): RlpLine {
  const outlets = rows.length;
  const outletsOver100 = rows.filter((r) => r.cells['WOA'] === 1).length;
  const valueTarget = rows.reduce((s, r) => s + num(r.cells['Total Target']), 0);
  const valueAch = rows.reduce((s, r) => s + num(r.cells['Total Ach']), 0);
  const eligible = rows.filter(isVisEligible);
  const visAttempted = eligible.filter((r) => r.cells['WORKING'] === 1).length;
  const visApproved = eligible.filter((r) => r.cells['Approved Visibility Payout'] === 1).length;
  const lines = rows.filter(linesOver100).length;

  const woa = ratio(outletsOver100, outlets);
  const achPct = ratio(valueAch, valueTarget);
  const visApprovedPct = ratio(visApproved, visAttempted);
  const linesPct = ratio(lines, outlets);
  const score =
    outlets === 0
      ? null
      : RANK_WEIGHTS.woa * (woa ?? 0) +
        RANK_WEIGHTS.ach * (achPct ?? 0) +
        RANK_WEIGHTS.visApproved * (visApprovedPct ?? 0) +
        RANK_WEIGHTS.lines * (linesPct ?? 0);

  return {
    label,
    outlets,
    outletsOver100,
    woa,
    valueTarget,
    valueAch,
    achPct,
    visEligible: eligible.length,
    visAttempted,
    visApproved,
    visApprovedPct,
    linesOver100: lines,
    linesPct,
    score,
    rank: null,
  };
}

/** Retail outlets on ₹0 this month (Total Ach ≤ 0 or none) — shared by the not-billing + Zone RLP tables. */
function retailZeroCount(retail: RetailRow[]): number {
  return retail.filter((r) => num(r.cells['Total Ach']) <= 0).length;
}
/** WS outlets on ₹0 this month — shared by the not-billing + BSC tables. */
function wsZeroCount(ws: WsRow[]): number {
  return ws.filter((w) => num(w.meta.totalAch) <= 0).length;
}
/** Last month ₹0 = no record (null) or TOTAL ≤ 0. */
function lmZero(v: number | null): boolean {
  return v === null || v <= 0;
}

/** Zone RLP line: the RLP line + the retail ₹0 columns (same definitions as the not-billing table). */
function zoneRlpLine(label: string, rows: RetailRow[]): ZoneRlpLine {
  const retailZero = retailZeroCount(rows);
  return {
    ...rlpLine(label, rows),
    retailZero,
    retailZeroPct: ratio(retailZero, rows.length),
    lmZeroRetail: rows.filter((r) => lmZero(r.meta.lastMonthTotal)).length,
  };
}

/** BscLine for a group of (already approved-filtered) WS rows; rank filled later. Mirrors rlpLine: Outlets > 100% =
 *  'Ach WOA' = 1, WoA = that ÷ outlets, Ach % = Σ Ach ÷ Σ Target, score 50/50 (null parts count 0). */
export function bscLine(label: string, rows: WsRow[]): BscLine {
  const outlets = rows.length;
  const outletsOver100 = rows.filter((w) => w.cells['Ach WOA'] === 1).length;
  const valueTarget = rows.reduce((s, w) => s + num(w.cells['Target']), 0);
  const valueAch = rows.reduce((s, w) => s + num(w.cells['Ach']), 0);
  const woa = ratio(outletsOver100, outlets);
  const achPct = ratio(valueAch, valueTarget);
  const wsZero = wsZeroCount(rows);
  return {
    label,
    outlets,
    outletsOver100,
    woa,
    valueTarget,
    valueAch,
    achPct,
    score: outlets === 0 ? null : BSC_RANK_WEIGHTS.woa * (woa ?? 0) + BSC_RANK_WEIGHTS.ach * (achPct ?? 0),
    rank: null,
    wsZero,
    wsZeroPct: ratio(wsZero, outlets),
    lmZeroWs: rows.filter((w) => lmZero(w.meta.lastMonthTotal)).length,
  };
}

/** Assign competition ranks in place (1 + count of strictly higher scores). Null score → null rank. */
function assignRanks(lines: Array<{ score: number | null; rank: number | null }>): void {
  for (const l of lines) {
    l.rank = l.score === null ? null : 1 + lines.filter((o) => o.score !== null && o.score > (l.score as number)).length;
  }
}

function notBillingLine(label: string, retail: RetailRow[], ws: WsRow[]): NotBillingLine {
  const retailZero = retailZeroCount(retail);
  const wsZero = wsZeroCount(ws);
  return {
    label,
    retailOutlets: retail.length,
    wsOutlets: ws.length,
    retailZero,
    retailZeroPct: ratio(retailZero, retail.length),
    wsZero,
    wsZeroPct: ratio(wsZero, ws.length),
    lmZeroRetail: retail.filter((r) => lmZero(r.meta.lastMonthTotal)).length,
    lmZeroWs: ws.filter((w) => lmZero(w.meta.lastMonthTotal)).length,
  };
}

/** Zone sort key: North, East, West, South first (case-insensitive), then others alphabetically. */
function zoneRank(zone: string): number {
  const i = ZONE_ORDER.indexOf(zone.trim().toUpperCase());
  return i === -1 ? ZONE_ORDER.length : i;
}
function compareZones(a: string, b: string): number {
  return zoneRank(a) - zoneRank(b) || a.localeCompare(b);
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const arr = m.get(k);
    if (arr) arr.push(it);
    else m.set(k, [it]);
  }
  return m;
}

interface SmGroup { key: string; label: string; zone: string; retail: RetailRow[]; ws: WsRow[] }

/** SM groups by smKey across retail (+ ws). Sort zone = the best-ordered zone among its rows. */
function smGroups(retail: RetailRow[], ws: WsRow[]): SmGroup[] {
  const m = new Map<string, SmGroup>();
  const touch = (key: string, label: string, zone: string): SmGroup => {
    let g = m.get(key);
    if (!g) {
      g = { key, label, zone, retail: [], ws: [] };
      m.set(key, g);
    } else if (compareZones(zone, g.zone) < 0) {
      g.zone = zone;
    }
    return g;
  };
  for (const r of retail) touch(r.meta.smKey, r.meta.smLabel, r.meta.zone).retail.push(r);
  for (const w of ws) touch(w.meta.smKey, w.meta.smLabel, w.meta.zone).ws.push(w);
  return [...m.values()].sort(
    (a, b) => compareZones(a.zone, b.zone) || a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
  );
}

/** SM BSC rows: EXACTLY the SM RLP list + order (an SM with no wholesalers = a 0-outlet line), then the wholesale-only
 *  SMs (e.g. South, "(no SM)") appended, sorted by zone then label — so no wholesaler in the Total is missing a row. */
function smBscGroups(retail: RetailRow[], ws: WsRow[]): Array<{ label: string; ws: WsRow[] }> {
  const wsBySm = groupBy(ws, (w) => w.meta.smKey);
  const rlpGroups = smGroups(retail, []);
  const inRlp = new Set(rlpGroups.map((g) => g.key));
  const wsOnly = smGroups([], ws.filter((w) => !inRlp.has(w.meta.smKey)));
  return [
    ...rlpGroups.map((g) => ({ label: g.label, ws: wsBySm.get(g.key) ?? [] })),
    ...wsOnly.map((g) => ({ label: g.label, ws: g.ws })),
  ];
}

export function buildSummary(rows: TrackerRows): TrackerSummary {
  const retail = rows.retail.filter((r) => r.meta.approved === true);
  const ws = rows.ws.filter((w) => w.meta.approved === true);

  // Zone RLP
  const retailByZone = groupBy(retail, (r) => r.meta.zone);
  const zoneRlp = [...retailByZone.keys()].sort(compareZones).map((z) => zoneRlpLine(z, retailByZone.get(z)!));
  assignRanks(zoneRlp);
  zoneRlp.push(zoneRlpLine(TOTAL_LABEL, retail));

  // Zone BSC + Zone not-billing (zones present in retail OR ws). A zone with retail but no WS gets a 0-outlet BSC line
  // (blank ratios / score / rank) so the BSC table lists the same zones as the not-billing table.
  const wsByZone = groupBy(ws, (w) => w.meta.zone);
  const allZones = [...new Set([...retailByZone.keys(), ...wsByZone.keys()])].sort(compareZones);
  const zoneBsc = allZones.map((z) => bscLine(z, wsByZone.get(z) ?? []));
  assignRanks(zoneBsc);
  zoneBsc.push(bscLine(TOTAL_LABEL, ws));
  const zoneNotBilling = allZones.map((z) => notBillingLine(z, retailByZone.get(z) ?? [], wsByZone.get(z) ?? []));
  zoneNotBilling.push(notBillingLine(TOTAL_LABEL, retail, ws));

  // SM RLP (retail-only groups) + SM BSC (SM RLP list, then WS-only SMs — smBscGroups) + SM not-billing (retail + ws
  // groups, sorted by each SM's best zone)
  const smRlp = smGroups(retail, []).map((g) => rlpLine(g.label, g.retail));
  assignRanks(smRlp);
  smRlp.push(rlpLine(TOTAL_LABEL, retail));
  const smBsc = smBscGroups(retail, ws).map((g) => bscLine(g.label, g.ws));
  assignRanks(smBsc);
  smBsc.push(bscLine(TOTAL_LABEL, ws));
  const smNotBilling = smGroups(retail, ws).map((g) => notBillingLine(g.label, g.retail, g.ws));
  smNotBilling.push(notBillingLine(TOTAL_LABEL, retail, ws));

  // Bottom ASM: rank across ALL ASM HQs, return the 10 lowest scores, worst first (ties by label).
  const byAsm = groupBy(retail, (r) => r.meta.asmHq);
  const asmLines = [...byAsm.entries()].map(([hq, rs]) => rlpLine(hq, rs));
  assignRanks(asmLines);
  const bottomAsm = asmLines
    .sort((a, b) => (a.score ?? -Infinity) - (b.score ?? -Infinity) || a.label.localeCompare(b.label))
    .slice(0, BOTTOM_ASM_COUNT);

  return {
    zoneRlp,
    zoneBsc,
    zoneNotBilling,
    smRlp,
    smBsc,
    smNotBilling,
    bottomAsm,
    totals: {
      retailPayout: rows.retail.reduce((s, r) => s + num(r.cells['Total Payout']), 0),
      wsPoints: rows.ws.reduce((s, w) => s + num(w.cells['Final Points']), 0),
      retailOutlets: retail.length,
      wsOutlets: ws.length,
    },
  };
}
