/**
 * Off-portal payments register — client types + fetch helpers for /api/admin/off-portal-payments/* (proxied to
 * backend /v1/admin/off-portal-payments/*; api/src/off-portal-payments).
 *
 * Payments ALREADY MADE outside the portal (bank / UPI / gift) are recorded here so TDS, Fund Reconciliation, the
 * outlet's payout history and the Payments Report count them. Uploads + voids: an assumed GIFSY_ADMIN only (the API
 * says so with `canWrite`). The register (list / export / uploads): that admin or the client's CLIENT_ADMIN (PII
 * masked for anyone but a Gifsy admin — `piiMasked`).
 *
 * Money from this API is integer PAISE as a STRING (bigint) — format with formatPaiseString, never Number-multiply.
 */
import { useEffect, useState } from 'react';
import { call, type FundResult } from '@/lib/fund';
import { formatInrPaise } from '@/lib/money-format';

export type OffPortalStream = 'INCENTIVE' | 'VISIBILITY';
export type OffPortalMode = 'CASH' | 'GIFT';
export type OffPortalStatusFilter = 'ACTIVE' | 'VOIDED' | 'ALL';

export interface OffPortalPreviewRow {
  rowNumber: number;
  outletCode: string;
  outletName: string;
  onPortal: boolean;
  portalOutletName: string | null;
  amountPaise: string;
  paymentDate: string;
  period: string;
  payoutStream: OffPortalStream;
  paymentMode: OffPortalMode;
  utr: string | null;
  panNumber: string | null;
  panSource: 'FILE' | 'PORTAL' | 'NONE';
  tdsSection: '194R' | '194C';
  /** The method THIS row follows (194R incentive / gift is always client-borne gross-up). */
  tdsMethodology?: 'DEDUCT' | 'GROSS_UP' | string;
  /** The TDS key the payment counts under (a PAN, or a no-PAN owner / outlet key). */
  tdsKey?: string;
  /** Plain words: how its TDS is treated. */
  tdsTreatment?: string;
  flags: string[];
  notes: string[];
}

export interface OffPortalPreview {
  fileSha256: string;
  rowsInFile: number;
  blankRows: number;
  recordableCount: number;
  recordableTotalPaise: string;
  invalidCount: number;
  tdsPolicy: { visibilitySection: '194R' | '194C'; methodology: 'DEDUCT' | 'GROSS_UP' | string };
  categories: Array<{ category: string; label: string; count: number }>;
  requiredAcknowledgements: string[];
  invalid: Array<{ rowNumber: number; outletCode: string; outletName: string; errors: string[] }>;
  invalidTruncated: boolean;
  rows: OffPortalPreviewRow[];
  rowsTruncated: boolean;
}

/** One line of the preview's "TDS for this file" tile: the recordable rows that share a payment type + TDS treatment. */
export interface FileTdsLine {
  stream: OffPortalStream;
  section: '194R' | '194C';
  methodology: string | null;
  /** 194C only: the rows have no PAN — never withheld, recovered from the client (not a shortfall). */
  noPan194C: boolean;
  rows: number;
  totalPaise: string;
}

/**
 * Summarise the TDS treatment of THIS file's recordable rows (owner 2026-12-03: the tile must describe the uploaded
 * file, not the client's fixed visibility setting). Built from each row's own server-resolved section + method, so it
 * can never disagree with the row table. Incentive lines first, then visibility; empty when nothing is recordable.
 */
export function fileTdsSummary(rows: OffPortalPreviewRow[]): FileTdsLine[] {
  const byKey = new Map<string, FileTdsLine & { total: bigint }>();
  for (const r of rows) {
    const methodology = r.tdsMethodology ?? null;
    // Mirrors the server's per-row wording: a 194C row without a PAN is treated differently (not a shortfall).
    const noPan194C = r.tdsSection === '194C' && !r.panNumber;
    const key = `${r.payoutStream}|${r.tdsSection}|${methodology ?? ''}|${noPan194C ? 'nopan' : ''}`;
    const line = byKey.get(key) ?? { stream: r.payoutStream, section: r.tdsSection, methodology, noPan194C, rows: 0, totalPaise: '0', total: BigInt(0) };
    line.rows += 1;
    // The server always sends a whole-paise integer string; a bad one throws (loudly) rather than skewing the total.
    line.total += BigInt(r.amountPaise);
    byKey.set(key, line);
  }
  const order = (s: OffPortalStream) => (s === 'INCENTIVE' ? 0 : 1);
  return [...byKey.values()]
    .sort(
      (a, b) =>
        order(a.stream) - order(b.stream) ||
        a.section.localeCompare(b.section) ||
        (a.methodology ?? '').localeCompare(b.methodology ?? '') ||
        Number(a.noPan194C) - Number(b.noPan194C),
    )
    .map(({ total, ...l }) => ({ ...l, totalPaise: total.toString() }));
}

