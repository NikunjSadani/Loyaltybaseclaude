/**
 * lib/visibility-guide.ts — typed client + pure editor helpers for the Visibility GUIDE editor
 * (VISIBILITY-GUIDE-DESIGN.md §2 / §4). Shapes come from `lib/visibility-guide-types.ts` (the contract).
 *
 * The browser calls same-origin `/api/visibility/guide/*`, which the Next rewrite forwards to the backend's
 * `/v1/visibility/guide/*`. GIFSY_ADMIN + CLIENT_ADMIN, pinned server-side to the caller's client.
 *
 * Concurrency (§2): every save sends the `expectedUpdatedAt` it loaded; a mismatch comes back as HTTP 409 with
 * GUIDE_CONFLICT_MESSAGE — `isGuideConflict()` detects it so the editor can show "reload" instead of a raw error.
 */

import { api, type ApiResponse } from '@/lib/api-client';
import { CLIENT_MEDIUM_HEADER, detectClientMedium } from '@/lib/client-medium';
import { PHOTO_UPLOAD_RETRY_NOTE, readJsonSafe } from '@/lib/safe-response';
import { postMultipart, type MediaUploadResult } from '@/lib/visibility';
import {
  GUIDE_CONFLICT_MESSAGE,
  type GuideCampaign,
  type GuideHistoryPage,
  type GuideOutletValues,
  type GuideOverview,
  type GuidePosmCode,
  type GuideResolution,
  type GuideVersionDetail,
  type GuideVersionSummary,
  type VisibilityGuideGrid,
} from '@/lib/visibility-guide-types';
import { isIdentityChanged } from '@/lib/page-identity';

const BASE = '/api/visibility/guide';

/** Server limit on a guide reference image (§2). Checked client-side after compression too. */
export const GUIDE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Image types POST /guide/media accepts (server checks magic bytes). */
export const GUIDE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/* ─── Response shapes beyond the Step-0 contract (Lane A API, 2026-11-29) ─────── */

/** GET /outlet-values — the contract shape + the version it was computed for + in-scope outlets lacking a value. */
export type GuideOutletValuesResult = GuideOutletValues & {
  versionId: string | null;
  /** In-scope outlets with NO state / NO sub-programme — they always see "No guide yet". */
  missing: { state: number; subProgramme: number };
};

/** GET /preview — "Test an outlet". */
export interface GuidePreviewResult {
  /** Whether the guide is switched ON for reps / reviewers (preview works either way). */
  guideEnabled: boolean;
  month: string;
  outlet: {
    outletCode: string | null;
    name: string | null;
    state: string | null;
    programName: string | null;
    programCategory: string | null;
    /** Outlet-code preview only: is the outlet in visibility scope today? null for a by-details preview. */
    inScope: boolean | null;
  };
  photoFields: Array<{ id: string; label: string }>;
  resolution: GuideResolution;
}

/* ─── Request shapes ─────────────────────────────────────────────────────────── */

export interface CreateGuideVersionInput {
  /** 'YYYY-MM', must be >= the current IST month. */
  validFromMonth: string;
  /** Copy the grid of this version; absent = start from an empty grid. */
  copyFromVersionId?: string;
}

export interface SaveGuideVersionInput {
  grid: VisibilityGuideGrid;
  expectedUpdatedAt: string;
}

export interface GuideCampaignInput {
  name: string;
  brandCode?: string | null;
  brandLabel: string;
  startMonth: string;
  endMonth: string;
  states: string[];
  subPrograms: string[];
  images: Partial<Record<GuidePosmCode, string>>;
  /** D5a "Can replace": photo slot (1-based) or null = any photo. Absent on create → the API stores Photo 1. */
  replaceSlot?: number | null;
}

export interface GuidePreviewQuery {
  outletCode?: string;
  state?: string;
  programName?: string;
  subProgram?: string;
  month?: string;
}

