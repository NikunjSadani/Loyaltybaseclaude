/**
 * target-math.ts — the ONE server-side met / % rule (owner 2026-11-27/28), mirroring the UI's
 * platform/src/lib/target-display.ts so the API and every screen agree on "met" and on the %.
 *
 * Values are SNAPPED to 6 decimals before any comparison or flooring: this removes binary noise of any
 * magnitude (5.19 summed from parts reads 5.189999999…; a sum of thousands of one-decimal values drifts by
 * ~1e-11) without touching a real figure — stored values carry at most 3 decimals, so 99.995 stays short
 * of 100. Display / sort only — never feeds stored values, ledgers or payouts.
 */

/** Snap to 6 decimals (folds −0 → 0). A non-finite input passes through unchanged (NaN stays NaN,
 *  ±Infinity stays ±Infinity) — callers guard with Number.isFinite. */
export function snap6(n: number): number {
  return Math.round(n * 1e6) / 1e6 || 0;
}

/** Met = achieved ≥ target on the snapped values, for a real (> 0) target. */
export function isTargetMet(achieved: number, target: number): boolean {
  const t = snap6(target);
  return t > 0 && snap6(achieved) >= t;
}

/**
 * Achievement % for display: FLOOR of the snapped ratio, never below 0, never 100 while short, never
 * below 100 once met, capped at `cap`. 0 when the target is ≤ 0.
 */
export function flooredTargetPct(achieved: number, target: number, cap = Number.POSITIVE_INFINITY): number {
  const t = snap6(target);
  const a = snap6(achieved);
  if (!Number.isFinite(t) || !Number.isFinite(a) || t <= 0) return 0;
  const raw = Math.floor(snap6((a / t) * 100));
  const p = a >= t ? Math.max(100, raw) : Math.min(99, raw);
  return Math.max(0, Math.min(p, cap));
}

const INR_UNITS = new Set(['inr', '₹', 'rs', 'rs.', 'rupee', 'rupees']);
const COUNT_UNITS = new Set([
  'line', 'lines', 'count', 'counts', 'outlet', 'outlets', 'sku', 'skus', 'no', 'no.', 'nos', 'nos.',
  'number', 'numbers', 'pc', 'pcs', 'piece', 'pieces', 'unit', 'units', 'bill', 'bills', 'store', 'stores',
]);

/** Display decimals by unit kind — mirrors the UI: ₹, counts and a unit-less KPI → 0; volumes → 1. */
export function unitDecimals(unit?: string | null): number {
  const u = (unit ?? '').trim().toLowerCase();
  return !u || INR_UNITS.has(u) || COUNT_UNITS.has(u) ? 0 : 1;
}

/** An ACHIEVEMENT for display: rounded toward zero at the unit's precision (₹65,999.10 → 65,999; 12.57 L → 12.5). */
export function roundAchievedForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  const v = n < 0 ? -Math.floor(snap6(-n * st)) / st : Math.floor(snap6(n * st)) / st;
  return v || 0;
}

/** A TARGET for display: rounded UP at the unit's precision (₹66,782.04 → 66,783; 150.25 L → 150.3). */
export function roundTargetForDisplay(n: number, unit?: string | null): number {
  const st = 10 ** unitDecimals(unit);
  return Math.ceil(snap6(n * st)) / st || 0;
}
