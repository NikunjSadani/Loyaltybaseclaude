/**
 * Scratch cards — allocate / retrieve (WP-W4): client types, fetch helpers and pure view helpers for
 *   GET  /api/scratch/allocation/campaigns                          campaign picker (reader roles)
 *   GET  /api/scratch/campaigns/:campaignId/team                    balances per club + team + removed holders (M3)
 *                                                                   + removed people placed in the tree (`removedPeople`)
 *   GET  /api/scratch/campaigns/:campaignId/removed-holders         M3 tile ("Cards held by removed users: N")
 *   POST /api/scratch/campaigns/:campaignId/allocations             {idempotencyKey, clubId, toSalesUserId, count}
 *   GET  /api/scratch/campaigns/:campaignId/retrievals/preview      which levels drop (OQ-2′ / OQ-13) — read-only
 *   POST /api/scratch/campaigns/:campaignId/retrievals              {idempotencyKey, clubId, fromSalesUserId, count}
 * proxied to backend /v1/… (api/src/scratch/allocation). Never throws — every call returns a FundResult whose
 * `message` is the server's own wording (conflicts, closed campaign, short stock) so the screen can show it as-is.
 */
import { call, type FundResult } from '@/lib/fund';
import type { ScratchLiveState } from '@/lib/scratch/setup';
import type { ZoneStatus } from '@/lib/zonal';

export interface ScratchClubBalance {
  received: number;
  allocated: number;
  held: number;
  selfRedeemed: number;
  teamRedeemed: number;
}

export interface ScratchTeamPerson {
  id: string;
  name: string;
  employeeCode: string;
  levelName: string | null;
  levelCode: string | null;
  level: number | null;
  reportingToId: string | null;
  reportingToName: string | null;
  isActive: boolean;
  removed: boolean;
  /**
   * A zonal admin (ZTMSE at Pladis — server 2026-12-10+; absent from an older server). Their `levelName` is the
   * client's label for the level, so the screens show that name as their role.
   */
  isZonal?: boolean;
  /** clubId → balance */
  balances: Record<string, ScratchClubBalance>;
}

export interface ScratchTeamView {
  campaign: { id: string; name: string; code: string; liveState: ScratchLiveState; live: boolean; closedMessage: string | null; /** Not live but open to head office / Gifsy (sent to them and MIS); absent from an older server. */ openNote?: string | null };
  clubs: { id: string; name: string; sortOrder: number }[];
  actor: {
    kind: 'SALES' | 'ZONAL' | 'POOL' | 'READ';
    /** THE gate for every move on the page (role + campaign state) — not `campaign.live`: head office / Gifsy may move before launch. */
    canMove: boolean;
    me: ScratchTeamPerson | null;
    /** ZONAL only (null / absent for everyone else): the zone the zonal admin works in. */
    zone?: ScratchZone | null;
  };
  /** Pool operators + MIS only: clubId → { inPool, allocatedFromPool } */
  pool: Record<string, { inPool: number; allocatedFromPool: number }> | null;
  /** Live people in scope (never removed, never the viewer). */
  members: ScratchTeamPerson[];
  /** Removed people in scope who still hold cards (M3). */
  removedHolders: ScratchTeamPerson[];
  /**
   * Removed people the tree needs (server 2026-12-07+): removed holders, removed people with any redemption in the
   * campaign (so a parent's Redeemed = Σ its visible children), PLUS removed managers on the reporting chain
   * between a listed person and the viewer / the top — with full balances INCLUDING `teamRedeemed`. A superset of
   * `removedHolders`; only ever people inside the viewer's own scope. Absent from an older server (then removed rows
   * carry own redemptions only — see `hasRemovedTeamFigures`).
   */
  removedPeople?: ScratchTeamPerson[];
  removedHeldTotal: number;
}

/** The server sent `removedPeople` ⇒ every removed person carries a real `teamRedeemed` and removed managers are known. */
export function hasRemovedTeamFigures(view: Pick<ScratchTeamView, 'removedPeople'>): boolean {
  return Array.isArray(view.removedPeople);
}

