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

export type ScratchViewerKind = 'SALES' | 'HO' | 'GIFSY' | 'MIS';
/** `reports` = the 1b history Excel (only roles that may download — OQ-19); `unclaimed` = the 1b unclaimed-links list. */
export type ScratchNavKey = 'dashboard' | 'allocate' | 'redeem' | 'transactions' | 'unclaimed' | 'reports' | 'setup';

export interface ScratchMeCampaign {
  id: string;
  name: string;
  code: string;
  startsAt: string;
  endsAt: string;
  liveState: ScratchLiveState;
  live: boolean;
  closedReason: string | null;
  /** `held` = cards the caller holds (SALES only). */
  clubs: { id: string; name: string; sortOrder: number; held?: number }[];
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
  };
  nav: Record<ScratchNavKey, boolean>;
  campaigns: ScratchMeCampaign[];
}

export const scratchMeApi = {
  me: (): Promise<FundResult<ScratchMe>> => call<ScratchMe>('/api/scratch/me'),
};

export type ScratchMeState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; me: ScratchMe };

/** Keep only the nav items `/scratch/me` says apply. Items without a key are kept. Pure. */
export function filterNavByMe<T extends { navKey?: ScratchNavKey }>(items: T[], me: ScratchMe | null): T[] {
  if (!me) return items;
  return items.filter((i) => !i.navKey || me.nav[i.navKey] === true);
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
