/**
 * Scratch UPI rules (design §5.2b / §5.3, M5, D4) — TENANT-SCOPED.
 * SCRATCH_UPI_REGEX is a byte-for-byte copy of the partner payout-capture regex (`api/src/partner/dto/partner.dto.ts`,
 * the `upiId` @Matches) and of the FE `isValidUpiId` (`platform/src/lib/upi-utils.ts`). It is COPIED rather than
 * exported from the partner DTO because that file is shared code; `scratch-upi.spec.ts` fails if the two ever drift.
 */
export const SCRATCH_UPI_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z][a-zA-Z0-9]{1,}$/;
export const SCRATCH_UPI_MAX_LEN = 100;

export function isValidScratchUpi(upi: unknown): upi is string {
  return typeof upi === 'string' && upi.length <= SCRATCH_UPI_MAX_LEN && SCRATCH_UPI_REGEX.test(upi);
}

/** Uniqueness key per campaign (`ScratchOutlet.upiKey`): lower(trim()). */
export function upiKeyOf(upi: string): string {
  return upi.trim().toLowerCase();
}

/** `98******10@paytm` — the outlet sees which UPI is saved without the page exposing it in full. */
export function maskUpi(upi: string | null | undefined): string | null {
  if (!upi) return null;
  const at = upi.lastIndexOf('@');
  const local = at >= 0 ? upi.slice(0, at) : upi;
  const handle = at >= 0 ? upi.slice(at) : '';
  let masked: string;
  if (local.length <= 2) masked = local.slice(0, 1) + '*'.repeat(Math.max(local.length - 1, 0));
  else if (local.length <= 4) masked = local.slice(0, 2) + '*'.repeat(local.length - 2);
  else masked = local.slice(0, 2) + '*'.repeat(local.length - 4) + local.slice(-2);
  return masked + handle;
}
