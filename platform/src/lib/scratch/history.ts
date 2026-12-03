/**
 * Scratch cards — Phase 1b B3 (redemption history Excel) + B4 (unclaimed links): client types, fetch helpers and
 * pure view helpers for
 *   GET  /api/scratch/campaigns/:id/reports/redemption-history.xlsx  (HO / Gifsy / MIS; SALES only at ZNM / NSM — OQ-19)
 *   GET  /api/scratch/campaigns/:id/unclaimed?scope=&progress=&clubId=&from=&to=&q=&inList=&delivery=&cursor=&limit=
 *   GET  /api/scratch/campaigns/:id/unclaimed.xlsx                     (same filters; ZNM / NSM, HO, Gifsy, MIS)
 *   POST /api/scratch/redemptions/:rid/resend                          (lib/scratch/reports — the old link stops)
 * proxied to backend /v1/… (api/src/scratch/reports/scratch-history.service.ts).
 *
 * The Excel files are BUILT ON THE SERVER (formula-injection safe; SALES amounts masked server-side — "Hidden until
 * scratched"). This file only fetches the bytes and saves them; an error reply (403 / 422 / 404) is turned into the
 * server's plain message and shown loudly — never a silent empty download.
 */
import { call, type FundResult } from '@/lib/fund';
import { downloadBlob } from '@/lib/download';
import { txQuery, type ScratchCampaignRef, type ScratchProgress, type ScratchTxFilters, type ScratchTxRow } from '@/lib/scratch/reports';

export type UnclaimedProgress = Extract<ScratchProgress, 'LINK_SENT' | 'OPENED' | 'UPI_CAPTURED'>;
/** The outlet has not scratched yet (design §5.2 B4). A partly scratched redemption is NOT unclaimed. */
export const UNCLAIMED_PROGRESS: UnclaimedProgress[] = ['LINK_SENT', 'OPENED', 'UPI_CAPTURED'];

export interface ScratchUnclaimedRow extends ScratchTxRow {
  /** "SO: Name (CODE) › ASM: …" — the managers above the rep, nearest first (removed ones marked). */
  managers: string;
  /** Whole days since the REDEMPTION (a resend does not reset it — `linkIssuedAt` is the last-sent date). */
  daysWaiting: number | '';
}

export interface ScratchUnclaimedPage {
  campaign: ScratchCampaignRef;
  scope: 'mine' | 'team' | 'all';
  seesAmounts: boolean;
  canExport: boolean;
  readOnly: boolean;
  total: number;
  items: ScratchUnclaimedRow[];
  nextCursor: string | null;
}

/** Filters for the history download (the shared transactions filters minus the self-dealing flag). */
export type ScratchHistoryFilters = Pick<ScratchTxFilters, 'scope' | 'clubId' | 'from' | 'to' | 'q' | 'inList' | 'progress'>;

const enc = encodeURIComponent;
const C = (campaignId: string) => `/api/scratch/campaigns/${enc(campaignId)}`;

export const historyXlsxUrl = (campaignId: string, f: ScratchHistoryFilters): string => `${C(campaignId)}/reports/redemption-history.xlsx${txQuery(f)}`;
export const unclaimedXlsxUrl = (campaignId: string, f: ScratchTxFilters): string => `${C(campaignId)}/unclaimed.xlsx${txQuery(f)}`;

export const scratchHistoryApi = {
  unclaimed: (campaignId: string, f: ScratchTxFilters, cursor?: string | null, signal?: AbortSignal): Promise<FundResult<ScratchUnclaimedPage>> => {
    const url = `${C(campaignId)}/unclaimed${txQuery(f, { cursor, limit: 25 })}`;
    return signal ? call(url, { signal }) : call(url);
  },
};

export type DownloadResult = { ok: true; filename: string; bytes: number } | { ok: false; message: string };

/** `attachment; filename="x.xlsx"` → x.xlsx (fallback when absent). Pure. */
export function filenameFrom(disposition: string | null | undefined, fallback: string): string {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '');
  return m ? decodeURIComponent(m[1].trim()) : fallback;
}

/** The server's plain error message from a JSON error body (Nest / the proxy), else a status line. Pure. */
export function errorMessageOf(body: unknown, status: number): string {
  const b = body as { error?: unknown; message?: unknown } | null;
  const pick = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : Array.isArray(v) && v.length ? v.map(String).join(' ') : null);
  const msg = pick(b?.message) ?? pick(b?.error);
  if (msg) return msg;
  if (status === 403) return "You don't have access to this download.";
  if (status === 404) return 'This campaign was not found.';
  return `The download failed (error ${status}). Please try again.`;
}

/** Fetch a server-built .xlsx and save it. Never saves an error page as a file. */
export async function downloadServerXlsx(url: string, fallbackName: string): Promise<DownloadResult> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
  }
  const type = res.headers?.get?.('content-type') ?? '';
  if (!res.ok || type.includes('application/json')) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: false, message: errorMessageOf(body, res.ok ? 500 : res.status) };
  }
  const blob = await res.blob();
  const filename = filenameFrom(res.headers?.get?.('content-disposition'), fallbackName);
  downloadBlob(blob, filename);
  return { ok: true, filename, bytes: blob.size };
}

/** The manager chain in a short line for a phone ("—" when nobody is above). Pure. */
export const managersLabel = (m: string | null | undefined): string => (m && m.trim() ? m : '—');

/** How long the outlet has been waiting since the redemption (a resend does not reset it). Pure. */
export function waitingLabel(days: number | '' | null | undefined): string {
  if (days === '' || days == null) return '';
  if (days === 0) return 'Redeemed today';
  return `Waiting ${days} day${days === 1 ? '' : 's'} since redeemed`;
}
