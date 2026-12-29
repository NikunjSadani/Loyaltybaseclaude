/**
 * The change history in plain words (plan §15). Pure.
 *
 * Every action and every saved field has its wording here. Something unknown gets a readable stand-in: never raw JSON, and
 * never a storage key, a hash or an internal id. A new action without wording does not compile; a new table column without
 * wording fails history-words.spec.ts.
 *
 * Dates stay ISO text and counts stay numbers; the screen formats them. Everything else is ready text.
 */
import { SPIN_CHANGE_ACTIONS, type SpinChangeAction } from '../core';

export const HISTORY_GROUPS = ['CLAIM', 'DELIVERY', 'LIST', 'SETUP', 'VIEW', 'MESSAGE'] as const;
export type HistoryGroup = (typeof HISTORY_GROUPS)[number];

export const ACTION_WORDS: Record<SpinChangeAction, { text: string; group: HistoryGroup }> = {
  CLAIM_EDIT: { text: 'Claim details changed', group: 'CLAIM' },
  CLAIM_CANCEL: { text: 'Claim cancelled', group: 'CLAIM' },
  CLAIM_SEND_BACK: { text: 'Claim sent back to the outlet', group: 'CLAIM' },
  CLAIM_CHECK: { text: 'Claim checked', group: 'CLAIM' },
  CLAIM_FILE_KEPT: { text: 'A save did not go through; its files wait for clean-up', group: 'CLAIM' },
  TERMS_REPLACED: { text: 'Terms and conditions accepted again', group: 'CLAIM' },
  PAN_PHOTO_VIEW: { text: 'Private file opened', group: 'VIEW' },
  CAMPAIGN_CREATE: { text: 'Campaign created', group: 'SETUP' },
  CAMPAIGN_EDIT: { text: 'Campaign changed', group: 'SETUP' },
  CAMPAIGN_DATES: { text: 'Campaign dates changed', group: 'SETUP' },
  CAMPAIGN_LIVE: { text: 'Campaign switched on', group: 'SETUP' },
  CAMPAIGN_PAUSE: { text: 'Campaign paused', group: 'SETUP' },
  CAMPAIGN_RESUME: { text: 'Campaign resumed', group: 'SETUP' },
  CAMPAIGN_CLOSE: { text: 'Campaign closed', group: 'SETUP' },
  CAMPAIGN_TAX: { text: 'Tax decision recorded', group: 'SETUP' },
  TIER_CREATE: { text: 'Tier added', group: 'SETUP' },
  TIER_EDIT: { text: 'Tier changed', group: 'SETUP' },
  RULE_CREATE: { text: 'Win chance and winner limit added', group: 'SETUP' },
  RULE_EDIT: { text: 'Win chance or winner limit changed', group: 'SETUP' },
  PRIZE_CREATE: { text: 'Gift added', group: 'SETUP' },
  PRIZE_EDIT: { text: 'Gift changed', group: 'SETUP' },
  PRIZE_RETIRE: { text: 'Gift no longer offered', group: 'SETUP' },
  LIST_UPLOAD: { text: 'Outlet list uploaded', group: 'LIST' },
  UPLOAD_DISCARD: { text: 'Outlet list upload discarded', group: 'LIST' }, // a delivery file: see actionWords
  ENTRY_EDIT: { text: 'Outlet changed', group: 'LIST' },
  ENTRY_SPINS: { text: 'Spins changed', group: 'LIST' },
  ENTRY_MOBILE: { text: 'Mobile changed', group: 'LIST' },
  ENTRY_LINK: { text: 'Linked to a registered outlet', group: 'LIST' },
  DISPATCH_CREATE: { text: 'Gift sent', group: 'DELIVERY' },
  DISPATCH_OUTCOME: { text: 'Delivery outcome recorded', group: 'DELIVERY' },
  DISPATCH_PARCEL: { text: 'Failed parcel recorded as came back or lost', group: 'DELIVERY' },
  DISPATCH_EDIT: { text: 'Delivery details corrected', group: 'DELIVERY' },
  MESSAGE_RESEND: { text: 'Message sent again', group: 'MESSAGE' },
};

const known = (action: string): { text: string; group: HistoryGroup } | null => (Object.hasOwn(ACTION_WORDS, action) ? ACTION_WORDS[action as SpinChangeAction] : null);

