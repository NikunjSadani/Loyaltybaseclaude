/**
 * Scratch cards — outlet list (WP-W2): client types + fetch helpers for
 *   /api/scratch/setup/campaigns/:campaignId/outlets/*   (GIFSY_ADMIN assumed — template, upload preview/confirm, list)
 *   /api/scratch/campaigns/:campaignId/outlets/lookup     (SALES — redeem form, design §4.1)
 * proxied to backend /v1/… (api/src/scratch/outlets). Never throws — every call returns a FundResult.
 *
 * Upload flow: preview(file) → { previewId, every row classified } → confirm(previewId, SAME file). A newer preview of
 * the same campaign makes an older previewId stale (409 → preview again). Rejected / conflict rows are always listed.
 */
import * as XLSX from 'xlsx';
import { call, type FundResult } from '@/lib/fund';
import type { ScratchMeasure } from '@/lib/scratch/measure';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';

export type ScratchOutletRowKind = 'NEW' | 'UPDATE' | 'UNCHANGED' | 'CONFLICT';

export interface ScratchOutletPreviewRow {
  rowNumber: number;
  outletCode: string;
  kind: ScratchOutletRowKind;
  name: string | null;
  mobileMasked: string | null;
  /** Full mobile (staff see outlet mobiles in full — owner 2026-11-30). Older API builds don't send it. */
  mobile?: string | null;
  zone: string | null;
  changes: string[];
  kept: string[];
  warnings: string[];
  reasons: string[];
  kycLinkedTo: string | null;
  /** "Outlet beats + ISR mapping" switch ON only (absent otherwise). The values the outlet will have. */
  beatId?: string | null;
  beatName?: string | null;
  /** Mapped ISR "code · name"; null = unmapped (anyone in the sales team may redeem). */
  isr?: string | null;
  newOutletRef?: string | null;
}

export interface ScratchOutletRejectedRow {
  rowNumber: number;
  outletCode: string;
  name?: string;
  reasons: string[];
}

export interface ScratchOutletRowPage {
  rows: ScratchOutletPreviewRow[];
  total: number;
  truncated: boolean;
}

export interface ScratchOutletPreview {
  previewId: string;
  uploadId: string;
  fileName: string;
  fileSha256: string;
  campaign: { id: string; code: string; name: string };
  formatHint: string | null;
  rowsInFile: number;
  blankRows: number;
  counts: { new: number; update: number; unchanged: number; rejected: number; conflict: number; warnings: number; kept: number; kycLinked: number; mobileChanges?: number };
  rejected: ScratchOutletRejectedRow[];
  conflicts: ScratchOutletPreviewRow[];
  warnings: ScratchOutletPreviewRow[];
  newRows: ScratchOutletRowPage;
  updateRows: ScratchOutletRowPage;
  unchangedRows: ScratchOutletRowPage;
  /** Every outlet whose list mobile changes (owner 2026-12-07). Older API builds don't send it. */
  mobileChanges?: ScratchOutletMobileChange[];
  /** true when the client's "Outlet beats + ISR mapping" switch is on (absent when off). */
  mappingEnabled?: boolean;
}

/** A list-mobile change: the OTP for the outlet's next redemption goes to `to`. Mobiles in full (staff). */
export interface ScratchOutletMobileChange {
  rowNumber: number;
  outletCode: string;
  name: string | null;
  from: string | null;
  to: string;
}

export interface ScratchOutletConfirmResult {
  repeat: boolean;
  uploadId: string;
  created: number;
  updated: number;
  unchanged: number | null;
  notApplied: number;
  rejected: Array<{ rowNumber: number; outletCode: string; reasons: string[] }>;
  conflicts: Array<{ rowNumber: number; outletCode: string; reasons: string[] }>;
  warnings: ScratchOutletPreviewRow[];
  mobileChanges?: ScratchOutletMobileChange[];
  /** Mapping switch: 194R register rows moved with each no-ID outlet given its ID (owner 2026-12-08). */
  tdsCarriedOver?: ScratchTdsCarriedOver[];
}

