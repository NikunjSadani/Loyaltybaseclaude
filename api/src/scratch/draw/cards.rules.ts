/**
 * Scratch cards — card creation, the PURE half (SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchStockBatch / ScratchCard,
 * M7, OQ-11). No DB. TENANT-SCOPED.
 *
 *  - Card number (OQ-11): `<cardPrefix>-` + 8 characters from a 31-char alphabet without look-alikes
 *    (no 0/O, 1/I/L), each by crypto randomInt. Uniqueness is the DB's job (@@unique clientId+cardNumber) —
 *    the service regenerates on collision and fails loudly if it can't complete the batch.
 *  - Lines: club + whole-rupee denomination + count. Every problem is listed (owner rule: loud, never skipped).
 *  - Excel: rows `Club, Denomination (₹), Number of cards`. Every rejected row comes back with ALL its reasons.
 *    Unknown club, non-whole rupees, count ≤ 0 / > 50,000 / not whole, duplicate club+denomination in the file
 *    (EVERY row of the duplicate is rejected — we can't know which is right).
 */
import { createHash, randomInt } from 'node:crypto';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '../../common/xlsx';
import { normaliseHeader } from '../../off-portal-payments/off-portal-payments.parse';

export const CARD_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CARD_RANDOM_LENGTH = 8;
/** Per line (design §2.3: count ≤ 0 or > 50,000 is rejected). */
export const MAX_CARDS_PER_LINE = 50_000;
/** Per batch (one transaction) — keeps the create transaction bounded. */
export const MAX_CARDS_PER_BATCH = 200_000;
export const MAX_LINES_PER_BATCH = 200;
/** Typo guard on a single card's value. */
export const MAX_DENOMINATION_RUPEES = 100_000;
export const CARDS_FILE_MAX_ROWS = 1_000;
export const CANCEL_REASON_MIN = 5;
/**
 * Owner decision (plan §2 "Card batches"): a batch can be cancelled only while its campaign has NEVER been switched
 * on. After the first switch-on cancel is refused — regardless of draws — and the fix is to add cards instead.
 */
export const CANCEL_GONE_LIVE = "This campaign has gone live — batches can't be cancelled; add cards instead.";

export function generateCardNumber(prefix: string, rand: (max: number) => number = randomInt): string {
  let s = '';
  for (let i = 0; i < CARD_RANDOM_LENGTH; i++) s += CARD_ALPHABET[rand(CARD_ALPHABET.length)];
  return `${prefix}-${s}`;
}

/** `n` distinct new numbers (distinct within the call; DB uniqueness is checked by the insert). */
export function generateCardNumbers(prefix: string, n: number, rand: (max: number) => number = randomInt): string[] {
  const out = new Set<string>();
  while (out.size < n) out.add(generateCardNumber(prefix, rand));
  return [...out];
}

export const CARD_NUMBER_RE = new RegExp(`^[A-Z]{2,4}-[${CARD_ALPHABET}]{${CARD_RANDOM_LENGTH}}$`);

export const formatRupees = (paise: bigint): string => {
  const r = paise / 100n;
  const p = paise % 100n;
  const s = Number(r).toLocaleString('en-IN');
  return p === 0n ? `₹${s}` : `₹${s}.${p.toString().padStart(2, '0')}`;
};

export interface ClubRef {
  id: string;
  name: string;
}

export interface CardLine {
  clubId: string;
  amountPaise: bigint;
  count: number;
}

/** Whole rupees → paise; null + reason when not a positive whole number within the typo guard. */
export function denominationToPaise(raw: unknown): { paise: bigint | null; reason: string | null } {
  const s = typeof raw === 'number' ? String(raw) : String(raw ?? '').replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  if (s === '') return { paise: null, reason: 'Denomination is blank' };
  if (!/^\d+(\.\d+)?$/.test(s)) return { paise: null, reason: `Denomination "${String(raw)}" is not a number` };
  const n = Number(s);
  if (!Number.isInteger(n)) return { paise: null, reason: `Denomination ${s} is not a whole number of rupees` };
  if (n <= 0) return { paise: null, reason: 'Denomination must be more than ₹0' };
  if (n > MAX_DENOMINATION_RUPEES) return { paise: null, reason: `Denomination ₹${n} is more than the ₹${MAX_DENOMINATION_RUPEES.toLocaleString('en-IN')} limit per card` };
  return { paise: BigInt(n) * 100n, reason: null };
}

