'use client';

import { useEffect, useMemo, useState } from 'react';
import { getOutletTypes } from '@/lib/cached-reads';

/** One enabled outlet type for the signed-in tenant (GET /api/settings/outlet-types). */
export interface OutletTypeOption {
  /** STABLE logic key (SSS / WHOLESALER / …) — used for filtering/logic, never localized. */
  code: string;
  /** `displayName ?? name` — ready label for a consumer with no hardcoded fallback. */
  label: string;
  /** The global OutletType.name. */
  name: string;
  /** Per-tenant override; `null` when the tenant set none (e.g. Deoleo). */
  displayName: string | null;
}

export interface OutletTypeLabels {
  /**
   * code → per-tenant DISPLAY override, for codes the tenant actually renamed. EMPTY until the
   * fetch resolves, on failure, and for a tenant with no overrides (e.g. Deoleo). A surface MUST
   * therefore keep its OWN current hardcoded label as the fallback: `overrides.get(code) ?? current`
   * — which is exactly `label(code, current)` below. This is what keeps Deoleo byte-identical and
   * flicker-free (no flash of a wrong label before the fetch lands).
   */
  overrides: ReadonlyMap<string, string>;
  /** The tenant's enabled outlet types, as returned by the endpoint (empty until resolved). */
  types: OutletTypeOption[];
  /**
   * Resolve one code's label: the tenant override if present; else — for a tenant that renamed SOME types and a
   * surface whose fallback is the raw code — the global type name; else the caller's CURRENT hardcoded label.
   * Pass each surface's EXISTING literal as `fallback` so nothing changes for a tenant with no override.
   * See {@link resolveOutletTypeLabel}.
   */
  label: (code: string, fallback: string) => string;
  /** True only while the first fetch is in flight (never blocks render — fallbacks are live). */
  loading: boolean;
}

const EMPTY_OVERRIDES: ReadonlyMap<string, string> = new Map();

/**
 * The label chain (staging 2026-12-21): tenant displayName → global type NAME → the caller's fallback.
 *
 * The NAME step applies ONLY when (a) the tenant renamed at least one type (it has a custom vocabulary — Bajaj
 * SSS→"RLP", WHOLESALER→"BSC"), so its un-renamed SSS_TOT reads "SSS TOT" beside "RLP"/"BSC" instead of the raw
 * "SSS_TOT"; and (b) the caller's fallback IS the raw code (a surface that already shows its own wording — a name,
 * "RT"/"WS" badge — keeps it). A tenant with NO overrides (Deoleo) gets exactly `fallback` — byte-identical to
 * before the label sweep (its admin filters showed raw codes then and still do).
 */
export function resolveOutletTypeLabel(
  code: string,
  fallback: string,
  overrides: ReadonlyMap<string, string>,
  nameByCode: ReadonlyMap<string, string>,
): string {
  const dn = overrides.get(code);
  if (dn) return dn;
  if (overrides.size > 0 && fallback === code) return nameByCode.get(code) ?? fallback;
  return fallback;
}

/**
 * Config-driven outlet-type DISPLAY labels for the signed-in tenant. Fetches
 * GET /api/settings/outlet-types (JWT-scoped) and exposes the per-tenant `displayName` overrides so
 * any picker/filter/label surface can render a tenant's custom label (e.g. Bajaj SSS→"RLP",
 * WHOLESALER→"BSC") WITHOUT a `slug === 'bajaj'` branch.
 *
 * BYTE-IDENTICAL GUARANTEE: the override map is empty until the fetch resolves, on any failure, and
 * for every tenant that set no override. So `label(code, <current literal>)` returns the current
 * literal in all of those cases — Deoleo and every other tenant render exactly as before, with no
 * label flash during load.
 */
export function useOutletTypeLabels(): OutletTypeLabels {
  const [types, setTypes] = useState<OutletTypeOption[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    // Session-cached (lib/cached-reads.ts): one request per 5 min shared by every screen, not one per screen.
    getOutletTypes<OutletTypeOption[]>()
      .then((j) => {
        // Envelope: { success: true, data: OutletTypeOption[] } (global TransformInterceptor).
        const data = j?.success && Array.isArray(j.data) ? (j.data as OutletTypeOption[]) : null;
        if (alive && data) setTypes(data);
      })
      .catch(() => {
        /* keep empty overrides ⇒ every surface falls back to its hardcoded label */
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const overrides = useMemo<ReadonlyMap<string, string>>(() => {
    if (types.length === 0) return EMPTY_OVERRIDES;
    const m = new Map<string, string>();
    for (const t of types) {
      const dn = t.displayName?.trim();
      if (dn) m.set(t.code, dn);
    }
    return m;
  }, [types]);

  // Global OutletType.name by code — the middle step of the fallback chain below.
  const nameByCode = useMemo<ReadonlyMap<string, string>>(() => {
    const m = new Map<string, string>();
    for (const t of types) {
      const n = t.name?.trim();
      if (n) m.set(t.code, n);
    }
    return m;
  }, [types]);

  const label = useMemo(
    () => (code: string, fallback: string) => resolveOutletTypeLabel(code, fallback, overrides, nameByCode),
    [overrides, nameByCode],
  );

  return { overrides, types, label, loading };
}
