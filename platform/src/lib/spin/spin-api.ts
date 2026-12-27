/**
 * Spin the Wheel: the outlet's calls, for both doors (api/src/spin/play is the source of truth).
 *   Campaign link  /api/public/spin/campaigns/<code>   own cookie, no Loyaltybase login
 *   Partner portal /api/spin/partner                   the partner's normal login
 * Same-origin only: the browser sends the cookies itself. Nothing here logs or stores a mobile, an OTP or a PAN.
 */
import { isIdentityChangedResponse } from '@/lib/page-identity';

export type CampaignState = 'LIVE' | 'PAUSED' | 'NOT_STARTED' | 'STOPPED';

export interface CampaignView {
  code: string;
  name: string;
  state: CampaignState;
  message: string | null;
  startAt: string | null;
  endAt: string | null;
  look: {
    logoKey: string | null;
    backgroundKey: string | null;
    colours: Record<string, unknown>;
    labels: Record<string, unknown>;
  };
  terms: string | null;
  consentText: string;
  /** Sent back with the claim, to show which wording was on the page. */
  consentHash: string;
}

export interface OutletRow {
  entryId: string;
  outletName: string;
  outletCode: string | null;
  tierName: string;
  spinsRemaining: number;
  /** As in the outlet's own state. Missing in answers of an API from before this was added. */
  step?: SpinStep;
}

/** An outlet in a campaign. */
export type EntryRow = OutletRow & { campaign: CampaignView };

export type SpinStep = 'SPIN' | 'FINISHED' | 'CHOOSE_GIFT' | 'CLAIM' | 'THANK_YOU' | 'CLOSED';

export interface ClaimState {
  status: string;
  version: number;
  prizeId: string;
  giftName: string | null;
  giftImageKey: string | null;
  submittedAt: string | null;
  sentBackReason: string | null;
  panNumberNeeded: boolean;
  panPhotoNeeded: boolean;
  details: {
    name: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
    pincode: string | null;
  } | null;
}

export interface EntryState {
  entryId: string;
  outletName: string;
  outletCode: string | null;
  tierName: string;
  tierColours: unknown;
  zoneName: string | null;
  casesPurchased: string | null;
  spinsTotal: number;
  spinsUsed: number;
  spinsRemaining: number;
  hasWon: boolean;
  /** Results so far, oldest first. ⚠️ Never why a spin lost. */
  spins: { spinNumber: number; result: 'WIN' | 'LOSE' }[];
  step: SpinStep;
  gifts: { prizeId: string; name: string; description: string | null; imageKey: string | null }[] | null;
  claim: ClaimState | null;
}

export interface SpinAnswer {
  result: 'WIN' | 'LOSE';
  spinNumber: number;
  spinsTotal: number;
  spinsRemaining: number;
  hasWon: boolean;
}

export interface ClaimInput {
  version: number;
  name: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  panNumber: string | null;
  panPhoto: File | null;
  consentHash: string;
}

/** Codes made here, for failures that reach us without one of the API's own codes. */
export type LocalCode =
  | 'NETWORK'
  | 'SERVER'
  /** The API could not say whether it was saved; reading the state again showed that it was not. */
  | 'NOT_SAVED'
  | 'INVALID'
  | 'PHOTO_TOO_LARGE'
  | 'SIGNED_OUT'
  | 'WHEEL_OFF'
  | 'SESSION_IDENTITY_CHANGED';

export class SpinApiError extends Error {
  constructor(
    /** The API's `details.code`, or a `LocalCode`. */
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'SpinApiError';
  }
}

export const codeOf = (err: unknown): string => (err instanceof SpinApiError ? err.code : 'SERVER');

function uncoded(status: number): LocalCode {
  if (status === 413) return 'PHOTO_TOO_LARGE';
  if (status === 401) return 'SIGNED_OUT';
  if (status === 404) return 'WHEEL_OFF';
  if (status === 400) return 'INVALID';
  return 'SERVER';
}

const WAIT_MS = 45_000;
/** A 5 MB photo on a slow phone connection. */
const UPLOAD_WAIT_MS = 180_000;

