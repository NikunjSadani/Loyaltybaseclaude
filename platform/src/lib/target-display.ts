/**
 * target-display.ts — the ONE display rule-set for target / achievement figures (owner 2026-11-27,
 * platform-wide, display-only). Used by every sales + partner target tile / table / card row.
 *
 *   1. Precision by unit kind:
 *        RUPEES (INR / ₹)                 → whole rupees
 *        COUNTS (lines / count / outlets / SKU / nos, or no unit) → whole numbers
 *        VOLUMES (Litre, L, cases, Kg, … anything else) → up to 1 decimal
 *      While SHORT of target: TARGETS round UP (₹66,782.04 → ₹66,783; 150.25 L → 150.3 L) and
 *      ACHIEVEMENTS round DOWN (₹65,999.10 → ₹65,999; 12.57 L → 12.5 L). Indian digit grouping.
 *   2. Once ACHIEVED (exact achievement ≥ exact target) the tile shows the EXACT values (up to 2 decimals)
 *      so it never reads as short, plus "✓ Achieved · +₹X over" (X = exact over amount rounded DOWN at the
 *      unit's precision; shown when it is at least one display step).
 *   3. "to go" = the EXACT gap rounded UP at the unit's precision ("₹X to go", "1 case to go", "0.3 L to go").
 *   4. % = FLOOR(exact achievement ÷ exact target × 100); never 100 unless achieved; never below 0.
 *   5. No sales data (achievement null) → "No sales yet", never a "to go" line. Empty values → "—" (em dash).
 *
 * PURE display — never feeds stored values, API math or payouts. Charts / axis labels keep their compact
 * ₹5.2K style (lib/format-inr) — but never in the same row as these full figures.
 *
 * MET / SHORT and the % use a RELATIVE float-noise tolerance (round-11/12): eps(t) = 1e-12 × max(1, |t|);
 * met ⇔ achieved ≥ target − eps. Binary / summation noise (a ₹1,245.8 crore total off by 0.0002 = 1.6e-14
 * relative) is met, while any real shortfall — uploads store unrounded Excel values, so 9.9995 of 10 L or ₹99.995
 * of ₹100 are real — stays SHORT (99%), and is DISPLAYED short (achievement floored, target ceiled: ₹99 / ₹100).
 * The tolerance is capped at 1e-4 absolute. The unit only picks the display decimals. The SAME rule lives in the
 * API's common/target-math.ts — keep them identical.
 * Achievements round toward zero (−₹1,500.40 → −₹1,500).
 */
import { isInrUnit } from './format-inr';

/** Round to 2 dp for the EXACT (met) display only — never used to decide met / short / %. */
function exact(n: number): number {
  return Math.round(n * 100) / 100 || 0;
}

const COUNT_UNITS = new Set([
  'line', 'lines', 'count', 'counts', 'outlet', 'outlets', 'sku', 'skus', 'no', 'no.', 'nos', 'nos.',
  'number', 'numbers', 'pc', 'pcs', 'piece', 'pieces', 'unit', 'units', 'bill', 'bills', 'store', 'stores',
]);

/** True for a count unit (lines, outlets, SKU, …) — whole numbers. */
export function isCountUnit(unit?: string | null): boolean {
  return !!unit && COUNT_UNITS.has(unit.trim().toLowerCase());
}

/** Decimal places shown while short: 0 for ₹, counts and a unit-less KPI (a bare number is a count);
 *  1 for volumes. */
export function unitDecimals(unit?: string | null): number {
  return !unit?.trim() || isInrUnit(unit) || isCountUnit(unit) ? 0 : 1;
}

const step = (dp: number) => 10 ** dp;
/**
 * Float-noise tolerance (round-11/12): eps(x) = min(1e-12 × max(1, |x|), 1e-4) — RELATIVE so binary noise of any
 * size is absorbed, CAPPED so a huge figure can never absorb a real paisa (errs toward "short" at absurd scales).
 * The ONE tolerance for met, the % AND display rounding.
 */