export function countReason(raw: unknown): { count: number | null; reason: string | null } {
  const s = typeof raw === 'number' ? String(raw) : String(raw ?? '').replace(/[,\s]/g, '');
  if (s === '') return { count: null, reason: 'Number of cards is blank' };
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { count: null, reason: `Number of cards "${String(raw)}" is not a number` };
  const n = Number(s);
  if (!Number.isInteger(n)) return { count: null, reason: `Number of cards ${s} is not a whole number` };
  if (n <= 0) return { count: null, reason: 'Number of cards must be at least 1' };
  if (n > MAX_CARDS_PER_LINE) return { count: null, reason: `Number of cards ${n.toLocaleString('en-IN')} is more than ${MAX_CARDS_PER_LINE.toLocaleString('en-IN')} per line` };
  return { count: n, reason: null };
}

/** Whole-batch problems (lines already individually valid). */
export function batchProblems(lines: CardLine[], clubName: (id: string) => string): string[] {
  const problems: string[] = [];
  if (!lines.length) problems.push('Add at least one line (club, denomination, number of cards).');
  if (lines.length > MAX_LINES_PER_BATCH) problems.push(`A batch can have at most ${MAX_LINES_PER_BATCH} lines (got ${lines.length}).`);
  const total = lines.reduce((s, l) => s + l.count, 0);
  if (total > MAX_CARDS_PER_BATCH) {
    problems.push(`A batch can create at most ${MAX_CARDS_PER_BATCH.toLocaleString('en-IN')} cards (got ${total.toLocaleString('en-IN')}). Split it.`);
  }
  const seen = new Map<string, number>();
  for (const l of lines) {
    const k = `${l.clubId}|${l.amountPaise}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (const [k, n] of seen) {
    if (n > 1) {
      const [clubId, paise] = k.split('|');
      problems.push(`${clubName(clubId)} ${formatRupees(BigInt(paise))} appears ${n} times — put it on one line.`);
    }
  }
  return problems;
}

// ── Excel ───────────────────────────────────────────────────────────────────────────────────────

export const CARDS_TEMPLATE_HEADERS = ['Club', 'Denomination (₹)', 'Number of cards'] as const;

type Field = 'club' | 'denomination' | 'count';
const HEADER_ALIASES: Record<Field, string[]> = {
  club: ['club', 'club name', 'tier'],
  denomination: ['denomination (₹)', 'denomination', 'denomination (rs)', 'denomination rs', 'amount', 'amount (₹)', 'value', 'value (₹)', 'denomination (inr)'],
  count: ['number of cards', 'cards', 'count', 'no of cards', 'no. of cards', 'quantity', 'qty'],
};

export function buildCardsTemplate(clubs: ClubRef[], prefix: string): Buffer {
  const wb = XLSX.utils.book_new();
  const example = clubs[0]?.name ?? 'Gold';
  XLSX.utils.book_append_sheet(wb, aoaToSheetSafe([[...CARDS_TEMPLATE_HEADERS], [example, 50, 1000]]), 'Cards');
  XLSX.utils.book_append_sheet(
    wb,
    aoaToSheetSafe([
      ['Column', 'What to enter'],
      ['Club', `Exactly one of this campaign's clubs (upper / lower case does not matter): ${clubs.map((c) => c.name).join(', ') || '(no clubs yet — add clubs first)'}.`],
      ['Denomination (₹)', `Card value in whole rupees, more than 0 and at most ${MAX_DENOMINATION_RUPEES.toLocaleString('en-IN')}.`],
      ['Number of cards', `How many cards of that value to create, 1 to ${MAX_CARDS_PER_LINE.toLocaleString('en-IN')}.`],
      ['', `Each club + denomination once per file. Cards are numbered automatically (${prefix}-XXXXXXXX).`],
      ['', 'Delete the example row before uploading. The whole file is applied or nothing — fix every rejected row first.'],
    ]),
    'How to fill',
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export interface ParsedCardsRow {
  rowNumber: number;
  clubId: string;
  clubName: string;
  amountPaise: bigint;
  count: number;
}

export interface RejectedCardsRow {
  rowNumber: number;
  club: string;
  denomination: string;
  count: string;
  reasons: string[];
}

export interface ParsedCardsFile {
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  rows: ParsedCardsRow[];
  rejected: RejectedCardsRow[];
  sha256: string;
}

const str = (v: unknown): string => (v == null ? '' : String(v)).replace(/ /g, ' ').trim();
const clubKey = (s: string): string => s.replace(/\s+/g, ' ').trim().toUpperCase();