/** Every removed person the view knows about (removedPeople ∪ removedHolders), each once. */
export function removedPeopleOf(view: Pick<ScratchTeamView, 'removedPeople' | 'removedHolders'>): ScratchTeamPerson[] {
  const out = new Map<string, ScratchTeamPerson>();
  for (const p of view.removedPeople ?? []) out.set(p.id, p);
  for (const p of view.removedHolders ?? []) if (!out.has(p.id)) out.set(p.id, p);
  return [...out.values()];
}

/** A zonal admin's zone: its ZNM (null when not set / invalid), the status, and the client's label (e.g. "ZTMSE"). */
export interface ScratchZone {
  znm: ScratchPersonRef | null;
  status: ZoneStatus;
  label: string;
}

/** The caller moves cards from their OWN stock (a sales person or a zonal admin) — not from the pool. */
export function isHolderActor(view: Pick<ScratchTeamView, 'actor'>): boolean {
  return view.actor.kind === 'SALES' || view.actor.kind === 'ZONAL';
}

/**
 * A zonal admin can GIVE cards only while their zone has a ZNM that is not removed (`OK`, or `ZNM_INACTIVE` — a vacant
 * ZNM position is passed through like any inactive manager). Taking back also works for a removed ZNM. Everyone else: true.
 */
export function canGiveInZone(view: Pick<ScratchTeamView, 'actor'>): boolean {
  if (view.actor.kind !== 'ZONAL') return true;
  const s = view.actor.zone?.status;
  return s === 'OK' || s === 'ZNM_INACTIVE';
}

/** The banner a zonal admin sees on the allocate screen (null for everyone else) — says exactly what they can do. */
export function zoneBanner(view: Pick<ScratchTeamView, 'actor'>): { tone: 'info' | 'warn'; text: string } | null {
  if (view.actor.kind !== 'ZONAL') return null;
  const z = view.actor.zone;
  const znm = z?.znm ? `${z.znm.name}${z.znm.employeeCode ? ` (${z.znm.employeeCode})` : ''}` : null;
  switch (z?.status) {
    case 'OK':
      return { tone: 'info', text: `Your zone: ${znm ?? 'your ZNM'} and everyone below them. You can give cards from your own stock to anyone in your zone and take back unredeemed cards from them.` };
    case 'ZNM_INACTIVE':
      return { tone: 'warn', text: `Your zone: ${znm ?? 'your ZNM'} — the ZNM position is vacant or inactive. You can still give cards to the people below it and take cards back.` };
    case 'ZNM_REMOVED':
      return { tone: 'warn', text: `The ZNM of your zone${znm ? ` (${znm})` : ''} has been removed. You can take back cards from your zone, but cannot give cards until head office picks your new ZNM on the Employee hierarchy page.` };
    default:
      return { tone: 'warn', text: 'Zone not set — ask head office to pick your ZNM on the Employee hierarchy page. Until then you cannot give or take back cards.' };
  }
}

export interface ScratchAllocationCampaign {
  id: string;
  name: string;
  code: string;
  startsAt: string;
  endsAt: string;
  liveState: ScratchLiveState;
  live: boolean;
}

export interface ScratchPersonRef {
  id: string;
  name: string;
  employeeCode: string | null;
  removed: boolean;
}

export interface ScratchMoveResult {
  allocationId: string;
  kind: 'ALLOCATE' | 'RETRIEVE';
  replayed: boolean;
  clubId: string;
  clubName: string;
  count: number;
  from: ScratchPersonRef | null;
  to: ScratchPersonRef | null;
  hops: { seq: number; from: ScratchPersonRef | null; to: ScratchPersonRef | null; count: number }[];
  levelsDropped: { person: ScratchPersonRef; count: number }[];
  message: string;
}

export interface ScratchRetrievalPreview {
  clubId: string;
  clubName: string;
  requested: number;
  available: number;
  short: boolean;
  from: ScratchPersonRef;
  to: ScratchPersonRef | null;
  wholePathReversed: number;
  levelsDropped: { person: ScratchPersonRef; count: number }[];
  summary: string;
}

export interface ScratchRemovedHolders {
  total: number;
  byClub: { clubId: string; clubName: string; count: number }[];
  rows: { salesUserId: string; name: string; employeeCode: string | null; clubId: string; clubName: string; count: number }[];
}

const id = encodeURIComponent;
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const C = (campaignId: string) => `/api/scratch/campaigns/${id(campaignId)}`;