/** "TIER_EDIT" → "Tier edit", "sortOrder" → "Sort order". */
export function readable(code: string): string {
  const words = code.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\W]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Something else';
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** `uploadType` of the delivery files. A discarded one belongs to DELIVERY, in the filter too (SpinHistoryService). */
export const DELIVERY_UPLOADS: readonly string[] = ['DISPATCH', 'OUTCOME'];

/** An action this code does not know counts as SETUP, in the filter too (`actionsOf`). */
export function actionWords(action: string, entityType: string, after: unknown): { text: string; group: HistoryGroup } {
  const w = known(action) ?? { text: readable(action), group: 'SETUP' as const };
  if (action === 'TIER_EDIT' && obj(after).deleted) return { ...w, text: 'Tier deleted' };
  if (action === 'PAN_PHOTO_VIEW' && !obj(after).kind) return { ...w, text: 'PAN card photo opened' };
  if (action === 'LIST_UPLOAD' && entityType === 'ENTRY') return { ...w, text: 'Outlet added or changed by an upload' };
  if (action === 'UPLOAD_DISCARD' && DELIVERY_UPLOADS.includes(String(obj(after).uploadType))) return { text: 'Delivery upload discarded', group: 'DELIVERY' };
  return w;
}

/** Prisma filter on `action` for one group. */
export function actionsOf(group: HistoryGroup): { in: string[] } | { notIn: string[] } {
  if (group === 'SETUP') return { notIn: SPIN_CHANGE_ACTIONS.filter((a) => ACTION_WORDS[a].group !== 'SETUP') };
  return { in: SPIN_CHANGE_ACTIONS.filter((a) => ACTION_WORDS[a].group === group) };
}

// ── Fields ────────────────────────────────────────────────────────────────────────────────────

/** Names behind the ids in a change. */
export interface HistoryNames {
  tiers: ReadonlyMap<string, string>;
  /** User ids and SalesUser ids. */
  people: ReadonlyMap<string, string>;
  prizes: ReadonlyMap<string, string>;
}
type Shown = string | number | boolean | null;
type Format = (v: unknown, names: HistoryNames) => Shown;
export interface HistoryLine {
  field: string;
  before: Shown;
  after: Shown;
}

const rupees = (v: unknown): Shown => {
  if (!/^-?\d+$/.test(String(v))) return plain(v);
  const n = Number(v) / 100;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
};
const percent = (v: unknown): Shown => (typeof v === 'number' ? `${v / 100}%` : plain(v));
const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const day = (v: unknown): Shown => {
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? plain(v) : DAY.format(d);
};
const words =
  (w: Record<string, string>): Format =>
  (v, names) =>
    typeof v === 'string' && Object.hasOwn(w, v) ? w[v] : code(v, names);
const code: Format = (v) => (typeof v === 'string' && /^[A-Z][A-Z0-9_]*$/.test(v) ? readable(v) : plain(v));
const named =
  (which: keyof HistoryNames, unknown: string): Format =>
  (v, names) =>
    names[which].get(String(v)) ?? unknown;
/** A stored file: only that there is one. */
const file =
  (what: string): Format =>
  () =>
    what;
const set: Format = () => 'Yes';
const source = words({ OUTLET: 'The outlet', GIFSY: 'Gifsy', KYC: 'Approved KYC' });

const ISO = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
/** A storage path or a long hash, wherever it turns up. */
const SECRET = /^spin-(private|public)|^[\w.-]+\/\S+\/\S+$|\b[0-9a-f]{32,}\b/i;
/** Text of a value whose meaning is not known. */
function plain(v: unknown): Shown {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return ISO.test(v) || !SECRET.test(v) ? v : 'Not shown';
  if (Array.isArray(v)) return v.length === 0 ? null : v.every((x) => typeof x === 'string' || typeof x === 'number') ? v.map(plain).join(', ') : `${v.length} item(s)`;
  return Object.keys(v as object).length ? 'Details not shown' : null;
}

