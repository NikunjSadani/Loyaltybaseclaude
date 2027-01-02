import type { ClaimAddress } from './types';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * "31 December 2026, 6:00 PM IST", or null for a missing / unreadable date. Worked out by hand, not with the phone's
 * own settings, so the server and every phone show exactly the same text.
 */
export function formatClosing(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const at = new Date(value).getTime();
  if (Number.isNaN(at)) return null;
  const d = new Date(at + IST_OFFSET_MS);
  const hour = d.getUTCHours();
  const minutes = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'} IST`;
}

/** One-line address for the thank-you page. Empty parts are left out. */
export function formatClaimAddress(a: ClaimAddress): string {
  const parts = [a.addressLine1, a.addressLine2, a.city, a.state].map((p) => p.trim()).filter(Boolean);
  return `${parts.join(', ')} - ${a.pincode}`;
}

/** The 10-digit Indian mobile number, with an optional +91 / 91 / 0 in front; null when it is not one. */
export function toTenDigits(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return null;
}
