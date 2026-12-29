/**
 * Wheel setup — the shapes and calls of /api/spin/setup/* (api/src/spin/setup and api/src/spin/list are the source of truth).
 * Gifsy admin working inside a client only. Never throws: every call answers with data or a `Failure` the screens can act on.
 */
import { call, type FundResult } from '@/lib/fund';
import type { CampaignState, ClaimStatus } from '../../results/_lib/results-api';

/* ── Replies ── */

export interface CampaignListItem {
  id: string;
  code: string;
  name: string;
  status: 'DRAFT' | 'LIVE' | 'PAUSED' | 'CLOSED';
  state: CampaignState;
  startAt: string | null;
  endAt: string | null;
  closedAt: string | null;
  images: { logo: string | null; background: string | null };
  version: number;
  createdAt: string;
  outlets: number;
  spinsTotal: number;
  spinsUsed: number;
  winners: number;
}

export type TemplateKey = 'otp' | 'claimSubmitted' | 'sentBack' | 'dispatched';
export type Words = Record<string, string>;

export interface Campaign extends Omit<CampaignListItem, 'outlets' | 'spinsTotal' | 'spinsUsed' | 'winners'> {
  closeReason: string | null;
  /** How many winners lost their gift when it was closed. */
  closedForfeited: number | null;
  colours: Words;
  templates: Partial<Record<TemplateKey, string | null>>;
  terms: string | null;
  consentText: string | null;
  /** What the CA answered. Null until it is recorded; no gift can be sent before that. */
  tax: { treatment: string; note: string | null; recordedAt: string; recordedByName: string | null } | null;
}

export interface ZoneRule {
  id: string;
  zoneName: string;
  winChanceBp: number;
  cap: number;
  winners: number;
  version: number;
  outlets: number;
}
export interface Gift {
  id: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  valuePaise: number;
  stock: number;
  reserved: number;
  lostUnits: number;
  free: number;
  sortOrder: number;
  retiredAt: string | null;
  version: number;
}
export interface Tier {
  id: string;
  name: string;
  sortOrder: number;
  colours: Words;
  version: number;
  units: { stock: number; reserved: number; free: number };
  caps: number;
  winners: number;
  unchosenWinners: number;
  rules: ZoneRule[];
  prizes: Gift[];
}
/** Outlets of one tier and zone that have not won and cannot win as things are set now. */
export interface Unwinnable {
  tierName: string;
  zoneName: string;
  outlets: number;
  why: 'CHANCE_ZERO' | 'CAP_ZERO' | 'NO_GIFT';
}
export interface Detail {
  campaign: Campaign;
  totals: { outlets: number; spinsTotal: number; spinsUsed: number; winners: number; unchosenWinners: number; claims: Partial<Record<ClaimStatus, number>> };
  tiers: Tier[];
  /** Null once the campaign has stopped. */
  switchOnGaps: string[] | null;
  runFacts: {
    outlets: number;
    spinsTotal: number;
    maxWinners: number;
    freeGifts: number;
    unwinnable: Unwinnable[];
    /** Winners who chose a gift but have not sent their details. */
    chosenNotSubmitted: number;
  };
  /** The full link outlets open; null when it is not known. */
  publicUrl: string | null;
}

