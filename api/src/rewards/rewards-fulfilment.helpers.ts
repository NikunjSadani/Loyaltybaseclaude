/**
 * rewards-fulfilment.helpers.ts — pure, unit-testable Excel parse/build helpers
 * for the P5.4b BULK FULFILMENT flow (Gifsy-ops download → fill → upload),
 * mirroring the payout/target download→fill→upload pattern.
 *
 * Free of Prisma / NestJS imports so they can be tested directly without
 * bootstrapping the DI container. The service composes these with the existing
 * guarded `transitionOrder` (one call per status step) so no status RULE lives here —
 * only the planning (which steps a row asks for, and the dates each step gets).
 *
 * Layout (single header row, then one row per order):
 *   Order Number | Client | Reward | Outlet ID | Phone | Redeemed on (IST) | Outlet name | Owner name |
 *   Deliver to (name) | Delivery phone | Address line 1 | Address line 2 | City | State | PIN code |
 *   Mode | Current Status |
 *   Voucher Code | Voucher PIN | Voucher Provider | Tracking Number | Tracking URL | New Status |
 *   Dispatch date | Delivery date
 *
 * The columns up to Current Status are the locked context the ops user reads (Outlet ID + Phone added
 * 2026-11-24 — ignored on upload, like the other context columns); the last eight
 * are blank fill columns. `Order Number` is the row key. `Voucher PIN` is OPTIONAL (card number
 * + PIN gift cards only) and text-formatted so a leading-zero PIN survives Excel; the parser is
 * header-based, so a sheet downloaded before a column existed still uploads unchanged.
 *
 * New Status (2026-11-30) carries an Excel drop-down list of the statuses (a WARNING-style validation:
 * the upload also accepts any case and the "In transit" alias, so a typed value is never blocked in
 * Excel — the server validates loudly). Dispatch date / Delivery date (owner: any past date) are
 * date-formatted fill columns; see resolveStepDates for their rules.
 *
 * Outlet name / Owner name + the seven DELIVERY columns (added 2026-11-24, between Redeemed on and
 * Mode) are READ-ONLY info for shipping physical gifts — never read on upload. Delivery cells are
 * filled for PHYSICAL_GIFT rows only (blank for voucher / cash rows) and only for a caller who may
 * manage orders. Phone / Delivery phone / PIN code are TEXT cells (leading zeros survive). A physical
 * order with neither an address line nor a PIN gets MISSING_ADDRESS_TEXT in Address line 1.
 * `Client` (read-only, right after Order Number) names the tenant — an un-assumed owner's sheet
 * mixes tenants. A second "Read me" sheet says which columns are applied, what each status means and
 * which current status it is allowed from; the parser reads only the FIRST sheet.
 *
 * The template is built with exceljs (SheetJS community edition cannot write data validation); the
 * upload is still parsed with SheetJS.
 */

import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { cellSafe } from '../common/xlsx';
import { istDateKey, istDateTimeCell, IST_OFFSET_MIN } from '../common/ist-date';
import { FORWARD_ORDER_CHAIN, allowedNextStatuses, statusesAllowedInto } from './order-status-edges';

// ── Column headers (the canonical template shape) ─────────────────────────────

export const FULFILMENT_KEY_COL = 'Order Number';

/**
 * Most data rows one upload may carry (owner 2026-12-01). The upload runs inside ONE HTTP request; tenant
 * hosts pass through the Cloudflare Worker (~100 s origin limit), and a jump row costs ~100–160 ms, so a
 * bigger sheet risks the user losing the result screen. Tune after timing on staging. The platform help
 * text mirrors it (platform/src/components/admin/FulfilmentUploadNotices.tsx FULFILMENT_MAX_ROWS).
 */
export const FULFILMENT_MAX_ROWS = 500;

/** 400 for an upload over FULFILMENT_MAX_ROWS — nothing is written. */
export function tooManyRowsMessage(n: number): string {
  return `This sheet has ${n} rows. Upload at most ${FULFILMENT_MAX_ROWS} rows at a time — split the sheet and upload each part.`;
}
export const FULFILMENT_SHEET = 'Fulfilment';
export const DISPATCH_DATE_COL = 'Dispatch date';
export const DELIVERY_DATE_COL = 'Delivery date';

export const FULFILMENT_COLS = [
  'Order Number',
  'Client',
  'Reward',
  'Outlet ID',
  'Phone',
  'Redeemed on (IST)',
  'Outlet name',
  'Owner name',
  'Deliver to (name)',
  'Delivery phone',
  'Address line 1',
  'Address line 2',
  'City',
  'State',
  'PIN code',
  'Mode',
  'Current Status',
  'Voucher Code',
  'Voucher PIN',
  'Voucher Provider',
  'Tracking Number',
  'Tracking URL',
  'New Status',
  DISPATCH_DATE_COL,
  DELIVERY_DATE_COL,
] as const;

/** Column widths, in FULFILMENT_COLS order. */
const FULFILMENT_COL_WIDTHS: Record<(typeof FULFILMENT_COLS)[number], number> = {
  'Order Number': 22,
  Client: 18,
  Reward: 28,
  'Outlet ID': 16,
  Phone: 14,
  'Redeemed on (IST)': 18,
  'Outlet name': 24,
  'Owner name': 20,
  'Deliver to (name)': 20,
  'Delivery phone': 14,
  'Address line 1': 32,
  'Address line 2': 24,
  City: 16,
  State: 16,
  'PIN code': 10,
  Mode: 14,
  'Current Status': 16,
  'Voucher Code': 22,
  'Voucher PIN': 14,
  'Voucher Provider': 18,
  'Tracking Number': 20,
  'Tracking URL': 28,
  'New Status': 16,
  [DISPATCH_DATE_COL]: 14,
  [DELIVERY_DATE_COL]: 14,
};