export interface ScratchTdsCarriedOver {
  outletCode: string;
  registerRows: number;
  movedAmountPaise: string;
  payee: 'MOVED' | 'KEPT_EXISTING' | 'DROPPED_ON_PORTAL' | 'DROPPED_AMBIGUOUS' | 'NONE';
  /** KEPT_EXISTING: the real ID's payee fields that differ from the new outlet's (the real ID's kept) — check them. */
  payeeDiffers?: string[];
  pan: 'PORTAL_PAN' | 'NO_PAN' | 'AMBIGUOUS';
  onPortal: boolean;
  fys: Array<{ fy: string; quarters: string[]; rows: number; amountPaise: string; panReChecked: boolean }>;
  ambiguous?: string;
  portalOutletCode?: string | null;
  portalPan?: string | null;
  /** Rows whose TDS was already worked out (method set) — their past TDS is not redone (loud). */
  alreadyWorkedOut?: { rows: number; amountPaise: string };
}

export interface ScratchOutletDuplicatePair {
  beat: string;
  why: 'SAME_NAME' | 'SIMILAR_NAME' | 'NAME_INSIDE_OTHER' | 'SAME_NAME_OTHER_BEAT';
  a: { id: string; outletCode: string | null; noIdYet: boolean; newOutletRef: string | null; name: string | null };
  b: { id: string; outletCode: string | null; noIdYet: boolean; newOutletRef: string | null; name: string | null };
}
export interface ScratchOutletDuplicates {
  checkedOutlets: number;
  truncated: boolean;
  beatsNotChecked: Array<{ beat: string; outlets: number }>;
  /** Outlets with a name but no beat — compared by name across beats, counted (never skipped). */
  outletsWithoutBeat?: number;
  /** The per-beat pairwise limit (a bigger beat is listed in beatsNotChecked). */
  beatMax?: number;
  pairs: ScratchOutletDuplicatePair[];
}

export interface ScratchOutletListRow {
  id: string;
  outletCode: string;
  name: string | null;
  nameLocked: boolean;
  inList: boolean;
  listMobile: string | null;
  boundMobileMasked: string | null;
  zone: string | null;
  kycLinked: boolean;
  hasUpi: boolean;
  redeemed: boolean;
  cardsIssued: number;
  cumulativeCases: string;
  updatedAt: string;
  /** Mapping switch ON only. A rep-added outlet with no ID yet: outletCode '' + noIdYet + the ref head office uses to give it its ID. */
  noIdYet?: boolean;
  newOutletRef?: string | null;
  beatId?: string | null;
  beatName?: string | null;
  isr?: string | null;
  /** Gifsy viewers only (mapping switch): "same shop as" target, and the latest undoable ID / same-shop move. */
  sameShopAs?: { outletCode: string | null; name: string | null } | null;
  undo?: { id: string; kind: 'ID_GIVEN' | 'SAME_SHOP' | string } | null;
}

export interface ScratchOutletList {
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  total: number;
  page: number;
  pageSize: number;
  rows: ScratchOutletListRow[];
  /** true when the client's "Outlet beats + ISR mapping" switch is on (absent when off). */
  mappingEnabled?: boolean;
}

/** Where an outlet with no ID yet shows its ID (lists, reports, Excel). */
export { NEW_OUTLET_ID_PENDING, NO_OUTLET_ID_LABEL, outletIdLabel, outletIdLine, outletListLabel } from './outlet-id';

export interface ScratchOutletUploadSummary {
  id: string;
  fileName: string;
  rowsInFile: number;
  createdCount: number;
  updatedCount: number;
  rejectedCount: number;
  rejectedRows: Array<{ rowNumber: number; outletCode: string; kind: 'REJECTED' | 'CONFLICT'; reasons: string[] }>;
  confirmedAt: string | null;
  /** Who uploaded: name + "Head office" / "Gifsy" (owner 2026-12-07). null = the user no longer exists. */
  uploadedBy?: { name: string; role: string; label: string } | null;
}

/** The lookup when the rep may NOT give the outlet cards (mapping switch, audit 2026-12-08): ONLY the refusal. */
export interface ScratchOutletLookupRefused {
  mapping: { allowed: false; refusal: string | null; mappedToYou: boolean; mapped: boolean };
}

/** Lookup answer: the outlet, or (mapping switch) only a refusal. Narrow with `isLookupRefused` before using fields. */
export type ScratchOutletLookupResult = ScratchOutletLookup | ScratchOutletLookupRefused;

export const isLookupRefused = (l: ScratchOutletLookupResult): l is ScratchOutletLookupRefused => !('exists' in l);

