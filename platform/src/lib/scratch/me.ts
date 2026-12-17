/**
 * Scratch cards — "who am I" for the /scratch portal (WP-W7): GET /api/scratch/me → backend /v1/scratch/me.
 *
 * Carries the caller's kind (SALES / HO / GIFSY / MIS), hierarchy level, which menu items apply (`nav` — e.g. no
 * Allocate for a rep with nobody below them, no Redeem for non-SALES), whether amounts are visible (SALES never see an
 * unrevealed amount — D1′ scope; the SERVER masks, this flag only drives labels), whether Excel downloads are allowed
 * (OQ-19: SALES only at ZNM / NSM), and the brand's campaigns with their live state.
 *
 * The /scratch layout loads it and shares it through ScratchMeContext; pages read it with useScratchMe(). It is re-read
 * in the background after setup changes (useRefreshScratchMe) and on window focus (throttled) — never stale until reload.
 */
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { call, type FundResult } from '@/lib/fund';
import type { ScratchLiveState } from '@/lib/scratch/setup';
import { ZONAL_ADMIN_ROLE, ZONAL_DEFAULT_LABEL, zoneStatusText, type ZoneStatus } from '@/lib/zonal';

export type ScratchViewerKind = 'SALES' | 'HO' | 'GIFSY' | 'MIS';
/**
 * `reports` = the 1b history Excel (only roles that may download — OQ-19); `unclaimed` = the 1b unclaimed-links list;
 * `approvals` = card approvals (HO + Gifsy, and an MIS user head office allowed to approve — owner 2026-12-07);
 * `cardHistory` = Card history (HO / Gifsy / MIS; SALES only with someone below them — no dead-end item).
 */
export type ScratchNavKey = 'dashboard' | 'allocate' | 'redeem' | 'transactions' | 'unclaimed' | 'reports' | 'setup' | 'approvals' | 'cardHistory';

export interface ScratchMeCampaign {
  id: string;
  name: string;
  code: string;
  startsAt: string;
  endsAt: string;
  liveState: ScratchLiveState;
  live: boolean;
  closedReason: string | null;
  /** `held` = cards the caller holds (SALES only). Empty when the tier is hidden from the caller (`ScratchMe.tierHidden`). */
  clubs: { id: string; name: string; sortOrder: number; held?: number }[];
  /** SALES: every card the caller holds in this campaign, all clubs together. */
  cardsInHand?: number;
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. */
  measure?: 'CASES' | 'VALUE_INR';
}

/**
 * The zonal admin's zone (ZTMSE, owner 2026-12-10) — only on a zonal admin's /me. Its screens cover the ZNM + everyone
 * below (the server scopes everything); it never redeems or approves (nav.redeem / nav.approvals are false).
 */
export interface ScratchZonal {
  znmId: string | null;
  zoneStatus: ZoneStatus;
  /** The client's name for the level (Pladis: "ZTMSE"). */
  label: string;
  znm: { id: string; name: string; employeeCode: string; removed: boolean } | null;
}

export interface ScratchMe {
  role: string;
  kind: ScratchViewerKind;
  readOnly: boolean;
  seesAmounts: boolean;
  canExport: boolean;
  sales: null | {
    salesUserId: string;
    name: string;
    employeeCode: string;
    levelCode: string | null;
    levelName: string | null;
    hasTeam: boolean;
    teamSize: number;
    /** Zonal admin only (absent for everyone else). */
    zonal?: ScratchZonal;
  };
  nav: Record<ScratchNavKey, boolean>;
  /**
   * "Hide the tier from reps and outlets" (owner 2026-12-07): true for a SALES_ISR on a tenant with the switch ON —
   * the server sends no club anywhere; screens show one combined "cards in hand" and no club column / filter.
   */
  tierHidden?: boolean;
  campaigns: ScratchMeCampaign[];
}

export const scratchMeApi = {
  me: (): Promise<FundResult<ScratchMe>> => call<ScratchMe>('/api/scratch/me'),
};

export type ScratchMeState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; me: ScratchMe };

/**
 * Keep only the nav items `/scratch/me` says apply. Items without a key are kept. `me` null (/me failed) keeps the role
 * menu — EXCEPT items whose `grantRoles` include `role`: those exist for that role only with a per-person grant that
 * only /me can confirm (e.g. Approvals for an MIS user), so they stay hidden until /me says so. Pure.
 */
export function filterNavByMe<T extends { navKey?: ScratchNavKey; grantRoles?: string[] }>(items: T[], me: ScratchMe | null, role?: string): T[] {
  if (!me) return items.filter((i) => !(role && i.grantRoles?.includes(role)));
  return items.filter((i) => !i.navKey || me.nav[i.navKey] === true);
}

const SCRATCH_ROLE_LABEL: Record<string, string> = { CLIENT_ADMIN: 'Head office', GIFSY_ADMIN: 'Gifsy admin' };
const SALES_ROLE_SET = new Set(['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR']);