/** Fill columns that must be TEXT cells (a number cell has already lost leading zeros / digits). */
export const TEXT_FILL_COLS = ['Voucher Code', 'Voucher PIN'] as const;

/** Read-only context columns written as TEXT cells (leading zeros / long digits must survive). */
export const TEXT_CONTEXT_COLS = ['Phone', 'Delivery phone', 'PIN code'] as const;

/**
 * The date fill columns. They are TEXT columns (like the voucher code): typed "05-11-2026" stays the text
 * DD-MM-YYYY whatever Excel's locale (an en-US Excel would otherwise read it as 11 May). A real Excel date
 * cell pasted in is still accepted (its serial number).
 */
export const DATE_FILL_COLS = [DISPATCH_DATE_COL, DELIVERY_DATE_COL] as const;

/** Redemption modes settled by the payout upload — never moved from this sheet. */
export const CASH_MODES: readonly string[] = ['UPI', 'BANK_TRANSFER'];

/** Delivery address for a PHYSICAL_GIFT order (RedemptionOrder.delivery*). Read-only context. */
export interface FulfilmentDelivery {
  name?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}

/** Written in Address line 1 for a PHYSICAL_GIFT order with neither an address line nor a PIN. */
export const MISSING_ADDRESS_TEXT = 'MISSING — no delivery address on file';

// ── Statuses (New Status column) ──────────────────────────────────────────────

/**
 * The New Status drop-down, in workflow order. CONFIRMED is not offered (no edge leads INTO it; a
 * typed CONFIRMED on a CONFIRMED order is still accepted as "no change").
 */
export const FULFILMENT_STATUS_CHOICES = [
  'PROCESSING',
  'DISPATCHED',
  'DELIVERED',
  'CANCELLED',
  'FAILED',
  'RETURNED',
] as const;

/** Every status word the upload accepts (the choices + CONFIRMED for an unchanged CONFIRMED order). */
const ACCEPTED_STATUS_WORDS = new Set<string>(['CONFIRMED', ...FULFILMENT_STATUS_CHOICES]);

/** Aliases (compared after trim + upper-case + collapsing spaces / hyphens / underscores). */
const STATUS_ALIASES: Record<string, string> = {
  'IN TRANSIT': 'DISPATCHED',
  TRANSIT: 'DISPATCHED',
};

/** What each status means, for the Read me table. */
const STATUS_MEANING: Record<string, string> = {
  PROCESSING: 'Being prepared / bought — not yet sent.',
  DISPATCHED: 'Sent: handed to the courier or vendor ("In transit" is accepted for this). Sets the dispatch date.',
  DELIVERED: 'Received by the outlet / the voucher code handed over. Sets the delivery date (counts for 194R TDS). A digital voucher needs its code first.',
  CANCELLED: 'Cancelled before it was sent. Points are refunded. Not allowed once a voucher code is issued.',
  FAILED: 'Could not be fulfilled. Points are refunded. Not allowed once a voucher code is issued.',
  RETURNED: 'Came back / reversed. Points are refunded and the order no longer counts as delivered. Not allowed once a voucher code is issued.',
};

export type NormalisedStatus = { status: string } | { error: string };

/** The valid-words hint used in every unknown-status message. */
export const VALID_STATUS_HINT = `${FULFILMENT_STATUS_CHOICES.join(', ')} ("In transit" = DISPATCHED)`;

/**
 * Lenient New Status input: trimmed, any case, "In transit" / "Transit" / "In-transit" → DISPATCHED.
 * An unknown value's error lists the valid words.
 */
export function normaliseNewStatus(raw: string): NormalisedStatus {
  const key = raw.trim().toUpperCase().replace(/[\s_-]+/g, ' ');
  const status = STATUS_ALIASES[key] ?? key;
  if (ACCEPTED_STATUS_WORDS.has(status)) return { status };
  return { error: `Unknown New Status "${raw.trim()}" — use one of: ${VALID_STATUS_HINT}` };
}

export type StepPlan =
  /** `steps` = the transitions to apply in order; empty when the order is already in the target status. */
  | { steps: string[]; sameStatus: boolean }
  | { error: string };

/** Forward-chain targets reachable from `from` by a one-upload jump (beyond the direct edges). */
function forwardJumpTargets(from: string): string[] {
  const chain = FORWARD_ORDER_CHAIN as readonly string[];
  const i = chain.indexOf(from);
  return i === -1 ? [] : chain.slice(i + 1);
}

/** The words for "what can this order move to" — direct edges + forward jump targets, de-duplicated. */
export function reachableTargets(from: string): string[] {
  const out: string[] = [];
  for (const s of [...forwardJumpTargets(from), ...allowedNextStatuses(from)]) if (!out.includes(s)) out.push(s);
  return out;
}