export function parseCardsFile(buf: Buffer, clubs: ClubRef[]): ParsedCardsFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const empty = (fileError: string, rowsInFile = 0): ParsedCardsFile => ({ fileError, rowsInFile, blankRows: 0, rows: [], rejected: [], sha256 });
  let data: unknown[][];
  try {
    // sheetRows: never materialise more than header + limit + 1 rows (zip-bomb / huge-sheet guard — audit 2026-11-30).
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, sheetRows: CARDS_FILE_MAX_ROWS + 2 });
    const sheet = wb.SheetNames[0];
    if (!sheet) return empty('The file has no sheet.');
    data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, defval: '', raw: true }) as unknown[][];
  } catch {
    return empty('The file could not be read — upload the .xlsx template.');
  }
  if (!data.length || (data[0] ?? []).every((c) => str(c) === '')) return empty('The file has no header row — use the template.');
  const norm = (data[0] ?? []).map((h) => normaliseHeader(str(h)));
  const col = {} as Record<Field, number>;
  const missing: string[] = [];
  for (const f of Object.keys(HEADER_ALIASES) as Field[]) {
    col[f] = norm.findIndex((h) => h !== '' && HEADER_ALIASES[f].map((a) => normaliseHeader(a)).includes(h));
    if (col[f] < 0) missing.push(CARDS_TEMPLATE_HEADERS[(['club', 'denomination', 'count'] as Field[]).indexOf(f)]);
  }
  if (missing.length) return empty(`The file has no ${missing.map((m) => `"${m}"`).join(', ')} column — use the template. No rows were read.`, Math.max(0, data.length - 1));
  if (data.length < 2) return empty('The file has no data rows.');
  // Reading stops at limit + 1 data rows, so the true count is unknown beyond that — say "more than".
  if (data.length - 1 > CARDS_FILE_MAX_ROWS) return empty(`The file has more than ${CARDS_FILE_MAX_ROWS} rows — the limit is ${CARDS_FILE_MAX_ROWS}.`, data.length - 1);

  const byName = new Map(clubs.map((c) => [clubKey(c.name), c]));
  const candidates: Array<{ row: ParsedCardsRow | null; raw: RejectedCardsRow }> = [];
  let blankRows = 0;
  for (let i = 1; i < data.length; i++) {
    const r = (data[i] ?? []) as unknown[];
    if (r.every((c) => str(c) === '')) {
      blankRows++;
      continue;
    }
    const raw: RejectedCardsRow = { rowNumber: i + 1, club: str(r[col.club]), denomination: str(r[col.denomination]), count: str(r[col.count]), reasons: [] };
    const club = raw.club ? byName.get(clubKey(raw.club)) : undefined;
    if (!raw.club) raw.reasons.push('Club is blank');
    else if (!club) raw.reasons.push(`Club "${raw.club}" is not a club of this campaign`);
    const d = denominationToPaise(r[col.denomination]);
    if (d.reason) raw.reasons.push(d.reason);
    const c = countReason(r[col.count]);
    if (c.reason) raw.reasons.push(c.reason);
    candidates.push({
      row: raw.reasons.length ? null : { rowNumber: raw.rowNumber, clubId: club!.id, clubName: club!.name, amountPaise: d.paise!, count: c.count! },
      raw,
    });
  }
  // Duplicate club + denomination ⇒ every row of it rejected.
  const groups = new Map<string, number[]>();
  candidates.forEach((x, idx) => {
    if (!x.row) return;
    const k = `${x.row.clubId}|${x.row.amountPaise}`;
    groups.set(k, [...(groups.get(k) ?? []), idx]);
  });
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    const rowsList = idxs.map((i) => candidates[i].raw.rowNumber).join(', ');
    for (const i of idxs) {
      const x = candidates[i];
      x.raw.reasons.push(`${x.row!.clubName} ${formatRupees(x.row!.amountPaise)} appears more than once in the file (rows ${rowsList})`);
      x.row = null;
    }
  }
  return {
    fileError: null,
    rowsInFile: data.length - 1,
    blankRows,
    rows: candidates.filter((x) => x.row).map((x) => x.row!),
    rejected: candidates.filter((x) => !x.row).map((x) => x.raw),
    sha256,
  };
}

/**
 * Stale-tab guard without a preview table: the previewId is a hash of the file AND the campaign's card state
 * (prefix, clubs, every batch + its cancel state). Anything that changes in between ⇒ a different id ⇒ the
 * confirm is refused ("preview again"). The same file applied twice is refused separately (unique fileSha256).
 */
export function cardsPreviewId(input: {
  campaignId: string;
  fileSha256: string;
  cardPrefix: string;
  clubs: ClubRef[];
  batches: Array<{ id: string; cancelledAt: Date | null }>;
}): string {
  const h = createHash('sha256');
  h.update(`scv1|${input.campaignId}|${input.fileSha256}|${input.cardPrefix}|`);
  for (const c of [...input.clubs].sort((a, b) => a.id.localeCompare(b.id))) h.update(`c:${c.id}:${c.name}|`);
  for (const b of [...input.batches].sort((a, b) => a.id.localeCompare(b.id))) h.update(`b:${b.id}:${b.cancelledAt ? b.cancelledAt.toISOString() : '-'}|`);
  return `cp${h.digest('hex').slice(0, 40)}`;
}