/** `null` format = the value is text, a number or a date as saved. */
const FIELD_WORDS: Record<string, [label: string, format?: Format]> = {
  // Campaign
  code: ['Campaign code'],
  name: ['Name'],
  startAt: ['Start'],
  endAt: ['End'],
  status: ['Status', words({ DRAFT: 'Draft', LIVE: 'Live', PAUSED: 'Paused', CLOSED: 'Closed' })],
  liveAt: ['Switched on at'],
  liveById: ['Switched on by', named('people', 'Someone')],
  pausedAt: ['Paused at'],
  pausedById: ['Paused by', named('people', 'Someone')],
  closedAt: ['Closed at'],
  closedById: ['Closed by', named('people', 'Someone')],
  closeReason: ['Reason for closing'],
  forfeited: ['Winners who lost their gift'],
  closedForfeited: ['Winners who lost their gift'],
  logoKey: ['Logo', file('Image')],
  backgroundKey: ['Background image', file('Image')],
  terms: ['Terms and conditions'],
  consentText: ['PAN wording'],
  taxTreatment: ['Tax decision'],
  treatment: ['Tax decision'],
  note: ['Tax note'],
  taxRecordedAt: ['Tax decision recorded at'],
  taxRecordedById: ['Tax decision recorded by', named('people', 'Someone')],
  // Tier, win chance, gift
  sortOrder: ['Position in the list'],
  deleted: ['Deleted'],
  tierId: ['Tier', named('tiers', 'A deleted tier')],
  tierName: ['Tier'],
  zoneName: ['Zone'],
  winChanceBp: ['Win chance', percent],
  cap: ['Winner limit'],
  winners: ['Winners so far'],
  description: ['Description'],
  imageKey: ['Gift image', file('Image')],
  valuePaise: ['Value', rupees],
  stock: ['Units'],
  reserved: ['Units taken'],
  lostUnits: ['Units lost in delivery'],
  retiredAt: ['No longer offered from'],
  retiredById: ['Retired by', named('people', 'Someone')],
  // Outlet list
  outletCode: ['Outlet ID'],
  mobile: ['Mobile'],
  state: ['State'],
  email: ['Email'],
  casesPurchased: ['Cases purchased'],
  cases: ['Cases purchased'],
  spinsTotal: ['Spins'],
  spinsUsed: ['Spins used'],
  outletId: ['Linked to a registered outlet', set],
  employeeCode: ['Employee code'],
  salesUserId: ['Employee', named('people', 'An employee')],
  staffMobileAcceptedAt: ['Accepted as a staff mobile'],
  termsAcceptedAt: ['Terms accepted at'],
  uploadType: ['Upload', words({ OUTLETS: 'Outlet list', DISPATCH: 'Gifts sent', OUTCOME: 'Outcomes' })],
  source: ['Taken from', words({ EXCEL: 'Excel file', PICKER: 'Registered outlets' })],
  fileName: ['File'],
  rowsInFile: ['Rows in the file'],
  spinsMode: ['Spins in the file', words({ ADD: 'Added to the present spins', SET: 'Replace the present spins' })],
  created: ['Outlets added'],
  updated: ['Outlets changed'],
  rejected: ['Rows rejected'],
  // Claim
  wonAt: ['Won at'],
  prizeId: ['Gift', named('prizes', 'A gift')],
  prizeName: ['Gift'],
  giftName: ['Gift'],
  prizeImageKey: ['Gift image', file('Image')],
  prizeValuePaise: ['Gift value', rupees],
  chosenAt: ['Gift chosen at'],
  claimStatus: ['Claim', words({ WON: 'Won, no gift chosen', CHOSEN: 'Gift chosen, waiting for details', SUBMITTED: 'Submitted', CHECKED: 'Checked', SENT_BACK: 'Sent back', FORFEITED: 'Gift lost', CANCELLED: 'Cancelled' })],
  fulfilmentStatus: ['Delivery', words({ NOT_SENT: 'Not sent', DISPATCHED: 'On the way', DELIVERED: 'Delivered', FAILED: 'Not delivered' })],
  claimantName: ['Name of the winner'],
  address: ['Address'],
  city: ['City'],
  pincode: ['Pincode'],
  panNumber: ['PAN number'],
  panImageKey: ['PAN card photo', file('Photo')],
  panSource: ['PAN taken from', source],
  detailsSource: ['Details entered by', source],
  detailsEnteredById: ['Details entered by', named('people', 'Someone')],
  detailsUpdatedAt: ['Details changed at'],
  consentAt: ['Terms accepted at'],
  submittedAt: ['Submitted at'],
  checkedAt: ['Checked at'],
  checkedById: ['Checked by', named('people', 'Someone')],
  sentBackAt: ['Sent back at'],
  sentBackById: ['Sent back by', named('people', 'Someone')],
  sentBackReason: ['Reason for sending back'],
  forfeitedAt: ['Gift lost at'],
  cancelledAt: ['Cancelled at'],
  cancelledById: ['Cancelled by', named('people', 'Someone')],
  cancelReason: ['Reason for cancelling'],
  // Delivery
  attemptNo: ['Parcel number'],
  isReplacement: ['Another unit, because the last one was lost'],
  courier: ['Courier'],
  trackingNumber: ['Tracking number'],
  dispatchedAt: ['Sent on', day],
  dispatchedOn: ['Sent on', day],
  dispatchedById: ['Sent by', named('people', 'Someone')],
  recipientName: ['Recipient'],
  recipientMobile: ['Recipient mobile'],
  recipientAddress: ['Delivery address'],
  recipientCity: ['Delivery city'],
  recipientState: ['Delivery state'],
  recipientPincode: ['Delivery pincode'],
  proofKeys: ['Proof files', (v) => (Array.isArray(v) ? v.length : 'Not shown')],
  proofFiles: ['Proof files'],
  outcome: ['Outcome', words({ DELIVERED: 'Delivered', FAILED: 'Not delivered' })],
  outcomeAt: ['Outcome date', day],
  outcomeOn: ['Outcome date', day],
  outcomeById: ['Outcome entered by', named('people', 'Someone')],
  outcomeNote: ['Note on the outcome'],
  failedParcel: ['Failed parcel', words({ RETURNED: 'Came back', LOST: 'Lost' })],
  failedParcelAt: ['Came back or lost on', day],
  failedParcelById: ['Came back or lost, entered by', named('people', 'Someone')],
  // Messages and file views
  messageKind: ['Message', words({ CLAIM_SUBMITTED: 'Claim submitted', SENT_BACK: 'Details sent back', DISPATCHED: 'Gift sent' })],
  sentTo: ['Sent to'],
  label: ['File'],
  kind: ['Kind of file', words({ PAN: 'PAN card photo', OTHER: 'Other image', PROOF: 'Proof of delivery', OLD: 'Earlier file' })],
};

