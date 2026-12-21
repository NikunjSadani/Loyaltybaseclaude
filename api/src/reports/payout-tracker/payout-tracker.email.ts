/**
 * Bajaj payout tracker — email renderer (PURE: no IO).
 *
 * renderTrackerEmail(meta, summary) → { subject, html, text }
 *  - html: complete document, ALL CSS inline (Gmail strips <style>), no images / external resources / JS. Table markup
 *    is deliberately compact (renderTableHtml) so Bajaj's full summary stays well under Gmail's 102 KB clip.
 *    Each table is wrapped in an overflow-x:auto div so phones scroll sideways (Outlook desktop ignores it).
 *  - text: plain-text fallback with the same headline and pipe-separated tables.
 *
 * Formatting: counts / ₹ = Indian digit grouping, no decimals; ratios (fractions) = 1-decimal %, rounded DOWN
 * (fmtPct1 / floorPct) — except lower-is-better Retail % / WS %, rounded UP (fmtPct1Up / ceilPct); score = 2 decimals (0.84321 → '0.84'); null / non-finite → '–'. ALL dynamic text is HTML-escaped.
 */
import {
  clientNoteTexts,
  type BscLine,
  type NotBillingLine,
  type RlpLine,
  type TrackerInput,
  type TrackerSummary,
  type ZoneRlpLine,
} from './payout-tracker.types';
import {
  BAND_STYLE,
  BODY_TEXT,
  COLOUR_KEY_INTRO,
  ceilPct,
  colourKeyLines,
  floorPct,
  HEADER_TEXT,
  isTotalLabel,
  pctRoundsUp,
  ragBand,
  scale2Color,
  scale3Color,
  SECTION_FILL,
  summarySection,
  TOTAL_FILL,
  TRACKER_NAME,
  valueRuleOf,
} from './payout-tracker.format';

export type TrackerEmailMeta = Pick<TrackerInput, 'clientName' | 'monthLabel' | 'salesAsOf' | 'provisional'> &
  Partial<Pick<TrackerInput, 'notes'>>;

export const DATA_NOTES_HEADING = 'Data notes';

/** CLIENT notes only — ops-only notes are internal (log / run outcome / Compute page pre-check), never to the client. */
function dataNotesOf(meta: TrackerEmailMeta): string[] {
  return clientNoteTexts(meta.notes);
}

const DASH = '–';

// ─── formatting ────────────────────────────────────────────────────────────────────────────────────────
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Indian digit grouping, rounded to whole: 12345678 → '1,23,45,678'. */
export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return DASH;
  const r = Math.round(n);
  const neg = r < 0;
  const digits = String(Math.abs(r));
  let out: string;
  if (digits.length <= 3) {
    out = digits;
  } else {
    const last3 = digits.slice(-3);
    let rest = digits.slice(0, -3);
    const groups: string[] = [];
    while (rest.length > 2) {
      groups.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest) groups.unshift(rest);
    out = `${groups.join(',')},${last3}`;
  }
  return neg ? `-${out}` : out;
}

export function fmtMoney(n: number | null | undefined): string {
  const s = fmtInt(n);
  if (s === DASH) return DASH;
  return s.startsWith('-') ? `-₹${s.slice(1)}` : `₹${s}`;
}

/** Fraction → whole %: 1.17 → '117%'. */
export function fmtPct(f: number | null | undefined): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return DASH;
  return `${Math.round(f * 100)}%`;
}

/** Fraction → 1-decimal % for the value-coloured ratio columns, ROUNDED DOWN (floorPct — owner 2026-11-29):
 *  0.996 → '99.6%', 0.99951 → '99.9%' (never '100.0%' while short), 1 → '100.0%'. */
export function fmtPct1(f: number | null | undefined): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return DASH;
  return `${(Math.round(floorPct(f) * 1000) / 10).toFixed(1)}%`;
}

/** Fraction → 1-decimal % ROUNDED UP (ceilPct) — for the lower-is-better columns Retail % / WS % (owner
 *  2026-11-29): 0.10001 → '10.1%' (never '10.0%' while over), 0.1 → '10.0%'. */
export function fmtPct1Up(f: number | null | undefined): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return DASH;
  return `${(Math.round(ceilPct(f) * 1000) / 10).toFixed(1)}%`;
}

/** Score (weighted sum; can exceed 1 as Ach % is uncapped) → 2 decimals: 0.84321 → '0.84' — the same as the Excel Summary (not a %, so it isn't
 *  mistaken for an achievement figure; audit 2026-11-27). */
export function fmtScore(f: number | null | undefined): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return DASH;
  return f.toFixed(2);
}