const REL_EPS = 1e-12;
const ABS_EPS_CAP = 1e-4;
const epsOf = (x: number) => Math.min(REL_EPS * Math.max(1, Math.abs(x)), ABS_EPS_CAP);
/** Rounded UP at `dp` (targets): ₹100.004 → ₹101, 10.0004 L → 10.1, 0.0004 → one step; noise never lifts a step
 *  (150.3 × 10 = 1503.0000000000002 stays 150.3). Never Math.round first (round-12 F1). */
const ceilAt = (n: number, dp: number) => {
  const x = n * step(dp);
  return (Math.ceil(x - epsOf(x)) / step(dp)) || 0;
};
/** Rounded DOWN at `dp` (achievements): ₹99.995 → ₹99, 9.9995 L → 9.9; noise never drops a step
 *  (12.6 × 10 = 125.99999999999999 stays 12.6). */
const floorAt = (n: number, dp: number) => {
  const x = n * step(dp);
  return (Math.floor(x + epsOf(x)) / step(dp)) || 0;
};
/** An ACHIEVEMENT rounded "down" = toward zero: −₹0.40 → ₹0, −₹1,500.40 → −₹1,500 (never away from zero). */
const towardZeroAt = (n: number, dp: number) => (n < 0 ? -floorAt(-n, dp) : floorAt(n, dp)) || 0;

const group = (n: number, dp = 0) => (n || 0).toLocaleString('en-IN', { maximumFractionDigits: dp });

/** A number with a sign before any ₹ (`-₹1,500`, never `₹-1,500`). */
function withUnit(n: number, inr: boolean, dp: number): string {
  const body = group(Math.abs(n), dp);
  const sign = n < 0 ? '-' : '';
  return inr ? `${sign}₹${body}` : `${sign}${body}`;
}

/** The one empty-value mark for target displays. */
export const EMPTY = '—';

const isNum = (n: number | null | undefined): n is number => n !== null && n !== undefined && Number.isFinite(n);

/** True when BOTH values are present and the achievement meets a real (> 0) target within float noise only:
 *  a summed exactly-met total is met; 9.9995 of 10 / ₹99.995 of ₹100 is not. */
function isMet(achieved: number | null | undefined, target: number | null | undefined): boolean {
  if (!isNum(achieved) || !isNum(target) || !(target > 0)) return false;
  // Nothing (or net returns) never meets a positive target, however tiny (round-12 F3).
  if (!(achieved > 0)) return false;
  return achieved >= target - epsOf(target);
}

/** Exported met check — the SAME rule as the API's `isTargetMet` (common/target-math). Use this for every "met"
 *  count on the frontend. */
export function isTargetMet(achieved: number | null | undefined, target: number | null | undefined): boolean {
  return isMet(achieved, target);
}

/** The exact value, up to 2 decimals (`₹66,782.04`, `12.57`, `₹500`). */
function fmtExact(n: number, unit?: string | null): string {
  return withUnit(exact(n), isInrUnit(unit), 2);
}

/**
 * Target for display: `₹66,783` (₹) / `150.3` (volume) / `12` (count) — the caller appends any unit.
 * Pass the paired `achieved` so a MET target shows its exact value. null → `—`.
 */
export function fmtTarget(target: number | null | undefined, unit?: string | null, achieved?: number | null): string {
  if (!isNum(target)) return EMPTY;
  if (isMet(achieved, target)) return fmtExact(target, unit);
  const dp = unitDecimals(unit);
  return withUnit(ceilAt(target, dp), isInrUnit(unit), dp);
}

/**
 * Achievement for display: `₹65,999` (₹) / `12.5` (volume) / `7` (count). Pass the paired `target` so a MET
 * target shows the exact achievement. null → `—`.
 */
export function fmtAchieved(achieved: number | null | undefined, unit?: string | null, target?: number | null): string {
  if (!isNum(achieved)) return EMPTY;
  if (isMet(achieved, target)) return fmtExact(achieved, unit);
  const dp = unitDecimals(unit);
  return withUnit(towardZeroAt(achieved, dp), isInrUnit(unit), dp);
}