/** Plain words for a line's TDS treatment (off-portal rows are already paid — nothing is ever withheld from them). */
export function fileTdsTreatmentWords(l: Pick<FileTdsLine, 'section' | 'methodology' | 'noPan194C'>): string {
  if (l.noPan194C) return '194C · no PAN: not withheld; recovered from the client with the outlet\'s next portal payment (not a shortfall)';
  if (l.methodology === 'DEDUCT') return `${l.section} · Deduct (not withheld; shown as a shortfall on the TDS report)`;
  if (l.methodology === 'GROSS_UP') return `${l.section} · client bears the TDS (gross-up)`;
  return `${l.section} · TDS method not yet recorded`;
}

export interface OffPortalConfirmResult {
  uploadId: string;
  recorded: number;
  recordedTotalPaise: string;
  skippedInvalid: number;
  acknowledged: Record<string, number>;
  message: string;
}

export interface OffPortalPayment {
  id: string;
  uploadId: string;
  rowNumber: number;
  outletCode: string;
  outletName: string;
  onPortalAtUpload: boolean;
  onPortalNow: boolean;
  phone: string | null;
  panNumber: string | null;
  panSource: 'FILE' | 'PORTAL' | 'NONE';
  bankAccountNumber: string | null;
  ifsc: string | null;
  upiId: string | null;
  amountPaise: string;
  paymentDate: string;
  utr: string | null;
  payoutStream: OffPortalStream;
  paymentMode: OffPortalMode;
  period: string;
  narration: string | null;
  tdsSection: '194R' | '194C';
  /**
   * B5a (owner-approved 2026-11-30): null = "TDS method not yet recorded" — scratch-card prizes recorded by the scratch
   * payout import; counted in the 194R base + threshold like incentive cash, whose 194R figure is the client-borne
   * (gross-up) amount under the current formula.
   */
  tdsMethodology: 'DEDUCT' | 'GROSS_UP' | string | null;
  /** Present (true) only on a method-pending row. */
  tdsMethodPending?: true;
  /** The API's plain words for a method-pending row. */
  tdsMethodLabel?: string;
  flags: string[];
  replacesTdsEntry: boolean;
  voidedAt: string | null;
  voidReason: string | null;
  createdAt: string;
}

export interface OffPortalList {
  page: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
  totals: { count: number; amountPaise: string; liveCount: number; liveAmountPaise: string };
  piiMasked: boolean;
  canWrite: boolean;
  rows: OffPortalPayment[];
}

export interface OffPortalUpload {
  id: string;
  fileName: string;
  rowsInFile: number;
  recordedCount: number;
  skippedCount: number;
  totalPaise: string;
  /** Rows of this upload voided since (absent on an older API). */
  voidedCount?: number;
  voidedPaise?: string;
  /** recorded − voided: what still counts. */
  countingCount?: number;
  countingPaise?: string;
  acknowledged: Record<string, number> | null;
  uploadedBy: string | null;
  createdAt: string;
}

export interface OffPortalFilters {
  from?: string;
  to?: string;
  q?: string;
  stream?: OffPortalStream | '';
  mode?: OffPortalMode | '';
  status?: OffPortalStatusFilter;
  uploadId?: string;
}

/** Plain words for the warning categories (the API also sends its own label — that one is shown when present). */
export const CATEGORY_SHORT: Record<string, string> = {
  INVALID: 'Has errors',
  NEW_PAYEE: 'Not on portal',
  NAME_DIFFERS: 'Name differs',
  PAN_MISMATCH: 'PAN differs',
  NO_PAN: 'No PAN',
  FILE_PAN_ONLY: 'File PAN only',
  PORTAL_PAN_USED: 'Portal PAN used',
  DUPLICATE: 'Repeat',
  POSSIBLE_DUPLICATE: 'Possible repeat',
  PAID_ON_PORTAL: 'Paid on portal',
  PORTAL_UNPAID: 'Portal payout still unpaid',
  REPLACES_TDS_ENTRY: 'Replaces TDS entry',
  TDS_ENTRY_OTHER_PAYEE: 'TDS entry, other payee',
  NO_FUND_OPENING: 'No fund opening',
  BEFORE_FUND_OPENING: 'Before fund opening',
  GIFT_NO_AGENCY_FEE: 'No agency fee — gift',
  TDS_NOT_WITHHELD: 'TDS not withheld',
  // B5a: flags written only by the scratch-card payout import (never upload warnings).
  SCRATCH_PRIZE: 'Scratch prize',
  TDS_METHOD_PENDING: 'TDS method not yet recorded',
};

export const categoryShort = (c: string): string => CATEGORY_SHORT[c] ?? c;