export const scratchAllocationApi = {
  campaigns: () => call<ScratchAllocationCampaign[]>('/api/scratch/allocation/campaigns'),
  team: (campaignId: string) => call<ScratchTeamView>(`${C(campaignId)}/team`),
  removedHolders: (campaignId: string) => call<ScratchRemovedHolders>(`${C(campaignId)}/removed-holders`),
  allocate: (campaignId: string, body: { idempotencyKey: string; clubId: string; toSalesUserId: string; count: number }) =>
    call<ScratchMoveResult>(`${C(campaignId)}/allocations`, post(body)),
  previewRetrieval: (campaignId: string, q: { clubId: string; fromSalesUserId: string; count: number }) =>
    call<ScratchRetrievalPreview>(
      `${C(campaignId)}/retrievals/preview?clubId=${id(q.clubId)}&fromSalesUserId=${id(q.fromSalesUserId)}&count=${q.count}`,
    ),
  retrieve: (campaignId: string, body: { idempotencyKey: string; clubId: string; fromSalesUserId: string; count: number }) =>
    call<ScratchMoveResult>(`${C(campaignId)}/retrievals`, post(body)),
};

// ── Pure helpers ────────────────────────────────────────────────────────────────────────────────

/** A per-request id: the same id is re-sent on a retry of the SAME submit (server replays the first result). */
export function newRequestKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export const EMPTY_CLUB_BALANCE: ScratchClubBalance = { received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 };

export function balanceOf(p: ScratchTeamPerson | null | undefined, clubId: string): ScratchClubBalance {
  return p?.balances?.[clubId] ?? EMPTY_CLUB_BALANCE;
}

/** Picker label — unique per person (code included), level shown so two people with one name can be told apart. */
export function personLabel(p: Pick<ScratchTeamPerson, 'name' | 'employeeCode' | 'levelName' | 'removed'>): string {
  const bits = [p.name, p.employeeCode, p.levelName].filter(Boolean).join(' · ');
  return p.removed ? `${bits} (removed)` : bits;
}

export interface PickerOption {
  label: string;
  person: ScratchTeamPerson;
}

/**
 * Allocate targets: live, active team members (self is never in `members`). Inactive people are listed in
 * `excluded` with the reason so the screen can say WHY someone is missing (never a silent drop).
 */
export function allocateTargets(view: ScratchTeamView): { options: PickerOption[]; excluded: { person: ScratchTeamPerson; reason: string }[] } {
  const options: PickerOption[] = [];
  const excluded: { person: ScratchTeamPerson; reason: string }[] = [];
  for (const m of view.members) {
    if (m.removed) continue;
    if (!m.isActive) excluded.push({ person: m, reason: 'inactive — cards cannot be allocated to them' });
    else options.push({ label: personLabel(m), person: m });
  }
  return { options, excluded };
}

/**
 * Retrieve sources: team members holding cards of the club, and — in a separate group — removed users holding
 * cards (M3). `held` is the club's Held figure.
 */
export function retrieveSources(view: ScratchTeamView, clubId: string): { team: PickerOption[]; removed: PickerOption[] } {
  const opt = (p: ScratchTeamPerson): PickerOption => ({ label: `${personLabel(p)} — holds ${balanceOf(p, clubId).held}`, person: p });
  return {
    team: view.members.filter((m) => balanceOf(m, clubId).held > 0).map(opt),
    removed: view.removedHolders.filter((m) => balanceOf(m, clubId).held > 0).map(opt),
  };
}

/** What the caller can hand out for a club right now: their Held (SALES / ZONAL) or the pool (operators). */
export function availableToAllocate(view: ScratchTeamView, clubId: string): number {
  if (isHolderActor(view)) return balanceOf(view.actor.me, clubId).held;
  return view.pool?.[clubId]?.inPool ?? 0;
}

/** Client-side count check — the server re-checks everything; this only stops obvious typos early, loudly. */
export function countProblem(raw: string, max: number): string | null {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return 'Enter a whole number of cards.';
  const n = Number(t);
  if (n < 1) return 'Enter at least 1 card.';
  if (n > 10_000) return 'At most 10,000 cards can be moved in one go.';
  if (n > max) return `Only ${max} card${max === 1 ? '' : 's'} available.`;
  return null;
}

