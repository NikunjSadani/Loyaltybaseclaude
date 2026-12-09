/**
 * Overview "approved-KYC outlets only" (owner 2026-12-09, every client): every card on the admin Overview counts only
 * outlets whose KYC is currently approved by Gifsy — filtered ON THE SERVER (api/src/admin-core/dashboards/
 * overview-kyc-scope.ts, the same rule as points and payouts). The excluded outlets are never silent: each card shows
 * how many outlets with KYC not yet approved were left out.
 */

export const KYC_SCOPE_LABEL = 'Approved-KYC outlets only';

/** "Approved-KYC outlets only · 1,290 outlets with KYC not yet approved are not counted" (count absent / 0 → label only). */
export function kycScopeNoteText(notCounted?: number | null): string {
  const n = typeof notCounted === 'number' && Number.isFinite(notCounted) ? notCounted : 0;
  if (n <= 0) return KYC_SCOPE_LABEL;
  const fmt = n.toLocaleString('en-IN');
  return `${KYC_SCOPE_LABEL} · ${fmt} ${n === 1 ? 'outlet' : 'outlets'} with KYC not yet approved ${n === 1 ? 'is' : 'are'} not counted`;
}
