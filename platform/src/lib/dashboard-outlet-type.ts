'use client';

/**
 * useDashboardOutletType — the "Outlet type" filter of the admin KYC and Program Health dashboards.
 *
 *  - '' (ALL_OUTLET_TYPES) = All outlet types = no filter (the request carries no `outletType` param, so it is
 *    byte-identical to before).
 *  - Values are OutletType codes from the endpoint's `availableOutletTypes` (the tenant's distinct live outlet types —
 *    the SAME definition as the Overview's Monthly billing progress card).
 *  - Mirrors the program filter's URL behaviour: `?outletType=` in the URL is read on mount (shareable links) and
 *    rewritten in place on every change (history.replaceState), so a reload keeps the selection and the address bar
 *    says what the screen is filtered by. (No cross-dashboard session persistence — the Overview keeps its own
 *    outlet-type selection on its billing card.)
 *  - `reconcile()` drops a selection the tenant can't use (not in `availableOutletTypes`, e.g. a stale link) back to
 *    All outlet types and records `droppedOutletType`, so the page says so out loud — never a silent zero dashboard.
 */
import { useCallback, useEffect, useState } from 'react';

export const ALL_OUTLET_TYPES = '';
export const OUTLET_TYPE_URL_PARAM = 'outletType';

function readUrlOutletType(): string | null {
  try {
    const sp = new URLSearchParams(window.location.search);
    if (!sp.has(OUTLET_TYPE_URL_PARAM)) return null;
    return (sp.get(OUTLET_TYPE_URL_PARAM) ?? '').trim();
  } catch {
    return null;
  }
}

/** Keep `?outletType=` in step with the selection (only touches the URL when it would actually change). */
function writeUrlOutletType(t: string): void {
  try {
    const url = new URL(window.location.href);
    const current = url.searchParams.has(OUTLET_TYPE_URL_PARAM) ? url.searchParams.get(OUTLET_TYPE_URL_PARAM) ?? '' : null;
    if (t) {
      if (current === t) return;
      url.searchParams.set(OUTLET_TYPE_URL_PARAM, t);
    } else {
      if (current === null) return;
      url.searchParams.delete(OUTLET_TYPE_URL_PARAM);
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* non-browser / locked-down history — selection still works in memory */
  }
}

/** Append `outletType=<type>` (URL-encoded) only for a real selection ('' = All outlet types = no param). */
export function withOutletTypeParam(base: string, outletType: string): string {
  if (!outletType) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}${OUTLET_TYPE_URL_PARAM}=${encodeURIComponent(outletType)}`;
}

/**
 * True when an outlet type is selected and the response says this metric could NOT be split by outlet type.
 * Matches the exact key ("quality.reUploadRatePct") or its section ("quality").
 */
export function isNotOutletTypeScoped(
  outletType: string,
  notOutletTypeScoped: readonly string[] | null | undefined,
  key: string,
): boolean {
  if (!outletType || !notOutletTypeScoped || notOutletTypeScoped.length === 0) return false;
  if (notOutletTypeScoped.includes(key)) return true;
  const section = key.split('.')[0];
  return section !== key && notOutletTypeScoped.includes(section);
}

export interface DashboardOutletType {
  /** '' = All outlet types. */
  outletType: string;
  /** false until the URL value has been read (pages wait for it before fetching). */
  ready: boolean;
  setOutletType: (t: string) => void;
  /**
   * Check a response (requested with `requested`) against its `availableOutletTypes`. true → the response may be
   * shown. false → the type isn't usable here: the selection resets to All outlet types (a fresh fetch follows) and
   * `droppedOutletType` is recorded; the caller discards the response.
   */
  reconcile: (requested: string, available: readonly string[] | null | undefined) => boolean;
  droppedOutletType: string | null;
  dismissDropped: () => void;
}

export function useDashboardOutletType(): DashboardOutletType {
  const [outletType, setOutletTypeState] = useState<string>(ALL_OUTLET_TYPES);
  const [ready, setReady] = useState(false);
  const [droppedOutletType, setDroppedOutletType] = useState<string | null>(null);

  useEffect(() => {
    const fromUrl = readUrlOutletType();
    if (fromUrl) setOutletTypeState(fromUrl);
    setReady(true);
  }, []);

  const setOutletType = useCallback((t: string) => {
    const next = (t ?? '').trim();
    setDroppedOutletType(null);
    setOutletTypeState(next);
    writeUrlOutletType(next);
  }, []);

  const reconcile = useCallback<DashboardOutletType['reconcile']>((requested, available) => {
    if (!requested || (available ?? []).includes(requested)) return true;
    setDroppedOutletType(requested);
    // Only reset if the person hasn't already moved on to another choice.
    setOutletTypeState((cur) => {
      if (cur !== requested) return cur;
      writeUrlOutletType(ALL_OUTLET_TYPES);
      return ALL_OUTLET_TYPES;
    });
    return false;
  }, []);

  const dismissDropped = useCallback(() => setDroppedOutletType(null), []);

  return { outletType, ready, setOutletType, reconcile, droppedOutletType, dismissDropped };
}
