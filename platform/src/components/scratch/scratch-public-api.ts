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
  };
  ref: string;
  outletCode: string;
  outletName: string | null;
  maskedMobile: string;
  club: string;
  casesBought: string;
  cardCount: number;
  gridSize: number;
  progress: OutletProgress;
  upi: PublicUpi;
  revealed: PublicCard[];
  totalRevealedPaise: number;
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
export type MicrositeInitial = PublicView | PublicClosed | PublicReplaced | { state: 'INVALID' } | { state: 'NETWORK' };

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

export function formatRupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

async function call<T>(token: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`/api/public/scratch/${encodeURIComponent(token)}${path}`, {
      method: body === undefined && path === '' ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      credentials: 'omit',
    });
  } catch {
    return { ok: false, status: 0, state: 'NETWORK', message: NETWORK_MESSAGE };
  }
  let json: { success?: boolean; data?: T; error?: string; details?: { state?: string } } | null = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (res.ok && json?.success) return { ok: true, data: json.data as T };
  return {
    ok: false,
    status: res.status,
    state: json?.details?.state ?? (res.status === 404 ? 'INVALID' : null),
    message: json?.error || `Something went wrong (error ${res.status}). Please try again.`,
  };
}

export const scratchPublicApi = {
  view: (token: string) => call<PublicView | PublicClosed | PublicReplaced>(token, ''),
  opened: (token: string) => call<{ progress: OutletProgress }>(token, '/opened', {}),
  upi: (token: string, body: { upiId?: string; method: 'QR' | 'MANUAL'; acceptTerms: boolean; acceptConsent: boolean }) =>
    call<{ upi: PublicUpi; progress: OutletProgress }>(token, '/upi', body),
  reveal: (token: string) => call<RevealResult>(token, '/reveal', {}),
};