export interface Entry {
  id: string;
  outletCode: string | null;
  name: string;
  /** The mobile that receives the OTP now; '' when nobody can sign in, with the reason in `mobileProblem`. */
  mobile: string;
  mobileProblem: string | null;
  uploadedMobile: string;
  linkedOutlet: { id: string; outletCode: string; name: string; isActive: boolean } | null;
  tierId: string;
  tierName: string;
  zoneName: string;
  state: string | null;
  email: string | null;
  casesPurchased: number | null;
  spinsTotal: number;
  spinsUsed: number;
  /** Null = uses the tier and zone's chance. 0 = never wins. */
  winChanceBp: number | null;
  employeeCode: string | null;
  employeeName: string | null;
  employeeActive: boolean | null;
  win: { id: string; claimStatus: ClaimStatus; prizeName: string | null } | null;
  staffMobileAccepted: boolean;
  version: number;
  /** Only in the answer to a saved change: what the person should know about it. Today only editing the details sends any. */
  notes?: string[];
}
export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export type Outcome = 'NEW' | 'UPDATED' | 'UNCHANGED' | 'HELD' | 'REJECTED' | 'SKIPPED';
export type SpinsMode = 'ADD' | 'SET';
export interface UploadWarning {
  code: string;
  message: string;
  count: number;
}
export interface Upload {
  id: string;
  source: 'EXCEL' | 'PICKER';
  fileName: string | null;
  status: 'PREVIEWED' | 'CONFIRMED' | 'DISCARDED';
  spinsMode: SpinsMode;
  rowsInFile: number;
  blankRows: number;
  ignoredColumns: string[];
  /** PREVIEWED: what would happen. CONFIRMED: what happened. */
  outcomes: Record<Outcome, number>;
  warnings: UploadWarning[];
  /** The rows `sameOutletForAll` would decide now. */
  sameOutletForAllCount: number;
  canConfirm: boolean;
  /** All spins in the outlet list before and after this upload. Null only for an old saved upload. */
  spinsBefore: number | null;
  spinsAfter: number | null;
  /** The highest total of one outlet of this upload after saving; 0 when no row would be saved. */
  highestSpins: number;
  createdAt: string;
  confirmedAt: string | null;
}
export interface UploadListItem {
  id: string;
  source: Upload['source'];
  fileName: string | null;
  status: Upload['status'];
  rowsInFile: number;
  createdCount: number;
  updatedCount: number;
  rejectedCount: number;
  /** Rows the uploader left out by choice. */
  skippedCount: number;
  heldCount: number;
  createdAt: string;
  confirmedAt: string | null;
}
export interface Candidate {
  type: 'ENTRY' | 'OUTLET';
  id: string;
  outletCode: string | null;
  name: string;
  mobile: string;
  /** It had the row's mobile only in the past. */
  usedEarlier: boolean;
  /** Why it cannot sign in now. */
  blocked: string | null;
  /** Why "same outlet" for it could not be saved for this row. Filled for a blocked outlet too. */
  cannotSave: string | null;
}
export type Choice =
  | { action: 'SAME_OUTLET'; type: Candidate['type']; id: string }
  | { action: 'NEW_ID'; outletCode: string }
  /** Really another outlet, although the mobile is known. */
  | { action: 'DIFFERENT_OUTLET' }
  | { action: 'SKIP' };
export interface UploadRow {
  rowNumber: number;
  outletCode: string | null;
  mobile: string;
  name: string | null;
  outcome: Outcome;
  reasons: string[];
  warnings: { code: string; message: string }[];
  notes: string[];
  /** HELD: the outlets it may be. NEW: the outlets it was decided against. */
  candidates: Candidate[];
  /** How many there are in all: at most 10 are sent. */
  candidatesTotal: number;
  canGiveId: boolean;
  canBeDifferent: boolean;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  choice: Choice | null;
}
export interface PickerOptions {
  outletTypes: { id: string; name: string; outlets: number }[];
  zones: { name: string; outlets: number }[];
  states: { name: string; outlets: number }[];
}

/* ── Failures ── */

export type Failure =
  | { kind: 'refused'; reasons: string[] }
  /** Someone else saved first. */
  | { kind: 'stale'; message: string }
  /** Nothing was saved: repeat with the named confirmation. */
  | { kind: 'confirm'; confirm: string; message: string; unchosenWinners?: number; chosenNotSubmitted?: number; warnings: (string | UploadWarning)[] }
  /** No usable answer: it may or may not have been saved. */
  | { kind: 'unknown'; message: string }
  | { kind: 'other'; message: string };
export type Result<T> = { ok: true; data: T } | { ok: false; failure: Failure };

export function failureOf(r: Extract<FundResult<unknown>, { ok: false }>): Failure {
  const { status, message, details: d } = r;
  if (d?.code === 'REFUSED' && Array.isArray(d.reasons) && d.reasons.length) return { kind: 'refused', reasons: d.reasons.map(String) };
  if (d?.code === 'STALE') return { kind: 'stale', message };
  if (d?.code === 'NEEDS_CONFIRMATION') {
    return {
      kind: 'confirm',
      confirm: String(d.confirm),
      message,
      ...(typeof d.unchosenWinners === 'number' ? { unchosenWinners: d.unchosenWinners } : {}),
      ...(typeof d.chosenNotSubmitted === 'number' ? { chosenNotSubmitted: d.chosenNotSubmitted } : {}),
      warnings: Array.isArray(d.warnings) ? (d.warnings as (string | UploadWarning)[]) : [],
    };
  }
  // Unlike BUSY, which says itself that nothing was saved.
  if (d?.code === 'MAYBE_SAVED') return { kind: 'unknown', message: 'The server was busy and took too long to finish.' };
  if (!status) return { kind: 'unknown', message: 'The server could not be reached. Check your connection.' };
  if (status < 300) return { kind: 'unknown', message: "The server's reply was cut off." };
  if (status >= 500) return { kind: 'unknown', message: `The server had a problem (error ${status}).` };
  if (status === 429) return { kind: 'other', message: 'That was too many requests in a short time, so this one was not done. Wait a minute and try again.' };
  return { kind: 'other', message };
}