/* ─── The client ─────────────────────────────────────────────────────────────── */

export const visibilityGuideApi = {
  /** GET / — enabled, versions, campaigns, current IST month. */
  getOverview() {
    return api.get<GuideOverview>(BASE);
  },
  /** PUT /settings — the on/off switch (Gifsy only; a client admin gets 403). */
  /** `expectedUpdatedAt` = the overview's `updatedAt` (null when no guide row existed — a row created meanwhile → 409). */
  setEnabled(enabled: boolean, expectedUpdatedAt: string | null) {
    return api.put<{ enabled: boolean; updatedAt: string }>(`${BASE}/settings`, { enabled, expectedUpdatedAt });
  },
  /** GET /versions/:id — the full grid. */
  getVersion(id: string) {
    return api.get<GuideVersionDetail>(`${BASE}/versions/${encodeURIComponent(id)}`);
  },
  /** POST /versions — new version from a month (>= current), optionally copied from another version. */
  createVersion(input: CreateGuideVersionInput) {
    return api.post<GuideVersionDetail>(`${BASE}/versions`, input);
  },
  /**
   * PUT /versions/:id — replace the grid (409 when someone else saved first). Uses its own request (not api.put) so a
   * grid-validation 400's `details.errors` list survives — api-client keeps only `error`.
   */
  saveVersion(id: string, input: SaveGuideVersionInput) {
    return putJsonKeepingDetails<GuideVersionDetail>(`${BASE}/versions/${encodeURIComponent(id)}`, input);
  },
  /** DELETE /versions/:id — future (draft) versions, or a this-month version that is still an unchanged copy. */
  deleteVersion(id: string) {
    return api.del<void>(`${BASE}/versions/${encodeURIComponent(id)}`);
  },
  createCampaign(input: GuideCampaignInput) {
    return api.post<GuideCampaign>(`${BASE}/campaigns`, input);
  },
  /** PUT /campaigns/:id — a started campaign accepts only `endMonth` + `replaceSlot` (server-enforced lock; D5a). */
  updateCampaign(id: string, input: Partial<GuideCampaignInput> & { expectedUpdatedAt: string }) {
    return api.put<GuideCampaign>(`${BASE}/campaigns/${encodeURIComponent(id)}`, input);
  },
  /**
   * "End now" on a started campaign — the server sets endMonth = the CURRENT IST month: it still shows for the rest of
   * this month (reps were already told; this month's captures are reviewed against it) and stops from next month.
   * Pointless (hidden in the editor) when endMonth already equals the current month.
   */
  endCampaign(id: string, expectedUpdatedAt: string) {
    return api.put<GuideCampaign>(`${BASE}/campaigns/${encodeURIComponent(id)}`, { endNow: true, expectedUpdatedAt });
  },
  /** DELETE /campaigns/:id — only before it starts. */
  deleteCampaign(id: string) {
    return api.del<void>(`${BASE}/campaigns/${encodeURIComponent(id)}`);
  },
  /** POST /media — multipart `file` (JPG/PNG/WEBP/GIF, 5 MB); the server picks the guide folder. */
  uploadMedia(file: Blob, filename: string) {
    const form = new FormData();
    form.append('file', file, filename);
    return postMultipart<Pick<MediaUploadResult, 'key' | 'mimeType' | 'fileSizeBytes'>>(`${BASE}/media`, form, PHOTO_UPLOAD_RETRY_NOTE);
  },
  /** GET /outlet-values — in-scope states / programmes / sub-programmes (+ counts), unmapped states, missing counts. */
  getOutletValues(versionId?: string) {
    const q = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
    return api.get<GuideOutletValuesResult>(`${BASE}/outlet-values${q}`);
  },
  /** GET /preview — "Test an outlet" (uses the SAVED guide). */
  preview(query: GuidePreviewQuery) {
    return api.get<GuidePreviewResult>(`${BASE}/preview${qs(query as Record<string, unknown>)}`);
  },
  /** GET /history — audit rows, newest first. */
  getHistory(page = 1) {
    return api.get<GuideHistoryPage>(`${BASE}/history?page=${page}`);
  },
};

