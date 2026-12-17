/**
 * Outlet microsite API client — /api/public/scratch/* → backend /v1/public/scratch/* (design §5.3). TENANT-SCOPED.
 * Deliberately NOT `lib/api-client`: there is no session here (no refresh / login redirect), cookies are never sent,
 * and every refusal is returned with its typed `state` + the server's human message so the page can show it.
 */

export interface Gradient {
  from: string;
  to: string;
}
export interface PublicCard {
  slot: number;
  amountPaise: number;
}
export interface PublicUpi {
  present: boolean;
  maskedUpi: string | null;
  locked: boolean;
}
export type OutletProgress = 'LINK_SENT' | 'OPENED' | 'UPI_CAPTURED' | 'SCRATCHING' | 'SCRATCHED';

export interface PublicView {
  state: 'OK';
  clientSlug: string;
  campaign: {
    name: string;
    productLabel: string | null;
    gradient: Gradient;
    termsUrl: string | null;
    payoutPromiseText: string | null;
    live: true;
    endsAt: string;
    /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. */
    measure?: 'CASES' | 'VALUE_INR';
  };
  ref: string;
  outletCode: string;
  outletName: string | null;
  maskedMobile: string;
  /** null when the client hides the tier from outlets (owner 2026-12-07). */
  club: string | null;
  casesBought: string;
  /** What the campaign measures outlets by — may come here or on `campaign`; absent = CASES. */
  measure?: 'CASES' | 'VALUE_INR';
  cardCount: number;
  gridSize: number;
  progress: OutletProgress;
  upi: PublicUpi;
  revealed: PublicCard[];
  totalRevealedPaise: number;
  /** Paid cards only (never approval / rejection). Older API builds may not send it. */
  payout?: { paidCards: number; paidPaise: number; lastPaidOn: string | null };
}
export interface PublicClosed {
  state: 'CLOSED';
  reason: string;
  message: string;
  campaignName?: string;
  gradient?: Gradient;
}
export interface PublicReplaced {
  state: 'REPLACED';
  message?: string;
}
/** The redemption behind this link was deleted by Gifsy — the link is dead for good (no newer link replaces it). */
export interface PublicNoLongerValid {
  state: 'NO_LONGER_VALID';
  message?: string;
}
export type MicrositeInitial = PublicView | PublicClosed | PublicReplaced | PublicNoLongerValid | { state: 'INVALID' } | { state: 'NETWORK' };

export interface RevealResult {
  card: PublicCard | null;
  revealed: PublicCard[];
  cardCount: number;
  done: boolean;
  totalPaise: number;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; state: string | null; message: string };

export const NETWORK_MESSAGE = "We couldn't reach the server. Check your internet connection and try again.";
export const TIMEOUT_MESSAGE =
  'This is taking too long. Check your internet connection and tap Try again — your card is safe and will not be lost.';
/** Never an HTTP code on the outlet page (UI/UX audit): a refusal without a server message gets this. */
export const FALLBACK_MESSAGE = 'Something went wrong. Please try again in a moment.';
/**
 * The reveal answers well within this; past it the outlet gets an error with Try again. Try again is safe because
 * every reveal carries the dialog's reveal key: if the first request DID reveal a card (reply lost), the server
 * answers the retry with THAT card instead of revealing the next one (2026-12-04).
 */
export const REVEAL_TIMEOUT_MS = 15_000;

/** One key per opened scratch dialog; "Try again" re-sends it. Shape matches the server (`[A-Za-z0-9_-]{8,100}`). */
export function newRevealKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `rk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function formatRupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

async function call<T>(token: string, path: string, body?: unknown, timeoutMs?: number): Promise<ApiResult<T>> {
  const ctrl = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs)
    : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(`/api/public/scratch/${encodeURIComponent(token)}${path}`, {
        method: body === undefined && path === '' ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch {
      return { ok: false, status: 0, state: 'NETWORK', message: timedOut ? TIMEOUT_MESSAGE : NETWORK_MESSAGE };
    }
    let json: { success?: boolean; data?: T; error?: string; details?: { state?: string } } | null = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (timedOut) return { ok: false, status: 0, state: 'NETWORK', message: TIMEOUT_MESSAGE };
    if (res.ok && json?.success) return { ok: true, data: json.data as T };
    return {
      ok: false,
      status: res.status,
      state: json?.details?.state ?? (res.status === 404 ? 'INVALID' : null),
      message: json?.error || FALLBACK_MESSAGE,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const scratchPublicApi = {
  view: (token: string) => call<PublicView | PublicClosed | PublicReplaced>(token, ''),
  opened: (token: string) => call<{ progress: OutletProgress }>(token, '/opened', {}),
  upi: (token: string, body: { upiId?: string; method: 'QR' | 'MANUAL'; acceptTerms: boolean; acceptConsent: boolean }) =>
    call<{ upi: PublicUpi; progress: OutletProgress }>(token, '/upi', body),
  reveal: (token: string, revealKey?: string) =>
    call<RevealResult>(token, '/reveal', revealKey ? { revealKey } : {}, REVEAL_TIMEOUT_MS),
};
