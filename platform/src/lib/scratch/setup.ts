/**
 * Scratch cards — campaign / club / band setup (WP-W1): client types + fetch helpers for /api/scratch/setup/*
 * (proxied to backend /v1/scratch/setup/*, GIFSY_ADMIN assumed into the brand only — design §5.1).
 * Never throws: every call returns a FundResult. A refusal carries `details.problems` (EVERY reason, listed) —
 * use `problemsOf(result)` to show them all.
 */
import { call, type FundResult } from '@/lib/fund';
import type { ScratchMeasure } from '@/lib/scratch/measure';

export type ScratchLiveState = 'LIVE' | 'MODULE_OFF' | 'SWITCHED_OFF' | 'NOT_STARTED' | 'ENDED';

export const SCRATCH_TEMPLATE_TOKENS = [
  'outletName',
  'outletCode',
  'campaignName',
  'productLabel',
  'club',
  'cardCount',
  'ref',
  'endDate',
  'totalAmount',
  // Same amount without the ₹ sign — for a template that already writes "₹{{n}}". Kept in sync with the API list.
  'amountNumber',
  'link',
] as const;
export type ScratchTemplateToken = (typeof SCRATCH_TEMPLATE_TOKENS)[number];

export const SCRATCH_WHATSAPP_KINDS = ['link', 'linkResend', 'amountRevealed', 'approved', 'credited'] as const;
export type ScratchWhatsappKind = (typeof SCRATCH_WHATSAPP_KINDS)[number];

export const WHATSAPP_KIND_LABEL: Record<ScratchWhatsappKind, string> = {
  link: 'Link message (sent at redemption)',
  linkResend: 'Link resend message',
  amountRevealed: 'Amount revealed message',
  approved: 'Approved message (Phase 1b)',
  credited: 'Credited message (Phase 1b)',
};

export interface ScratchWhatsappTemplate {
  templateName: string;
  bodyVars: ScratchTemplateToken[];
}

export interface ScratchCampaignSettings {
  gradient?: { from: string; to: string };
  productLabel?: string;
  termsUrl?: string;
  payoutPromiseText?: string;
  otp?: { msg91TemplateId: string };
  whatsapp?: Partial<Record<ScratchWhatsappKind, ScratchWhatsappTemplate>>;
  sms?: { link?: { dltTemplateId: string; registeredUrlPrefix: string; vars: Record<string, ScratchTemplateToken> } };
}