/**
 * Register "TDS" cell wording. B5a: null = "TDS method not yet recorded" (scratch prizes) → never shown as gross-up; every row
 * with a method keeps its exact wording ('Deduct' / 'Gross-up').
 */
export const tdsMethodShort = (m: string | null | undefined): string =>
  m == null ? 'Method not yet recorded' : m === 'DEDUCT' ? 'Deduct' : 'Gross-up';

export const STREAM_LABEL: Record<OffPortalStream, string> = { INCENTIVE: 'Incentive', VISIBILITY: 'Visibility' };
export const MODE_LABEL: Record<OffPortalMode, string> = { CASH: 'Cash', GIFT: 'Gift' };

/** Void reason bounds (api: at least 5 characters after trimming, at most 500). */
export const VOID_REASON_MIN = 5;
export const VOID_REASON_MAX = 500;

/** "123450" (paise, bigint string) → "₹1,234.50" (en-IN; formatInrPaise is exact on bigint strings). */
export function formatPaiseString(v: string | number | null | undefined): string {
  return formatInrPaise(v ?? 0);
}

const BASE = '/api/admin/off-portal-payments';

/** Query string for the list / export (drops empty values). */
export function offPortalQuery(f: OffPortalFilters, paging?: { page?: number; pageSize?: number }): string {
  const params = new URLSearchParams();
  const put = (k: string, v: string | number | undefined | null) => {
    if (v === undefined || v === null || v === '') return;
    params.set(k, String(v));
  };
  put('from', f.from);
  put('to', f.to);
  put('q', f.q?.trim());
  put('stream', f.stream);
  put('mode', f.mode);
  put('status', f.status);
  put('uploadId', f.uploadId);
  if (paging) {
    put('page', paging.page);
    put('pageSize', paging.pageSize);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export const offPortalApi = {
  templateUrl: `${BASE}/template`,
  exportUrl: (f: OffPortalFilters) => `${BASE}/export${offPortalQuery(f)}`,
  list: (f: OffPortalFilters, paging: { page: number; pageSize: number }): Promise<FundResult<OffPortalList>> =>
    call<OffPortalList>(`${BASE}${offPortalQuery(f, paging)}`),
  uploads: (): Promise<FundResult<OffPortalUpload[]>> => call<OffPortalUpload[]>(`${BASE}/uploads`),
  presence: (): Promise<FundResult<{ hasEntries: boolean; canWrite: boolean }>> =>
    call<{ hasEntries: boolean; canWrite: boolean }>(`${BASE}/presence`),
  preview: (file: File): Promise<FundResult<OffPortalPreview>> => {
    const form = new FormData();
    form.append('file', file);
    // No Content-Type — the browser sets the multipart boundary.
    return call<OffPortalPreview>(`${BASE}/preview`, { method: 'POST', body: form });
  },
  confirm: (file: File, fileSha256: string, acknowledged: string[]): Promise<FundResult<OffPortalConfirmResult>> => {
    const form = new FormData();
    form.append('file', file);
    form.append('fileSha256', fileSha256);
    form.append('acknowledged', acknowledged.join(','));
    return call<OffPortalConfirmResult>(`${BASE}/confirm`, { method: 'POST', body: form });
  },
  void: (id: string, reason: string): Promise<FundResult<{ id: string; voidedAt: string; message: string }>> =>
    call(`${BASE}/${encodeURIComponent(id)}/void`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    }),
};

/** The refused confirm's missing ticks: `details.missingAcknowledgements` (empty when absent). */
export function missingAcknowledgementsOf(r: { ok: false; details?: Record<string, unknown> }): string[] {
  const m = r.details?.missingAcknowledgements;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * B7 nav gate: should the "Off-portal Payments" item show? GIFSY_ADMIN → always (no request). CLIENT_ADMIN → only
 * when the client has entries; FAIL-OPEN: shown while loading and when the presence read fails (never hidden on an
 * error). Any other role → false (the API refuses them).
 */
export function useOffPortalNavVisible(role: string | null | undefined): boolean {
  const [hasEntries, setHasEntries] = useState<boolean | null>(null);
  const isClient = role === 'CLIENT_ADMIN';
  useEffect(() => {
    if (!isClient) return;
    let cancelled = false;
    void offPortalApi
      .presence()
      .then((r) => {
        if (cancelled) return;
        // Only a successful, explicit `hasEntries: false` hides the item.
        setHasEntries(r.ok && r.data && typeof r.data.hasEntries === 'boolean' ? r.data.hasEntries : null);
      })
      .catch(() => { if (!cancelled) setHasEntries(null); });
    return () => { cancelled = true; };
  }, [isClient]);
  if (role === 'GIFSY_ADMIN') return true;
  if (!isClient) return false;
  return hasEntries !== false;
}
