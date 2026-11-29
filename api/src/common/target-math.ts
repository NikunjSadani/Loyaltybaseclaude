/**
 * target-math.ts — the ONE server-side met / % rule (owner 2026-11-27/28), mirroring the UI's
 * platform/src/lib/target-display.ts so the API and every screen agree on "met" and on the %.
 *
 * INTEGER QUANTA (round-10 F4): every met / % / rounding decision is taken on the values as whole PAISE for ₹
 * (Math.round(x × 100)) and whole THOUSANDTHS for every other unit (Math.round(x × 1000)). Summation noise far
 * below a paisa / 0.001 — even on a ₹1,245 crore total, where a 6-dp relative snap no longer fits a double —
 * folds away (an exactly-met total is met), while a real shortfall of ≥ 1 paisa / 0.001 is never rounded up
 * (₹1 short of ₹1 crore → not met, 99%). Pass the KPI unit; no unit → thousandths (never looser than paise).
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

const isInr = (unit?: string | null) => INR_UNITS.has((unit ?? '').trim().toLowerCase());

/** Quanta per unit: ₹ → 100 (paise), everything else → 1000 (thousandths). */
export function unitQuantum(unit?: string | null): number {
  return isInr(unit) ? 100 : 1000;
}

/** A value as an INTEGER count of quanta (folds −0 → 0). */
export function toQuanta(n: number, unit?: string | null): number {
  return Math.round(n * unitQuantum(unit)) || 0;
}

/** Met = achieved ≥ target in integer quanta, for a real (> 0) target. */
export function isTargetMet(achieved: number, target: number, unit?: string | null): boolean {
  if (!Number.isFinite(achieved) || !Number.isFinite(target)) return false;
  const t = toQuanta(target, unit);
  return t > 0 && toQuanta(achieved, unit) >= t;
}

/**
 * Achievement % for display: FLOOR of the quantised ratio, never below 0, never 100 while short, never
 * below 100 once met, capped at `cap`. 0 when the target is ≤ 0.
 */
export function flooredTargetPct(
  achieved: number,
  target: number,
  cap = Number.POSITIVE_INFINITY,
  unit?: string | null,
): number {
  if (!Number.isFinite(target) || !Number.isFinite(achieved)) return 0;
  const t = toQuanta(target, unit);
  const a = toQuanta(achieved, unit);
  if (t <= 0) return 0;
  const raw = Math.floor((a * 100) / t);
  const p = a >= t ? Math.max(100, raw) : Math.min(99, raw);
  return Math.max(0, Math.min(p, cap));
}

/** Display decimals by unit kind — mirrors the UI: ₹, counts and a unit-less KPI → 0; volumes → 1. */
export function unitDecimals(unit?: string | null): number {
  const u = (unit ?? '').trim().toLowerCase();
  return !u || INR_UNITS.has(u) || COUNT_UNITS.has(u) ? 0 : 1;
}

/** Quanta per display step at the unit's precision (₹ → 100 paise per rupee; 1-dp volume → 100; count → 1000). */
const perStep = (unit?: string | null) => unitQuantum(unit) / 10 ** unitDecimals(unit);

/** An ACHIEVEMENT for display: rounded toward zero at the unit's precision (₹65,999.10 → 65,999; 12.57 L → 12.5). */
export function roundAchievedForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  const q = toQuanta(Math.abs(n), unit);
  const v = Math.floor(q / perStep(unit)) / st;
  return (n < 0 ? -v : v) || 0;
}

/** A TARGET for display: rounded UP at the unit's precision (₹66,782.04 → 66,783; 150.25 L → 150.3). */
export function roundTargetForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  return Math.ceil(toQuanta(n, unit) / perStep(unit)) / st || 0;
}