/** True when a save failed because someone else changed the guide first (HTTP 409). */
export function isGuideConflict(res: GuideApiResponse<unknown>): boolean {
  // An expected-identity refusal is NOT someone else saving first (lib/page-identity).
  if (isIdentityChanged(res)) return false;
  return !res.success && (res.status === 409 || res.error === GUIDE_CONFLICT_MESSAGE);
}

/** A failed response that may carry the API's opt-in `details` object (AllExceptionsFilter). */
export type GuideApiResponse<T> = ApiResponse<T> | { success: false; error: string; status?: number; details?: Record<string, unknown> };

/** PUT JSON like api.put, but keep `details` on an error body. A network drop / unreadable reply → no `status`. */
async function putJsonKeepingDetails<T>(url: string, body: unknown): Promise<GuideApiResponse<T>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...mediumHeader() },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Network error' };
  }
  const json = await readJsonSafe<{ success?: boolean; data?: T; error?: string; details?: Record<string, unknown> }>(res);
  if (!res.ok) {
    const error = json?.error ?? (res.status === 403 ? "You don't have permission to do that" : res.statusText);
    return { success: false, error, status: res.status, ...(json?.details ? { details: json.details } : {}) };
  }
  if (!json) return { success: false, error: 'The server’s reply was cut off, so its result is not known' };
  return json as ApiResponse<T>;
}

/** Usage Report medium header, as api-client sends it (omitted if detection throws). */
function mediumHeader(): Record<string, string> {
  try {
    return { [CLIENT_MEDIUM_HEADER]: detectClientMedium() };
  } catch {
    return {};
  }
}

const GRID_PROBLEMS_RE = /^The guide has \d+ problem\(s\):\s*([\s\S]*)$/;

/**
 * The individual problems behind a failed grid save: `details.errors` (Lane A's 400 body
 * `{ error: "The guide has N problem(s): …", details: { errors: string[] } }`); fallback = split the joined message
 * ("… : a | b"). Returns [] when the failure is not a problem list.
 */
export function guideSaveProblems(res: GuideApiResponse<unknown>): string[] {
  if (res.success) return [];
  const details = (res as { details?: { errors?: unknown } }).details;
  if (details && Array.isArray(details.errors) && details.errors.length) return details.errors.map(String);
  const m = GRID_PROBLEMS_RE.exec(res.error ?? '');
  return m ? m[1].split(' | ').map((s) => s.trim()).filter(Boolean) : [];
}

function qs(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || String(v).trim() === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v).trim())}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/* ─── Pure helpers (editor) ──────────────────────────────────────────────────── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-12' → 'Dec 2026'. Anything else is returned unchanged. */
export function monthLabel(month: string | null | undefined): string {
  if (!month) return '';
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  const idx = Number(m[2]) - 1;
  return idx >= 0 && idx < 12 ? `${MONTHS[idx]} ${m[1]}` : month;
}