export interface ScratchOutletLookup {
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  outletCode: string;
  exists: boolean;
  inList: boolean;
  name: string | null;
  nameLocked: boolean;
  hasListMobile: boolean;
  /** In FULL — owner decision 2026-11-30 (walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  listMobile: string | null;
  boundMobile: string | null;
  club: { id: string; name: string } | null;
  capPerOutlet: number | null;
  cumulativeCases: string;
  cardsIssued: number;
  format: { ok: boolean; reason: string | null; hint: string | null };
  /** Mapping switch ON only. `mapping.allowed === false` ⇒ refused (no mobile / club / progress sent). */
  id?: string | null;
  noIdYet?: boolean;
  beatId?: string | null;
  beatName?: string | null;
  mapping?: { allowed: boolean; refusal: string | null; mappedToYou: boolean; mapped: boolean };
}

/**
 * One match of the redeem outlet search (one-screen Redeem, owner 2026-12-09: BOTH switch modes). Mapping ON: only
 * outlets the rep may redeem; OFF: any outlet of the campaign's list. `id` is the internal row id (the server may send
 * it as `id` or `outletId` — `scratchOutletsApi.search` normalises to `id`).
 */
export interface ScratchOutletSearchRow {
  id: string;
  /** null = a rep-added outlet with no ID yet (find it by name). */
  outletCode: string | null;
  noIdYet?: boolean;
  name: string | null;
  beatId: string | null;
  beatName: string | null;
  inList?: boolean;
  /** Mapped to the caller (YOU), to someone in their team (TEAM), or to nobody (UNMAPPED); null/absent when the switch is off. */
  mapped?: 'YOU' | 'TEAM' | 'UNMAPPED' | null;
  /** Same as `mapped` in the one-screen contract's words (MINE / TEAM / OPEN); null when the switch is off. */
  tag?: 'MINE' | 'TEAM' | 'OPEN' | null;
  /** The outlet's registered mobile as the server chooses to show it (may be masked), or null. */
  mobileHint?: string | null;
  /** The outlet's canonical name equals the typed text exactly — the UI lists it first. */
  exactNameMatch?: boolean;
  cumulativeCases?: string;
  cardsIssued?: number;
}

/** Row id under either name (`id` today, `outletId` in the one-screen contract). */
function normaliseSearchRow(r: ScratchOutletSearchRow & { outletId?: string }): ScratchOutletSearchRow {
  return { ...r, id: r.id ?? r.outletId ?? '' };
}

export interface ScratchOutletSearchResult {
  q: string;
  rows: ScratchOutletSearchRow[];
  hasMore: boolean;
}

export interface ScratchCampaignOption {
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  id: string;
  code: string;
  name: string;
}

export type ScratchOutletListFilter = 'ALL' | 'IN_LIST' | 'NOT_IN_LIST';

const enc = encodeURIComponent;
const setupBase = (campaignId: string) => `/api/scratch/setup/campaigns/${enc(campaignId)}/outlets`;

/** The campaign list owned by setup (WP-W1). Tolerates `[…]` or `{ campaigns: […] }`. */
function campaignsOf(data: unknown): ScratchCampaignOption[] {
  const arr = Array.isArray(data) ? data : (data as { campaigns?: unknown } | null)?.campaigns;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((c): c is ScratchCampaignOption => !!c && typeof (c as ScratchCampaignOption).id === 'string')
    .map((c) => ({ id: c.id, code: String(c.code ?? ''), name: String(c.name ?? c.code ?? c.id) }));
}