/**
 * The ONE role label of the scratch portal (sidebar, phone header pill, Home): "Head office", "Gifsy admin", "Sales",
 * and for MIS "MIS (view + approvals)" when /me says head office allowed them to approve, else "MIS (view only)". Pure.
 */
export function scratchRoleLabel(role: string, me: (Pick<ScratchMe, 'nav'> & { sales?: ScratchMe['sales'] }) | null): string {
  if (role === ZONAL_ADMIN_ROLE) return me?.sales?.zonal?.label || ZONAL_DEFAULT_LABEL;
  if (role === 'MIS_USER') return me?.nav.approvals === true ? 'MIS (view + approvals)' : 'MIS (view only)';
  return SCRATCH_ROLE_LABEL[role] ?? (SALES_ROLE_SET.has(role) ? 'Sales' : '');
}

/** The zone is set and usable (a ZNM is picked and still a ZNM position). Pure. */
export function zoneIsSet(z: Pick<ScratchZonal, 'znmId' | 'zoneStatus'> | null | undefined): boolean {
  return !!z && !!z.znmId && z.zoneStatus !== 'NO_ZONE' && z.zoneStatus !== 'ZNM_INVALID';
}

/**
 * The zonal admin's zone line, in plain words: "Your zone: Ravi (E12)" (+ a note when the ZNM position is vacant or
 * removed), or "Zone not set — ask head office …" when there is none. Pure.
 */
export function zonalZoneText(z: ScratchZonal): string {
  if (!zoneIsSet(z)) return 'Zone not set — ask head office to pick your ZNM on the Employee hierarchy page.';
  const who = z.znm ? `${z.znm.name || 'Unnamed'}${z.znm.employeeCode ? ` (${z.znm.employeeCode})` : ''}` : 'your ZNM';
  return z.zoneStatus === 'OK' ? `Your zone: ${who}` : `Your zone: ${who} — ${zoneStatusText(z.zoneStatus).toLowerCase()}`;
}

/** The "view only" note for read-only screens: a granted MIS user approves cards, so it says so (never contradictory). Pure. */
export function scratchAccessNote(me: Pick<ScratchMe, 'readOnly' | 'nav'>): string {
  if (!me.readOnly) return '';
  return me.nav.approvals === true ? 'view only here · you can approve cards under Approvals' : 'view only';
}

const CAMPAIGN_KEY = 'scratch.portal.campaign';
/** `?c=<campaignId>` — the portal campaign in the URL (a shared / reloaded link opens on that campaign). */
export const PORTAL_CAMPAIGN_PARAM = 'c';
/** Fired on `window` whenever the portal campaign changes (detail = the new id) — every picker / page follows it. */
export const PORTAL_CAMPAIGN_EVENT = 'scratch:portal-campaign';