export async function send<T>(url: string, init?: RequestInit): Promise<Result<T>> {
  const r = await call<T>(url, init);
  return r.ok ? { ok: true, data: r.data } : { ok: false, failure: failureOf(r) };
}
export const json = <T>(method: 'POST' | 'PATCH', url: string, body: unknown): Promise<Result<T>> =>
  send(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** The browser sets the multipart header itself. */
const form = <T>(url: string, fields: Record<string, string>, file: File): Promise<Result<T>> => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  body.append('file', file);
  return send(url, { method: 'POST', body });
};

/* ── Calls ── */

const enc = encodeURIComponent;
const CAMPAIGNS = '/api/spin/setup/campaigns';
const C = (id: string) => `${CAMPAIGNS}/${enc(id)}`;
const OUTLETS = (id: string) => `${C(id)}/outlets`;
const U = (id: string, uploadId: string) => `${OUTLETS(id)}/uploads/${enc(uploadId)}`;

export interface CampaignEdit {
  version: number;
  name?: string;
  code?: string;
  startAt?: string | null;
  endAt?: string | null;
  colours?: Words;
  templates?: Partial<Record<TemplateKey, string | null>>;
  terms?: string | null;
  consentText?: string | null;
  confirmShorten?: boolean;
  reason?: string;
}
export type SwitchAction = 'switch-on' | 'pause' | 'resume';
export interface EntryEdit {
  version: number;
  name?: string;
  state?: string | null;
  email?: string | null;
  /** Sent as typed: the API reads the digits itself. */
  casesPurchased?: string | null;
  employeeCode?: string | null;
  tierId?: string;
  zoneName?: string;
  winChanceBp?: number | null;
  acceptFullChance?: boolean;
  reason?: string;
}
export interface PickBody {
  spinsMode: SpinsMode;
  filter: { outletTypeIds?: string[]; zones?: string[]; states?: string[]; outletCodes?: string[] };
  tierId: string;
  zoneName: string;
  spins: number;
  winChanceBp?: number;
}
export type RowChoice = { rowNumber: number } & (Choice | { action: 'UNDO' });

