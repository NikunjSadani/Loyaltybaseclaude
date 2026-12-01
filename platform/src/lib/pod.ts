/**
 * Proof-of-delivery (POD) — client shapes + routes (backend: api/src/rewards/pod/*).
 *
 *   Portal (Gifsy ops / client admin):  GET|POST /api/rewards/orders/:id/pod · DELETE /api/rewards/orders/:id/pod/:podId
 *                                       GET /api/rewards/pod/:podId/file (opens the file)
 *   Vendor portal:                      GET|POST /api/vendor/orders/:id/pod · GET /api/vendor/pod/:podId/file
 *
 * Access is decided by the SERVER (canUpload / canRemove on the list); the UI only reflects it.
 */

export type PodAudience = 'portal' | 'vendor';

export interface PodFile {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
  uploadedBy: 'Gifsy' | 'Fulfilment partner';
}

export interface PodList {
  orderId: string;
  orderNumber: string;
  status: string;
  files: PodFile[];
  maxFiles: number;
  legacyPodUrl: string | null;
  canUpload: boolean;
  uploadBlockedReason: string | null;
  canRemove: boolean;
  noPod: boolean;
  piiWithheld?: boolean;
}

export const POD_MAX_BYTES = 10 * 1024 * 1024;
/** What the picker offers (the server checks the real type from the bytes). */
export const POD_ACCEPT = 'application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png';
export const POD_ALLOWED_TYPES: ReadonlySet<string> = new Set(['application/pdf', 'image/jpeg', 'image/png']);

const base = (audience: PodAudience) => (audience === 'vendor' ? '/api/vendor' : '/api/rewards');

export function podListUrl(audience: PodAudience, orderId: string): string {
  return `${base(audience)}/orders/${encodeURIComponent(orderId)}/pod`;
}

export function podFileUrl(audience: PodAudience, podId: string): string {
  return `${base(audience)}/pod/${encodeURIComponent(podId)}/file`;
}

/** Removal is Gifsy-only (portal). */
export function podRemoveUrl(orderId: string, podId: string): string {
  return `/api/rewards/orders/${encodeURIComponent(orderId)}/pod/${encodeURIComponent(podId)}`;
}

/**
 * POD is for PHYSICAL gifts only (owner scope — the server refuses the rest): not cash, not a gift card, not a gift
 * sent as a digital voucher. Same rule as the API (pod.helpers isPhysicalGift).
 */
export function isPodEligible(o: { redemptionMode?: string | null; fulfilmentChannel?: string | null }): boolean {
  const mode = o.redemptionMode ?? '';
  if (mode === 'UPI' || mode === 'BANK_TRANSFER' || mode === 'GIFT_CARD') return false;
  if (o.fulfilmentChannel === 'DIGITAL_VOUCHER') return false;
  return mode === 'PHYSICAL_GIFT';
}

export function fmtPodSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