/**
 * The status steps one sheet row asks for.
 *  - target === current → no step (the service keeps the idempotent "no change" path);
 *  - target further along CONFIRMED → PROCESSING → DISPATCHED → DELIVERED → every intermediate step, in order;
 *  - any other allowed edge (CANCELLED / FAILED / RETURNED …) → that single step;
 *  - anything else (backward / unreachable) → an error naming the current status and the allowed next steps.
 * The guarded transitionOrder re-checks every step; this only plans.
 */
export function planStatusSteps(current: string, target: string): StepPlan {
  if (current === target) return { steps: [], sameStatus: true };
  const chain = FORWARD_ORDER_CHAIN as readonly string[];
  const ci = chain.indexOf(current);
  const ti = chain.indexOf(target);
  if (ci !== -1 && ti > ci) return { steps: chain.slice(ci + 1, ti + 1), sameStatus: false };
  if (allowedNextStatuses(current).includes(target)) return { steps: [target], sameStatus: false };
  const next = reachableTargets(current);
  return {
    error:
      next.length === 0
        ? `Can't move this order to ${target}: it is ${current}, a final status — no further change is possible`
        : `Can't move this order to ${target}: it is ${current}; from ${current} it can only go to ${next.join(', ')}`,
  };
}

// ── Dates (Dispatch date / Delivery date) ─────────────────────────────────────

const IST_OFFSET_MS = IST_OFFSET_MIN * 60_000;
/** The deterministic time stored for a past date: 12:00 IST (then clamped — see resolveStepDates). */
const PAST_DAY_HOUR_IST = 12;

/** 'YYYY-MM-DD' → 'DD-MM-YYYY' (the sheet / message format). */
export function formatDayKey(key: string): string {
  const [y, m, d] = key.split('-');
  return `${d}-${m}-${y}`;
}

function validDayKey(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * A Dispatch / Delivery date cell → an IST calendar-day key 'YYYY-MM-DD'.
 * Accepts an Excel date cell (a serial number — SheetJS reads it RAW — or a JS Date), or text
 * DD-MM-YYYY (also DD/MM/YYYY, DD.MM.YYYY) or YYYY-MM-DD. Blank → undefined. Anything else → null.
 */
export function parseSheetDate(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number') {
    // Excel 1900 date system: serial 1 = 1900-01-01; the integer part is the calendar day (no time zone).
    if (!Number.isFinite(v) || v < 1 || v > 2_958_465) return null;
    const ms = Math.round((Math.floor(v) - 25_569) * 86_400_000); // 25569 = 1970-01-01
    const d = new Date(ms);
    return validDayKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return istDateKey(v);
  }
  const s = String(v).trim();
  if (s === '') return undefined;
  let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return validDayKey(Number(m[3]), Number(m[2]), Number(m[1]));
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return validDayKey(Number(m[1]), Number(m[2]), Number(m[3]));
  return null;
}

/** The Indian financial year (Apr–Mar) label of a day key, e.g. '2026-03-28' → '2025-26'. */
export function fyLabelOfDayKey(key: string): string {
  const [y, m] = key.split('-').map(Number);
  const start = m < 4 ? y - 1 : y;
  return `${start}-${String(start + 1).slice(2)}`;
}

/** 12:00 IST of a day key, as a UTC instant. */
function istNoonOf(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, PAST_DAY_HOUR_IST, 0, 0, 0) - IST_OFFSET_MS);
}

const maxDate = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);
const minDate = (a: Date, b: Date) => (a.getTime() <= b.getTime() ? a : b);

/** The Indian FY quarter (1–4: Q1 Apr–Jun … Q4 Jan–Mar) of a day key. */
export function fyQuarterOfDayKey(key: string): 1 | 2 | 3 | 4 {
  const m = Number(key.split('-')[1]);
  return (m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4) as 1 | 2 | 3 | 4;
}
const QUARTER_MONTHS = { 1: 'Apr–Jun', 2: 'Jul–Sep', 3: 'Oct–Dec', 4: 'Jan–Mar' } as const;

/** Kinds of upload notices (applied rows the owner must still see), in display order. */
export const NOTICE_KINDS = [
  'PREVIOUS_FY_DELIVERY',
  'EARLIER_QUARTER_DELIVERY',
  'DISPATCH_FROM_DELIVERY_DATE',
  'NOTIFICATION_FAILED',
] as const;
export type FulfilmentNoticeKind = (typeof NOTICE_KINDS)[number];

export interface StepNotice {
  kind: FulfilmentNoticeKind;
  message: string;
}

/**
 * The TDS-period notices for a back-dated Delivery date (owner 2026-11-30): a date in an EARLIER
 * Indian FY than today → the previous-FY notice only; else a date in an EARLIER QUARTER of the current
 * FY → the quarter notice (that quarter's 194R TDS may already be filed). Same quarter → none.
 */
export function deliveryPeriodNotice(deliveryKey: string, todayKey: string): StepNotice | null {
  const fy = fyLabelOfDayKey(deliveryKey);
  const d = formatDayKey(deliveryKey);
  if (fy !== fyLabelOfDayKey(todayKey)) {
    return {
      kind: 'PREVIOUS_FY_DELIVERY',
      message: `Delivery date ${d} is in FY ${fy}, so this gift counts in FY ${fy} for 194R TDS. Check that year's TDS figures.`,
    };
  }
  const q = fyQuarterOfDayKey(deliveryKey);
  if (q < fyQuarterOfDayKey(todayKey)) {
    return {
      kind: 'EARLIER_QUARTER_DELIVERY',
      message: `Delivery date ${d} is in Q${q} (${QUARTER_MONTHS[q]}) of FY ${fy} — check whether that quarter's 194R TDS is already filed.`,
    };
  }
  return null;
}