function urlCampaign(): string | null {
  try {
    const v = new URLSearchParams(globalThis.location?.search ?? '').get(PORTAL_CAMPAIGN_PARAM);
    return v && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

function storedCampaign(): string | null {
  try {
    return globalThis.localStorage?.getItem(CAMPAIGN_KEY) ?? null;
  } catch {
    return null;
  }
}

/**
 * The ONE portal campaign choice (owner item 4, SCRATCH-OLD-VS-NEW-UI §1): `?c=` in the URL wins, else the remembered
 * one. Callers still check it against /scratch/me (pickCampaignId) — an unknown / stale id falls back.
 */
export function recallCampaign(): string | null {
  return urlCampaign() ?? storedCampaign();
}

/** Remember the portal campaign and tell every open picker / page (same tab: event; other tabs: the storage event). */
export function rememberPortalCampaign(id: string): void {
  try {
    globalThis.localStorage?.setItem(CAMPAIGN_KEY, id);
  } catch {
    /* storage blocked — the picker falls back to the first live campaign */
  }
  try {
    globalThis.dispatchEvent?.(new CustomEvent(PORTAL_CAMPAIGN_EVENT, { detail: id }));
  } catch {
    /* no window (SSR) */
  }
}

/**
 * Switch the whole portal to `id`: remembered (above) AND written to the current URL as `?c=` (replaceState — no new
 * history entry, other query params kept), so a reload or a copied link stays on it.
 */
export function choosePortalCampaign(id: string): void {
  try {
    const loc = globalThis.location;
    if (loc && globalThis.history?.replaceState) {
      const url = new URL(loc.href);
      if (url.searchParams.get(PORTAL_CAMPAIGN_PARAM) !== id) {
        url.searchParams.set(PORTAL_CAMPAIGN_PARAM, id);
        globalThis.history.replaceState(globalThis.history.state, '', url.pathname + url.search + url.hash);
      }
    }
  } catch {
    /* URL not writable — storage still carries the choice */
  }
  rememberPortalCampaign(id);
}

/**
 * The portal campaign for `campaigns` (from /scratch/me), kept in step with every other picker: follows the header,
 * other tabs (storage event) and back / forward (?c=). Returns '' until it has read the choice (no flash of a wrong
 * campaign) or when there are no campaigns. A `?c=` on arrival is remembered for the next page.
 */
export function usePortalCampaign(
  campaigns: Pick<ScratchMeCampaign, 'id' | 'live'>[] | null,
): [string, (id: string) => void, string | null] {
  const [remembered, setRemembered] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const fromUrl = urlCampaign();
    if (fromUrl && fromUrl !== storedCampaign()) {
      try {
        globalThis.localStorage?.setItem(CAMPAIGN_KEY, fromUrl);
      } catch {
        /* storage blocked */
      }
    }
    setRemembered(recallCampaign());
    const onPick = (e: Event) => setRemembered((e as CustomEvent<string>).detail ?? recallCampaign());
    const onStorage = (e: StorageEvent) => {
      if (e.key === CAMPAIGN_KEY) setRemembered(urlCampaign() ?? e.newValue);
    };
    const onPop = () => setRemembered(recallCampaign());
    window.addEventListener(PORTAL_CAMPAIGN_EVENT, onPick);
    window.addEventListener('storage', onStorage);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener(PORTAL_CAMPAIGN_EVENT, onPick);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const id = remembered === undefined || !campaigns ? '' : pickCampaignId(campaigns, remembered);
  // Third: the raw choice (`?c=` / remembered) — lets a page with its OWN campaign list say so when it can't show it.
  return [id, choosePortalCampaign, remembered ?? null];
}

/** Remembered campaign if it still exists, else the first live one, else the newest. Pure. */
export function pickCampaignId(campaigns: Pick<ScratchMeCampaign, 'id' | 'live'>[], remembered: string | null): string {
  if (remembered && campaigns.some((c) => c.id === remembered)) return remembered;
  return (campaigns.find((c) => c.live) ?? campaigns[0])?.id ?? '';
}

/** How often a window-focus may re-read /scratch/me (ms). */
export const ME_FOCUS_REFRESH_MS = 30_000;

/**
 * What the layout shares: the state + `retry` (full reload, shows the loading screen) + `refresh` (background re-read:
 * keeps showing the old answer while it runs, so no loading flash). `refresh` resolves once the new answer (or the
 * failure) is in. A failed background re-read keeps the old data AND sets `refreshError` — the layout shows it loudly.
 * `refresh` / `refreshError` are optional so a bare test provider ({status, me, retry}) still type-checks.
 */
export type ScratchMeHandle = ScratchMeState & {
  retry: () => void;
  refresh?: () => Promise<void>;
  refreshError?: string | null;
};

/**
 * Loads /scratch/me when `enabled` (the layout enables it once the landing check says the module is on).
 * Re-reads it in the background after a setup change (`refresh`) and when the window regains focus (at most once per
 * ME_FOCUS_REFRESH_MS), so campaigns / clubs / switched-off state never go stale until a full reload.
 */
export function useLoadScratchMe(enabled: boolean): ScratchMeHandle {
  const [state, setState] = useState<ScratchMeState>({ status: 'loading' });
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const lastLoadRef = useRef(0);
  // Every load gets a sequence number; only the newest answer is applied (no older response overwriting a newer one).
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const seq = ++seqRef.current;
    setState({ status: 'loading' });
    setRefreshError(null);
    lastLoadRef.current = Date.now();
    void scratchMeApi.me().then((r) => {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setState(r.ok ? { status: 'ready', me: r.data } : { status: 'error', message: r.message });
    });
  }, [enabled, attempt]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const seq = ++seqRef.current;
    lastLoadRef.current = Date.now();
    const r = await scratchMeApi.me();
    if (!mountedRef.current || seq !== seqRef.current) return;
    if (r.ok) {
      setState({ status: 'ready', me: r.data });
      setRefreshError(null);
    } else {
      // Keep the old answer on screen (no flash) but say loudly that it may be out of date.
      setState((cur) => (cur.status === 'ready' ? cur : { status: 'error', message: r.message }));
      setRefreshError(r.message);
    }
  }, [enabled]);

  // Re-read on focus / tab visible again — throttled so flicking between windows doesn't hammer the API.
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastLoadRef.current < ME_FOCUS_REFRESH_MS) return;
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled, refresh]);

  return { ...state, retry, refresh, refreshError };
}

export const ScratchMeContext = React.createContext<ScratchMeHandle | null>(null);

/** The /scratch/me state shared by the layout. Outside the layout (e.g. a unit test) it is `loading` with a no-op retry. */
export function useScratchMe(): ScratchMeHandle {
  return useContext(ScratchMeContext) ?? { status: 'loading', retry: () => {} };
}

/**
 * The background re-read of /scratch/me — setup pages call it after every successful change (new / edited / switched
 * campaign, clubs, card design) so Dashboard / Transactions / Approvals / Payments see it without a reload.
 * Outside the layout it is a no-op.
 */
export function useRefreshScratchMe(): () => Promise<void> {
  const ctx = useContext(ScratchMeContext);
  const refresh = ctx?.refresh;
  return useCallback(() => (refresh ? refresh() : Promise.resolve()), [refresh]);
}
