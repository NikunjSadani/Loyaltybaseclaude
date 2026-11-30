/**
 * Scratch cards — allocate / retrieve (WP-W4): client types, fetch helpers and pure view helpers for
 *   GET  /api/scratch/allocation/campaigns                          campaign picker (reader roles)
 *   GET  /api/scratch/campaigns/:campaignId/team                    balances per club + team + removed holders (M3)
 *   GET  /api/scratch/campaigns/:campaignId/removed-holders         M3 tile ("Cards held by removed users: N")
 *   POST /api/scratch/campaigns/:campaignId/allocations             {idempotencyKey, clubId, toSalesUserId, count}
 *   GET  /api/scratch/campaigns/:campaignId/retrievals/preview      which levels drop (OQ-2′ / OQ-13) — read-only
 *   POST /api/scratch/campaigns/:campaignId/retrievals              {idempotencyKey, clubId, fromSalesUserId, count}
 * proxied to backend /v1/… (api/src/scratch/allocation). Never throws — every call returns a FundResult whose
 * `message` is the server's own wording (conflicts, closed campaign, short stock) so the screen can show it as-is.
 */
import { call, type FundResult } from '@/lib/fund';
import type { ScratchLiveState } from '@/lib/scratch/setup';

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
  /** clubId → balance */
  balances: Record<string, ScratchClubBalance>;
}

export interface ScratchTeamView {
  campaign: { id: string; name: string; code: string; liveState: ScratchLiveState; live: boolean; closedMessage: string | null };
  clubs: { id: string; name: string; sortOrder: number }[];
  actor: { kind: 'SALES' | 'POOL' | 'READ'; canMove: boolean; me: ScratchTeamPerson | null };
  /** Pool operators + MIS only: clubId → { inPool, allocatedFromPool } */
  pool: Record<string, { inPool: number; allocatedFromPool: number }> | null;
  members: ScratchTeamPerson[];
  removedHolders: ScratchTeamPerson[];
  removedHeldTotal: number;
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

/** What the caller can hand out for a club right now: their Held (SALES) or the pool (operators). */
export function availableToAllocate(view: ScratchTeamView, clubId: string): number {
  if (view.actor.kind === 'SALES') return balanceOf(view.actor.me, clubId).held;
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