export const setupApi = {
  campaigns: () => send<{ items: CampaignListItem[] }>(CAMPAIGNS),
  campaign: (id: string) => send<Detail>(C(id)),
  createCampaign: (body: { name: string; code: string; startAt: string | null; endAt: string | null }) => json<Detail>('POST', CAMPAIGNS, body),
  updateCampaign: (id: string, body: CampaignEdit) => json<Detail>('PATCH', C(id), body),
  campaignImage: (id: string, slot: 'logo' | 'background', version: number, file: File) => form<Detail>(`${C(id)}/image`, { slot, version: String(version) }, file),
  switchCampaign: (id: string, action: SwitchAction, body: { version: number; reason?: string }) => json<Detail>('POST', `${C(id)}/${action}`, body),
  close: (id: string, body: { version: number; confirm?: boolean; reason?: string }) => json<Detail & { forfeited: number }>('POST', `${C(id)}/close`, body),
  /** The answer holds only what this save changed, so it is put into the campaign we hold. */
  recordTax: async (held: Detail, body: { treatment: string; note: string; confirm: true }): Promise<Result<Detail>> => {
    const { id, version } = held.campaign;
    const r = await json<Pick<Campaign, 'version' | 'tax'>>('POST', `/api/spin/delivery/campaigns/${enc(id)}/tax`, { version, ...body });
    return r.ok ? { ok: true, data: { ...held, campaign: { ...held.campaign, version: r.data.version, tax: r.data.tax } } } : r;
  },

  createTier: (id: string, body: { name: string; sortOrder?: number; colours?: Words }) => json<Detail>('POST', `${C(id)}/tiers`, body),
  updateTier: (id: string, tierId: string, body: { version: number; name?: string; sortOrder?: number; colours?: Words }) => json<Detail>('PATCH', `${C(id)}/tiers/${enc(tierId)}`, body),
  deleteTier: (id: string, tierId: string, version: number) => send<Detail>(`${C(id)}/tiers/${enc(tierId)}?version=${version}`, { method: 'DELETE' }),
  createRule: (id: string, tierId: string, body: { zoneName: string; winChanceBp: number; cap: number; acceptFullChance?: boolean }) =>
    json<Detail>('POST', `${C(id)}/tiers/${enc(tierId)}/rules`, body),
  updateRule: (id: string, ruleId: string, body: { version: number; zoneName?: string; winChanceBp?: number; cap?: number; acceptFullChance?: boolean }) =>
    json<Detail>('PATCH', `${C(id)}/rules/${enc(ruleId)}`, body),
  createGift: (id: string, tierId: string, body: { name: string; description: string | null; valuePaise: number; stock: number; sortOrder?: number }) =>
    json<Detail>('POST', `${C(id)}/tiers/${enc(tierId)}/prizes`, body),
  updateGift: (id: string, giftId: string, body: { version: number; name?: string; description?: string | null; valuePaise?: number; stock?: number; sortOrder?: number; reason?: string }) =>
    json<Detail>('PATCH', `${C(id)}/prizes/${enc(giftId)}`, body),
  retireGift: (id: string, giftId: string, body: { version: number; reason?: string }) => json<Detail>('POST', `${C(id)}/prizes/${enc(giftId)}/retire`, body),
  giftImage: (id: string, giftId: string, version: number, file: File) => form<Detail>(`${C(id)}/prizes/${enc(giftId)}/image`, { version: String(version) }, file),

  outlets: (id: string, query: string) => send<Page<Entry>>(`${OUTLETS(id)}?${query}`),
  updateEntry: (id: string, entryId: string, body: EntryEdit) => json<Entry>('PATCH', `${OUTLETS(id)}/${enc(entryId)}`, body),
  setSpins: (id: string, entryId: string, body: { version: number; mode: SpinsMode; n: number; reason?: string }) => json<Entry>('POST', `${OUTLETS(id)}/${enc(entryId)}/spins`, body),
  changeMobile: (id: string, entryId: string, body: { version: number; mobile: string; reason: string; accept?: boolean }) =>
    json<Entry>('POST', `${OUTLETS(id)}/${enc(entryId)}/mobile`, body),
  link: (id: string, entryId: string, body: { version: number; outletCode: string; reason: string; accept?: boolean }) => json<Entry>('POST', `${OUTLETS(id)}/${enc(entryId)}/link`, body),

  pickerOptions: (id: string) => send<PickerOptions>(`${OUTLETS(id)}/picker-options`),
  uploadFile: (id: string, spinsMode: SpinsMode, file: File) => form<Upload>(`${OUTLETS(id)}/uploads/excel`, { spinsMode }, file),
  pick: (id: string, body: PickBody) => json<Upload>('POST', `${OUTLETS(id)}/uploads/pick`, body),
  uploads: (id: string) => send<{ items: UploadListItem[] }>(`${OUTLETS(id)}/uploads`),
  upload: (id: string, uploadId: string) => send<Upload>(U(id, uploadId)),
  uploadRows: (id: string, uploadId: string, query: string) => send<Page<UploadRow>>(`${U(id, uploadId)}/rows?${query}`),
  choose: (id: string, uploadId: string, body: { choices: RowChoice[] } | { sameOutletForAll: true }) => json<Upload>('POST', `${U(id, uploadId)}/choices`, body),
  confirmUpload: (id: string, uploadId: string, acceptWarnings: string[]) => json<Upload>('POST', `${U(id, uploadId)}/confirm`, { acceptWarnings }),
  discard: (id: string, uploadId: string) => json<Upload>('POST', `${U(id, uploadId)}/discard`, {}),
};
export const templateUrl = (id: string) => `${OUTLETS(id)}/template`;
export const rejectedRowsUrl = (id: string, uploadId: string) => `${U(id, uploadId)}/rejected.xlsx`;

/**
 * The newest copy of one outlet. The API has no "one outlet" call, so the list is searched by what is known about it; an
 * outlet whose name, ID and mobile all changed at once cannot be found this way.
 */
export async function findEntry(campaignId: string, known: Entry): Promise<Result<Entry>> {
  const terms = [...new Set([known.outletCode, known.uploadedMobile, known.name].filter((t): t is string => !!t))];
  for (const q of terms) {
    for (let page = 1; page <= 10; page++) {
      const r = await setupApi.outlets(campaignId, new URLSearchParams({ q: q.slice(0, 100), page: String(page), pageSize: '100' }).toString());
      if (!r.ok) return r;
      const found = r.data.items.find((e) => e.id === known.id);
      if (found) return { ok: true, data: found };
      if (page * 100 >= r.data.total) break;
    }
  }
  return { ok: false, failure: { kind: 'other', message: 'This outlet could not be found again. Go back to the list and search for it.' } };
}

/* ── Screens ── */

export const SETUP_PATH = '/wheel/setup';
const S = (id: string) => `${SETUP_PATH}/${enc(id)}`;
export const paths = {
  campaign: S,
  tiers: (id: string) => `${S(id)}/tiers`,
  outlets: (id: string, query = '') => `${S(id)}/outlets${query ? `?${query}` : ''}`,
  add: (id: string) => `${S(id)}/add`,
  uploads: (id: string) => `${S(id)}/uploads`,
  upload: (id: string, uploadId: string, query = '') => `${S(id)}/uploads/${enc(uploadId)}${query ? `?${query}` : ''}`,
  messages: (id: string, query = '') => `${S(id)}/messages${query ? `?${query}` : ''}`,
  history: (id: string, query = '') => `${S(id)}/history${query ? `?${query}` : ''}`,
};