/** metadata.effectiveAtSource values for a back-dated step (status-history-effective.ts). */
export const EFFECTIVE_SOURCE = {
  SHEET: 'FULFILMENT_SHEET',
  FROM_DISPATCH: 'INHERITED_FROM_DISPATCH_DATE',
  FROM_DELIVERY: 'INHERITED_FROM_DELIVERY_DATE',
} as const;

export interface StepDateInput {
  /** The steps this row applies, in order (planStatusSteps). */
  steps: readonly string[];
  /** The order's status before the row. */
  currentStatus: string;
  /** Day keys from the sheet (parseSheetDate), undefined = blank. */
  dispatchDate?: string;
  deliveryDate?: string;
  /**
   * The earliest instant a back-dated step may take: the order's LATEST existing status time (its
   * effective time — metadata.effectiveAt, else createdAt — of the newest history row, incl. the
   * CONFIRMED / OTP row), never earlier than the redemption. `status` names that row (null = redemption).
   */
  floor: { at: Date; status: string | null };
  /** The order's stored stamps (a date for a step already done must match them). */
  existingDispatchedAt: Date | null;
  existingDeliveredAt: Date | null;
  now: Date;
}

export type StepDatePlan =
  | {
      /** Per step: the back-dated instant to stamp; absent = "now" (the step happens at upload time). */
      effectiveAt: Partial<Record<string, Date>>;
      /** Per back-dated step: where its date came from (EFFECTIVE_SOURCE). */
      effectiveSource: Partial<Record<string, string>>;
      /** Per step: owner-visible notices, shown in the upload result once the ROW succeeds. */
      notices: Partial<Record<string, StepNotice[]>>;
    }
  | { error: string };

/**
 * Dates for the steps of one row (owner decision 2026-11-30: any past date).
 *
 * Rules (each breach is a ROW ERROR — the row is not applied):
 *  - a date applies when its step happens in THIS row (Dispatch date ⇒ the row moves the order to
 *    DISPATCHED, Delivery date ⇒ to DELIVERED). A date for a step that is ALREADY done is accepted only
 *    when it is the saved date (IST day) — a re-upload is a no-op; a different one names the saved date.
 *    A date for a step that neither happens nor happened is an error — never silently ignored;
 *  - not before the order's latest existing status time (floor), not after today (IST);
 *  - Delivery date not before the dispatch date (this row's, else the order's stored dispatchedAt).
 *
 * Timestamps: today → now. A past day → 12:00 IST, clamped to no earlier than the floor (and, for
 * delivery, the dispatch instant) and no later than now — the clamp never changes the day. A step of a
 * jump with no date of its own takes the instant of the NEXT dated step of the same row (recorded as
 * INHERITED_FROM_*); a step with nothing dated after it happens now.
 *
 * Notices (allowed, but shown): a DISPATCHED step stamped from the Delivery date, and a Delivery date in an
 * earlier FY (or an earlier quarter of this FY) than today.
 */
