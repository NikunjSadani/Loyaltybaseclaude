/**
 * target-math.ts — the ONE server-side met / % rule (owner 2026-11-27/28), mirroring the UI's
 * platform/src/lib/target-display.ts so the API and every screen agree on "met" and on the %.
 *
 * MET / % (round-11): a RELATIVE float-noise tolerance (round-12), eps(t) = 1e-12 × max(1, |t|); met ⇔ achieved ≥ target − eps.
 * Binary / summation noise (₹1,245.8 crore off by 0.0002 = 1.6e-14 relative) is met; any real shortfall — uploads
 * store unrounded Excel values, so 9.9995 of 10 L / ₹99.995 of ₹100 are real — stays short (99%). The unit never
 * affects met / %; it is used only for DISPLAY rounding (₹ paise / thousandths quanta below).
 * Display / sort only — never feeds stored values, ledgers or payouts. Keep identical to the UI helper.
 */

/** Snap to 6 decimals (folds −0 → 0) — for RATIOS only (rank ratios, gaps); totals use the quanta below.
 *  A non-finite input passes through unchanged (NaN stays NaN, ±Infinity stays ±Infinity). */
export function snap6(n: number): number {
  return Math.round(n * 1e6) / 1e6 || 0;
}

const INR_UNITS = new Set(['inr', '₹', 'rs', 'rs.', 'rupee', 'rupees']);
const COUNT_UNITS = new Set([
  'line', 'lines', 'count', 'counts', 'outlet', 'outlets', 'sku', 'skus', 'no', 'no.', 'nos', 'nos.',
  'number', 'numbers', 'pc', 'pcs', 'piece', 'pieces', 'unit', 'units', 'bill', 'bills', 'store', 'stores',
]);

/** Float-noise tolerance: eps(x) = min(1e-12 × max(1, |x|), 1e-4) — relative, capped so a huge figure never
 *  absorbs a real paisa. The ONE tolerance for met, the % and display rounding. */
const REL_EPS = 1e-12;
const ABS_EPS_CAP = 1e-4;
const epsOf = (x: number) => Math.min(REL_EPS * Math.max(1, Math.abs(x)), ABS_EPS_CAP);

/** Met = achieved ≥ target − eps(target), for a real (> 0) target and a positive achievement — float noise only,
 *  never a real shortfall. */
export function isTargetMet(achieved: number, target: number): boolean {
  if (!Number.isFinite(achieved) || !Number.isFinite(target) || !(target > 0)) return false;
  if (!(achieved > 0)) return false; // nothing / net returns never meets a positive target (round-12 F3)
  return achieved >= target - epsOf(target);
}

/**
 * Achievement % for display: FLOOR of the ratio, never below 0, never 100 while short, never below 100 once
 * met, capped at `cap`. 0 when the target is ≤ 0.
 */
export function flooredTargetPct(achieved: number, target: number, cap = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(target) || !Number.isFinite(achieved) || target <= 0) return 0;
  const r = (achieved / target) * 100;
  // "+ tiny" (1e-12 relative of the ratio) only absorbs division noise (1.15 / 1 x 100 = 114.999...); the
  // min(99, ...) below means it can never lift a shortfall to 100.
  const raw = Math.floor(r + epsOf(r));
  const p = isTargetMet(achieved, target) ? Math.max(100, raw) : Math.min(99, raw);
  return Math.max(0, Math.min(p, cap));
}

/** Display decimals by unit kind — mirrors the UI: ₹, counts and a unit-less KPI → 0; volumes → 1. */
export function unitDecimals(unit?: string | null): number {
  const u = (unit ?? '').trim().toLowerCase();
  return !u || INR_UNITS.has(u) || COUNT_UNITS.has(u) ? 0 : 1;
}

/** An ACHIEVEMENT for display: rounded toward zero at the unit's precision, never Math.round first (₹65,999.10 →
 *  65,999; ₹99.995 → 99; 12.57 L → 12.5; 9.9995 L → 9.9); float noise never drops a step (12.6 L stays 12.6). */
export function roundAchievedForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  const x = Math.abs(n) * st;
  const v = Math.floor(x + epsOf(x)) / st;
  return (n < 0 ? -v : v) || 0;
}

/** A TARGET for display: rounded UP at the unit's precision (₹66,782.04 → 66,783; ₹100.004 → 101; 150.25 L →
 *  150.3; 0.0004 → one step); float noise never lifts a step. */
export function roundTargetForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  const x = n * st;
  return Math.ceil(x - epsOf(x)) / st || 0;
}