/** Never shown: the mobile and hashes behind an acceptance, and internal keys, ids and counters. */
const HIDDEN = new Set([
  'termsMobile', 'termsHash', 'outletKey', 'nameKey', 'zoneKey', 'requestKey', 'uploadId', 'lastUploadId', 'partnerId', 'forfeitedWinIds', 'staffMobileAcceptedBy',
  'kycSubmissionId', 'id', 'clientId', 'campaignId', 'entryId', 'winId', 'playId', 'ruleId', 'dispatchId', 'fileId', 'messageId', 'version', 'createdById', 'createdAt', 'updatedAt', 'piiPurgedAt',
]);
const NEVER = /hash|token|secret|otp|key$|keys$|termsMobile/i;

/** Objects that are shown as one line per part. */
const TEMPLATE_WORDS: Record<string, string> = { otp: 'OTP', claimSubmitted: 'Claim submitted', sentBack: 'Sent back', dispatched: 'Gift sent' };
const PARTS: Record<string, (part: string) => string> = {
  templates: (p) => `Message template "${Object.hasOwn(TEMPLATE_WORDS, p) ? TEMPLATE_WORDS[p] : readable(p)}"`,
  colours: (p) => `Colour "${readable(p)}"`,
  labels: (p) => `Label "${readable(p)}"`,
  taxDetails: (p) => (p === 'note' ? 'Tax note' : `Tax detail "${readable(p)}"`),
};
/** Objects whose parts are fields themselves. */
const NESTED = new Set(['look', 'settings']);