export function resolveStepDates(input: StepDateInput): StepDatePlan {
  const { steps, currentStatus, floor, existingDispatchedAt, existingDeliveredAt, now } = input;
  let { dispatchDate, deliveryDate } = input;
  const empty = { effectiveAt: {}, effectiveSource: {}, notices: {} };
  if (!dispatchDate && !deliveryDate) return empty; // every step happens now
  const has = (s: string) => steps.includes(s);
  const target = steps.length ? steps[steps.length - 1] : null;
  const where = target ? `this row moves it ${currentStatus} → ${target}` : `this row does not change its status (${currentStatus})`;

  // A date for a step this row does NOT perform: fine only when it repeats the saved date.
  const alreadyDone = (label: string, step: string, key: string, saved: Date | null): string | null | undefined => {
    if (saved) {
      const savedKey = istDateKey(saved);
      return savedKey === key ? null : `${label} already saved as ${formatDayKey(savedKey)}; it can't be changed from the sheet`;
    }
    return `${label} applies only when the status moves to ${step} in this row, but ${where} — clear the ${label}`;
  };
  if (dispatchDate && !has('DISPATCHED')) {
    const e = alreadyDone(DISPATCH_DATE_COL, 'DISPATCHED', dispatchDate, existingDispatchedAt);
    if (e) return { error: e };
    dispatchDate = undefined; // the saved date, repeated — no change
  }
  if (deliveryDate && !has('DELIVERED')) {
    const e = alreadyDone(DELIVERY_DATE_COL, 'DELIVERED', deliveryDate, existingDeliveredAt);
    if (e) return { error: e };
    deliveryDate = undefined;
  }
  if (!dispatchDate && !deliveryDate) return empty;

  const todayKey = istDateKey(now);
  const floorKey = istDateKey(floor.at);
  for (const [label, key] of [[DISPATCH_DATE_COL, dispatchDate], [DELIVERY_DATE_COL, deliveryDate]] as const) {
    if (!key) continue;
    if (key > todayKey) return { error: `${label} ${formatDayKey(key)} is in the future (today is ${formatDayKey(todayKey)})` };
    if (key < floorKey) {
      return {
        error: floor.status
          ? `${label} ${formatDayKey(key)} is before the order's last status change (${floor.status} on ${formatDayKey(floorKey)})`
          : `${label} ${formatDayKey(key)} is before the order was redeemed (${formatDayKey(floorKey)})`,
      };
    }
  }
  if (deliveryDate) {
    const dispatchRef = dispatchDate ?? (!has('DISPATCHED') && existingDispatchedAt ? istDateKey(existingDispatchedAt) : undefined);
    if (dispatchRef && deliveryDate < dispatchRef) {
      return { error: `${DELIVERY_DATE_COL} ${formatDayKey(deliveryDate)} is before the dispatch date ${formatDayKey(dispatchRef)}` };
    }
  }

  /** A past day key → its deterministic instant within [lower, now]; today → undefined ("now"). */
  const instantFor = (key: string, lower: Date): Date | undefined =>
    key === todayKey ? undefined : minDate(maxDate(istNoonOf(key), lower), now);

  const dispatchAt = dispatchDate ? instantFor(dispatchDate, floor.at) : undefined;
  const deliveryLower =
    dispatchAt ?? (!has('DISPATCHED') && existingDispatchedAt ? maxDate(existingDispatchedAt, floor.at) : floor.at);
  const deliveryAt = deliveryDate ? instantFor(deliveryDate, deliveryLower) : undefined;

  const effectiveAt: Partial<Record<string, Date>> = {};
  const effectiveSource: Partial<Record<string, string>> = {};
  const notices: Partial<Record<string, StepNotice[]>> = {};
  const explicit: Partial<Record<string, { key?: string; at?: Date }>> = {
    DISPATCHED: { key: dispatchDate, at: dispatchAt },
    DELIVERED: { key: deliveryDate, at: deliveryAt },
  };

  // Walk backwards: a dateless step inherits the instant of the next dated step of this row.
  let carry: Date | undefined;
  let carrySource: string | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    const own = explicit[s];
    if (own?.key) {
      carry = own.at; // undefined for "today" → this and earlier dateless steps happen now
      carrySource = s === 'DELIVERED' ? EFFECTIVE_SOURCE.FROM_DELIVERY : EFFECTIVE_SOURCE.FROM_DISPATCH;
      if (own.at) {
        effectiveAt[s] = own.at;
        effectiveSource[s] = EFFECTIVE_SOURCE.SHEET;
      }
      continue;
    }
    if (carry) {
      effectiveAt[s] = carry;
      effectiveSource[s] = carrySource!;
      if (s === 'DISPATCHED' && carrySource === EFFECTIVE_SOURCE.FROM_DELIVERY && deliveryDate) {
        (notices[s] ??= []).push({ kind: 'DISPATCH_FROM_DELIVERY_DATE', message: formatDayKey(deliveryDate) });
      }
    }
  }

  if (deliveryDate) {
    const n = deliveryPeriodNotice(deliveryDate, todayKey);
    if (n) (notices.DELIVERED ??= []).push(n);
  }
  return { effectiveAt, effectiveSource, notices };
}

// ── Read me sheet ─────────────────────────────────────────────────────────────

/** The "Read me" sheet (second sheet — the parser only reads the FIRST sheet). */
export const FULFILMENT_README_SHEET = 'Read me';
export const FULFILMENT_README_LINES = [
  'How this sheet works',
  '',
  'Only these columns are SAVED when you upload: Voucher Code, Voucher PIN, Voucher Provider, Tracking Number, Tracking URL, New Status, Dispatch date, Delivery date.',
  'Order Number identifies the order — do not change it.',
  'Every other column (Client, Reward, Outlet ID, Phone, Redeemed on, Outlet name, Owner name, Deliver to, Delivery phone, Address lines, City, State, PIN code, Mode, Current Status) is INFORMATION ONLY.',
  'Edits to the information columns are NOT saved. To correct a delivery address, fix it on the order, not in this sheet.',
  `"${MISSING_ADDRESS_TEXT}" in Address line 1 means the physical-gift order has no address — contact the outlet before shipping.`,
  'Keep the first sheet ("Fulfilment") first — only the first sheet is read on upload.',
  `Upload at most ${FULFILMENT_MAX_ROWS} rows at a time (rows with an Order Number or any value filled in). A bigger sheet is refused before anything is saved — split it and upload each part.`,
  '',
  'New Status',
  'Pick a status from the drop-down in the New Status column. Any capitals are fine and "In transit" means DISPATCHED — if Excel warns about a typed value, click Yes.',
  'Leave New Status BLANK to save only the voucher / tracking columns — the status does not change.',
  'Jump in one upload: a status further along CONFIRMED → PROCESSING → DISPATCHED → DELIVERED is reached step by step in the same upload (e.g. CONFIRMED → DELIVERED records PROCESSING, then DISPATCHED, then DELIVERED). Every step is checked as if done by hand, and the whole jump is checked BEFORE anything is saved — if the final status is not possible (e.g. a digital voucher with no code), nothing changes and the row is listed under Row errors.',
  'For a jump, the outlet gets one message for the last status reached (none if it only reaches PROCESSING). If a jump stops part-way, the message is for the status it stopped at.',
  'If an upload is interrupted, re-upload the same sheet — rows already done are skipped and part-moved rows continue.',
  'If another upload or user changes the order at the same moment, the row stops where it got to and is listed under Row errors with where it stopped — re-check the order and re-upload that row.',
  'CANCELLED, FAILED and RETURNED are single steps — they must be allowed from the order\'s Current Status (table below).',
  'Cash orders (Mode UPI or BANK_TRANSFER) cannot be moved from this sheet — they are settled by the payout upload. Leave their New Status blank.',
  '',
  'Dispatch date / Delivery date (optional — type the date as DD-MM-YYYY, e.g. 28-11-2026)',
  'Blank = the moment you upload. A date is used only when that step happens in this row: Dispatch date when the status moves to DISPATCHED, Delivery date when it moves to DELIVERED (also inside a jump).',
  'A date for a step that is already done must be the date already saved (re-uploading the same sheet changes nothing); a different date is a row error — saved dates can\'t be changed from the sheet. A date for a step that neither happens in the row nor has happened is a row error.',
  'A date may not be before the order\'s last status change (or its redemption), nor after today. The Delivery date may not be before the dispatch date (this row\'s, or the order\'s saved dispatch).',
  'A past date is recorded at 12:00 noon IST that day (never earlier than the order\'s last status change, never later than now). In a jump, steps without their own date take the next date given in the row (e.g. only a Delivery date → dispatch is recorded on that date too, and the result says so).',
  'A Delivery date in an earlier financial year (Apr–Mar), or in an earlier quarter of this financial year, is allowed — but the result lists it so the 194R TDS for that year / quarter can be checked.',
  '',
] as const;

