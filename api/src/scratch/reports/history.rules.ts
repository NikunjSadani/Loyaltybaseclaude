/**
 * Scratch cards — Phase 1b B3 (redemption history) + B4 (unclaimed links): pure rules (SCRATCH-CARD-MODULE-DESIGN.md
 * §1 Phase 1b, §5.2 rows *1b*, §8.2, §10A). TENANT-SCOPED, no DB access — unit-tested in history.rules.spec.ts.
 *
 *  - History Excel = ONE ROW PER CARD. The card amount comes ONLY from `maskCards` (via the reports service's
 *    `toRow`): SALES (ZNM / NSM — the only SALES who may download, OQ-19) get "Hidden until scratched" for every card
 *    the outlet has not revealed; HO / Gifsy / MIS see every amount.
 *  - Unclaimed = the outlet has not finished: LINK_SENT / OPENED / UPI_CAPTURED (design §5.2). A partly scratched
 *    redemption (SCRATCHING) is NOT unclaimed — the outlet has the link and is using it.
 *  - Delivery per channel is the reports `deliveryOf` (effective status incl. NEVER_SENT, "Not delivered: …",
 *    NO_REPORT after 24 h, delivery not tracked). A channel with NO message for the current link says so — nothing
 *    is silently blank. HO / Gifsy / MIS only: SALES files carry NO delivery columns (owner 2026-12-07 — "we dont
 *    need to show whatsapp and sms delivery status to the sales team"); the reports `toRow` gives them `delivery: null`.
 *  - The status WORDS mirror platform/src/lib/scratch/redeem.ts STATUS_LABEL (the screens) so the server-built Excel
 *    reads exactly like the screen. Keep the two in step.
 */