/** Achievement with its unit suffix for non-INR units (`1,234 cases`, `₹65,999`). */
export function fmtAchievedWithUnit(achieved: number | null | undefined, unit?: string | null, target?: number | null): string {
  const s = fmtAchieved(achieved, unit, target);
  return !isInrUnit(unit) && unit && s !== EMPTY ? `${s} ${unit}` : s;
}

/** Target with its unit suffix for non-INR units (`1,235 cases`, `₹66,783`). */
export function fmtTargetWithUnit(target: number | null | undefined, unit?: string | null, achieved?: number | null): string {
  const s = fmtTarget(target, unit, achieved);
  return !isInrUnit(unit) && unit && s !== EMPTY ? `${s} ${unit}` : s;
}

/**
 * THE shared target-vs-achievement PAIR formatter (round-7 #1): use it wherever a target and an achievement are
 * shown together. While short: achievement rounded toward zero, target rounded up (unit precision); once MET both
 * show their exact (equal-looking) figures. `withUnit` appends a non-₹ unit; a target ≤ 0 / null → "—", an
 * achievement null → "No sales yet".
 */
export function formatTargetPair(
  achieved: number | null | undefined,
  target: number | null | undefined,
  unit?: string | null,
  opts: { withUnit?: boolean } = {},
): { achieved: string; target: string } {
  const withU = opts.withUnit !== false;
  const a = isNum(achieved)
    ? (withU ? fmtAchievedWithUnit(achieved, unit, target) : fmtAchieved(achieved, unit, target))
    : 'No sales yet';
  const t = isNum(target) && target > 0
    ? (withU ? fmtTargetWithUnit(target, unit, achieved) : fmtTarget(target, unit, achieved))
    : EMPTY;
  return { achieved: a, target: t };
}

/**
 * One-line "achieved/target" for a KPI row (round-8 #6), via formatTargetPair: `₹65,999/₹66,783`,
 * `7/10 lines`; met → the exact pair; NO sales data → `No sales yet · target ₹66,783` (never "—/₹66,783").
 * NO target (null / ≤ 0): data → `₹8,640 so far`; no data → `—` (never "No sales yet · target —" / "₹8,640 /—").
 * `sep` defaults to "/" (some rows use " / " or " of ").
 */
export function formatPairLine(
  achieved: number | null | undefined,
  target: number | null | undefined,
  unit?: string | null,
  sep = '/',
): string {
  // No target (null / ≤ 0) → never "No sales yet · target —" / "₹8,640 /—" (staging A1/B1): no data → "—";
  // data → the neutral "₹8,640 so far", the same as every target-less KPI.
  if (!(isNum(target) && target > 0)) return isNum(achieved) ? fmtSoFar(achieved, unit) : EMPTY;
  const a = formatTargetPair(achieved, target, unit, { withUnit: false }).achieved;
  const t = formatTargetPair(achieved, target, unit).target;
  if (!isNum(achieved)) return `No sales yet · target ${t}`;
  return `${a}${sep}${t}`;
}

/** True when a POSITIVE amount would display as a non-zero figure at the unit's precision (rounded down):
 *  the one threshold for every "+X from outlets without a target" line — never a "+₹0" / "+0 cases". */
export function hasDisplayedAmount(n: number | null | undefined, unit?: string | null): boolean {
  return isNum(n) && n > 0 && floorAt(n, unitDecimals(unit)) > 0;
}

/** Neutral "so far" for a KPI with NO target — rounded down: `₹2,755 so far`, `12.3 cases so far`. No data → `—`. */
export function fmtSoFar(achieved: number | null | undefined, unit?: string | null): string {
  if (!isNum(achieved)) return EMPTY;
  return `${fmtAchievedWithUnit(achieved, unit)} so far`;
}

/**
 * Achievement % for display: FLOOR of the ratio, capped at 999. 0 when there is no target.
 * Never 100 unless met (within float noise only — 99.995% → 99%); a met target is never below 100.
 * Negative achievement (net returns) shows 0%, never a negative % (the "to go" line still counts it).
 * The SAME rule as the API's `flooredTargetPct`.
 */
