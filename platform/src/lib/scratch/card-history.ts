/**
 * Scratch cards — Card History (old app `CardHistory.tsx`, SCRATCH-OLD-VS-NEW-UI.md §7): client types, fetch helpers
 * and pure plain-words helpers for
 *   GET /api/scratch/campaigns/:id/card-history?q=&clubId=&stage=&cursor=&limit=            (Cards tab)
 *   GET /api/scratch/campaigns/:id/card-history/actions?type=&person=&card=&clubId=&from=&to=&cursor=&limit=
 *                                                                                           (All actions tab)
 *   GET /api/scratch/campaigns/:id/card-history/:cardId                                      (one card's trail)
 * proxied to backend /v1/… (api/src/scratch/history/card-history.service.ts).
 *
 * The SERVER scopes and masks: SALES see only cards / actions that touch their team; once a card leaves the team they
 * see "With another team" / one "Moved to another team" step and nothing about the other team (owner decision A);
 * people outside the team come as "Outside your team"; SALES never receive an unrevealed amount, HO's remark or a
 * payout failure reason. This file only turns the answer into words.
 */
import { call, type FundResult } from '@/lib/fund';
import { amountLabel, HIDDEN_AMOUNT_LABEL, istDateTime } from '@/lib/scratch/reports';
import { outletListLabel } from './outlet-id';
import { isSideLevel } from '@/lib/zonal';

export type CardStage = 'IN_POOL' | 'HELD' | 'WITH_OUTLET' | 'SCRATCHED' | 'APPROVED' | 'REJECTED' | 'PAID' | 'PAYMENT_FAILED';
/** A row's stage: a real stage, or (SALES only) the card is now with another team / with a manager above them. */
export type CardRowStage = CardStage | 'OTHER_TEAM' | 'WITH_MANAGERS';
export const CARD_STAGES: CardStage[] = ['IN_POOL', 'HELD', 'WITH_OUTLET', 'SCRATCHED', 'APPROVED', 'REJECTED', 'PAID', 'PAYMENT_FAILED'];

export const STAGE_LABEL: Record<CardRowStage, string> = {
  IN_POOL: 'In the campaign pool',
  HELD: 'With a team member',
  WITH_OUTLET: 'With an outlet (not scratched)',
  SCRATCHED: 'Scratched — awaiting approval',
  APPROVED: 'Approved — not paid yet',
  REJECTED: 'Rejected',
  PAID: 'Paid',
  PAYMENT_FAILED: 'Payment failed',
  OTHER_TEAM: 'With another team',
  WITH_MANAGERS: 'Outside your team (with a manager above you)',
};
export const stageLabel = (s: string): string => STAGE_LABEL[s as CardRowStage] ?? s;
export const STAGE_TONE: Record<CardRowStage, 'default' | 'success' | 'warning' | 'danger' | 'info' | 'locked'> = {
  IN_POOL: 'default',
  HELD: 'info',
  WITH_OUTLET: 'info',
  SCRATCHED: 'warning',
  APPROVED: 'locked',
  REJECTED: 'danger',
  PAID: 'success',
  PAYMENT_FAILED: 'danger',
  OTHER_TEAM: 'default',
  WITH_MANAGERS: 'default',
};

export interface CardPerson {
  id: string;
  name: string;
  employeeCode: string | null;
  levelCode: string | null;
  /** The brand's name for the level (Bajaj: "ZH"). */
  levelLabel?: string | null;
  removed: boolean;
  /** Someone outside a sales viewer's team — no name / code / level sent. */
  outside?: boolean;
}

export interface CardHistoryRow {
  id: string;
  cardNumber: string;
  club: { id: string; name: string };
  status: string | null;
  stage: CardRowStage;
  /** SALES only: the card is now with another team — nothing else about it is sent. */
  otherTeam?: boolean;
  holder: CardPerson | null;
  outlet: { code: string; name: string | null } | null;
  ref: string | null;
  amountPaise: string | null;
  amountHidden: boolean;
  createdAt: string;
  lastChangedAt: string | null;
}