/** 'YYYY-MM' shifted by n months ('2026-12', 1 → '2027-01'). */
export function shiftMonth(m: string, n: number): string {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** State match normalisation (§3): trim, case-insensitive, collapse spaces, "&" ≡ "and". */
export function normGuideValue(s: string): string {
  return s.trim().toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
}

export const guideImageKey = (brandCode: string, posmCode: string) => `${brandCode}|${posmCode}`;

/** The version that applies to `month`: greatest validFromMonth <= month (null = none yet). */
export function versionForMonth<T extends Pick<GuideVersionSummary, 'validFromMonth'>>(versions: T[], month: string): T | null {
  let best: T | null = null;
  for (const v of versions) {
    if (v.validFromMonth <= month && (!best || v.validFromMonth > best.validFromMonth)) best = v;
  }
  return best;
}

/** A stable brand code from a display name ('CNO Blue' → 'CNO_BLUE'), unique against `existing`. */
export function brandCodeFromName(name: string, existing: string[]): string {
  const base = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'BRAND';
  let code = base;
  let n = 2;
  while (existing.includes(code)) code = `${base}_${n++}`;
  return code;
}

/** A new programme-rule id, unique against `existing`. */
export function newRuleId(existing: string[]): string {
  let i = existing.length + 1;
  while (existing.includes(`rule_${i}`)) i++;
  return `rule_${i}`;
}

/** An empty grid with the default POSM types. */
export function emptyGuideGrid(posmTypes: VisibilityGuideGrid['posmTypes']): VisibilityGuideGrid {
  return { brands: [], posmTypes, images: {}, programmeRules: [], stateRows: [] };
}

/**
 * Draft → wire grid: a rule whose slots are ALL "Not set" is dropped from the row (= not configured for that row,
 * which the resolver reports as "No guide yet"). Partially-set rules are left as-is — `validateGuideGrid` blocks them.
 */
export function cleanGuideGrid(grid: VisibilityGuideGrid): VisibilityGuideGrid {
  return {
    ...grid,
    stateRows: grid.stateRows.map((row) => {
      const brands: Record<string, string[]> = {};
      for (const [ruleId, codes] of Object.entries(row.brands)) {
        if (codes.some((c) => c && c.trim() !== '')) brands[ruleId] = codes;
      }
      const zone = row.zone?.trim();
      return { ...row, label: row.label.trim(), ...(zone ? { zone } : { zone: undefined }), brands };
    }),
    ...(grid.slotFieldIds && grid.slotFieldIds.some((x) => x) ? { slotFieldIds: grid.slotFieldIds } : { slotFieldIds: undefined }),
  };
}

/** Every outlet state that appears in more than one row: normalised value → the row labels using it. */
export function duplicateGuideStates(grid: VisibilityGuideGrid): Map<string, { value: string; rows: string[] }> {
  const seen = new Map<string, { value: string; rows: string[] }>();
  grid.stateRows.forEach((row, i) => {
    const rowName = row.label.trim() || `Row ${i + 1}`;
    for (const s of row.outletStates) {
      const k = normGuideValue(s);
      const e = seen.get(k) ?? { value: s, rows: [] };
      if (!e.rows.includes(rowName)) e.rows.push(rowName);
      seen.set(k, e);
    }
  });
  for (const [k, e] of seen) if (e.rows.length < 2) seen.delete(k);
  return seen;
}

const ruleKey = (programName: string | undefined, subProgram: string) =>
  `${normGuideValue(programName ?? '')}|${normGuideValue(subProgram)}`;

/** Plain-words problems that block a save (the server validates the same things — this just says it earlier). */
export function validateGuideGrid(grid: VisibilityGuideGrid): string[] {
  const errors: string[] = [];
  const brandCodes = new Set(grid.brands.map((b) => b.code));
  grid.brands.forEach((b, i) => {
    if (!b.name.trim()) errors.push(`Brand ${i + 1} has no name.`);
  });
  const brandNames = new Map<string, number>();
  for (const b of grid.brands) brandNames.set(normGuideValue(b.name), (brandNames.get(normGuideValue(b.name)) ?? 0) + 1);
  for (const b of grid.brands) {
    if (b.name.trim() && (brandNames.get(normGuideValue(b.name)) ?? 0) > 1) {
      errors.push(`Brand "${b.name.trim()}" is listed more than once.`);
      brandNames.set(normGuideValue(b.name), 0);
    }
  }
  const posmCodes = new Set(grid.posmTypes.map((p) => p.code));
  const seenRules = new Map<string, string>();
  grid.programmeRules.forEach((r, i) => {
    const name = r.label.trim() || `Programme rule ${i + 1}`;
    if (!r.subProgram.trim()) errors.push(`${name}: pick a sub-programme.`);
    if (!r.label.trim()) errors.push(`Programme rule ${i + 1}: give it a name.`);
    if (!posmCodes.has(r.posmType)) errors.push(`${name}: pick a POSM type.`);
    if (r.subProgram.trim()) {
      const k = ruleKey(r.programName, r.subProgram);
      const prev = seenRules.get(k);
      if (prev) errors.push(`${name} matches the same outlets as ${prev} — keep only one.`);
      else seenRules.set(k, name);
    }
  });
  const rulesById = new Map(grid.programmeRules.map((r) => [r.id, r]));
  grid.stateRows.forEach((row, i) => {
    const rowName = row.label.trim() || `Row ${i + 1}`;
    if (!row.label.trim()) errors.push(`Row ${i + 1}: give the row a name (e.g. "UP + UK").`);
    if (row.outletStates.length === 0) errors.push(`${rowName}: pick at least one outlet state.`);
    for (const [ruleId, codes] of Object.entries(row.brands)) {
      const rule = rulesById.get(ruleId);
      if (!rule) continue;
      const set = codes.filter((c) => c && c.trim() !== '');
      if (set.length === 0) continue; // not configured for this row → "No guide yet" (shown inline)
      for (let slot = 1; slot <= rule.photoCount; slot++) {
        const c = codes[slot - 1];
        if (!c) errors.push(`${rowName} · ${rule.label || rule.subProgram}: pick a brand for photo ${slot} (or set every photo to "Not set").`);
        else if (!brandCodes.has(c)) errors.push(`${rowName} · ${rule.label || rule.subProgram}: photo ${slot} uses a brand that was removed.`);
      }
    }
  });
  if (grid.slotFieldIds && grid.slotFieldIds.some((x) => x)) {
    grid.slotFieldIds.forEach((f, i) => {
      if (!f) errors.push(`Photo field mapping: pick the form photo for photo ${i + 1} (or switch back to automatic).`);
    });
    const ids = grid.slotFieldIds.filter((x) => x);
    if (new Set(ids).size !== ids.length) errors.push('Photo field mapping: each photo needs a different form photo.');
  }
  for (const e of duplicateGuideStates(grid).values()) {
    errors.push(`"${e.value}" is in more than one row (${e.rows.join(', ')}) — a state can be in only one row.`);
  }
  return errors;
}

/** In-scope states (with counts) not covered by any row of `grid`. */
export function unmappedGuideStates(
  states: Array<{ value: string; outlets: number }>,
  grid: VisibilityGuideGrid,
): Array<{ value: string; outlets: number }> {
  const mapped = new Set(grid.stateRows.flatMap((r) => r.outletStates.map(normGuideValue)));
  return states.filter((s) => !mapped.has(normGuideValue(s.value)));
}

const overlapsList = (a: string[], b: string[]) =>
  a.length === 0 || b.length === 0 || a.some((x) => b.some((y) => normGuideValue(x) === normGuideValue(y)));

/** For each live (not archived) campaign, the other live campaigns it overlaps (months ∩ states ∩ sub-programmes). */
export function campaignOverlaps(
  campaigns: Array<Pick<GuideCampaign, 'id' | 'name' | 'startMonth' | 'endMonth' | 'states' | 'subPrograms' | 'archivedAt'>>,
): Map<string, string[]> {
  const live = campaigns.filter((c) => !c.archivedAt);
  const out = new Map<string, string[]>();
  for (const a of live) {
    const hits = live
      .filter(
        (b) =>
          b.id !== a.id &&
          a.startMonth <= b.endMonth &&
          b.startMonth <= a.endMonth &&
          overlapsList(a.states, b.states) &&
          overlapsList(a.subPrograms, b.subPrograms),
      )
      .map((b) => b.name);
    if (hits.length) out.set(a.id, hits);
  }
  return out;
}