/** The status table on the Read me sheet: status | what it means | allowed from (current status). */
export const FULFILMENT_STATUS_TABLE_HEADER = ['Status', 'What it means', 'Allowed when Current Status is'] as const;

export function fulfilmentStatusTableRows(): string[][] {
  const chain = FORWARD_ORDER_CHAIN as readonly string[];
  return FULFILMENT_STATUS_CHOICES.map((s) => {
    const direct = statusesAllowedInto(s);
    const ti = chain.indexOf(s);
    // Earlier forward-chain statuses reach it by the one-upload jump.
    const viaJump = ti > 0 ? chain.slice(0, ti).filter((c) => !direct.includes(c)) : [];
    const from = [direct.join(', '), viaJump.length ? `(in one upload also from ${viaJump.join(', ')})` : '']
      .filter(Boolean)
      .join(' ');
    return [s, STATUS_MEANING[s] ?? '', from];
  });
}

/** Row error for a filled row whose Order Number is blank. */
export const BLANK_ORDER_NUMBER_MESSAGE =
  'Order Number is blank but the row has values to save — put the Order Number back (copy it from the downloaded sheet) and re-upload';

/** Row error for a Voucher Code / PIN cell Excel stored as a number. */
export const VOUCHER_CELL_NUMBER_MESSAGE =
  'Voucher Code/PIN must be entered as text — format the column as Text and re-type it';

// ── Template build ────────────────────────────────────────────────────────────

/** Minimal order shape the template needs (the locked context columns). */
export interface FulfilmentTemplateRow {
  orderNumber: string;
  /** Client display name (falls back to the clientId) — an un-assumed owner's sheet mixes tenants. */
  client?: string;
  reward: string;
  /** The partner's primary outlet code ('' when none). Read-only context. */
  outletCode?: string;
  /** The partner's registered mobile ('' when none). Read-only context. */
  phone?: string;
  /** When the partner placed the redemption (RedemptionOrder.createdAt) — shown in IST. */
  redeemedAt?: Date | null;
  /** The partner's primary outlet name (falls back to the business name). Read-only context. */
  outletName?: string;
  /** The outlet / partner owner name. Read-only context. */
  ownerName?: string;
  /**
   * Delivery address — set ONLY for a PHYSICAL_GIFT order AND a caller who may manage orders;
   * omitted → the delivery cells stay blank.
   */
  delivery?: FulfilmentDelivery | null;
  mode: string;
  currentStatus: string;
}

const colLetter = (label: (typeof FULFILMENT_COLS)[number]) =>
  XLSX.utils.encode_col(FULFILMENT_COLS.indexOf(label));

/**
 * Build a downloadable .xlsx of orders awaiting fulfilment. The fill columns
 * (voucher / tracking / New Status / dates) are emitted blank for the ops user.
 */