// ─── table model ───────────────────────────────────────────────────────────────────────────────────────
interface TableSpec {
  title: string;
  headers: string[];
  rows: string[][]; // already formatted (unescaped) cell text; column 0 = label
  values: Array<Array<number | null>>; // raw numbers behind `rows` (column 0 = null) — drives value colouring
  totalRows: boolean[]; // per row: is this the Total row
  caption?: string;
}

const n = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function rlpValues(l: RlpLine): Array<number | null> {
  return [
    null, l.outlets, l.outletsOver100, l.woa, l.valueTarget, l.valueAch, l.achPct, l.visEligible, l.visAttempted,
    l.visApproved, l.visApprovedPct, l.linesOver100, l.linesPct, l.score, l.rank,
  ].map(n);
}

function notBillingValues(l: NotBillingLine): Array<number | null> {
  return [null, l.retailOutlets, l.wsOutlets, l.retailZero, l.retailZeroPct, l.wsZero, l.wsZeroPct, l.lmZeroRetail, l.lmZeroWs].map(n);
}

// Headers are IDENTICAL to the Excel Summary sheet (payout-tracker.excel.ts rlpHeaders / notBillingHeaders) —
// one wording everywhere (audit 2026-11-27).
export const RLP_HEADERS_TAIL = [
  'Outlet Count - As approved by Gifsy', 'Outlets > 100%', 'WoA', 'Value Target', 'Value Ach', 'Ach %',
  'Outlets eligible for Visibility payout', 'Visibility attempted (Outlets)', 'Approved', 'Approved %',
  'Outlets With >100% Ach of Line', '% Outlets', 'Score', 'Rank',
] as const;

export const NOT_BILLING_HEADERS_TAIL = [
  'Outlet Count - As approved by Gifsy - Retail', 'Outlet Count - As approved by Gifsy - WS',
  'Retail on ₹0 (this month)', 'Retail %', 'WS on ₹0 (this month)', 'WS %', 'Last month ₹0 - Retail', 'Last month ₹0 - WS',
] as const;

/** Retail ₹0 columns appended to the Zone RLP table (owner 2026-12-21) — identical to excel ZONE_RLP_ZERO_HEADERS. */
export const ZONE_RLP_ZERO_HEADERS_TAIL = ['Retail on ₹0 (this month)', 'Retail %', 'Last month ₹0 - Retail'] as const;

/** BSC (wholesale) table headers after the label — identical to excel bscHeaders. */
export const BSC_HEADERS_TAIL = [
  'Outlet Count - As approved by Gifsy', 'Outlets > 100%', 'WoA', 'Value Target', 'Value Ach', 'Ach %',
  'Score', 'Rank', 'WS on ₹0 (this month)', 'WS %', 'Last month ₹0 - WS',
] as const;

export const SCORE_CAPTION = 'Score = 30% WoA + 30% Ach % + 20% Approved % + 20% % Outlets. Rank 1 = best. Counts include only KYC-approved outlets.';
export const BSC_SCORE_CAPTION = 'Wholesalers (BSC). Score = 50% WoA + 50% Ach %. Rank 1 = best. Counts include only KYC-approved outlets.';

const isTotal = (label: string) => isTotalLabel(label); // shared with the Excel writer (exact TOTAL_LABEL)

/** 1-decimal % formatter for a summary column, with the rounding direction taken from that column's value rule
 *  (pctRoundsUp: lower-is-better → UP, else DOWN) — the SAME rule ragBand and the Excel writer use, so a future
 *  rule change can never desync the printed number from its colour. Header names are type-checked. */
type PctHeader = (typeof RLP_HEADERS_TAIL)[number] | (typeof NOT_BILLING_HEADERS_TAIL)[number];
export function pct1For(header: PctHeader): (f: number | null | undefined) => string {
  return pctRoundsUp(valueRuleOf(header, 1)) ? fmtPct1Up : fmtPct1; // index 1 = any non-label column
}

function rlpCells(l: RlpLine): string[] {
  return [
    l.label ?? '',
    fmtInt(l.outlets), fmtInt(l.outletsOver100), pct1For('WoA')(l.woa),
    fmtMoney(l.valueTarget), fmtMoney(l.valueAch), pct1For('Ach %')(l.achPct),
    fmtInt(l.visEligible), fmtInt(l.visAttempted), fmtInt(l.visApproved), pct1For('Approved %')(l.visApprovedPct),
    fmtInt(l.linesOver100), pct1For('% Outlets')(l.linesPct), fmtScore(l.score), fmtInt(l.rank),
  ];
}