// ── Bulk allocation from the pool by Excel (owner 2026-12-07; background run 2026-12-08) ────────────
//   GET  /api/scratch/campaigns/:id/bulk-allocations/template.xlsx
//   POST /api/scratch/campaigns/:id/bulk-allocations/preview                    (file)       nothing moves
//   POST /api/scratch/campaigns/:id/bulk-allocations/preview/not-applied.xlsx   (file)       every rejected row
//   POST /api/scratch/campaigns/:id/bulk-allocations/confirm                    {previewId, fileSha256, acceptRepeatToken?} → 202 background run
//   GET  /api/scratch/campaigns/:id/bulk-allocations/runs/latest                the campaign's latest run (or null)
//   GET  /api/scratch/campaigns/:id/bulk-allocations/runs/:runId                live progress (poll)
// Pool operators only (CLIENT_ADMIN / assumed GIFSY_ADMIN). The full result is on Downloads. Rows already allocated by
// the same file are never allocated twice; allocating the same file AGAIN needs the preview's explicit token.

export interface BulkClubTotal {
  clubId: string;
  clubName: string;
  requested: number;
  inPool: number;
  short: number;
}

export interface BulkRow {
  rowNumber: number;
  employeeCode: string;
  employeeName: string | null;
  clubName: string;
  count: number | null;
}

export interface BulkAllocationPreview {
  campaign: { id: string; code: string; name: string; live: boolean };
  previewId: string;
  previewValidMinutes: number;
  fileName: string;
  fileSha256: string;
  rowsInFile: number;
  blankRows: number;
  counts: { ok: number; rejected: number; warnings: number; cards: number; toAllocate: number; alreadyDone: number };
  clubTotals: BulkClubTotal[];
  canConfirm: boolean;
  blockers: string[];
  earlierRunsWarning: string | null;
  /**
   * Owner 2026-12-08 ("only warn"): rows to allocate whose person + club ALREADY received cards from any bulk file in this
   * campaign. They are still allocated if confirmed — the screen lists them loudly and repeats the count in the dialog.
   */
  priorBulk: {
    rows: (BulkRow & { cardsBefore: number; lastAt: string; lastBy: string | null })[];
    total: number;
    truncated: boolean;
    cards: number;
  };
  priorBulkWarning: string | null;
  /** Present when this file was allocated before: allocating it AGAIN on purpose needs `token`. */
  repeat: { token: string; clubTotals: BulkClubTotal[]; canConfirm: boolean; blockers: string[]; cards: number } | null;
  toApply: BulkRow[];
  toApplyTotal: number;
  toApplyTruncated: boolean;
  rejected: (BulkRow & { reason: string | null })[];
  rejectedTotal: number;
  rejectedTruncated: boolean;
  warnings: { rowNumber: number; employeeCode: string; warning: string }[];
  warningsTotal: number;
  warningsTruncated: boolean;
}

export interface BulkAllocationQueued {
  runId: string;
  exportRequestId: string;
  rowsToAllocate: number;
  background: true;
  message: string;
}

export type BulkRunState = 'QUEUED' | 'RUNNING' | 'DONE' | 'STOPPED' | 'NOT_STARTED';

export interface BulkAllocationRun {
  runId: string;
  fileName: string;
  confirmedAt: string;
  /** Who confirmed it (null when unknown) and whether that was the signed-in user — the result is on THEIR Downloads. */
  confirmedBy: string | null;
  mine: boolean;
  state: BulkRunState;
  interrupted: boolean;
  repeat: boolean;
  rowsToAllocate: number;
  rowsDone: number;
  allocatedNow: number;
  cardsAllocatedNow: number;
  alreadyDone: number;
  notAppliedTotal: number;
  notApplied: (BulkRow & { reason: string })[];
  byClub: { clubId: string; clubName: string; cards: number; rows: number }[];
  stoppedReason: string | null;
  error: string | null;
  exportRequestId: string | null;
  downloadReady: boolean;
}

export type BlobResult = FundResult<{ blob: Blob; fileName: string }>;

async function failureText(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: unknown; message?: unknown } | null;
    const raw = b?.error ?? b?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (Array.isArray(raw)) return raw.join(', ');
    if (raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string') return (raw as { message: string }).message;
  } catch {
    /* not JSON */
  }
  if (res.status === 403) return "You don't have permission to download this.";
  return `The download failed (error ${res.status}). Please try again.`;
}