export function displayPct(achieved: number | null | undefined, target: number | null | undefined): number {
  const t = Number(target);
  const a = Number(achieved ?? 0);
  if (!Number.isFinite(t) || !Number.isFinite(a) || t <= 0) return 0;
  const r = (a / t) * 100;
  // "+ tiny" (1e-12 relative of the ratio) only absorbs binary noise in the division (1.15 / 1 x 100 =
  // 114.999...); the min(99, ...) below means it can never lift a shortfall to 100.
  const raw = Math.floor(r + epsOf(r));
  const p = isMet(a, t) ? Math.max(100, raw) : Math.min(99, raw);
  return Math.max(0, Math.min(p, 999));
}

export type TargetStatus =
  | { kind: 'none' }
  | { kind: 'short'; toGo: number; label: string }
  | { kind: 'achieved'; over: number; label: string }
  | { kind: 'noData'; label: string };

/** Explicit plural → singular map (lower-case keys); an unknown unit is left unchanged — never a guessed
 *  "1 boxe" / "1 Kg" from "Kgs" stripping. */
const SINGULAR: Record<string, string> = {
  cases: 'case', lines: 'line', outlets: 'outlet', boxes: 'box', pouches: 'pouch', kgs: 'kg', litres: 'litre',
  liters: 'liter', units: 'unit', pieces: 'piece', pcs: 'pc', bills: 'bill', stores: 'store', bottles: 'bottle',
  packs: 'pack', packets: 'packet', cartons: 'carton', bags: 'bag', skus: 'SKU', counts: 'count', numbers: 'number',
  tonnes: 'tonne', grams: 'gram', kilograms: 'kilogram',
};
/** The unit read as singular for a count of exactly 1, preserving a leading capital (`Cases → Case`). */
function unitFor(n: number, unit: string): string {
  if (n !== 1) return unit;
  const u = unit.trim();
  const one = SINGULAR[u.toLowerCase()];
  if (!one) return unit;
  return /^[A-Z][a-z]/.test(u) ? one.charAt(0).toUpperCase() + one.slice(1) : one;
}

/** "₹X" / "N cases" / "1 case" / "0.3 L" / "N" — the amount phrase of a to-go / over line. */
function amountPhrase(n: number, unit?: string | null): string {
  const dp = unitDecimals(unit);
  if (isInrUnit(unit)) return `₹${group(n)}`;
  return unit ? `${group(n, dp)} ${unitFor(n, unit)}` : group(n, dp);
}

/**
 * The status line under a KPI tile. Target null / ≤ 0 → `none` (render nothing).
 *   short    → `₹X to go`  (X = exact gap rounded UP at the unit's precision)
 *   achieved → `✓ Achieved` or `✓ Achieved · +₹X over` (X = exact over rounded DOWN, shown when ≥ one step)
 *   noData   → `No sales yet` (achievement null — nothing reported, so no "to go" claim)
 */
export function targetStatus(
  target: number | null | undefined,
  achieved: number | null | undefined,
  unit?: string | null,
): TargetStatus {
  const t = Number(target);
  if (target === null || target === undefined || !Number.isFinite(t) || t <= 0) return { kind: 'none' };
  if (achieved === null || achieved === undefined || !Number.isFinite(Number(achieved))) {
    return { kind: 'noData', label: 'No sales yet' };
  }
  const a = Number(achieved); // met only within float noise (relative eps): 9.9995 of 10 stays short
  const dp = unitDecimals(unit);
  if (!isMet(a, t)) {
    // Never "0 to go" while short: at least one display step, even when the shown pair rounds to equal figures.
    const toGo = Math.max(1 / step(dp), ceilAt(t - a, dp));
    return { kind: 'short', toGo, label: `${amountPhrase(toGo, unit)} to go` };
  }
  const over = Math.max(0, floorAt(a - t, dp));
  return {
    kind: 'achieved',
    over,
    label: over >= 1 / step(dp) ? `✓ Achieved · +${amountPhrase(over, unit)} over` : '✓ Achieved',
  };
}
