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
  counts: { new: number; update: number; unchanged: number; rejected: number; conflict: number; warnings: number; kept: number; kycLinked: number };
  rejected: ScratchOutletRejectedRow[];
  conflicts: ScratchOutletPreviewRow[];
  warnings: ScratchOutletPreviewRow[];
  newRows: ScratchOutletRowPage;
  updateRows: ScratchOutletRowPage;
  unchangedRows: ScratchOutletRowPage;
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
}

export interface ScratchOutletList {
  total: number;
  page: number;
  pageSize: number;
  rows: ScratchOutletListRow[];
}

export interface ScratchOutletUploadSummary {
  id: string;
  fileName: string;
  rowsInFile: number;
  createdCount: number;
  updatedCount: number;
  rejectedCount: number;
  rejectedRows: Array<{ rowNumber: number; outletCode: string; kind: 'REJECTED' | 'CONFLICT'; reasons: string[] }>;
  confirmedAt: string | null;
}

export interface ScratchOutletLookup {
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
}

export interface ScratchCampaignOption {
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

  uploads: (campaignId: string): Promise<FundResult<ScratchOutletUploadSummary[]>> =>
    call<ScratchOutletUploadSummary[]>(`${setupBase(campaignId)}/uploads`),

  lookup: (campaignId: string, code: string): Promise<FundResult<ScratchOutletLookup>> =>
    call<ScratchOutletLookup>(`/api/scratch/campaigns/${enc(campaignId)}/outlets/lookup?code=${enc(code.trim())}`),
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