function notBillingCells(l: NotBillingLine): string[] {
  return [
    l.label ?? '',
    fmtInt(l.retailOutlets), fmtInt(l.wsOutlets),
    fmtInt(l.retailZero), pct1For('Retail %')(l.retailZeroPct),
    fmtInt(l.wsZero), pct1For('WS %')(l.wsZeroPct),
    fmtInt(l.lmZeroRetail), fmtInt(l.lmZeroWs),
  ];
}

function rlpTable(title: string, firstHeader: string, lines: RlpLine[]): TableSpec {
  return {
    title,
    headers: [firstHeader, ...RLP_HEADERS_TAIL],
    rows: lines.map(rlpCells),
    values: lines.map(rlpValues),
    totalRows: lines.map((l) => isTotal(l.label ?? '')),
    caption: SCORE_CAPTION,
  };
}

function zoneRlpTable(title: string, lines: ZoneRlpLine[]): TableSpec {
  return {
    title,
    headers: ['Zone', ...RLP_HEADERS_TAIL, ...ZONE_RLP_ZERO_HEADERS_TAIL],
    rows: lines.map((l) => [
      ...rlpCells(l),
      fmtInt(l.retailZero), pct1For('Retail %')(l.retailZeroPct), fmtInt(l.lmZeroRetail),
    ]),
    values: lines.map((l) => [...rlpValues(l), ...[l.retailZero, l.retailZeroPct, l.lmZeroRetail].map(n)]),
    totalRows: lines.map((l) => isTotal(l.label ?? '')),
    caption: SCORE_CAPTION,
  };
}

function bscTable(title: string, firstHeader: string, lines: BscLine[]): TableSpec {
  return {
    title,
    headers: [firstHeader, ...BSC_HEADERS_TAIL],
    rows: lines.map((l) => [
      l.label ?? '',
      fmtInt(l.outlets), fmtInt(l.outletsOver100), pct1For('WoA')(l.woa),
      fmtMoney(l.valueTarget), fmtMoney(l.valueAch), pct1For('Ach %')(l.achPct),
      fmtScore(l.score), fmtInt(l.rank),
      fmtInt(l.wsZero), pct1For('WS %')(l.wsZeroPct), fmtInt(l.lmZeroWs),
    ]),
    values: lines.map((l) =>
      [null, l.outlets, l.outletsOver100, l.woa, l.valueTarget, l.valueAch, l.achPct, l.score, l.rank, l.wsZero, l.wsZeroPct, l.lmZeroWs].map(n),
    ),
    totalRows: lines.map((l) => isTotal(l.label ?? '')),
    caption: BSC_SCORE_CAPTION,
  };
}

function notBillingTable(title: string, firstHeader: string, lines: NotBillingLine[]): TableSpec {
  return {
    title,
    headers: [firstHeader, ...NOT_BILLING_HEADERS_TAIL],
    rows: lines.map(notBillingCells),
    values: lines.map(notBillingValues),
    totalRows: lines.map((l) => isTotal(l.label ?? '')),
  };
}

function buildTables(s: TrackerSummary): TableSpec[] {
  return [
    // Same order + numbering as the Excel Summary sheet (excel SUMMARY_TITLES; owner 2026-12-21).
    zoneRlpTable('1. Zone Summary – RLP', s.zoneRlp ?? []),
    bscTable('2. Zone Summary – BSC', 'Zone', s.zoneBsc ?? []),
    notBillingTable('3. Zone Summary – Outlets Not yet Started Billing', 'Zone', s.zoneNotBilling ?? []),
    rlpTable('4. SM Summary – RLP', 'SM HQ', s.smRlp ?? []),
    bscTable('5. SM Summary – BSC', 'SM HQ', s.smBsc ?? []),
    notBillingTable('6. SM Summary – Outlets Not yet Started Billing', 'SM HQ', s.smNotBilling ?? []),
    rlpTable('7. Bottom 10 ASM HQs (by score)', 'ASM HQ', s.bottomAsm ?? []),
  ];
}

// ─── HTML ──────────────────────────────────────────────────────────────────────────────────────────────
const C_TEXT = '#1f2933';
const C_BORDER = '#d0d7e2';
const C_TOTAL = `#${TOTAL_FILL}`;
const C_MUTED = '#6b7280';

const C_ROW = '#ffffff';