export interface ScratchCampaign {
  id: string;
  code: string;
  name: string;
  startsAt: string;
  endsAt: string;
  redemptionOn: boolean;
  liveState: ScratchLiveState;
  outletIdPattern: string | null;
  outletIdMinLen: number | null;
  outletIdMaxLen: number | null;
  outletIdFormatText: string;
  cardPrefix: string;
  settings: ScratchCampaignSettings;
  /** What the campaign measures outlets by (owner 2026-12-17) — absent = CASES. Use `measureOf`. */
  measure?: ScratchMeasure;
  /** Locked once cards exist (the server refuses a change with 409). Absent from an older server. */
  measureLocked?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ScratchCampaignListItem extends ScratchCampaign {
  clubCount: number;
  cardCount: number;
  measureLocked?: boolean;
}

export interface ScratchBand {
  id: string;
  minCases: string;
  cards: number;
}

export interface ScratchClub {
  id: string;
  name: string;
  sortOrder: number;
  minCases: string;
  capPerOutlet: number;
  hasCards: boolean;
  cardCount: number;
  lockedFields: string[];
  bands: ScratchBand[];
}

export interface ScratchReadiness {
  gaps: string[];
  warnings: string[];
  linkPrefix: string;
}

export interface ScratchCampaignDetail {
  campaign: ScratchCampaign;
  clubs: ScratchClub[];
  cardsExist: boolean;
  readiness: ScratchReadiness;
  /** Locked once cards exist — may come at the top level or on `campaign`. */
  measureLocked?: boolean;
}

export interface CampaignInput {
  code?: string;
  name?: string;
  startDate?: string;
  endDate?: string;
  cardPrefix?: string;
  outletIdPattern?: string | null;
  outletIdMinLen?: number | null;
  outletIdMaxLen?: number | null;
  outletIdSamples?: string[];
  settings?: ScratchCampaignSettings;
  measure?: ScratchMeasure;
}

export interface ClubInput {
  name: string;
  sortOrder: number;
  minCases: number | string; // ₹ campaign: the typed text (the server parses it)
  capPerOutlet: number;
  bands: Array<{ minCases: number | string; cards: number }>;
}

export interface ClubSaveResult {
  club: ScratchClub;
  warnings: string[];
  firstBandMoved?: string | null;
  outletsOverCap?: Array<{ outletCode: string; cardsIssued: number }>;
}

export interface SwitchResult {
  campaign: ScratchCampaign;
  changed: boolean;
  warnings: string[];
}

/** Every reason a refusal carried (falls back to the single message). */
export function problemsOf(r: FundResult<unknown>): string[] {
  if (r.ok) return [];
  const p = (r as { details?: { problems?: unknown } }).details?.problems;
  if (Array.isArray(p) && p.length) return p.map(String);
  return [r.message];
}

/** IST calendar date (YYYY-MM-DD) of an ISO instant — for date inputs. */
export function istDateOf(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 330 * 60_000);
  return d.toISOString().slice(0, 10);
}

/** "1 Dec 2026" — the IST calendar day of an ISO instant, for people to read. */
export function istHumanDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
}

export const LIVE_STATE_LABEL: Record<ScratchLiveState, string> = {
  LIVE: 'Live',
  MODULE_OFF: 'Module off',
  SWITCHED_OFF: 'Switched off',
  NOT_STARTED: 'Not started',
  ENDED: 'Ended',
};

const BASE = '/api/scratch/setup';
const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const id = encodeURIComponent;

export const scratchSetupApi = {
  campaigns: () => call<ScratchCampaignListItem[]>(`${BASE}/campaigns`),
  campaign: (campaignId: string) => call<ScratchCampaignDetail>(`${BASE}/campaigns/${id(campaignId)}`),
  createCampaign: (input: CampaignInput) => call<ScratchCampaign>(`${BASE}/campaigns`, json('POST', input)),
  updateCampaign: (campaignId: string, input: CampaignInput) =>
    call<ScratchCampaign>(`${BASE}/campaigns/${id(campaignId)}`, json('PATCH', input)),
  switchCampaign: (campaignId: string, on: boolean) =>
    call<SwitchResult>(`${BASE}/campaigns/${id(campaignId)}/switch`, json('POST', { on })),
  createClub: (campaignId: string, input: ClubInput) =>
    call<ClubSaveResult>(`${BASE}/campaigns/${id(campaignId)}/clubs`, json('POST', input)),
  updateClub: (clubId: string, input: Partial<Omit<ClubInput, 'bands'>>) =>
    call<ClubSaveResult>(`${BASE}/clubs/${id(clubId)}`, json('PATCH', input)),
  deleteClub: (clubId: string) => call<{ deleted: true; id: string }>(`${BASE}/clubs/${id(clubId)}`, json('DELETE')),
  addBand: (clubId: string, band: { minCases: number | string; cards: number }) =>
    call<ClubSaveResult>(`${BASE}/clubs/${id(clubId)}/bands`, json('POST', band)),
  updateBand: (bandId: string, band: { minCases?: number | string; cards?: number }) =>
    call<ClubSaveResult>(`${BASE}/bands/${id(bandId)}`, json('PATCH', band)),
  deleteBand: (bandId: string) => call<ClubSaveResult>(`${BASE}/bands/${id(bandId)}`, json('DELETE')),
};