export async function buildFulfilmentTemplateBuffer(orders: FulfilmentTemplateRow[]): Promise<Buffer> {
  const dataRows = orders.map((o) => [
    o.orderNumber,
    o.client ?? '',
    o.reward,
    o.outletCode ?? '',
    o.phone ?? '',
    o.redeemedAt ? istDateTimeCell(o.redeemedAt) : '',
    o.outletName ?? '',
    o.ownerName ?? '',
    o.delivery?.name ?? '',
    o.delivery?.phone ?? '',
    // No silent missing address: a physical order (delivery set) with neither a line nor a PIN.
    o.delivery && !o.delivery.addressLine1?.trim() && !o.delivery.pincode?.trim()
      ? MISSING_ADDRESS_TEXT
      : (o.delivery?.addressLine1 ?? ''),
    o.delivery?.addressLine2 ?? '',
    o.delivery?.city ?? '',
    o.delivery?.state ?? '',
    o.delivery?.pincode ?? '',
    o.mode,
    o.currentStatus,
    '', // Voucher Code
    '', // Voucher PIN (optional)
    '', // Voucher Provider
    '', // Tracking Number
    '', // Tracking URL
    '', // New Status
    null, // Dispatch date
    null, // Delivery date
  ]);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(FULFILMENT_SHEET);
  ws.columns = FULFILMENT_COLS.map((label) => ({ width: FULFILMENT_COL_WIDTHS[label] }));
  // Column formats are set BEFORE the rows are added (each new cell inherits its column's format) and
  // also apply to blank cells below the data. Text: Excel would otherwise turn "0123" into the number 123,
  // or a 16-digit card number into 6.001E+15 with its last digits zeroed.
  for (const label of [...TEXT_FILL_COLS, ...TEXT_CONTEXT_COLS]) {
    ws.getColumn(FULFILMENT_COLS.indexOf(label) + 1).numFmt = '@';
  }
  for (const label of DATE_FILL_COLS) {
    ws.getColumn(FULFILMENT_COLS.indexOf(label) + 1).numFmt = '@';
  }
  // Formula-injection guard on every string cell (same cellSafe as aoaToSheetSafe).
  const safe = (c: string | null) => (typeof c === 'string' ? cellSafe(c) : c);
  ws.addRow(FULFILMENT_COLS.map((h) => safe(h)));
  for (const r of dataRows) ws.addRow(r.map(safe));
  // Header notes on the fill columns that have a format rule (the header text itself is the parser key).
  for (const label of DATE_FILL_COLS) {
    ws.getCell(`${colLetter(label)}1`).note = 'Optional. Type the date as DD-MM-YYYY (e.g. 28-11-2026). Blank = now. See the Read me tab.';
  }
  ws.getCell(`${colLetter('New Status')}1`).note =
    'Pick from the list. Blank = save voucher / tracking only. "In transit" and any capitals are accepted too.';

  // New Status drop-down on every order row — ONE range (W2:W<n+1>). WARNING style: a typed alias
  // ("In transit") or a different case is not blocked in Excel — the upload accepts both and refuses
  // anything else loudly. NOT set per cell: exceljs 4.4 sorts per-cell addresses as STRINGS (W10 < W2) and
  // then writes overlapping ranges (W10 + W2:W10), which Excel "repairs". `dataValidations` is untyped in
  // exceljs' d.ts, hence the narrow cast.
  // A sheet of ONLY cash orders gets no drop-down: no status can be set on them here (Read me).
  const allCash = orders.length > 0 && orders.every((o) => CASH_MODES.includes(o.mode));
  const statusCol = colLetter('New Status');
  const statusValidation: ExcelJS.DataValidation = {
    type: 'list',
    allowBlank: true,
    formulae: [`"${FULFILMENT_STATUS_CHOICES.join(',')}"`],
    showErrorMessage: true,
    errorStyle: 'warning',
    errorTitle: 'New Status',
    error: `Not a listed status. "In transit" and any capitals are also accepted — if that is what you typed, click Yes. Otherwise pick one of: ${FULFILMENT_STATUS_CHOICES.join(', ')} (or leave blank to save voucher / tracking only).`,
    showInputMessage: true,
    promptTitle: 'New Status',
    prompt: 'Blank = no status change. Further along the chain (e.g. DELIVERED) = every step in between is recorded too.',
  };
  if (!allCash) {
    const lastRow = Math.max(2, dataRows.length + 1);
    (ws as unknown as { dataValidations: { add(range: string, v: ExcelJS.DataValidation): void } }).dataValidations.add(
      `${statusCol}2:${statusCol}${lastRow}`,
      statusValidation,
    );
  }

  // SECOND sheet (never parsed — parseFulfilmentUploadBuffer reads only SheetNames[0]).
  const readme = wb.addWorksheet(FULFILMENT_README_SHEET);
  readme.columns = [{ width: 16 }, { width: 90 }, { width: 50 }];
  for (const line of FULFILMENT_README_LINES) readme.addRow([safe(line)]);
  readme.addRow(['Statuses']).font = { bold: true };
  readme.addRow([...FULFILMENT_STATUS_TABLE_HEADER]).font = { bold: true };
  for (const r of fulfilmentStatusTableRows()) {
    const row = readme.addRow(r.map(safe));
    row.alignment = { wrapText: true, vertical: 'top' };
  }
  readme.getRow(1).font = { bold: true };

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ── Upload parse ──────────────────────────────────────────────────────────────

/** One parsed fill row — all fill values normalised to undefined when blank. */
export interface ParsedFulfilmentRow {
  /** 1-based row number for user-facing error messages (1 = header). */
  rowIndex: number;
  orderNumber: string;
  voucherCode?: string;
  /** Optional card PIN (card number + PIN gift cards). */
  voucherPin?: string;
  voucherProvider?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  /** The target status the ops user wants to set, as typed (trimmed); blank = no status change. */
  newStatus?: string;
  /** Dispatch date as an IST day key 'YYYY-MM-DD' (blank → undefined). */
  dispatchDate?: string;
  /** Delivery date as an IST day key 'YYYY-MM-DD' (blank → undefined). */
  deliveryDate?: string;
  /**
   * A parse-level problem with this row (e.g. a Voucher Code / PIN cell stored as a NUMBER, or an
   * unreadable date): the caller collects it as a row error and does NOT apply the row.
   */
  error?: string;
}

export interface ParseFulfilmentResult {
  rows: ParsedFulfilmentRow[];
}

/**
 * Parse an uploaded fulfilment .xlsx. Rejects (throws) a non-template / wrong
 * shape: a missing `Order Number` header or a sheet with no data rows (<2 rows)
 * — matching the P4 parser's non-template rejection.
 *
 * Rows whose `Order Number` cell is blank are skipped (trailing empty rows).
 */
export function parseFulfilmentUploadBuffer(buffer: Buffer | ArrayBuffer): ParseFulfilmentResult {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  if (wb.SheetNames.length === 0) {
    throw new Error('Unrecognized file: no worksheet found');
  }
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rawAoa = XLSX.utils.sheet_to_json<(string | number | boolean | Date | null | undefined)[]>(ws, {
    header: 1,
    defval: null,
    // RAW cell values (explicit, it is the default): a number cell stays a JS number so the
    // Voucher Code / PIN number-cell check below can tell it from a text cell, and a date cell
    // arrives as its Excel serial number (parseSheetDate).
    raw: true,
  });

  // A valid template always has the header row plus at least one data row.
  if (rawAoa.length < 2) {
    throw new Error(
      'Unrecognized file: expected the fulfilment template (missing header / data rows)',
    );
  }

  const headerRow = (rawAoa[0] as (string | number | null)[]).map((c) =>
    String(c ?? '').trim(),
  );
  const idxOf = (label: string) => headerRow.indexOf(label);

  const orderCol = idxOf(FULFILMENT_KEY_COL);
  if (orderCol === -1) {
    throw new Error(`Unrecognized template: missing the required "${FULFILMENT_KEY_COL}" column`);
  }

  const voucherCodeCol = idxOf('Voucher Code');
  const voucherPinCol = idxOf('Voucher PIN');
  const voucherProviderCol = idxOf('Voucher Provider');
  const trackingNumberCol = idxOf('Tracking Number');
  const trackingUrlCol = idxOf('Tracking URL');
  const newStatusCol = idxOf('New Status');
  const dispatchDateCol = idxOf(DISPATCH_DATE_COL);
  const deliveryDateCol = idxOf(DELIVERY_DATE_COL);

  const rows: ParsedFulfilmentRow[] = [];

  for (let ri = 1; ri < rawAoa.length; ri++) {
    const row = rawAoa[ri] as (string | number | boolean | Date | null | undefined)[];
    if (!row || row.every((c) => c === null || c === undefined || String(c).trim() === '')) {
      continue; // fully-blank row
    }

    const cell = (ci: number): string | undefined => {
      if (ci < 0 || ci >= row.length) return undefined;
      const v = String(row[ci] ?? '').trim();
      return v === '' ? undefined : v;
    };

    const orderNumber = cell(orderCol);
    if (!orderNumber) {
      // A row with NO key but a fill value would be silently dropped — refuse it loudly instead. Rows with
      // only information-column text (or nothing) are still skipped.
      const fillCols = [voucherCodeCol, voucherPinCol, voucherProviderCol, trackingNumberCol, trackingUrlCol, newStatusCol, dispatchDateCol, deliveryDateCol];
      if (fillCols.some((ci) => cell(ci) !== undefined)) {
        rows.push({ rowIndex: ri + 1, orderNumber: '', error: BLANK_ORDER_NUMBER_MESSAGE });
      }
      continue;
    }

    // sheet_to_json is read RAW (the default), so a numeric cell arrives as a JS number while a
    // text cell (incl. a text-formatted "0123") arrives as a string. A number in the code / PIN
    // column means Excel already converted it (leading zeros dropped, long numbers rounded) — the
    // value can't be trusted, so the row is refused rather than issuing a corrupted voucher.
    const isNumberCell = (ci: number) => ci >= 0 && ci < row.length && typeof row[ci] === 'number';
    if (isNumberCell(voucherCodeCol) || isNumberCell(voucherPinCol)) {
      rows.push({ rowIndex: ri + 1, orderNumber, error: VOUCHER_CELL_NUMBER_MESSAGE });
      continue;
    }

    // Dates: an unreadable value is a row error (never silently dropped).
    const dateAt = (ci: number) => (ci >= 0 && ci < row.length ? parseSheetDate(row[ci]) : undefined);
    const dispatchDate = dateAt(dispatchDateCol);
    const deliveryDate = dateAt(deliveryDateCol);
    const badDate =
      dispatchDate === null ? DISPATCH_DATE_COL : deliveryDate === null ? DELIVERY_DATE_COL : null;
    if (badDate) {
      const raw = cell(badDate === DISPATCH_DATE_COL ? dispatchDateCol : deliveryDateCol);
      rows.push({
        rowIndex: ri + 1,
        orderNumber,
        error: `${badDate} "${raw}" is not a date — use DD-MM-YYYY (e.g. 28-11-2026)`,
      });
      continue;
    }

    rows.push({
      rowIndex: ri + 1,
      orderNumber,
      voucherCode: cell(voucherCodeCol),
      voucherPin: cell(voucherPinCol),
      voucherProvider: cell(voucherProviderCol),
      trackingNumber: cell(trackingNumberCol),
      trackingUrl: cell(trackingUrlCol),
      newStatus: cell(newStatusCol),
      dispatchDate: dispatchDate ?? undefined,
      deliveryDate: deliveryDate ?? undefined,
    });
  }

  return { rows };
}