export interface CardHistoryPage {
  campaign: { id: string; name: string; code: string };
  scope: 'team' | 'all';
  seesAmounts: boolean;
  sort?: 'cardNumber';
  /** Sent with the first page only (null on "Load more" pages — keep the first page's figure). */
  total: number | null;
  items: CardHistoryRow[];
  nextCursor: string | null;
}

export type TrailEventType =
  | 'CREATED'
  | 'ALLOCATED'
  | 'RETRIEVED'
  | 'REDEEMED'
  | 'LINK_OPENED'
  | 'UPI_GIVEN'
  | 'SCRATCHED'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAYMENT_FILE'
  | 'PAID'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_RETURNED'
  | 'PAYMENT_CORRECTED'
  | 'OUTSIDE_TEAM'
  /** Gifsy admin deleted the (unpaid) redemption — the card went back to the rep (`returnedTo`). */
  | 'REDEMPTION_DELETED'
  /** Gifsy admin edited the redemption (mobile / outlet) — `changes` = plain lines like "Mobile 98xx… → 98xx…". */
  | 'REDEMPTION_EDITED';

/** OUTSIDE_TEAM wording: before the team got it · with the managers above the viewer · with another team. */
export type OutsideKind = 'BEFORE' | 'MANAGERS' | 'OTHER_TEAM';

export interface TrailEvent {
  type: TrailEventType;
  at: string;
  dateOnly: boolean;
  /** Show NO date or time (OUTSIDE_TEAM — the server sends no time of its own for it). */
  noTime?: boolean;
  by: string | null;
  from?: CardPerson | null;
  to?: CardPerson | null;
  route?: Array<CardPerson | null>;
  routeKnown?: boolean;
  batch?: { source: string; fileName: string | null };
  outlet?: { code: string; name: string | null };
  ref?: string;
  rep?: CardPerson | null;
  amountPaise?: string | null;
  amountHidden?: boolean;
  remark?: string | null;
  file?: string;
  utr?: string | null;
  paidOn?: string | null;
  reason?: string | null;
  outsideKind?: OutsideKind;
  /** REDEMPTION_DELETED: who the card went back to (null = not recorded). */
  returnedTo?: { name: string } | null;
  /** REDEMPTION_EDITED: the change lines, already in plain words from the server. */
  changes?: string[];
}

export interface CardHistoryDetail {
  campaign: { id: string; name: string; code: string };
  seesAmounts: boolean;
  card: CardHistoryRow;
  trail: TrailEvent[];
}

export interface CardHistoryFilters {
  q?: string;
  clubId?: string;
  stage?: CardStage | '';
}

// ── All actions ───────────────────────────────────────────────────────────────────────────────────────────────

export type CardActionType =
  | 'CREATED'
  | 'ALLOCATED'
  | 'RETRIEVED'
  | 'REDEEMED'
  | 'SCRATCHED'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAYMENT_FILE'
  | 'PAID'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_RETURNED'
  | 'PAYMENT_CORRECTED'
  | 'REDEMPTION_DELETED'
  | 'REDEMPTION_EDITED';
/** The two Gifsy-admin redemption fixes — offered in the filter only when the server lists them in `types`. */
export const GIFSY_FIX_ACTION_TYPES: CardActionType[] = ['REDEMPTION_DELETED', 'REDEMPTION_EDITED'];
export const CARD_ACTION_TYPES: CardActionType[] = [
  'CREATED',
  'ALLOCATED',
  'RETRIEVED',
  'REDEEMED',
  'SCRATCHED',
  'APPROVED',
  'REJECTED',
  'PAYMENT_FILE',
  'PAID',
  'PAYMENT_FAILED',
  'PAYMENT_RETURNED',
  'PAYMENT_CORRECTED',
];
export const ACTION_LABEL: Record<CardActionType, string> = {
  CREATED: 'Created',
  ALLOCATED: 'Given',
  RETRIEVED: 'Taken back',
  REDEEMED: 'Sent to outlet',
  SCRATCHED: 'Scratched',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  PAYMENT_FILE: 'In payment file',
  PAID: 'Paid',
  PAYMENT_FAILED: 'Payment failed',
  PAYMENT_RETURNED: 'Returned by the bank',
  PAYMENT_CORRECTED: 'Corrected to paid',
  REDEMPTION_DELETED: 'Deleted by Gifsy',
  REDEMPTION_EDITED: 'Edited by Gifsy',
};
export const actionLabel = (t: string): string => ACTION_LABEL[t as CardActionType] ?? t;

