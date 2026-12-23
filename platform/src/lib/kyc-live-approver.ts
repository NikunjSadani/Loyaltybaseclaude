/**
 * "Follow the LIVE hierarchy" (owner 2026-12-22) — the FE side of api/src/kyc/kyc-live-approver.ts.
 *
 * The server decides WHO can act on a field-stage KYC (the live approver) and says so per row / detail as `canAct`;
 * screens never re-derive it from role-vs-status. When nobody live is left above the rep the server sends
 * `noActiveApprover: true` (+ `awaitingMessage`) — shown with the ONE text below; admin screens add a link to the
 * Employee hierarchy page, where it is fixed.
 */
export const NO_ACTIVE_APPROVER_TEXT =
  "No active manager above this rep. Fix it in Hierarchy: add a phone/name to their manager's position, or change who the rep reports to.";

/** Sub-Stockist KYC (SUBSTOCKIST-KYC.md §5.1): no active ASM-or-above → the KYC waits for one (the SO never signs). */
export const SS_WAITING_FOR_ASM_TEXT = 'Waiting for an ASM — no active ASM or above for this outlet.';

/**
 * The no-approver line for a row / detail: a Sub-Stockist-policy KYC shows the server's `awaitingMessage` ("Waiting for
 * an ASM …"); every other KYC keeps the ONE existing text (STANDARD unchanged). A Sub-Stockist KYC is recognised by
 * `kycPolicy` (detail) or a non-null `approverDeclaration` (list rows carry `{ signed, signedAt }` only for those).
 */
export function noActiveApproverText(s: { kycPolicy?: unknown; approverDeclaration?: unknown; awaitingMessage?: unknown }): string {
  const isSubstockist = s.kycPolicy === 'SUBSTOCKIST_ASM_DECLARATION' || (s.approverDeclaration != null && typeof s.approverDeclaration === 'object');
  if (!isSubstockist) return NO_ACTIVE_APPROVER_TEXT;
  return typeof s.awaitingMessage === 'string' && s.awaitingMessage.trim() ? s.awaitingMessage : SS_WAITING_FOR_ASM_TEXT;
}

/** Where an admin fixes it. */
export const HIERARCHY_FIX_HREF = '/admin/hierarchy';

/** The server's `canAct` (the caller IS the live approver) — false when absent or not a boolean. */
export function asCanAct(v: unknown): boolean {
  return v === true;
}
