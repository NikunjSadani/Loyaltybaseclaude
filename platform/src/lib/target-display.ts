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
 * MET / SHORT and the % are decided on the values snapped to 6 decimals (audit 2026-11-27/28): real figures
 * (≤ 3 dp) are untouched — 99.995 L of 100 L is short (99%, "0.1 L to go") — while binary noise of any size
 * (a summed exactly-met total) is removed. Achievements round toward zero (−₹1,500.40 → −₹1,500).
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
 * Snap to 6 decimals — removes binary noise of ANY magnitude (a sum of 2,000 one-decimal values drifts by
 * ~1e-11; 12.57 × 10 = 125.69999…) while never touching a real value: stored figures carry at most 3 decimals,
 * so 99.995 stays 99.995 (short of 100). Used for every met / short / % decision AND before ceil / floor.
 */
const snap = (n: number) => Math.round(n * 1e6) / 1e6 || 0;
const ceilAt = (n: number, dp: number) => (Math.ceil(snap(n * step(dp))) / step(dp)) || 0;
const floorAt = (n: number, dp: number) => (Math.floor(snap(n * step(dp))) / step(dp)) || 0;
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

/** True when BOTH values are present and the achievement meets a real (> 0) target — compared after the
 *  6-dp noise snap (a summed exactly-met total is met; 99.995 of 100 is not). */
function isMet(achieved: number | null | undefined, target: number | null | undefined): boolean {
  return isNum(achieved) && isNum(target) && snap(target) > 0 && snap(achieved) >= snap(target);
}

/** Exported met check — the SAME snapped rule as the API's `isTargetMet` (common/target-math): achieved ≥ a
 *  real (> 0) target after the 6-dp noise snap. Use this for every "met" count on the frontend. */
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
 * `sep` defaults to "/" (some rows use " / " or " of ").
 */
export function formatPairLine(
  achieved: number | null | undefined,
  target: number | null | undefined,
  unit?: string | null,
  sep = '/',
): string {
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
 * Achievement % for display: FLOOR of the exact ratio, capped at 999. 0 when there is no target.
 * Never 100 unless exact achievement ≥ exact target (99.99% → 99%); a met target is never below 100.
 * Negative achievement (net returns) shows 0%, never a negative % (the "to go" line still counts it).
 */
export function displayPct(achieved: number | null | undefined, target: number | null | undefined): number {
  const t = snap(Number(target));
  const a = snap(Number(achieved ?? 0));
  if (!Number.isFinite(t) || !Number.isFinite(a) || t <= 0) return 0;
  // Met is decided on the snapped values; the ratio is snapped too (1.15 / 1 * 100 = 114.999…), and the
  // min(99, …) below means a real shortfall can never be lifted to 100.
  const raw = Math.floor(snap((a / t) * 100));
  const p = a >= t ? Math.max(100, raw) : Math.min(99, raw);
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
  const t = snap(Number(target));
  if (target === null || target === undefined || !Number.isFinite(t) || t <= 0) return { kind: 'none' };
  if (achieved === null || achieved === undefined || !Number.isFinite(Number(achieved))) {
    return { kind: 'noData', label: 'No sales yet' };
  }
  const a = snap(Number(achieved)); // met only when a ≥ t (6-dp noise snap only — 99.995 < 100 stays short)
  const dp = unitDecimals(unit);
  if (a < t) {
    const toGo = Math.max(1 / step(dp), ceilAt(t - a, dp));
    return { kind: 'short', toGo, label: `${amountPhrase(toGo, unit)} to go` };
  }
  const over = floorAt(a - t, dp);
  return {
    kind: 'achieved',
    over,
    label: over >= 1 / step(dp) ? `✓ Achieved · +${amountPhrase(over, unit)} over` : '✓ Achieved',
  };
}