export type ActionParty =
  | { kind: 'PERSON'; person: CardPerson }
  | { kind: 'POOL' }
  | { kind: 'OUTLET'; code: string; name: string | null; ref: string | null }
  | { kind: 'FILE'; file: string }
  | { kind: 'NONE' };

export interface CardActionRow {
  key: string;
  at: string;
  type: CardActionType;
  card: { id: string; cardNumber: string };
  club: { id: string; name: string } | null;
  from: ActionParty;
  to: ActionParty;
  by: string | null;
  utr: string | null;
  /** e.g. "Deleted by Gifsy: wrong outlet" (REDEMPTION_DELETED / REDEMPTION_EDITED); absent/null otherwise. */
  note?: string | null;
}

export interface CardActionsPage {
  campaign: { id: string; name: string; code: string };
  scope: 'team' | 'all';
  /** The action types this viewer can see (SALES: no "Created"). */
  types: CardActionType[];
  items: CardActionRow[];
  nextCursor: string | null;
}

export interface CardActionFilters {
  type?: CardActionType | '';
  person?: string;
  card?: string;
  clubId?: string;
  from?: string;
  to?: string;
}

const enc = encodeURIComponent;
const C = (campaignId: string) => `/api/scratch/campaigns/${enc(campaignId)}/card-history`;

function qs(entries: Array<[string, string | number | null | undefined]>): string {
  const p = new URLSearchParams();
  for (const [k, v] of entries) {
    const s = v == null ? '' : String(v).trim();
    if (s) p.set(k, s);
  }
  const out = p.toString();
  return out ? `?${out}` : '';
}

/** Query string with only the filled filters. Pure. */
export function cardHistoryQuery(f: CardHistoryFilters, extra: { cursor?: string | null; limit?: number } = {}): string {
  return qs([['q', f.q], ['clubId', f.clubId], ['stage', f.stage], ['cursor', extra.cursor], ['limit', extra.limit]]);
}

export function cardActionsQuery(f: CardActionFilters, extra: { cursor?: string | null; limit?: number } = {}): string {
  return qs([['type', f.type], ['person', f.person], ['card', f.card], ['clubId', f.clubId], ['from', f.from], ['to', f.to], ['cursor', extra.cursor], ['limit', extra.limit]]);
}

const withSignal = <T,>(url: string, signal?: AbortSignal): Promise<FundResult<T>> => (signal ? call<T>(url, { signal }) : call<T>(url));

export const cardHistoryApi = {
  list: (campaignId: string, f: CardHistoryFilters, cursor?: string | null, signal?: AbortSignal) =>
    withSignal<CardHistoryPage>(`${C(campaignId)}${cardHistoryQuery(f, { cursor, limit: 25 })}`, signal),
  detail: (campaignId: string, cardId: string, signal?: AbortSignal) => withSignal<CardHistoryDetail>(`${C(campaignId)}/${enc(cardId)}`, signal),
  actions: (campaignId: string, f: CardActionFilters, cursor?: string | null, signal?: AbortSignal) =>
    withSignal<CardActionsPage>(`${C(campaignId)}/actions${cardActionsQuery(f, { cursor, limit: 50 })}`, signal),
};

// ── plain words ───────────────────────────────────────────────────────────────────────────────────────────────

export const POOL_LABEL = 'Campaign pool';
export const OUTSIDE_LABEL = 'Outside your team';

/** Shown to a sales user with nobody below them (the server refuses them too — old app: not ISR / VSR). */
/** The zonal admin (ZTMSE) whose zone is not set (the server refuses it with the same words). */
export const ZONE_NOT_SET_TEXT =
  'Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page. Card history shows your zone’s cards once it is set.';

export const LONE_REP_TEXT =
  'Card history is for managers and head office — you have nobody below you. Your own redemptions are under Transactions.';

export const NOT_DRAWN_LABEL = 'Not drawn yet (the value is drawn when the card is sent to an outlet)';
export const NOT_RECORDED_LABEL = 'Not recorded';