async function call<T>(url: string, init: RequestInit = {}, waitMs = WAIT_MS): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), waitMs);
  try {
    let res: Response;
    let json: { success?: boolean; data?: T; details?: Record<string, unknown> } | null;
    try {
      res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init, signal: abort.signal });
    } catch {
      throw new SpinApiError('NETWORK');
    }
    try {
      json = await res.json();
    } catch {
      // A success we cannot read is a lost reply.
      if (res.ok) throw new SpinApiError('NETWORK');
      json = null;
    }
    if (res.ok && json?.success && json.data != null) return json.data;
    if (isIdentityChangedResponse(res)) throw new SpinApiError('SESSION_IDENTITY_CHANGED');
    // The portal could not renew the login because the server was out of reach (SessionExpiryGuard).
    if (res.ok || res.headers.get('x-session-transient') === '1') throw new SpinApiError('NETWORK');
    const code = json?.details?.code;
    throw new SpinApiError(typeof code === 'string' ? code : uncoded(res.status), json?.details ?? {});
  } finally {
    clearTimeout(timer);
  }
}

const post = <T>(url: string, body: object) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** The outlet's own steps, the same at both doors. */
export interface EntryApi {
  state: (entryId: string) => Promise<EntryState>;
  spin: (entryId: string, requestKey: string) => Promise<SpinAnswer>;
  chooseGift: (entryId: string, prizeId: string) => Promise<EntryState>;
  claim: (entryId: string, input: ClaimInput) => Promise<EntryState>;
}

function entryApi(base: () => string): EntryApi {
  const at = (entryId: string) => `${base()}/outlets/${encodeURIComponent(entryId)}`;
  return {
    state: (entryId) => call(at(entryId)),
    spin: (entryId, requestKey) => post(`${at(entryId)}/spin`, { requestKey }),
    chooseGift: (entryId, prizeId) => post(`${at(entryId)}/gift`, { prizeId }),
    claim: (entryId, c) => {
      const form = new FormData();
      form.set('version', String(c.version));
      form.set('name', c.name);
      form.set('address', c.address);
      form.set('city', c.city);
      form.set('state', c.state);
      form.set('pincode', c.pincode);
      form.set('consent', 'true');
      form.set('consentHash', c.consentHash);
      if (c.panNumber) form.set('panNumber', c.panNumber);
      if (c.panPhoto) form.set('panPhoto', c.panPhoto);
      return call(`${at(entryId)}/claim`, { method: 'POST', body: form }, UPLOAD_WAIT_MS);
    },
  };
}

export interface LinkApi extends EntryApi {
  campaign: () => Promise<CampaignView>;
  outlets: () => Promise<EntryRow[]>;
  /** Refuses a number that is not on the list at once, and sends nothing to it. */
  sendOtp: (mobile: string) => Promise<{ otpRef: string }>;
  verifyOtp: (mobile: string, otpRef: string, otp: string) => Promise<void>;
  logout: () => Promise<void>;
}

/**
 * `campaign()` must be called first. Every later call uses the code the SERVER returned: the sign-in cookie belongs to
 * that exact path, and browsers tell capital letters apart there.
 */
export function createLinkApi(typedCode: string): LinkApi {
  let code = typedCode;
  const base = () => `/api/public/spin/campaigns/${encodeURIComponent(code)}`;
  return {
    ...entryApi(base),
    campaign: async () => {
      const view = await call<CampaignView>(base());
      code = view.code;
      return view;
    },
    outlets: async () => {
      const r = await call<{ campaign: CampaignView; outlets: OutletRow[] }>(`${base()}/outlets`);
      return r.outlets.map((o) => ({ ...o, campaign: r.campaign }));
    },
    sendOtp: (mobile) => post(`${base()}/otp`, { mobile }),
    verifyOtp: async (mobile, otpRef, otp) => {
      await post(`${base()}/otp/verify`, { mobile, otpRef, otp });
    },
    logout: async () => {
      await post(`${base()}/logout`, {});
    },
  };
}

export interface PortalApi extends EntryApi {
  outlets: () => Promise<EntryRow[]>;
}

export function createPortalApi(): PortalApi {
  const base = () => '/api/spin/partner';
  return {
    ...entryApi(base),
    outlets: async () => (await call<{ outlets: EntryRow[] }>(`${base()}/outlets`)).outlets,
  };
}