/** A server-built file as a Blob + its name, or the server's reason (never an error page saved as a file). */
async function blobOf(url: string, init: RequestInit | undefined, fallback: string): Promise<BlobResult> {
  let res: Response;
  try {
    res = await (init ? fetch(url, init) : fetch(url));
  } catch {
    return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
  }
  const type = res.headers?.get?.('content-type') ?? '';
  if (!res.ok || type.includes('application/json')) return { ok: false, status: res.status, message: await failureText(res) };
  const cd = res.headers?.get?.('content-disposition') ?? '';
  const m = /filename="?([^";]+)"?/i.exec(cd);
  return { ok: true, data: { blob: await res.blob(), fileName: m?.[1] ?? fallback } };
}

const B = (campaignId: string) => `${C(campaignId)}/bulk-allocations`;
const withFile = (file: File): RequestInit => {
  const form = new FormData();
  form.append('file', file);
  return { method: 'POST', body: form };
};

export const scratchBulkAllocationApi = {
  template: (campaignId: string): Promise<BlobResult> => blobOf(`${B(campaignId)}/template.xlsx`, undefined, 'scratch-bulk-allocation-template.xlsx'),
  preview: (campaignId: string, file: File) => call<BulkAllocationPreview>(`${B(campaignId)}/preview`, withFile(file)),
  previewRejectedXlsx: (campaignId: string, file: File): Promise<BlobResult> =>
    blobOf(`${B(campaignId)}/preview/not-applied.xlsx`, withFile(file), 'scratch-bulk-allocation-rejected.xlsx'),
  confirm: (campaignId: string, body: { previewId: string; fileSha256: string; acceptRepeatToken?: string }) =>
    call<BulkAllocationQueued>(`${B(campaignId)}/confirm`, post(body)),
  latest: (campaignId: string) => call<{ run: BulkAllocationRun | null }>(`${B(campaignId)}/runs/latest`),
  run: (campaignId: string, runId: string) => call<BulkAllocationRun>(`${B(campaignId)}/runs/${id(runId)}`),
};

/** Client-side file check before upload — the server re-checks everything (10 MiB = the server's multer limit). */
export function bulkFileProblem(file: File | null): string | null {
  if (!file) return 'Choose the filled-in Excel file first.';
  if (!/\.xlsx$/i.test(file.name)) return 'Upload the Excel file (.xlsx) made from the template.';
  if (file.size > 10 * 1024 * 1024) return 'The file is too large — the limit is 10 MB.';
  return null;
}

export type ConfirmFailureKind = 'EXPIRED' | 'RUNNING' | 'SHORTAGE' | 'CLOSED' | 'CHANGED' | 'NETWORK' | 'OTHER';

/** S8: what a failed confirm means for the screen — the copy and whether the preview must be redone. */
export function confirmFailure(r: { status?: number; message: string }): { kind: ConfirmFailureKind; message: string; clearPreview: boolean } {
  const m = r.message;
  if (r.status === undefined || r.status === 0 || r.status >= 500) {
    return {
      kind: 'NETWORK',
      message: `${m} Check the progress below or on Downloads before trying again — a run that started is never doubled (rows already allocated are skipped).`,
      clearPreview: false,
    };
  }
  if (/more than an hour old|not previewed here|Preview the file again before confirming/i.test(m)) return { kind: 'EXPIRED', message: `${m}`, clearPreview: true };
  if (/in progress|interrupted and may still resume/i.test(m)) return { kind: 'RUNNING', message: m, clearPreview: false };
  if (/short by/i.test(m)) return { kind: 'SHORTAGE', message: m, clearPreview: true };
  if (/closed/i.test(m)) return { kind: 'CLOSED', message: m, clearPreview: true };
  if (/since your preview|already allocated by an earlier run/i.test(m)) return { kind: 'CHANGED', message: m, clearPreview: true };
  return { kind: 'OTHER', message: m, clearPreview: false };
}

/** Start of every "campaign closed" refusal (api ALLOCATION_CLOSED_PREFIX) — the page then reloads the campaign's state. */
export const ALLOCATION_CLOSED_PREFIX = 'Allocation and retrieval are closed';