/** "Ravi (E12) · SO" · "… — removed from the team" · "Outside your team" · null ⇒ the campaign pool. Pure. */
export function personLabel(p: CardPerson | null | undefined): string {
  if (!p) return POOL_LABEL;
  if (p.outside) return OUTSIDE_LABEL;
  const code = p.employeeCode ? ` (${p.employeeCode})` : '';
  const level = p.levelLabel ?? p.levelCode;
  return `${p.name}${code}${level ? ` · ${level}` : ''}${p.removed ? ' — removed from the team' : ''}`;
}

/** "Campaign pool → Nina (E1) → Outside your team → Ravi (E2)". Pure. */
export const routeLabel = (route: Array<CardPerson | null>): string =>
  route.map((p) => (!p ? POOL_LABEL : p.outside ? OUTSIDE_LABEL : `${p.name}${p.employeeCode ? ` (${p.employeeCode})` : ''}`)).join(' → ');

/**
 * A card amount: the value; "Hidden until scratched" (server-masked, once the card is with an outlet); not drawn yet
 * (no outlet yet); "Not recorded" (with an outlet but no value stored). Pure.
 */
export function amountText(c: { amountPaise?: string | null; amountHidden?: boolean; outlet?: unknown; ref?: string | null }, withOutlet?: boolean): string {
  const hasOutlet = withOutlet ?? !!(c.outlet || c.ref);
  if (c.amountPaise != null) return amountLabel({ amountPaise: c.amountPaise, amountHidden: false });
  if (!hasOutlet) return NOT_DRAWN_LABEL;
  return c.amountHidden ? HIDDEN_AMOUNT_LABEL : NOT_RECORDED_LABEL;
}

/** A date that is only a DAY (the uploaded "paid on" date) — no made-up time. Pure. */
export function istDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
}

export const whenLabel = (e: Pick<TrailEvent, 'at' | 'dateOnly' | 'noTime'>): string => (e.noTime ? '' : e.dateOnly ? istDate(e.at) : istDateTime(e.at));

const outletText = (o: { code: string; name: string | null } | undefined) => (o ? (o.name ? `${o.name} (${o.code})` : o.code) : 'an outlet');

const ROUTE_NOT_RECORDED = 'The exact route was not recorded for this card — only who it came from and who got it.';

/**
 * One trail step in plain words: a title + detail lines (the "by …" line is added by the page). `internal` = the
 * viewer is head office / Gifsy / MIS (sales users are told what they cannot see). Pure.
 */
