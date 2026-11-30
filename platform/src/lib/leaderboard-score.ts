/**
 * leaderboard-score.ts — the ONE formatter for a partner leaderboard SNAPSHOT score (round-9 #8 / round-10 F3),
 * shared by the partner Leaderboard page and the group overview's leaderboard section.
 *
 * The score is not a KPI: its unit comes from the board type, sent by the API as `unit`
 * (api leaderboardScoreUnit): 'INR' → whole ₹ (rounded down); '%' → 1 decimal + "%" (the stored number is shown
 * AS-IS — no ×100: how GROWTH_PERCENTAGE scores are stored is not determinable from the repo, which has no
 * snapshot writer); null → a whole count (POINTS_EARNED / REDEMPTION_COUNT).
 */
import { EMPTY, fmtAchieved, fmtTarget } from './target-display';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v); // tolerates an older API sending a Decimal as a string
  return Number.isFinite(n) ? n : null;
};

/** A score: `₹1,23,456` / `12.3%` / `99`. Missing → `—`. */
export function fmtLeaderboardScore(score: unknown, unit?: string | null): string {
  const n = num(score);
  if (n === null) return EMPTY;
  return `${fmtAchieved(n, unit)}${unit === '%' ? '%' : ''}`;
}

/** A gap to the next rank, rounded UP (never understated): `₹1,235` / `2.4 pts` / `5`. */
export function fmtLeaderboardGap(gap: unknown, unit?: string | null): string {
  const n = num(gap);
  if (n === null) return EMPTY;
  return `${fmtTarget(n, unit)}${unit === '%' ? ' pts' : ''}`;
}