export const hasWords = (field: string): boolean => Object.hasOwn(FIELD_WORDS, field) || HIDDEN.has(field) || Object.hasOwn(PARTS, field) || NESTED.has(field) || field === 'rules' || field === 'otherImages';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function lines(field: string, before: unknown, after: unknown, names: HistoryNames): HistoryLine[] {
  if (HIDDEN.has(field)) return [];
  // Only labels are saved, and only when an image changed: the same labels on both sides mean one was replaced.
  if (field === 'otherImages' && labelsKey(before) !== null && labelsKey(before) === labelsKey(after)) return [{ field: 'Other image', before: null, after: 'Replaced' }];
  if (same(before, after)) return [];
  const parts = [...new Set([...Object.keys(obj(before)), ...Object.keys(obj(after))])];
  if (NESTED.has(field)) return parts.flatMap((p) => lines(p, obj(before)[p], obj(after)[p], names));
  if (Object.hasOwn(PARTS, field)) {
    return parts.filter((p) => !same(obj(before)[p], obj(after)[p])).map((p) => ({ field: PARTS[field](p), before: plain(obj(before)[p]), after: plain(obj(after)[p]) }));
  }
  if (field === 'rules') return [{ field: 'Win chances and winner limits', before: rulesText(before), after: rulesText(after) }];
  if (field === 'otherImages') return [{ field: 'Other images', before: imagesText(before), after: imagesText(after) }];

  const w = Object.hasOwn(FIELD_WORDS, field) ? FIELD_WORDS[field] : null;
  if (!w && (NEVER.test(field) || /Ids?$/.test(field))) return [{ field: readable(field.replace(/(Key|Id|Hash)s?$/, '')), before: null, after: 'Changed (not shown)' }];
  const show = (v: unknown): Shown => (v == null || v === '' ? null : w?.[1] ? w[1](v, names) : w && typeof v === 'string' ? v : plain(v));
  const line = { field: w?.[0] ?? readable(field), before: show(before), after: show(after) };
  // On an outlet, no chance of its own.
  if (field === 'winChanceBp' && line.after === null && before != null) line.after = 'Tier and zone chance';
  return [marked(line)];
}

/** One file for another reads the same on both sides, so say that it changed. */
const marked = (l: HistoryLine): HistoryLine => (typeof l.after === 'string' && l.after === l.before ? { ...l, after: `${l.after} (changed)` } : l);

const rulesText = (v: unknown): Shown =>
  Array.isArray(v) ? v.map((r) => `${String(obj(r).zoneName ?? 'A zone')}: win chance ${percent(obj(r).winChanceBp)}, winner limit ${plain(obj(r).cap)}`).join('; ') || null : plain(v);
const imageLabels = (v: unknown[]) => v.map((i) => String((typeof i === 'string' ? plain(i) : typeof obj(i).label === 'string' && obj(i).label) || 'Other image'));
const imagesText = (v: unknown): Shown => (Array.isArray(v) ? imageLabels(v).join(', ') || null : plain(v));
/** The labels in any order; null without images. */
const labelsKey = (v: unknown): string | null => (Array.isArray(v) && v.length ? JSON.stringify(imageLabels(v).sort()) : null);

const ORDER = [...Object.keys(FIELD_WORDS), 'rules', 'otherImages', ...NESTED, ...Object.keys(PARTS)];
const place = (field: string): number => (ORDER.includes(field) ? ORDER.indexOf(field) : ORDER.length);

/** What changed, one line per field. */
export function changeLines(action: string, before: unknown, after: unknown, names: HistoryNames): HistoryLine[] {
  const b = obj(before);
  const a = obj(after);
  // A retired gift keeps its values: `before` is only a copy of them.
  const fields = action === 'PRIZE_RETIRE' ? Object.keys(a) : [...new Set([...Object.keys(b), ...Object.keys(a)])];
  // The database returns the fields of a change in an order of its own.
  return fields.sort((x, y) => place(x) - place(y)).flatMap((f): HistoryLine[] => {
    // Older rows saved these only as they were before, which does not mean that they were emptied.
    if ((f === 'consentAt' || f === 'consentText') && f in b && !(f in a)) return [];
    // On a claim it is everything the outlet agreed to, not the campaign's PAN wording.
    if (f === 'consentText' && action.startsWith('CLAIM_')) return same(b[f], a[f]) ? [] : [marked({ field: 'Terms agreed to', before: shortened(b[f]), after: shortened(a[f]) })];
    return lines(f, b[f], a[f], names);
  });
}

const SHOWN_LENGTH = 200;
function shortened(v: unknown): Shown {
  if (typeof v !== 'string') return plain(v);
  const text = v.replace(/\s+/g, ' ').trim();
  if (text.length <= SHOWN_LENGTH) return text || null;
  const cut = text.slice(0, SHOWN_LENGTH + 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : SHOWN_LENGTH)}… (shortened)`;
}

/** Ids whose names `changeLines` needs. */
export function idsIn(before: unknown, after: unknown): string[] {
  return [obj(before), obj(after)].flatMap((o) =>
    Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' && (k === 'tierId' || k === 'prizeId' || k === 'salesUserId' || k.endsWith('ById')) ? [v] : [])),
  );
}
