/**
 * Scratch cards — card creation (WP-W3, design §5.1 / M7): client types + fetch helpers for
 *   /api/scratch/setup/campaigns/:campaignId/cards/*   (GIFSY_ADMIN assumed into the brand only)
 * proxied to backend /v1/… (api/src/scratch/draw). Never throws — every call returns a FundResult.
 *
 * Cards are created as club + denomination (whole ₹) + count, by form or Excel. The created cards ARE the prize
 * pool; values are drawn only when a rep shares the outlet link (D1′). Excel flow: preview(file) → previewId →
 * confirm(previewId, SAME file) — refused if anything changed in between (stale tab) or the file was applied before.
 * Money arrives as paise STRINGS (BigInt on the server) — format with `formatPaise`, never parse to float for maths.
 * Form create carries a REQUEST KEY (2026-12-04): one per confirmed batch, re-sent on a retry — the server answers a
 * repeat with the batch that key created (`alreadyCreated: true`), so a lost reply never makes a duplicate batch.
 */
import * as XLSX from 'xlsx';
import { call, type FundResult } from '@/lib/fund';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';

export const MAX_CARDS_PER_LINE = 50_000;
export const MAX_DENOMINATION_RUPEES = 100_000;
export const CANCEL_REASON_MIN = 5;

export interface ScratchPoolDenomination {
  amountPaise: string;
  totalCount: number;
  drawnCount: number;
  remaining: number;
  sharePct: number;
}

export interface ScratchPoolClub {
  id: string;
  name: string;
  hasCards: boolean;
  cardCount: number;
  drawnCount: number;
  totalValuePaise: string;
  denominations: ScratchPoolDenomination[];
}

export interface ScratchBatchLine {
  clubId: string;
  clubName: string;
  amountPaise: string;
  count: number;
}

export interface ScratchBatch {
  id: string;
  source: 'FORM' | 'EXCEL';
  fileName: string | null;
  cardCount: number;
  totalPaise: string;
  lines: ScratchBatchLine[];
  createdAt: string;
  createdByName: string | null;
  cancelledAt: string | null;
  cancelledByName: string | null;
  cancelReason: string | null;
  cardsInPool: number;
  cardsHeld: number;
  cardsIssued: number;
  /** False once the campaign has ever been switched on (owner rule), or while any card is out of the pool. */
  cancellable: boolean;
  /** Server-written reasons; after the first switch-on this is exactly the "gone live — add cards instead" message. */
  cancelBlockers: string[];
}

export interface ScratchCardsSummary {
  campaign: { id: string; code: string; name: string; cardPrefix: string };
  clubs: ScratchPoolClub[];
  batches: ScratchBatch[];
}

export interface ScratchBatchCreated {
  batchId: string;
  source: 'FORM' | 'EXCEL';
  cardCount: number;
  totalPaise: string;
  lines: ScratchBatchLine[];
  clubsLocked: string[];
  /** True when this answer is a repeat of the same request key — the batch was created by the earlier try. */
  alreadyCreated?: boolean;
}

export interface ScratchBatchCancelled {
  batchId: string;
  cardsDeleted: number;
  totalPaise: string;
  clubsWithoutCards: string[];
  cancelledAt: string;
  reason: string;
}

export interface ScratchCardsRejectedRow {
  rowNumber: number;
  club: string;
  denomination: string;
  count: string;
  reasons: string[];
}

export interface ScratchCardsPreview {
  previewId: string;
  fileName: string;
  fileSha256: string;
  rowsInFile: number;
  blankRows: number;
  validRows: Array<{ rowNumber: number; clubId: string; clubName: string; amountPaise: string; count: number }>;
  rejectedCount: number;
  rejectedRows: ScratchCardsRejectedRow[];
  rejectedRowsTruncated: boolean;
  totals: { cards: number; valuePaise: string; perClub: Array<{ clubId: string; clubName: string; cards: number; valuePaise: string }> };
  canConfirm: boolean;
  blocking: string[];
}

export interface FormLineInput {
  clubId: string;
  amountRupees: string;
  count: string;
}

/** ₹ in Indian grouping from a paise string/number/bigint (exact — BigInt, never float). */
export function formatPaise(paise: string | number | bigint): string {
  let p: bigint;
  try {
    p = BigInt(paise);
  } catch {
    return '—';
  }
  const neg = p < BigInt(0);
  if (neg) p = -p;
  const r = (p / BigInt(100)).toString();
  const last3 = r.slice(-3);
  const rest = r.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  const ps = p % BigInt(100);
  return `${neg ? '-' : ''}₹${grouped}${ps ? `.${ps.toString().padStart(2, '0')}` : ''}`;
}

export const formatCount = (n: number): string => n.toLocaleString('en-IN');

/**
 * Client-side check of the form (the server re-checks everything). Returns EVERY problem; empty = OK.
 * Blank rows (no club, amount or count) are ignored.
 */
