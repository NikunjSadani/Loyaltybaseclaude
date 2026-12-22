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

/** Where an admin fixes it. */
export const HIERARCHY_FIX_HREF = '/admin/hierarchy';

/** The server's `canAct` (the caller IS the live approver) — false when absent or not a boolean. */
export function asCanAct(v: unknown): boolean {
  return v === true;
}