export function eventText(e: TrailEvent, opts: { internal?: boolean } = {}): { title: string; lines: string[] } {
  const internal = opts.internal !== false;
  const lines: string[] = [];
  switch (e.type) {
    case 'CREATED':
      return {
        title: 'Card created',
        lines: [e.batch?.source === 'EXCEL' ? (e.batch.fileName ? `Created from the file ${e.batch.fileName}.` : 'Created from an Excel file.') : 'Created in the portal.'],
      };
    case 'ALLOCATED': {
      if (e.routeKnown === false) lines.push(ROUTE_NOT_RECORDED);
      else if (e.route && e.route.length > 2) lines.push(`Passed through: ${routeLabel(e.route)}.`);
      return { title: `Given to ${personLabel(e.to)}`, lines: [`From ${personLabel(e.from)}.`, ...lines] };
    }
    case 'RETRIEVED': {
      if (e.routeKnown === false) lines.push(ROUTE_NOT_RECORDED);
      else if (e.route && e.route.length > 2) lines.push(`Went back through: ${routeLabel(e.route)}.`);
      // A zonal admin (ZTMSE) taking cards back in its zone: "Taken back by ZTMSE Tara (T1) from Ravi (E12)".
      if (e.to && !e.to.outside && isSideLevel(e.to.levelCode)) {
        const by = `${e.to.levelLabel || e.to.levelCode} ${e.to.name}${e.to.employeeCode ? ` (${e.to.employeeCode})` : ''}`;
        return { title: `Taken back by ${by} from ${personLabel(e.from)}`, lines: [`Now with ${personLabel(e.to)}.`, ...lines] };
      }
      return { title: `Taken back from ${personLabel(e.from)}`, lines: [e.to ? `Now with ${personLabel(e.to)}.` : 'Back in the campaign pool.', ...lines] };
    }
    case 'REDEEMED':
      lines.push(`Ref ${e.ref ?? '—'}${e.rep ? ` · redeemed by ${personLabel(e.rep)}` : ''}.`);
      lines.push(
        e.amountPaise != null
          ? `Prize value drawn: ${amountText(e, true)}.`
          : e.amountHidden
            ? 'Prize value: hidden until the outlet scratches.'
            : 'Prize value: not recorded.',
      );
      return { title: `Sent to outlet ${outletText(e.outlet)}`, lines };
    case 'LINK_OPENED':
      return { title: 'The outlet opened its link', lines };
    case 'UPI_GIVEN':
      return { title: 'The outlet gave its UPI ID', lines };
    case 'SCRATCHED':
      return { title: 'The outlet scratched the card', lines: [`Won ${amountText(e, true)}.`] };
    case 'APPROVED':
    case 'REJECTED':
      if (e.remark) lines.push(`Remark: ${e.remark}`);
      return { title: e.type === 'APPROVED' ? 'Approved for payment' : 'Rejected — will not be paid', lines };
    case 'PAYMENT_FILE':
      return { title: `Put in payment file ${e.file ?? ''}`.trim(), lines };
    case 'PAID':
      if (e.utr) lines.push(`UTR ${e.utr}`);
      if (e.paidOn) lines.push(`Paid on ${istDate(e.paidOn)}`);
      return { title: 'Paid to the outlet', lines: lines.length ? [lines.join(' · ') + '.'] : [] };
    case 'PAYMENT_FAILED':
      if (e.reason) lines.push(`Reason: ${e.reason}`);
      else if (!internal) lines.push('Reason visible to head office only.');
      if (e.utr) lines.push(`Returned UTR ${e.utr}`);
      return { title: `Payment failed${e.file ? ` (${e.file})` : ''}`, lines };
    case 'PAYMENT_RETURNED':
      if (e.utr) lines.push(`Returned UTR ${e.utr}`);
      if (e.reason) lines.push(`Reason: ${e.reason}`);
      else if (!internal) lines.push('Reason visible to head office only.');
      return { title: `Paid, then returned by the bank${e.file ? ` (${e.file})` : ''}`, lines };
    case 'PAYMENT_CORRECTED':
      if (e.utr) lines.push(`UTR ${e.utr}`);
      if (e.paidOn) lines.push(`Paid on ${istDate(e.paidOn)}`);
      if (e.reason) lines.push(`Why: ${e.reason}`);
      return { title: 'Payment failed earlier — corrected to paid', lines };
    case 'OUTSIDE_TEAM':
      if (e.outsideKind === 'BEFORE') return { title: 'Before it reached your team', lines: ['What happened before it came to your team is not shown.'] };
      if (e.outsideKind === 'MANAGERS') return { title: 'Outside your team', lines: ['With the managers above you — the details are not shown.'] };
      return { title: 'Moved to another team', lines: ['What happened to the card after it left your team is not shown.'] };
    case 'REDEMPTION_DELETED':
      if (e.returnedTo) lines.push(`Card went back to ${e.returnedTo.name}.`);
      if (e.ref) lines.push(`Ref ${e.ref}.`);
      return { title: `Deleted by Gifsy: ${e.reason?.trim() || 'no reason recorded'}`, lines };
    case 'REDEMPTION_EDITED':
      for (const c of e.changes ?? []) lines.push(c);
      if (e.ref) lines.push(`Ref ${e.ref}.`);
      return { title: `Edited by Gifsy: ${e.reason?.trim() || 'no reason recorded'}`, lines };
    default:
      return { title: String((e as { type: string }).type), lines };
  }
}

/** A From / To cell of the All-actions feed in words. Pure. */
export function partyLabel(p: ActionParty): string {
  switch (p.kind) {
    case 'PERSON':
      return personLabel(p.person);
    case 'POOL':
      return POOL_LABEL;
    case 'OUTLET':
      return `Outlet ${outletListLabel(p.name, p.code)}${p.ref ? ` · ${p.ref}` : ''}`;
    case 'FILE':
      return `Payment file ${p.file}`;
    default:
      return '—';
  }
}