export function formLineProblems(lines: FormLineInput[], clubName: (id: string) => string | undefined): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number[]>();
  const filled = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.clubId || l.amountRupees.trim() || l.count.trim());
  if (!filled.length) return ['Add at least one line (club, denomination, number of cards).'];
  let total = 0;
  for (const { l, i } of filled) {
    const own: string[] = [];
    if (!l.clubId || !clubName(l.clubId)) own.push('choose a club');
    const a = l.amountRupees.replace(/[₹,\s]/g, '');
    const an = Number(a);
    if (a === '' || !/^\d+(\.\d+)?$/.test(a)) own.push('enter the denomination in rupees');
    else if (!Number.isInteger(an)) own.push('denomination must be whole rupees');
    else if (an <= 0) own.push('denomination must be more than ₹0');
    else if (an > MAX_DENOMINATION_RUPEES) own.push(`denomination can be at most ₹${MAX_DENOMINATION_RUPEES.toLocaleString('en-IN')}`);
    const c = l.count.replace(/[,\s]/g, '');
    const cn = Number(c);
    if (c === '' || !/^-?\d+(\.\d+)?$/.test(c)) own.push('enter the number of cards');
    else if (!Number.isInteger(cn) || cn < 1) own.push('number of cards must be a whole number, at least 1');
    else if (cn > MAX_CARDS_PER_LINE) own.push(`number of cards can be at most ${MAX_CARDS_PER_LINE.toLocaleString('en-IN')} per line`);
    else total += cn;
    if (own.length) problems.push(`Line ${i + 1}: ${own.join('; ')}.`);
    else {
      const k = `${l.clubId}|${an}`;
      seen.set(k, [...(seen.get(k) ?? []), i + 1]);
    }
  }
  for (const [k, rows] of seen) {
    if (rows.length > 1) {
      const [clubId, rupees] = k.split('|');
      problems.push(`Lines ${rows.join(', ')}: ${clubName(clubId)} ₹${Number(rupees).toLocaleString('en-IN')} appears more than once — use one line.`);
    }
  }
  if (total > 200_000) problems.push(`One batch can create at most 2,00,000 cards (this one: ${total.toLocaleString('en-IN')}). Split it.`);
  return problems;
}

/** A per-batch request key: the same key is re-sent on a retry of the SAME batch (server replays the first result). */
export function newRequestKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * A failed create whose outcome is UNKNOWN: no reply at all (connection / timeout), a server error (5xx) or an empty
 * reply — the server may have committed the batch before the answer was lost. Never call this "not created".
 * A 4xx is a definite refusal (nothing was created).
 */
export function createOutcomeUncertain(r: FundResult<unknown>): boolean {
  if (r.ok) return false;
  const status = r.status;
  // A 2xx that is not ok is either an explicit `success:false` (a definite refusal — audit 2026-12-04) or an empty /
  // unreadable reply (unknown). Only the latter is uncertain.
  if (status !== undefined && status >= 200 && status < 300) return /reply was empty/i.test(r.message);
  return status === undefined || status === 0 || status >= 500 || status === 408 || status === 499;
}

/** Shown when the create failed with an UNKNOWN outcome (no reply / server error) — never "not created". */
export const MAY_HAVE_BEEN_CREATED =
  'We could not confirm the result, so these cards MAY have been created. The batches list below is being reloaded — check it first. ' +
  'Pressing Create again with the same lines is safe: if the first try went through, it will not create them twice.';
export const MAY_HAVE_BEEN_APPLIED =
  'We could not confirm the result, so this file MAY have been applied. The batches list below is being reloaded — check it first. ' +
  'Confirming the same file again is safe: a file that was already applied is refused, never applied twice.';

/** Form lines → request body (only call after `formLineProblems` returned []). */
export function toCreateBody(lines: FormLineInput[], note: string, requestKey?: string) {
  return {
    ...(requestKey ? { requestKey } : {}),
    lines: lines
      .filter((l) => l.clubId || l.amountRupees.trim() || l.count.trim())
      .map((l) => ({ clubId: l.clubId, amountRupees: Number(l.amountRupees.replace(/[₹,\s]/g, '')), count: Number(l.count.replace(/[,\s]/g, '')) })),
    ...(note.trim() ? { note: note.trim() } : {}),
  };
}

/** Formula-injection-safe .xlsx of the rejected rows (a club name like `=HYPERLINK(…)` stays text). */
export function buildRejectedCardsWorkbook(rows: ScratchCardsRejectedRow[]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    aoaToSheetSafe([
      ['Row in file', 'Club', 'Denomination (₹)', 'Number of cards', 'Reason'],
      ...rows.map((r) => [r.rowNumber, r.club, r.denomination, r.count, r.reasons.join(' · ')]),
    ]),
    'Rejected rows',
  );
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

const enc = encodeURIComponent;
const base = (campaignId: string) => `/api/scratch/setup/campaigns/${enc(campaignId)}/cards`;
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const scratchCardsApi = {
  templateUrl: (campaignId: string) => `${base(campaignId)}/template`,
  summary: (campaignId: string): Promise<FundResult<ScratchCardsSummary>> => call<ScratchCardsSummary>(base(campaignId)),
  create: (campaignId: string, lines: FormLineInput[], note: string, requestKey?: string): Promise<FundResult<ScratchBatchCreated>> =>
    call<ScratchBatchCreated>(base(campaignId), json(toCreateBody(lines, note, requestKey))),
  preview: (campaignId: string, file: File): Promise<FundResult<ScratchCardsPreview>> => {
    const form = new FormData();
    form.append('file', file);
    return call<ScratchCardsPreview>(`${base(campaignId)}/upload`, { method: 'POST', body: form });
  },
  confirm: (campaignId: string, previewId: string, file: File): Promise<FundResult<ScratchBatchCreated>> => {
    const form = new FormData();
    form.append('file', file);
    return call<ScratchBatchCreated>(`${base(campaignId)}/upload/${enc(previewId)}/confirm`, { method: 'POST', body: form });
  },
  cancel: (campaignId: string, batchId: string, reason: string): Promise<FundResult<ScratchBatchCancelled>> =>
    call<ScratchBatchCancelled>(`${base(campaignId)}/batches/${enc(batchId)}/cancel`, json({ reason: reason.trim() })),
};
