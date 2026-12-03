/**
 * Scratch cards — "who am I" for the /scratch portal (WP-W7): GET /api/scratch/me → backend /v1/scratch/me.
 *
 * Carries the caller's kind (SALES / HO / GIFSY / MIS), hierarchy level, which menu items apply (`nav` — e.g. no
 * Allocate for a rep with nobody below them, no Redeem for non-SALES), whether amounts are visible (SALES never see an
 * unrevealed amount — D1′ scope; the SERVER masks, this flag only drives labels), whether Excel downloads are allowed
 * (OQ-19: SALES only at ZNM / NSM), and the brand's campaigns with their live state.
 *
 * The /scratch layout loads it once and shares it through ScratchMeContext; pages read it with useScratchMe().
 */
import React, { useCallback, useContext, useEffect, useState } from 'react';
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

/** Remembered campaign — a per-viewer convenience; storage failures are ignored (never required). */
export function recallCampaign(): string | null {
  try {
    return globalThis.localStorage?.getItem(CAMPAIGN_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberPortalCampaign(id: string): void {
  try {
    globalThis.localStorage?.setItem(CAMPAIGN_KEY, id);
  } catch {
    /* storage blocked — the picker falls back to the first live campaign */
  }
}

/** Remembered campaign if it still exists, else the first live one, else the newest. Pure. */
export function pickCampaignId(campaigns: Pick<ScratchMeCampaign, 'id' | 'live'>[], remembered: string | null): string {
  if (remembered && campaigns.some((c) => c.id === remembered)) return remembered;
  return (campaigns.find((c) => c.live) ?? campaigns[0])?.id ?? '';
}

/** Loads /scratch/me when `enabled` (the layout enables it once the landing check says the module is on). */
export function useLoadScratchMe(enabled: boolean): ScratchMeState & { retry: () => void } {
  const [state, setState] = useState<ScratchMeState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState({ status: 'loading' });
    void scratchMeApi.me().then((r) => {
      if (cancelled) return;
      setState(r.ok ? { status: 'ready', me: r.data } : { status: 'error', message: r.message });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, attempt]);
  return { ...state, retry };
}

export const ScratchMeContext = React.createContext<(ScratchMeState & { retry: () => void }) | null>(null);

/** The /scratch/me state shared by the layout. Outside the layout (e.g. a unit test) it is `loading` with a no-op retry. */
export function useScratchMe(): ScratchMeState & { retry: () => void } {
  return useContext(ScratchMeContext) ?? { status: 'loading', retry: () => {} };
}