/** Inline fill (+ text colour) for one summary VALUE cell, or null = plain. Never called for Total rows. */
export function valueTone(
  header: string,
  index: number,
  v: number | null,
  range: { lo: number; hi: number } | null,
): { bg: string; fg: string } | null {
  const rule = valueRuleOf(header, index);
  if (!rule || v === null) return null;
  if (rule.kind === 'rag') {
    const band = ragBand(rule, v);
    return band ? { bg: `#${BAND_STYLE[band].fill}`, fg: `#${BAND_STYLE[band].text}` } : null;
  }
  const bg = rule.kind === 'scale3' ? scale3Color(rule, v) : range ? scale2Color(v, range.lo, range.hi) : null;
  return bg ? { bg: `#${bg}`, fg: `#${BODY_TEXT}` } : null;
}

/** Min / max of each column over the NON-Total rows (feeds the 2-colour amount scale, like Excel's min→max). */
function columnRanges(t: TableSpec): Array<{ lo: number; hi: number } | null> {
  return t.headers.map((_, ci) => {
    const vs = t.values.filter((_, ri) => !t.totalRows[ri]).map((row) => row[ci]).filter((v): v is number => v !== null);
    return vs.length ? { lo: Math.min(...vs), hi: Math.max(...vs) } : null;
  });
}

/**
 * Compact table markup (audit 2026-12-21: at Bajaj's real row counts the old per-cell inline CSS made the email ~115 KB
 * and Gmail clips at 102 KB, hiding the last tables + footer). Everything repeated lives ONCE on the table / row and
 * only the HTML attributes every client (Gmail, Outlook's Word engine, Apple Mail) honours are used per cell:
 *  - grid lines = the classic cellspacing="1" on a border-coloured table (bgcolor) with white rows — no per-cell border;
 *  - padding = table cellpadding; nowrap / font / colour = table style (inherited by cells);
 *  - per cell only align="right" on numbers, bgcolor (+ a short color style when the text isn't the body colour) on a
 *    value-coloured cell, <b> on Total rows.
 */
function renderTableHtml(t: TableSpec): string {
  const head = t.headers
    .map((h, i) => {
      const fill = `#${SECTION_FILL[summarySection(h, i)]}`;
      // Label header stays on one line (inherits nowrap); long value headers wrap.
      const attrs = i === 0 ? `style="color:#${HEADER_TEXT}"` : `align="right" style="color:#${HEADER_TEXT};white-space:normal"`;
      return `<th bgcolor="${fill}" valign="bottom" ${attrs}>${escapeHtml(h)}</th>`;
    })
    .join('');
  const ranges = columnRanges(t);
  const body = t.rows.length
    ? t.rows
        .map((cells, r) => {
          const total = t.totalRows[r];
          const tds = cells
            .map((c, i) => {
              const align = i === 0 ? '' : ' align="right"';
              const text = total ? `<b>${escapeHtml(c)}</b>` : escapeHtml(c);
              const tone = total ? null : valueTone(t.headers[i], i, t.values[r]?.[i] ?? null, ranges[i]);
              if (!tone) return `<td${align}>${text}</td>`;
              const fg = tone.fg.toLowerCase() === C_TEXT ? '' : ` style="color:${tone.fg}"`;
              return `<td${align} bgcolor="${tone.bg}"${fg}>${text}</td>`;
            })
            .join('');
          return `<tr bgcolor="${total ? C_TOTAL : C_ROW}">${tds}</tr>`;
        })
        .join('')
    : `<tr bgcolor="${C_ROW}"><td colspan="${t.headers.length}" style="color:${C_MUTED}">No data</td></tr>`;

  const caption = t.caption
    ? `<p style="margin:4px 0 0 0;font-size:12px;color:${C_MUTED};">${escapeHtml(t.caption)}</p>`
    : '';

  return (
    `<p style="margin:24px 0 8px 0;font-weight:bold;font-size:15px;color:${C_TEXT};">${escapeHtml(t.title)}</p>` +
    `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%">` +
    `<table role="presentation" cellspacing="1" cellpadding="6" border="0" bgcolor="${C_BORDER}" style="background-color:${C_BORDER};font-size:13px;min-width:600px;color:${C_TEXT};font-family:Arial,Helvetica,sans-serif;white-space:nowrap;">` +
    `<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>` +
    caption
  );
}

/**
 * Owner 2026-12-08: the client's sales team was confused by "PROVISIONAL" — the daily tracker carries NO provisional /
 * "figures will change" / "not a payment file" wording, open or closed month, and no client name / sales date in the
 * subject. (The month-end PAYMENT FILE is built separately and keeps its own wording — payout-tracker.excel.ts.)
 */
export function buildSubject(meta: Pick<TrackerEmailMeta, 'monthLabel'>): string {
  return `${TRACKER_NAME} – ${meta.monthLabel}`;
}