export const scratchOutletsApi = {
  templateUrl: (campaignId: string) => `${setupBase(campaignId)}/template`,

  campaigns: async (): Promise<FundResult<ScratchCampaignOption[]>> => {
    const r = await call<unknown>('/api/scratch/setup/campaigns');
    return r.ok ? { ok: true, data: campaignsOf(r.data) } : r;
  },

  preview: (campaignId: string, file: File): Promise<FundResult<ScratchOutletPreview>> => {
    const form = new FormData();
    form.append('file', file);
    return call<ScratchOutletPreview>(`${setupBase(campaignId)}/upload`, { method: 'POST', body: form });
  },

  confirm: (campaignId: string, previewId: string, file: File): Promise<FundResult<ScratchOutletConfirmResult>> => {
    const form = new FormData();
    form.append('file', file);
    return call<ScratchOutletConfirmResult>(`${setupBase(campaignId)}/upload/${enc(previewId)}/confirm`, { method: 'POST', body: form });
  },

  list: (campaignId: string, f: { q?: string; list?: ScratchOutletListFilter; page?: number; pageSize?: number }): Promise<FundResult<ScratchOutletList>> => {
    const p = new URLSearchParams();
    if (f.q?.trim()) p.set('q', f.q.trim());
    if (f.list && f.list !== 'ALL') p.set('list', f.list);
    if (f.page) p.set('page', String(f.page));
    if (f.pageSize) p.set('pageSize', String(f.pageSize));
    const s = p.toString();
    return call<ScratchOutletList>(`${setupBase(campaignId)}${s ? `?${s}` : ''}`);
  },

  /** Possible duplicate outlets (mapping switch; non-blocking list). */
  duplicates: (campaignId: string): Promise<FundResult<ScratchOutletDuplicates>> => call<ScratchOutletDuplicates>(`${setupBase(campaignId)}/duplicates`),

  /** Gifsy only: "This new outlet is the same shop as X". */
  sameShop: (campaignId: string, outletId: string, body: { outletCode: string; reason: string }) =>
    call<{ outletId: string; sameShopAs: { outletCode: string; name: string | null }; tds: ScratchTdsCarriedOver }>(`${setupBase(campaignId)}/${enc(outletId)}/same-shop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  /** Gifsy only: "Undo wrong ID" / undo "same shop". */
  undoId: (campaignId: string, outletId: string, body: { reason: string }) =>
    call<{ outletId: string; kind: string; removedOutletId: string | null; tds: { restoredRows: number; notRestored: string[]; laterRows: number; payee: string; rowsLeftUnderId?: number; notes?: string[]; closedYearRowsKeptPan?: string[] } }>(
      `${setupBase(campaignId)}/${enc(outletId)}/undo-id`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    ),

  uploads: (campaignId: string): Promise<FundResult<ScratchOutletUploadSummary[]>> =>
    call<ScratchOutletUploadSummary[]>(`${setupBase(campaignId)}/uploads`),

  lookup: (campaignId: string, code: string): Promise<FundResult<ScratchOutletLookupResult>> =>
    call<ScratchOutletLookupResult>(`/api/scratch/campaigns/${enc(campaignId)}/outlets/lookup?code=${enc(code.trim())}`),

  /** Lookup of an outlet picked in the search dropdown (mapping switch on) — the only way to reach a no-ID outlet. */
  lookupById: (campaignId: string, outletId: string): Promise<FundResult<ScratchOutletLookupResult>> =>
    call<ScratchOutletLookupResult>(`/api/scratch/campaigns/${enc(campaignId)}/outlets/lookup?outletId=${enc(outletId)}`),

  /** Redeem outlet search (both switch modes — one-screen Redeem). `signal` lets the caller abort a superseded request. */
  search: async (campaignId: string, q: string, opts: { limit?: number; signal?: AbortSignal } = {}): Promise<FundResult<ScratchOutletSearchResult>> => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (opts.limit) p.set('limit', String(opts.limit));
    const s = p.toString();
    const r = await call<ScratchOutletSearchResult>(`/api/scratch/campaigns/${enc(campaignId)}/outlets/search${s ? `?${s}` : ''}`, opts.signal ? { signal: opts.signal } : undefined);
    if (!r.ok) return r;
    const rows = Array.isArray(r.data?.rows) ? r.data.rows.map(normaliseSearchRow) : [];
    return { ok: true, data: { q: r.data?.q ?? q.trim(), rows, hasMore: !!r.data?.hasMore } };
  },
};

/**
 * The "not applied" rows (rejected + conflicts) as an .xlsx — formula-injection safe (xlsx-safe), so an outlet ID like
 * `=HYPERLINK(…)` from the uploaded file can't become a live formula in the download.
 */
export function buildNotAppliedWorkbook(rows: Array<{ rowNumber: number; outletCode: string; kind?: string; reasons: string[] }>): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = aoaToSheetSafe([
    ['Row in file', 'Outlet ID', 'Type', 'Reason'],
    ...rows.map((r) => [r.rowNumber, r.outletCode, r.kind === 'CONFLICT' ? 'Conflict' : 'Rejected', r.reasons.join(' · ')]),
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Not applied');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}