import { measureBeforeAfterHeaders, type ScratchMeasure } from '../measure';
import { managerChainOf, type SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import { rungDisplayLabel } from '../../common/hierarchy-labels';
import type { DeliveryOut } from './reports.rules';
import { outletIdDisplay } from '../outlets/outlet-mapping';

/** Outlet progress values that count as "unclaimed" (design §5.2 B4). */
export const UNCLAIMED_PROGRESS = ['LINK_SENT', 'OPENED', 'UPI_CAPTURED'] as const;

export const HIDDEN_AMOUNT_TEXT = 'Hidden until scratched';
/** A link Gifsy handed over by hand ("Get link") — no message carries it; not a delivery problem (audit 2026-12-08). */
export const HANDED_OVER_TEXT = 'Link handed over by Gifsy (no message with the current link)';
export const NO_MESSAGE_TEXT = 'No message with the current link on this channel (never sent, or the link was re-sent on the other channel only)';

/**
 * The `progress` filter for the unclaimed list: default = all three; a caller-supplied list must stay inside the
 * three (else an error message — never silently widened or narrowed). Returns the comma list or an error.
 */
export function unclaimedProgressFilter(asked: string | undefined): { progress: string } | { error: string } {
  if (!asked) return { progress: UNCLAIMED_PROGRESS.join(',') };
  const list = asked.split(',');
  const bad = list.filter((p) => !(UNCLAIMED_PROGRESS as readonly string[]).includes(p));
  if (bad.length) {
    return { error: `Unclaimed links cover "Link sent", "Opened" and "UPI given" only — not: ${bad.map(progressText).join(', ')}.` };
  }
  return { progress: list.join(',') };
}

const STATUS_TEXT: Record<string, string> = {
  QUEUED: 'Sending…',
  SENT: 'Sent — waiting for delivery report',
  NO_REPORT: 'No delivery report after 24 h',
  SENT_UNTRACKED: 'Sent — delivery not tracked',
  SENT_REPORT_GONE: 'Sent — delivery report no longer available',
  DELIVERED: 'Delivered',
  READ: 'Read',
  FAILED: 'Failed',
  NOT_CONFIGURED: 'Not set up',
  INVALID_RECIPIENT: 'Bad number',
  NEVER_SENT: 'Never sent',
};

/** Plain words for a code the map does not know ("PAYMENT_ON_HOLD" → "Payment on hold") — never a raw enum. */
export function humanEnum(code: string | null | undefined): string {
  if (!code) return '';
  const words = code.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** One channel's delivery cell: "Delivered", "Failed — Not delivered: Number blocked", or the never-sent text. */
export function deliveryText(d: Pick<DeliveryOut, 'status' | 'error'> | undefined, handedOver = false): string {
  if (!d) return handedOver ? HANDED_OVER_TEXT : NO_MESSAGE_TEXT;
  const label = STATUS_TEXT[d.status] ?? humanEnum(d.status);
  return d.error && ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT', 'NO_REPORT', 'NEVER_SENT'].includes(d.status) ? `${label} — ${d.error}` : label;
}

/**
 * true = the current link reached the outlet on NO channel (owner 2026-12-07): every channel that carried it has a
 * problem, or none carried it. Reached on WhatsApp OR SMS ⇒ fine — a channel skipped on purpose by a single-channel
 * resend is not a problem. Same rule as the server filter (`linkNotReachedIds`).
 */
export function unclaimedDeliveryProblem(delivery: Pick<DeliveryOut, 'channel' | 'problem'>[]): boolean {
  return !delivery.some((d) => !d.problem);
}

const PROGRESS_TEXT: Record<string, string> = {
  LINK_SENT: 'Link sent',
  OPENED: 'Opened',
  UPI_CAPTURED: 'UPI given',
  SCRATCHING: 'Scratching',
  SCRATCHED: 'Scratched',
};
export const progressText = (p: string): string => PROGRESS_TEXT[p] ?? humanEnum(p);

const APPROVAL_TEXT: Record<string, string> = { PENDING: 'Awaiting approval', APPROVED: 'Approved', REJECTED: 'Rejected' };
const PAYOUT_TEXT: Record<string, string> = { NONE: 'Not paid', EXPORTED: 'In a payment file', PAID: 'Paid', FAILED: 'Payment failed' };
export const approvalText = (s: string | null | undefined): string => (s ? (APPROVAL_TEXT[s] ?? humanEnum(s)) : '');
export const payoutText = (s: string | null | undefined): string => (s ? (PAYOUT_TEXT[s] ?? humanEnum(s)) : '');

/** ISO / Date → "1 Dec 2026, 3:04 pm" in IST; '' for none. */
export function istText(d: Date | string | null | undefined): string {
  if (!d) return '';
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  return x.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** IST offset (+05:30) in ms — IST has no daylight saving. */
const IST_OFFSET_MS = 330 * 60_000;

/**
 * A date that is stored as the START of an IST day (e.g. a card's `paidAt`: the payout import writes the uploaded
 * "Paid on" DATE as istDayStartInstant(day) — there is no time of day) → "3 Dec 2026". Any other instant keeps the full
 * date + time (istText), so a real time is never hidden. '' for none.
 */
export function istDateOnlyText(d: Date | string | null | undefined): string {
  if (!d) return '';
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  if ((x.getTime() + IST_OFFSET_MS) % 86_400_000 !== 0) return istText(x);
  return x.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
}

/** Whole days since `from` (floor, never negative). */
export function daysSince(from: Date | null | undefined, now: number): number | '' {
  if (!from) return '';
  return Math.max(0, Math.floor((now - from.getTime()) / 86_400_000));
}

export interface PersonNode {
  id: string;
  employeeCode: string;
  deletedAt: Date | null;
  user: { name: string | null } | null;
  hierarchyLevel: { code: string } | null;
}

/**
 * The managers ABOVE a rep, nearest first, in plain words: "ASM: Person A (E-A) › ZNM: Person Z (E-Z)". Removed
 * managers stay in the chain, marked "(removed)" (the chain the redemption was made under). Level names in the
 * tenant's own words (Bajaj: ZNM ⇒ "ZH"). '' when nobody is above.
 */
export function managerChainText(clientId: string, repId: string, edges: SalesUserEdge[], people: ReadonlyMap<string, PersonNode>): string {
  return managerChainOf(repId, edges)
    .map((id) => {
      const p = people.get(id);
      if (!p) return `Unknown person (${id})`;
      const level = p.hierarchyLevel?.code ? `${rungDisplayLabel(clientId, p.hierarchyLevel.code)}: ` : '';
      const name = p.user?.name?.trim() || 'Unknown person';
      return `${level}${name} (${p.employeeCode})${p.deletedAt ? ' (removed)' : ''}`;
    })
    .join(' › ');
}

/** The slice of a reports `toRow` row the sheets need (masked by the service before it gets here). */
export interface SheetRedemption {
  ref: string;
  createdAt: Date;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  outletMobile: string;
  /** null when the tier is hidden from the reader (SALES_ISR — who can never download these files anyway). */
  club: { name: string } | null;
  cardCount: number;
  casesBefore: string;
  casesAfter: string;
  outletProgress: string;
  firstOpenedAt: Date | null;
  upiCaptured: boolean;
  scratchCompletedAt: Date | null;
  linkIssuedAt: Date;
  linkSendCount: number;
  zoneLabel: string;
  redeemedBy: { name: string; employeeCode: string; levelCode: string | null; removed: boolean };
  managers: string;
  cards: Array<{ id: string; cardNumber: string; slot: number | null; revealedAt: Date | null; amountPaise: string | null; amountHidden: boolean; approvalStatus: string | null; payoutStatus: string }>;
  /** null for SALES — their files carry no delivery columns. */
  delivery: Pick<DeliveryOut, 'channel' | 'status' | 'error'>[] | null;
  /** The current link was handed over by Gifsy ("Get link") — no message carries it. */
  linkHandedOver?: boolean;
  /** "Outlet beats + ISR mapping" switch ON only (toRow sets them); absent otherwise. */
  beatName?: string | null;
  mappedIsr?: string | null;
}

/** Switch ON only: two columns right after "Outlet name" (owner 2026-12-08). Off ⇒ the file is exactly as before. */
export const MAPPING_HEADERS = ['Beat name', 'Mapped ISR'] as const;
const withMapping = <T>(row: T[], after: number, cells: T[]): T[] => [...row.slice(0, after + 1), ...cells, ...row.slice(after + 1)];
const mappingCells = (r: SheetRedemption): string[] => [r.beatName ?? '', r.mappedIsr ?? 'Unmapped'];

/** Approval / payout details per card (not money — the amount only ever comes from the masked card). */
export interface CardExtra {
  approvedAt: Date | null;
  approvalRemark: string | null;
  approvalSubRemark: string | null;
  utr: string | null;
  paidAt: Date | null;
  payoutFailureReason: string | null;
  /** B5b: the card's 194R state in Off-portal payments (scratch-tds.rules SCRATCH_TDS_STATUS_TEXT). */
  tds194R?: string;
}

/** Rupees as a number for a visible amount (paise string → 12.5); the hidden text otherwise. */
export function amountCell(c: { amountPaise: string | null; amountHidden: boolean }): string | number {
  if (c.amountHidden || c.amountPaise == null) return HIDDEN_AMOUNT_TEXT;
  return Number(BigInt(c.amountPaise)) / 100;
}

const levelText = (clientId: string, code: string | null) => (code ? rungDisplayLabel(clientId, code) : '');

/** History header order (B3) — exported so the streaming writer and the tests share one list. */
export const HISTORY_HEADERS = [
  'Card number',
  'Card slot',
  'Redemption ref',
  'Redeemed on (IST)',
  'Outlet ID',
  'Outlet name',
  'In outlet list',
  'Outlet mobile',
  'Club',
  'Cases before',
  'Cases after',
  'Redeemed by',
  'Employee code',
  'Level',
  'Managers above',
  'Zone',
  'Amount (₹)',
  'Scratched on (IST)',
  'Outlet progress',
  'Approval',
  'Approved / rejected on (IST)',
  'Approval remark',
  'Payout',
  'UTR',
  'Paid on (IST)',
  'Payout failure reason',
  '194R (Off-portal payments)',
  'WhatsApp link',
  'SMS link',
  'Links sent',
  'Link last sent (IST)',
] as const;

/**
 * Head-office-only columns (audit 2026-12-02): HO's free-text approval remark and the payout failure reason never go
 * into a SALES (ZNM / NSM) file — the columns are left OUT of their file entirely (not blanked).
 */
export const HISTORY_INTERNAL_ONLY_HEADERS: readonly string[] = [
  'Approval remark',
  'Payout failure reason',
  '194R (Off-portal payments)',
  // WhatsApp / SMS delivery — head office, Gifsy and MIS only (owner 2026-12-07).
  'WhatsApp link',
  'SMS link',
];

/** The header list for this reader: SALES files leave out HISTORY_INTERNAL_ONLY_HEADERS; `mapping` adds Beat / ISR. */
export function historyHeadersFor(internal: boolean, mapping = false, measure: ScratchMeasure = 'CASES'): string[] {
  // The campaign's measure (scratch/measure.ts) names the before / after columns — same positions either way.
  const [before, after] = measureBeforeAfterHeaders(measure);
  const hs = HISTORY_HEADERS.filter((h) => internal || !HISTORY_INTERNAL_ONLY_HEADERS.includes(h)).map((h) =>
    h === 'Cases before' ? before : h === 'Cases after' ? after : h,
  );
  return mapping ? withMapping(hs, hs.indexOf('Outlet name'), [...MAPPING_HEADERS]) : hs;
}

const HIDDEN_INDEXES = HISTORY_HEADERS.map((h, i) => (HISTORY_INTERNAL_ONLY_HEADERS.includes(h) ? i : -1)).filter((i) => i >= 0);

/**
 * One history row per card, in `historyHeadersFor(internal)` order. A redemption with no cards still gets one row
 * (loud). `internal` = HO / Gifsy / MIS; SALES (false) rows omit the head-office-only columns.
 */
export function historyRows(
  clientId: string,
  r: SheetRedemption,
  extras: ReadonlyMap<string, CardExtra>,
  /** `measure` VALUE_INR: the before / after cells are written as numbers (rupees) under "(₹)" headers. */
  opts: { internal: boolean; mapping?: boolean; measure?: ScratchMeasure } = { internal: true },
): Array<Array<string | number>> {
  const full = historyRowsAll(clientId, r, extras, opts.measure ?? 'CASES');
  const rows = opts.internal ? full : full.map((row) => row.filter((_, i) => !HIDDEN_INDEXES.includes(i)));
  if (!opts.mapping) return rows;
  const at = historyHeadersFor(opts.internal).indexOf('Outlet name');
  return rows.map((row) => withMapping<string | number>(row, at, mappingCells(r)));
}

function historyRowsAll(clientId: string, r: SheetRedemption, extras: ReadonlyMap<string, CardExtra>, measure: ScratchMeasure): Array<Array<string | number>> {
  // CASES: the text exactly as before. VALUE_INR: a real number so Excel can sum / format the rupees.
  const measureCell = (v: string): string | number => (measure === 'VALUE_INR' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
  // SALES rows (delivery null) drop these cells via HISTORY_INTERNAL_ONLY_HEADERS — never a delivery word in their file.
  const wa = r.delivery?.find((d) => d.channel === 'WHATSAPP');
  const sms = r.delivery?.find((d) => d.channel === 'SMS');
  const cards = r.cards.length ? r.cards : [null];
  return cards.map((c) => {
    const x = c ? extras.get(c.id) : undefined;
    const remark = [x?.approvalRemark, x?.approvalSubRemark].filter((s) => s && s.trim()).join(' — ');
    return [
      c?.cardNumber ?? 'No card on record',
      c?.slot ?? '',
      r.ref,
      istText(r.createdAt),
      outletIdDisplay(r.outletCode),
      r.outletName ?? '',
      r.inList ? 'Yes' : 'NOT IN LIST',
      r.outletMobile,
      r.club?.name ?? '',
      measureCell(r.casesBefore),
      measureCell(r.casesAfter),
      `${r.redeemedBy.name}${r.redeemedBy.removed ? ' (removed)' : ''}`,
      r.redeemedBy.employeeCode,
      levelText(clientId, r.redeemedBy.levelCode),
      r.managers,
      r.zoneLabel,
      c ? amountCell(c) : '',
      c ? (c.revealedAt ? istText(c.revealedAt) : 'Not yet') : '',
      progressText(r.outletProgress),
      c ? approvalText(c.approvalStatus) : '',
      c && c.approvalStatus && c.approvalStatus !== 'PENDING' ? istText(x?.approvedAt) : '',
      remark,
      c ? payoutText(c.payoutStatus) : '',
      x?.utr ?? '',
      // `paidAt` is the uploaded paid DATE (IST day start) — a time would be a made-up "12:00 am".
      istDateOnlyText(x?.paidAt),
      x?.payoutFailureReason ?? '',
      c ? (x?.tds194R ?? '') : '',
      deliveryText(wa, r.linkHandedOver),
      deliveryText(sms, r.linkHandedOver),
      r.linkSendCount,
      istText(r.linkIssuedAt),
    ];
  });
}

/** Unclaimed header order (B4 Excel) — one row per redemption, no amounts at all. */
export const UNCLAIMED_HEADERS = [
  'Redemption ref',
  'Redeemed on (IST)',
  'Outlet ID',
  'Outlet name',
  'In outlet list',
  'Outlet mobile',
  'Club',
  'Cards',
  'Outlet progress',
  'Opened on (IST)',
  'UPI given',
  'Link last sent (IST)',
  'Days waiting (since redeemed)',
  'Links sent',
  'WhatsApp link',
  'SMS link',
  'Redeemed by',
  'Employee code',
  'Level',
  'Managers above',
  'Zone',
] as const;

/** Unclaimed delivery columns — head office, Gifsy and MIS only (owner 2026-12-07). */
export const UNCLAIMED_DELIVERY_HEADERS: readonly string[] = ['WhatsApp link', 'SMS link'];

/** The unclaimed header list for this reader: SALES files leave out the delivery columns. */
export function unclaimedHeadersFor(internal: boolean): string[] {
  return UNCLAIMED_HEADERS.filter((h) => internal || !UNCLAIMED_DELIVERY_HEADERS.includes(h));
}

/** One unclaimed row; `internal` = HO / Gifsy / MIS (SALES rows have no delivery columns at all). */
export function unclaimedRow(clientId: string, r: SheetRedemption, now: number, opts: { internal: boolean } = { internal: true }): Record<string, string | number> {
  const wa = r.delivery?.find((d) => d.channel === 'WHATSAPP');
  const sms = r.delivery?.find((d) => d.channel === 'SMS');
  const cells: Array<string | number> = [
    r.ref,
    istText(r.createdAt),
    outletIdDisplay(r.outletCode),
    r.outletName ?? '',
    r.inList ? 'Yes' : 'NOT IN LIST',
    r.outletMobile,
    r.club?.name ?? '',
    r.cardCount,
    progressText(r.outletProgress),
    r.firstOpenedAt ? istText(r.firstOpenedAt) : 'Not opened',
    r.upiCaptured ? 'Yes' : 'No',
    istText(r.linkIssuedAt),
    // Days the outlet has been waiting since the redemption — a resend does NOT reset it (the last-sent date is beside it).
    daysSince(r.createdAt, now),
    r.linkSendCount,
    deliveryText(wa, r.linkHandedOver),
    deliveryText(sms, r.linkHandedOver),
    `${r.redeemedBy.name}${r.redeemedBy.removed ? ' (removed)' : ''}`,
    r.redeemedBy.employeeCode,
    levelText(clientId, r.redeemedBy.levelCode),
    r.managers,
    r.zoneLabel,
  ];
  return Object.fromEntries(
    UNCLAIMED_HEADERS.map((h, i) => [h, cells[i]] as const).filter(([h]) => opts.internal || !UNCLAIMED_DELIVERY_HEADERS.includes(h)),
  );
}