function introSentence(meta: TrackerEmailMeta): string {
  return (
    `Please find below the RLP and BSC MTD tracker for ${meta.monthLabel} (sales up to ${meta.salesAsOf}). ` +
    'The outlet-level detail is in the attached Excel.'
  );
}

export const FOOTER = 'This is an automated report from Gifsy.';

export function renderTrackerEmail(
  meta: TrackerEmailMeta,
  summary: TrackerSummary,
): { subject: string; html: string; text: string } {
  const subject = buildSubject(meta);
  const tables = buildTables(summary);
  const intro = introSentence(meta);

  // Colour key (HTML only — the text fallback is unchanged): green / amber / red chips + the per-column thresholds,
  // so colour is never the only signal (the numbers are always printed too).
  const chip = (b: keyof typeof BAND_STYLE, label: string) =>
    `<td bgcolor="#${BAND_STYLE[b].fill}" style="padding:3px 8px;background-color:#${BAND_STYLE[b].fill};color:#${BAND_STYLE[b].text};font-size:12px;font-weight:bold;border:1px solid ${C_BORDER};white-space:nowrap;">${label}</td><td style="width:6px;font-size:1px;">&nbsp;</td>`;
  const colourKey =
    `<div style="margin:16px 0 0 0;font-size:12px;color:${C_MUTED};">` +
    `<p style="margin:0 0 6px 0;">${escapeHtml(COLOUR_KEY_INTRO)}</p>` +
    `<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 6px 0;"><tr>` +
    chip('green', 'On track') + chip('amber', 'Watch') + chip('red', 'Needs attention') +
    `</tr></table>` +
    `<ul style="margin:0;padding:0 0 0 18px;">${colourKeyLines().map((l) => `<li style="margin:0 0 2px 0;">${escapeHtml(l)}</li>`).join('')}</ul>` +
    '</div>';

  const notes = dataNotesOf(meta);
  const notesBox = notes.length
    ? `<div style="margin:16px 0 0 0;padding:10px 14px;background-color:#F4F6FA;border:1px solid ${C_BORDER};border-left:4px solid #D99A00;font-size:13px;color:${C_TEXT};">` +
      `<p style="margin:0 0 6px 0;font-weight:bold;">${escapeHtml(DATA_NOTES_HEADING)}</p>` +
      `<ul style="margin:0;padding:0 0 0 18px;">${notes.map((n) => `<li style="margin:0 0 4px 0;">${escapeHtml(n)}</li>`).join('')}</ul>` +
      '</div>'
    : '';

  const html =
    '<!DOCTYPE html>' +
    '<html lang="en"><head>' +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${escapeHtml(subject)}</title>` +
    '</head>' +
    `<body style="margin:0;padding:0;background-color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:${C_TEXT};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">` +
    `<div style="padding:16px;max-width:100%;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${C_TEXT};">` +
    `<p style="margin:0 0 12px 0;">Dear Team,</p>` +
    `<p style="margin:0 0 12px 0;">${escapeHtml(intro)}</p>` +
    // Data notes sit right after the intro (audit 2026-12-21): a long email can be clipped by Gmail at 102 KB, and the
    // notes must never be in the clipped tail.
    notesBox +
    colourKey +
    tables.map(renderTableHtml).join('') +
    `<p style="margin:28px 0 0 0;font-size:12px;color:${C_MUTED};">${escapeHtml(FOOTER)}</p>` +
    '</div></body></html>';

  const text = renderText(meta, intro, tables);
  return { subject, html, text };
}

// ─── plain text ────────────────────────────────────────────────────────────────────────────────────────
function renderTableText(t: TableSpec): string {
  const all = [t.headers, ...t.rows];
  const widths = t.headers.map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === 0 ? (c ?? '').padEnd(widths[i]) : (c ?? '').padStart(widths[i]))).join(' | ');
  const out = [t.title, line(t.headers), widths.map((w) => '-'.repeat(w)).join('-+-')];
  if (t.rows.length) out.push(...t.rows.map(line));
  else out.push('No data');
  if (t.caption) out.push(t.caption);
  return out.join('\n');
}

function renderText(meta: TrackerEmailMeta, intro: string, tables: TableSpec[]): string {
  const parts = [buildSubject(meta), '', 'Dear Team,', '', intro];
  const notes = dataNotesOf(meta);
  if (notes.length) parts.push('', DATA_NOTES_HEADING, ...notes.map((n) => `- ${n}`)); // same place as the HTML: before the tables
  for (const t of tables) parts.push('', renderTableText(t));
  parts.push('', FOOTER);
  return parts.join('\n') + '\n';
}
