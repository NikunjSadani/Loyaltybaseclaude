/**
 * The "₹X to go" / "✓ Achieved · +₹X over" line under a target tile (owner 2026-11-27, display-only).
 * Math lives in lib/target-display (`targetStatus`); this only renders it. No target → renders nothing;
 * no sales data (achieved null) → a muted "No sales yet".
 *
 *   variant "tile"    — small grey "to go", green "✓ Achieved" (KPI grid tiles / rows)
 *   variant "primary" — a more prominent line for the Total / primary KPI near its progress bar
 *   variant "onDark"  — white-on-gradient (partner dashboard heroes)
 */
import { targetStatus } from '@/lib/target-display';

const STYLES = {
  tile:    { short: 'text-[10px] text-gray-500', achieved: 'text-[10px] font-semibold text-emerald-600', noData: 'text-[10px] text-gray-400' },
  primary: { short: 'text-[12px] font-bold text-gray-700', achieved: 'text-[12px] font-bold text-emerald-600', noData: 'text-[12px] text-gray-400' },
  onDark:  { short: 'text-[11px] font-semibold text-white/80', achieved: 'text-[11px] font-semibold text-emerald-300', noData: 'text-[11px] text-white/50' },
} as const;

export function TargetStatusLine({
  target, achieved, unit, variant = 'tile', testId, className = '', showNoData = false,
}: {
  target: number | null | undefined;
  achieved: number | null | undefined;
  unit?: string | null;
  variant?: keyof typeof STYLES;
  testId?: string;
  className?: string;
  /** "No sales yet" is normally stated ONCE by the row's pair line (formatPairLine — round-9 #7), so this line
   *  renders nothing for no data unless a screen has no pair line and opts in. */
  showNoData?: boolean;
}) {
  const s = targetStatus(target, achieved, unit);
  if (s.kind === 'none') return null;
  if (s.kind === 'noData' && !showNoData) return null;
  const cls = STYLES[variant][s.kind];
  return (
    <p className={`${cls} leading-tight ${className}`} data-testid={testId} data-status={s.kind}>
      {s.label}
    </p>
  );
}
