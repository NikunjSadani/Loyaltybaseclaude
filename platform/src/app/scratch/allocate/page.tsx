'use client';

/**
 * /scratch/allocate — "Allocate/Retrieve Cards" (WP-W4, design §4.6, §7.1), rebuilt to the OLD app's layout and wording
 * with the new portal's safety kept ("best of both worlds", owner 2026-12-07).
 *
 * Roles (nav + backend): SALES (any rung — they move cards they hold to ANYONE below them and take cards back from anyone
 * below), CLIENT_ADMIN and assumed GIFSY_ADMIN (pool operators — allocate from the pool to any live sales user).
 * MIS_USER opens it read-only (balances + overview, no Card Management). A zonal admin (ZONAL_ADMIN — Pladis "ZTMSE",
 * 2026-12-10) moves cards from their OWN stock to anyone in their zone (the ZNM + everyone below) and takes cards back from
 * anyone in it; a banner names the zone (or says it is not set). The backend re-checks everything: downline / zone
 * scope, self-allocation, removed / inactive targets, stock, closed campaign (OQ-14). Head office / Gifsy may also move cards
 * while the campaign is switched off or not started, never after it ended (owner 2026-12-24) — `actor.canMove` is the gate.
 *
 * Order (old screen):
 *  0. Warning at the top (old text): a redeemed card is used up whatever the approval outcome.
 *  1. "My Card Balance" — every club in one table. Sales: Received · Allocated · Self Redeemed · Total Redeemed ·
 *     Available to Allocate. Pool viewers (HO / Gifsy / MIS): "Card Balance — campaign pool" with Total cards ·
 *     Allocated · Total Redeemed · Available to Allocate; "—" when the server sent no figure (never a made-up 0).
 *  2. "Card Management" — Operation (+ Allocate / − Retrieve), "Allocation to" (role filter = levels below), "Which HQ
 *     (Filter by)" (managers above that role — removed managers included at their real place, tagged "(removed)" — tick
 *     boxes narrow the list), "Employee HQ" ("ERP ID – Name"; recipients are live + active people only), Club
 *     ("Classic (12 available)"), Number of Cards, one full-width button. Kept from the new app: confirm dialog (retrieve
 *     shows the server's own preview of which levels drop), idempotency keys, the server's wording on refusals, a
 *     separate "removed users holding cards" retrieval, the dashboard deep link `?retrieveFrom=` (opens Retrieve with the
 *     person and club chosen), in-place refresh after a move (the success message stays) + the portal's /scratch/me.
 *  3. "Card Distribution Overview" — the all-clubs expandable tree (CardDistributionTree).
 *
 * Campaign: the ONE portal choice (usePageCampaign). Inside the /scratch shell the header switch carries it and this page
 * shows no picker of its own; rendered outside the shell (ScratchHeaderCampaignContext false) it shows a select.
 */

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Filter, Info, Loader2, Lock, Search, UserX } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { SearchableSelect } from '@/components/ui/searchable-select';
import {
  ALLOCATION_CLOSED_PREFIX,
  availableToAllocate,
  balanceOf,
  canGiveInZone,
  countProblem,
  newRequestKey,
  removedPeopleOf,
  scratchAllocationApi,
  type ScratchAllocationCampaign,
  type ScratchMoveResult,
  type ScratchRetrievalPreview,
  type ScratchTeamPerson,
  type ScratchTeamView,
  zoneBanner,
} from '@/lib/scratch/allocation';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { choosePortalCampaign, useRefreshScratchMe } from '@/lib/scratch/me';
import { CampaignFallbackNote, usePageCampaign } from '../_components/scratch-shared';
import { ScratchHeaderCampaignContext } from '../_components/scratch-campaign-switch';
import { CardDistributionTree } from './_components/distribution-tree';
import { BulkAllocateCard } from './_components/bulk-allocate';

type Load<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };
type Op = 'allocate' | 'retrieve';
/** A request to open Retrieve with a person (and club) chosen — `n` changes on every request so a repeat re-applies. */
interface RetrievePrefill {
  id: string;
  club: string;
  n: number;
  /** From the removed-users list: bring Card Management into view and move focus there. */
  focus: boolean;
}

function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1 min-w-0 break-words">{message}</div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry} className="min-h-11 sm:min-h-0">
          Retry
        </Button>
      )}
    </div>
  );
}

function SuccessBox({ result }: { result: ScratchMoveResult }) {
  const ref = useRef<HTMLDivElement>(null);
  // Move focus to the result so keyboard / screen-reader users land on it after the dialog closes.
  useEffect(() => {
    ref.current?.focus();
  }, [result]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="status"
      data-testid="move-success"
      className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-400"
    >
      <div className="flex items-start gap-2">
        <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{result.message}</span>
      </div>
      {result.kind === 'RETRIEVE' && result.levelsDropped.length > 0 && (
        <p className="mt-1 ml-6 text-green-900 break-words">
          Counts reduced: {result.levelsDropped.map((l) => `${l.person.name}${l.person.removed ? ' (removed)' : ''} −${l.count}`).join(', ')}
        </p>
      )}
    </div>
  );
}

/** Indian digit grouping for every count shown (12,34,567). */
const inr = (v: unknown) => Number(v ?? 0).toLocaleString('en-IN');

/** Deep-link parameters (read once on mount; client-only). */
function readDeepLink(): { campaign: string; club: string; retrieveFrom: string } {
  try {
    const p = new URLSearchParams(window.location.search);
    return { campaign: p.get('campaign') ?? '', club: p.get('club') ?? '', retrieveFrom: p.get('retrieveFrom') ?? '' };
  } catch {
    return { campaign: '', club: '', retrieveFrom: '' };
  }
}

/** "ERP ID – Name" (the old app's picker wording). */
function erpLabel(p: Pick<ScratchTeamPerson, 'employeeCode' | 'name'>): string {
  return `${p.employeeCode || 'N/A'} – ${p.name}`;
}

/** Picker labels must be unique (the picker works on text) — a clash gets the level, then the id, appended. */
function labelled(people: ScratchTeamPerson[], suffix = ''): { label: string; person: ScratchTeamPerson }[] {
  const seen = new Set<string>();
  return people.map((p) => {
    let label = `${erpLabel(p)}${suffix}`;
    if (seen.has(label) && p.levelName) label = `${erpLabel(p)} (${p.levelName})${suffix}`;
    if (seen.has(label)) label = `${erpLabel(p)} [${p.id}]${suffix}`;
    seen.add(label);
    return { label, person: p };
  });
}

/** The level a person sits at, as a filter key + readable name (code shown too when it adds something). */
function levelKey(p: ScratchTeamPerson): string | null {
  return p.levelCode ?? p.levelName ?? null;
}
function levelText(p: Pick<ScratchTeamPerson, 'levelName' | 'levelCode' | 'isZonal'>): string {
  // A zonal admin's level is shown by the client's own label only (e.g. "ZTMSE") — never the internal code.
  if (p.isZonal && p.levelName) return p.levelName;
  if (p.levelName && p.levelCode && p.levelName.toUpperCase() !== p.levelCode.toUpperCase()) return `${p.levelName} (${p.levelCode})`;
  return p.levelName ?? p.levelCode ?? '';
}

const holdsAny = (p: ScratchTeamPerson) => Object.values(p.balances ?? {}).some((b) => b.held > 0);

export default function ScratchAllocatePage() {
  const [campaigns, setCampaigns] = useState<Load<ScratchAllocationCampaign[]>>({ status: 'loading' });
  // The campaign is the ONE portal choice (header switch, `?c=` / remembered); this page's own list only decides what
  // it can show — a choice not in it falls back like the header does, with a plain note on screen.
  const page = usePageCampaign(campaigns.status === 'ready' ? campaigns.data : null);
  const campaignId = page.id;
  // Inside the /scratch shell the header switch is the ONE picker — no second one here (same rule as WithScratchCampaign).
  const headerHasChoice = useContext(ScratchHeaderCampaignContext);
  const refreshMe = useRefreshScratchMe();
  const [team, setTeam] = useState<Load<ScratchTeamView>>({ status: 'loading' });
  // Retrieve prefill from the removed-users list or the dashboard deep link.
  const [prefill, setPrefill] = useState<RetrievePrefill>({ id: '', club: '', n: 0, focus: false });
  /** Why a deep-link retrieve was not applied (other campaign / closed / view only) — said on screen, never dropped silently. */
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const deepLink = useRef<{ campaign: string; club: string; retrieveFrom: string } | null>(null);
  const teamSeq = useRef(0);
  /** A balance refresh failed after a move — the last good balances stay on screen, with this message. */
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const loadCampaigns = useCallback(async () => {
    setCampaigns({ status: 'loading' });
    const r = await scratchAllocationApi.campaigns();
    if (!r.ok) return setCampaigns({ status: 'error', message: r.message });
    // A deep link (`?campaign=`, e.g. from the dashboard) switches the whole portal to it, so the header agrees.
    const wanted = deepLink.current?.campaign;
    if (wanted && r.data.some((c) => c.id === wanted)) choosePortalCampaign(wanted);
    setCampaigns({ status: 'ready', data: r.data });
  }, []);

  /** `quiet`: refresh after a move — keep the screen (and its success message) and swap the figures in place. */
  const loadTeam = useCallback(async (id: string, quiet = false) => {
    if (!id) return;
    const seq = ++teamSeq.current;
    if (!quiet) setTeam({ status: 'loading' });
    setRefreshError(null);
    const r = await scratchAllocationApi.team(id);
    if (seq !== teamSeq.current) return; // a newer campaign / refresh was asked for since
    if (!r.ok) {
      if (quiet) setRefreshError(r.message);
      else setTeam({ status: 'error', message: r.message });
      return;
    }
    setTeam({ status: 'ready', data: r.data });
    const link = deepLink.current;
    deepLink.current = null; // consumed by the first team that loads — a Retry / refresh never re-applies it
    if (link?.retrieveFrom) {
      // Only for the campaign the link was made for: a header switch during the first load must not hand the
      // prefill to another campaign's team.
      if (link.campaign && link.campaign !== r.data.campaign.id) {
        setLinkNote('The retrieve link was for a different campaign, so nobody was chosen to take cards back from.');
      } else if (r.data.actor.kind === 'READ') {
        setLinkNote('View only — cards cannot be retrieved from this account.');
      } else if (!r.data.actor.canMove) {
        setLinkNote(r.data.campaign.liveState === 'NOT_STARTED' ? 'Cards cannot be retrieved from the link because this campaign has not started.' : 'Cards cannot be retrieved from the link because this campaign is closed.');
      } else {
        setPrefill((cur) => ({ id: link.retrieveFrom, club: link.club, n: cur.n + 1, focus: false }));
      }
    }
  }, []);

  useEffect(() => {
    deepLink.current = readDeepLink();
    void loadCampaigns();
  }, [loadCampaigns]);
  useEffect(() => {
    void loadTeam(campaignId);
  }, [campaignId, loadTeam]);
  // A campaign switch (header) drops a pending retrieve prefill — it belonged to the other campaign.
  const shownCampaign = useRef('');
  useEffect(() => {
    if (shownCampaign.current && shownCampaign.current !== campaignId) {
      setPrefill((r) => ({ id: '', club: '', n: r.n + 1, focus: false }));
      setLinkNote(null);
    }
    shownCampaign.current = campaignId;
  }, [campaignId]);

  if (campaigns.status === 'loading') {
    return (
      <div className="py-16 text-center text-sm text-gray-500" role="status">
        <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
        Loading campaigns…
      </div>
    );
  }
  if (campaigns.status === 'error') return <ErrorBox message={campaigns.message} onRetry={loadCampaigns} />;
  if (campaigns.data.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Allocate/Retrieve Cards</CardTitle>
          <CardDescription>There is no scratch-card campaign for this brand yet.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <div className="space-y-4 min-w-0">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-gray-900">Allocate/Retrieve Cards</h1>
          <p className="text-sm text-gray-500">Manage scratch card allocation to your team.</p>
        </div>
        {!headerHasChoice && campaigns.data.length > 1 && page.campaign ? (
          <label className="flex w-full min-w-0 flex-col text-sm text-gray-700 sm:ml-auto sm:w-auto">
            Campaign
            <select
              aria-label="Campaign"
              data-testid="allocate-campaign-select"
              className="mt-1 min-h-11 w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm sm:w-auto"
              value={page.campaign.id}
              onChange={(e) => choosePortalCampaign(e.target.value)}
            >
              {campaigns.data.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({LIVE_STATE_LABEL[c.liveState]})
                </option>
              ))}
            </select>
          </label>
        ) : page.campaign && (
          <p className="text-sm text-gray-700 sm:ml-auto" data-testid="allocate-campaign">
            Campaign: <span className="font-semibold text-gray-900">{page.campaign.name}</span> ({LIVE_STATE_LABEL[page.campaign.liveState]})
          </p>
        )}
      </div>
      <CampaignFallbackNote notice={page.notice} />

      {team.status === 'loading' && (
        <div className="py-10 text-center text-sm text-gray-500" role="status">
          <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
          Loading balances…
        </div>
      )}
      {team.status === 'error' && <ErrorBox message={team.message} onRetry={() => loadTeam(campaignId)} />}
      {team.status === 'ready' && refreshError && (
        <ErrorBox message={`The move was saved, but the balances below could not be refreshed: ${refreshError}`} onRetry={() => loadTeam(campaignId, true)} />
      )}
      {linkNote && (
        <p role="status" data-testid="allocate-link-note" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {linkNote}
        </p>
      )}
      {team.status === 'ready' && (
        <TeamBody
          view={team.data}
          prefill={prefill}
          onRetrieveFrom={(id, club) => setPrefill((r) => ({ id, club, n: r.n + 1, focus: true }))}
          onPrefillApplied={() => setPrefill((r) => ({ ...r, id: '', club: '' }))}
          onMoved={() => {
            void loadTeam(campaignId, true);
            void refreshMe();
          }}
          onClosed={(message) => {
            // The campaign ended (or was switched off for this viewer) while the page was open: say why, then reload its state.
            setLinkNote(`Nothing was moved. ${message}`);
            void loadTeam(campaignId);
            void refreshMe();
          }}
        />
      )}
    </div>
  );
}

function TeamBody({
  view,
  prefill,
  onRetrieveFrom,
  onPrefillApplied,
  onMoved,
  onClosed,
}: {
  view: ScratchTeamView;
  prefill: RetrievePrefill;
  onRetrieveFrom: (id: string, club: string) => void;
  onPrefillApplied: () => void;
  onMoved: () => void;
  onClosed: (message: string) => void;
}) {
  const readOnly = view.actor.kind === 'READ';

  if (view.clubs.length === 0) {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-gray-600">This campaign has no clubs yet — nothing to allocate.</CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4 min-w-0">
      <div
        role="note"
        data-testid="allocate-used-for-good-warning"
        className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2"
      >
        <span className="font-medium">
          ⚠️ Scratch card will be blocked for future use once it is redeemed, irrespective of whether transaction is approved or declined.
        </span>
      </div>
      {!view.campaign.live && view.campaign.openNote && (
        <div role="status" data-testid="allocate-before-live" className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 flex items-start gap-2">
          <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{view.campaign.openNote}</span>
        </div>
      )}
      {!view.campaign.live && !view.campaign.openNote && (
        <div role="status" data-testid="allocate-closed" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
          <Lock className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{view.campaign.closedMessage ?? 'Allocation and retrieval are closed for this campaign.'}</span>
        </div>
      )}
      {readOnly && (
        <p className="text-sm text-gray-600" role="note">
          View only — MIS users can see balances but cannot move cards.
        </p>
      )}
      <ZoneBanner view={view} />

      <MyCardBalance view={view} />

      {/* Only when someone removed still holds cards — a "0" tile is noise (audit 2026-12-04). */}
      {view.removedHeldTotal > 0 && <RemovedHolders view={view} canMove={view.actor.canMove && !readOnly} onRetrieve={onRetrieveFrom} />}

      {!readOnly && view.actor.canMove && <CardManagement view={view} prefill={prefill} onPrefillApplied={onPrefillApplied} onMoved={onMoved} onClosed={onClosed} />}

      {/* Pool operators only (HO / assumed Gifsy): many pool allocations from one Excel file (owner 2026-12-07). */}
      {view.actor.kind === 'POOL' && view.actor.canMove && <BulkAllocateCard view={view} onMoved={onMoved} />}

      {/* 3. Card Distribution Overview — the tree brings its own card, title and description. */}
      <CardDistributionTree view={view} />
    </div>
  );
}

/** Zonal admin only: which zone they work in, or that it is not set (never a silent empty screen). */
function ZoneBanner({ view }: { view: ScratchTeamView }) {
  const b = zoneBanner(view);
  if (!b) return null;
  const cls =
    b.tone === 'info' ? 'border-blue-200 bg-blue-50 text-blue-900' : 'border-amber-300 bg-amber-50 text-amber-900';
  return (
    <div role="status" data-testid="allocate-zone-banner" data-tone={b.tone} className={`rounded-lg border px-4 py-3 text-sm ${cls}`}>
      {b.text}
    </div>
  );
}

// ── 1. My Card Balance ───────────────────────────────────────────────────────────────────────────

const DASH = <span title="No figure for this club">—</span>;

/**
 * Every club at once (the old "My Card Balance"). Sales: their own figures. Pool view (HO / Gifsy, and MIS read-only):
 * the campaign pool — Total cards = in pool + allocated from pool, Total Redeemed = allocated from pool − held by anyone. A club with no pool entry shows "—", never a made-up 0. Wide on a phone → scrolls sideways
 * inside its own box.
 */
function MyCardBalance({ view }: { view: ScratchTeamView }) {
  const me = view.actor.me;
  const poolView = !me && !!view.pool;
  /**
   * Pool Total Redeemed per club = allocated from pool − cards held by ANYONE (live members + removed holders). A card
   * is IN_POOL, HELD or ISSUED (redeemed), and every card outside the pool left it through a pool allocation, so this
   * is exactly the ISSUED count — including cards redeemed by people since removed who now hold nothing (a newer server
   * lists them in `removedPeople`; either way they hold 0, so the figure is the same). null ("—") when the pool figure is missing, a holder has no row for the club, or the
   * sum comes out negative (inconsistent data — never shown as a made-up number).
   */
  const redeemedByClub = useMemo(() => {
    const out = new Map<string, number | null>();
    // `removedPeople` also lists removed managers and removed redeemers who hold nothing — they add 0 here; every
    // holder (live or removed) is counted exactly once.
    const people = new Map([...view.members, ...removedPeopleOf(view)].map((p) => [p.id, p]));
    for (const c of view.clubs) {
      const pool = view.pool?.[c.id];
      if (!pool) {
        out.set(c.id, null);
        continue;
      }
      let held = 0;
      let missing = false;
      for (const p of people.values()) {
        const b = p.balances?.[c.id];
        if (!b) {
          missing = true;
          break;
        }
        held += b.held;
      }
      const v = pool.allocatedFromPool - held;
      out.set(c.id, missing || v < 0 ? null : v);
    }
    return out;
  }, [view]);
  if (!me && !poolView) {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-gray-600">No balance to show for this campaign.</CardContent>
      </Card>
    );
  }
  const th = 'px-3 py-2 text-right font-medium text-gray-600 whitespace-nowrap';
  const td = 'px-3 py-2 text-right tabular-nums whitespace-nowrap';
  const title = me ? 'My Card Balance' : 'Card Balance — campaign pool';
  const headers = me
    ? ['Received', 'Allocated', 'Self Redeemed', 'Total Redeemed', 'Available to Allocate']
    : ['Total cards', 'Allocated', 'Total Redeemed', 'Available to Allocate'];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{me ? 'Your current card allocation across all clubs' : 'The campaign pool across all clubs'}</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        <div className="max-w-full overflow-x-auto" data-testid="all-clubs-scroll">
          <table className="w-full text-sm" aria-label={title} data-testid="all-clubs-balances">
            <thead>
              <tr className="border-b border-gray-200">
                <th scope="col" className="px-3 py-2 text-left font-medium text-gray-600 whitespace-nowrap">
                  Club
                </th>
                {headers.map((h) => (
                  <th key={h} scope="col" className={th}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.clubs.map((c) => {
                const b = balanceOf(me, c.id);
                const p = view.pool?.[c.id];
                return (
                  <tr key={c.id} data-testid={`all-clubs-row-${c.id}`} className="border-b border-gray-100">
                    <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900 whitespace-nowrap">
                      {c.name}
                    </th>
                    {me ? (
                      <>
                        <td className={td}>{inr(b.received)}</td>
                        <td className={td}>{inr(b.allocated)}</td>
                        <td className={td}>{inr(b.selfRedeemed)}</td>
                        <td className={td}>{inr(b.selfRedeemed + b.teamRedeemed)}</td>
                        <td className={`${td} font-semibold`}>{inr(b.held)}</td>
                      </>
                    ) : (
                      <>
                        <td className={td}>{p ? inr(p.inPool + p.allocatedFromPool) : DASH}</td>
                        <td className={td}>{p ? inr(p.allocatedFromPool) : DASH}</td>
                        <td className={td}>{redeemedByClub.get(c.id) == null ? DASH : inr(redeemedByClub.get(c.id))}</td>
                        <td className={`${td} font-semibold`}>{p ? inr(p.inPool) : DASH}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

// ── Removed users still holding cards (new-app safety, M3) ───────────────────────────────────────

function RemovedHolders({ view, canMove, onRetrieve }: { view: ScratchTeamView; canMove: boolean; onRetrieve: (id: string, club: string) => void }) {
  const holders = view.removedHolders.filter(holdsAny);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserX className="w-4 h-4" aria-hidden="true" />
          Cards held by removed users: {inr(view.removedHeldTotal)}
        </CardTitle>
        <CardDescription>These people have left the team but still hold cards. Retrieve them so they can be used.</CardDescription>
      </CardHeader>
      {holders.length > 0 && (
        <CardContent>
          <ul className="divide-y divide-gray-100">
            {holders.map((p) => {
              const clubs = view.clubs.filter((c) => balanceOf(p, c.id).held > 0);
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 break-words">
                    {erpLabel(p)} — holds {clubs.map((c) => `${c.name} ${inr(balanceOf(p, c.id).held)}`).join(', ')}
                  </span>
                  {canMove && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="min-h-11 sm:min-h-0"
                      onClick={() => onRetrieve(p.id, clubs[0]?.id ?? '')}
                      aria-label={`Retrieve from ${p.name}`}
                    >
                      Retrieve
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </CardContent>
      )}
    </Card>
  );
}

// ── 2. Card Management ───────────────────────────────────────────────────────────────────────────

interface HqNode {
  person: ScratchTeamPerson;
  children: HqNode[];
  /** A manager directly above someone at the chosen role — these get the tick box. */
  tickable: boolean;
}

const SEARCH_PLACEHOLDER = 'Search by name or ERP ID…';

/** Walk up the reporting line inside `byId` (cycle-safe). */
function ancestorsOf(p: ScratchTeamPerson, byId: Map<string, ScratchTeamPerson>): ScratchTeamPerson[] {
  const out: ScratchTeamPerson[] = [];
  const seen = new Set<string>([p.id]);
  let cur = p.reportingToId ? byId.get(p.reportingToId) : undefined;
  while (cur && !seen.has(cur.id)) {
    out.push(cur);
    seen.add(cur.id);
    cur = cur.reportingToId ? byId.get(cur.reportingToId) : undefined;
  }
  return out;
}

/**
 * The managers above the chosen role as a tree. Built by a visited-set walk from the natural roots, then any manager
 * not reached (a reportingTo loop) becomes an extra root — every manager appears exactly once and nothing recurses
 * forever (same approach as the distribution tree).
 */
function buildHqTree(people: ScratchTeamPerson[], tickable: Set<string>): HqNode[] {
  const ids = new Set(people.map((p) => p.id));
  const kids = new Map<string, ScratchTeamPerson[]>();
  const naturalRoots: ScratchTeamPerson[] = [];
  for (const p of people) {
    if (p.reportingToId && ids.has(p.reportingToId) && p.reportingToId !== p.id) {
      const list = kids.get(p.reportingToId) ?? [];
      list.push(p);
      kids.set(p.reportingToId, list);
    } else naturalRoots.push(p);
  }
  const byName = (a: ScratchTeamPerson, b: ScratchTeamPerson) => a.name.localeCompare(b.name);
  const seen = new Set<string>();
  const grow = (p: ScratchTeamPerson): HqNode => {
    seen.add(p.id);
    const children = (kids.get(p.id) ?? []).filter((c) => !seen.has(c.id)).sort(byName);
    children.forEach((c) => seen.add(c.id));
    return { person: p, tickable: tickable.has(p.id), children: children.map(grow) };
  };
  const roots = naturalRoots.sort(byName).map(grow);
  for (const p of [...people].sort(byName)) if (!seen.has(p.id)) roots.push(grow(p));
  return roots;
}

function CardManagement({
  view,
  prefill,
  onPrefillApplied,
  onMoved,
  onClosed,
}: {
  view: ScratchTeamView;
  prefill: RetrievePrefill;
  onPrefillApplied: () => void;
  onMoved: () => void;
  onClosed: (message: string) => void;
}) {
  const [op, setOp] = useState<Op>('allocate');
  const [role, setRole] = useState('');
  const [hqSearch, setHqSearch] = useState('');
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [personId, setPersonId] = useState('');
  const [removedId, setRemovedId] = useState('');
  const [clubChoice, setClubChoice] = useState('');
  const [count, setCount] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmAllocate, setConfirmAllocate] = useState(false);
  const [preview, setPreview] = useState<ScratchRetrievalPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState<ScratchMoveResult | null>(null);
  // One key per intended movement: a retry of the SAME confirm re-sends it (server replays); any edit makes a new one.
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const rootRef = useRef<HTMLDivElement>(null);

  const clubId = view.clubs.some((c) => c.id === clubChoice) ? clubChoice : view.clubs[0]?.id ?? '';
  const club = view.clubs.find((c) => c.id === clubId);
  // Pool operators (and MIS) hand out pool stock; a sales person or a zonal admin hands out their own Held.
  const pooled = view.actor.kind === 'POOL' || view.actor.kind === 'READ';
  /** A zonal admin whose zone has no usable ZNM cannot give (the banner says why); taking back may still work. */
  const giveBlocked = !canGiveInZone(view);

  // Live people below the caller (members never include the caller) — the only possible recipients.
  const live = useMemo(() => view.members.filter((m) => !m.removed), [view]);
  // Live + removed people the server placed in the hierarchy: used to walk reporting lines, so a removed manager keeps
  // their real place in "Which HQ" (tickable, tagged "(removed)") and their live people stay reachable.
  const byId = useMemo(() => new Map([...live, ...removedPeopleOf(view)].map((m) => [m.id, m])), [live, view]);

  /** "Allocation to": every level that exists below the caller, top level first. */
  const roleOptions = useMemo(() => {
    // Top of the hierarchy first, like the old app (owner 2026-12-07). The level NUMBER has no fixed direction across
    // brands (Pladis staging: 1 = XSR, the lowest rung), so order by where each level actually sits in the reporting
    // chain: its shallowest depth below the top of this list. Ties / unknown depth fall back to the name.
    const depthOf = new Map<string, number>();
    const depth = (id: string): number => {
      const seen = new Set<string>();
      let d = 0;
      let cur = byId.get(id);
      while (cur?.reportingToId && byId.has(cur.reportingToId) && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = byId.get(cur.reportingToId);
        d += 1;
      }
      return d;
    };
    const m = new Map<string, { key: string; text: string }>();
    for (const p of live) {
      const key = levelKey(p);
      if (!key) continue;
      const d = depth(p.id);
      if (!depthOf.has(key) || d < depthOf.get(key)!) depthOf.set(key, d);
      if (!m.has(key)) m.set(key, { key, text: levelText(p) });
    }
    return [...m.values()].sort((a, b) => depthOf.get(a.key)! - depthOf.get(b.key)! || a.text.localeCompare(b.text));
  }, [live, byId]);
  const activeRole = roleOptions.some((r) => r.key === role) ? role : '';
  const atRole = useMemo(() => (activeRole ? live.filter((p) => levelKey(p) === activeRole) : live), [live, activeRole]);

  /**
   * Managers above the chosen role (inside the caller's team, removed managers included at their real place); tick boxes
   * on the DIRECT managers (old app rule) — a removed direct manager is tickable too, so the people under them can be found.
   */
  const { hqTree, directManagers } = useMemo(() => {
    if (!activeRole) return { hqTree: [] as HqNode[], directManagers: new Set<string>() };
    const direct = new Set<string>();
    const above = new Map<string, ScratchTeamPerson>();
    for (const p of atRole) {
      if (p.reportingToId && byId.has(p.reportingToId)) direct.add(p.reportingToId);
      for (const a of ancestorsOf(p, byId)) above.set(a.id, a);
    }
    return { hqTree: buildHqTree([...above.values()], direct), directManagers: direct };
  }, [activeRole, atRole, byId]);

  // Ticks only count for managers still directly above someone at the role.
  const liveTicks = useMemo(() => new Set([...ticked].filter((id) => directManagers.has(id))), [ticked, directManagers]);
  const ticking = liveTicks.size > 0;
  const filtersOn = !!activeRole || ticking;

  /** Old rule: with ticks, a person is listed only when their DIRECT manager is ticked. */
  const filtered = useMemo(
    () => (ticking ? atRole.filter((p) => !!p.reportingToId && liveTicks.has(p.reportingToId)) : atRole),
    [atRole, ticking, liveTicks],
  );

  // Allocate: live + active people (inactive are named with the reason — never a silent drop).
  const allocOptions = useMemo(() => (giveBlocked ? [] : labelled(filtered.filter((p) => p.isActive))), [filtered, giveBlocked]);
  const excluded = useMemo(() => filtered.filter((p) => !p.isActive), [filtered]);
  // Retrieve: people below who hold cards (any club — the club list then shows what they hold in each).
  const retrieveOptions = useMemo(() => labelled(filtered.filter(holdsAny)), [filtered]);
  const removedOptions = useMemo(() => labelled(view.removedHolders.filter(holdsAny), ' (removed)'), [view]);
  const options = op === 'allocate' ? allocOptions : retrieveOptions;

  /** People at the role whose direct manager has no tick box (e.g. that manager was removed) — said out loud while ticking. */
  const unmanaged = useMemo(() => {
    if (!ticking) return 0;
    const relevant = atRole.filter((p) => (op === 'allocate' ? p.isActive : holdsAny(p)));
    return relevant.filter((p) => !p.reportingToId || !directManagers.has(p.reportingToId)).length;
  }, [ticking, atRole, op, directManagers]);

  const teamPick = options.find((o) => o.person.id === personId);
  const removedPick = op === 'retrieve' ? removedOptions.find((o) => o.person.id === removedId) : undefined;
  const chosen = removedPick?.person ?? teamPick?.person;

  // A chosen person who is no longer listed (filtered out, or nothing left to take back) is cleared, not kept hidden.
  useEffect(() => {
    if (personId && !teamPick) {
      setPersonId('');
      setCount('');
    }
  }, [personId, teamPick]);
  useEffect(() => {
    if (removedId && !removedPick) {
      setRemovedId('');
      setCount('');
    }
  }, [removedId, removedPick]);

  /** null = no figure (pool stock unknown, or no person chosen for Retrieve). */
  const clubAvailable = (cid: string): number | null => {
    if (op === 'allocate') {
      if (pooled && !view.pool?.[cid]) return null;
      return availableToAllocate(view, cid);
    }
    return chosen ? balanceOf(chosen, cid).held : null;
  };
  const stockUnknown = op === 'allocate' && clubAvailable(clubId) === null;
  const max = clubAvailable(clubId) ?? 0;
  const problem = stockUnknown
    ? `The pool stock for ${club?.name ?? 'this club'} is not known right now, so cards cannot be allocated from it. Reload the page and try again.`
    : count && chosen
      ? countProblem(count, max)
      : null;

  useEffect(() => {
    setRequestKey(newRequestKey());
  }, [op, personId, removedId, clubId, count]);

  // Retrieve pre-fill (dashboard deep link / removed-users list): applied once, then cleared in the parent.
  const appliedPrefill = useRef(0);
  useEffect(() => {
    if (!prefill.id || appliedPrefill.current === prefill.n) return;
    appliedPrefill.current = prefill.n;
    onPrefillApplied();
    const person = [...view.members, ...view.removedHolders].find((p) => p.id === prefill.id);
    setOp('retrieve');
    setRole('');
    setTicked(new Set());
    setHqSearch('');
    setCount('');
    setDone(null);
    setError(null);
    if (prefill.focus) {
      const root = rootRef.current;
      if (root && typeof root.scrollIntoView === 'function') root.scrollIntoView({ behavior: 'smooth', block: 'start' });
      root?.querySelector<HTMLButtonElement>('[data-op="retrieve"]')?.focus();
    }
    if (!person || !holdsAny(person)) {
      setPersonId('');
      setRemovedId('');
      setNote(person ? `${person.name} holds no cards you can take back right now.` : `The person from the link is not in your ${view.actor.kind === 'ZONAL' ? 'zone' : 'team'}, so nothing was chosen.`);
      return;
    }
    setNote(null);
    if (person.removed) {
      setRemovedId(person.id);
      setPersonId('');
    } else {
      setPersonId(person.id);
      setRemovedId('');
    }
    const c =
      prefill.club && balanceOf(person, prefill.club).held > 0
        ? prefill.club
        : view.clubs.find((x) => balanceOf(person, x.id).held > 0)?.id ?? prefill.club;
    if (c) setClubChoice(c);
  }, [prefill, view, onPrefillApplied]);

  const reset = () => {
    setDone(null);
    setError(null);
    setNote(null);
  };

  /** Retrieve: a person picked by hand who has none of the current club → switch to the first club they hold. */
  function followHolder(p: ScratchTeamPerson | undefined) {
    if (!p || op !== 'retrieve' || balanceOf(p, clubId).held > 0) return;
    const first = view.clubs.find((c) => balanceOf(p, c.id).held > 0);
    if (first) setClubChoice(first.id);
  }

  function chooseOp(next: Op) {
    if (next === op) return;
    setOp(next);
    setPersonId('');
    setRemovedId('');
    setCount('');
    reset();
  }

  const n = Number(count.trim());

  async function submitAllocate() {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    const r = await scratchAllocationApi.allocate(view.campaign.id, { idempotencyKey: requestKey, clubId, toSalesUserId: chosen.id, count: n });
    setBusy(false);
    setConfirmAllocate(false);
    if (!r.ok) return refused(r.message);
    setDone(r.data);
    setPersonId('');
    setCount('');
    onMoved();
  }

  function refused(message: string) {
    if (message.startsWith(ALLOCATION_CLOSED_PREFIX)) onClosed(message);
    else setError(message);
  }

  async function reviewRetrieve() {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    const r = await scratchAllocationApi.previewRetrieval(view.campaign.id, { clubId, fromSalesUserId: chosen.id, count: n });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    if (r.data.short) return setError(r.data.summary);
    setPreview(r.data);
  }

  async function submitRetrieve() {
    if (!chosen) return;
    setBusy(true);
    const r = await scratchAllocationApi.retrieve(view.campaign.id, { idempotencyKey: requestKey, clubId, fromSalesUserId: chosen.id, count: n });
    setBusy(false);
    setPreview(null);
    if (!r.ok) return refused(r.message);
    setDone(r.data);
    setPersonId('');
    setRemovedId('');
    setCount('');
    onMoved();
  }

  const selectCls = 'min-h-11 w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900';
  // Search field for the shared SearchableSelect (which gives its input only `pr-16`). Left padding only — a
  // `px-*` here would override the component's `pr-16` room for the clear/chevron icons.
  const searchFieldCls =
    'block min-h-11 w-full max-w-full rounded-lg border border-gray-300 bg-gray-50 pl-3 py-2 text-sm text-gray-900 placeholder:text-gray-500 transition-colors focus:bg-white focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-500';
  const opBtn = (value: Op, label: string) => (
    <Button
      type="button"
      size="lg"
      data-op={value}
      variant={op === value ? 'primary' : 'outline'}
      aria-pressed={op === value}
      onClick={() => chooseOp(value)}
      className="min-h-11 w-full justify-center"
    >
      {label}
    </Button>
  );

  const emptyText =
    op === 'allocate'
      ? giveBlocked
        ? 'You cannot give cards until head office sets your zone’s ZNM on the Employee hierarchy page.'
        : live.length === 0
        ? emptyTeamText(view.actor.kind)
        : 'Nobody matches these filters.'
      : filtersOn
        ? 'Nobody matching these filters holds cards.'
        : 'Nobody here holds cards right now.';

  return (
    <div ref={rootRef} className="scroll-mt-4">
      <Card>
        <CardHeader>
          <CardTitle>Card Management</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5 min-w-0">
          <div>
            <span className="mb-2 block text-sm font-medium text-gray-700" id="op-label">
              Operation
            </span>
            <div className="grid grid-cols-2 gap-3" role="group" aria-labelledby="op-label">
              {opBtn('allocate', '+ Allocate Cards')}
              {opBtn('retrieve', '− Retrieve Cards')}
            </div>
          </div>

          <div>
            <label htmlFor="allocate-role" className="mb-1 flex items-center gap-2 text-sm font-medium text-gray-700">
              <Filter className="w-4 h-4" aria-hidden="true" />
              Allocation to
            </label>
            <select
              id="allocate-role"
              className={selectCls}
              value={activeRole}
              onChange={(e) => {
                setRole(e.target.value);
                setTicked(new Set());
                setHqSearch('');
                setPersonId('');
                reset();
              }}
            >
              <option value="">All Roles</option>
              {roleOptions.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.text}
                </option>
              ))}
            </select>
          </div>

          {activeRole && hqTree.length > 0 && (
            <HqFilter
              tree={hqTree}
              search={hqSearch}
              onSearch={setHqSearch}
              ticked={liveTicks}
              onToggle={(id) => {
                setTicked((cur) => {
                  const next = new Set(cur);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                });
                reset();
              }}
              onClear={() => setTicked(new Set())}
            />
          )}
          {unmanaged > 0 && (
            <p role="status" data-testid="hq-unmanaged" className="text-sm text-amber-900">
              {inr(unmanaged)} {unmanaged === 1 ? 'person isn’t' : 'people aren’t'} under any listed manager — clear the ticks to see them.
            </p>
          )}

          <div>
            <span className="mb-1 block text-sm font-medium text-gray-700">Employee HQ</span>
            <SearchableSelect
              value={teamPick?.label ?? ''}
              onChange={(v) => {
                const hit = options.find((o) => o.label === v);
                setPersonId(hit?.person.id ?? '');
                if (hit) setRemovedId('');
                followHolder(hit?.person);
                reset();
              }}
              options={options.map((o) => o.label)}
              placeholder={options.length ? SEARCH_PLACEHOLDER : emptyText}
              disabled={options.length === 0}
              aria-label="Employee HQ"
              testIdPrefix="employee-hq"
              className={searchFieldCls}
            />
            {options.length === 0 && <p className="mt-1 text-xs text-gray-500">{emptyText}</p>}
            {op === 'allocate' && excluded.length > 0 && (
              <p className="mt-1 text-xs text-gray-500">
                Not listed (inactive — cards cannot be allocated to them):{' '}
                {excluded
                  .slice(0, 5)
                  .map((p) => erpLabel(p))
                  .join('; ')}
                {excluded.length > 5 ? ` and ${excluded.length - 5} more` : ''}.
              </p>
            )}
          </div>

          {op === 'retrieve' && removedOptions.length > 0 && (
            <div>
              <span className="mb-1 block text-sm font-medium text-gray-700">…or from a removed user</span>
              <SearchableSelect
                value={removedPick?.label ?? ''}
                onChange={(v) => {
                  const hit = removedOptions.find((o) => o.label === v);
                  setRemovedId(hit?.person.id ?? '');
                  if (hit) setPersonId('');
                  followHolder(hit?.person);
                  reset();
                }}
                options={removedOptions.map((o) => o.label)}
                placeholder={SEARCH_PLACEHOLDER}
                aria-label="Retrieve from a removed user"
                testIdPrefix="retrieve-removed"
                className={searchFieldCls}
              />
            </div>
          )}

          <div>
            <label htmlFor="allocate-club" className="mb-1 block text-sm font-medium text-gray-700">
              Club
            </label>
            <select
              id="allocate-club"
              className={selectCls}
              value={clubId}
              onChange={(e) => {
                setClubChoice(e.target.value);
                reset();
              }}
            >
              {view.clubs.map((c) => {
                const a = clubAvailable(c.id);
                return (
                  <option key={c.id} value={c.id}>
                    {a === null ? (op === 'allocate' ? `${c.name} (stock not known)` : c.name) : `${c.name} (${inr(a)} available)`}
                  </option>
                );
              })}
            </select>
          </div>

          <Input
            id="allocate-count"
            label="Number of Cards"
            inputMode="numeric"
            placeholder="Enter number of cards"
            className="min-h-11"
            value={count}
            onChange={(e) => {
              setCount(e.target.value);
              reset();
            }}
            error={problem ?? undefined}
          />

          <Button
            variant="primary"
            size="lg"
            className="min-h-11 w-full justify-center"
            disabled={!chosen || !count || !!problem || busy}
            loading={busy && !preview && !confirmAllocate}
            onClick={() => {
              reset();
              if (op === 'allocate') setConfirmAllocate(true);
              else void reviewRetrieve();
            }}
          >
            {op === 'allocate' ? 'Allocate Cards' : 'Retrieve Cards'}
          </Button>

          <p className="text-xs text-gray-500" data-testid="op-help">
            {op === 'allocate'
              ? pooled
                ? 'Cards leave the campaign pool and pass down through every level above the person.'
                : 'Cards leave your balance and pass through every level between you and the person.'
              : `Retrieving only takes back cards that have not been given to an outlet yet. ${
                  pooled
                    ? 'Retrieved cards go back to the campaign pool. Every level the cards passed through has its count reduced.'
                    : 'Retrieved cards come to you. Every level the cards passed through on the way down has its count reduced.'
                }`}
          </p>

          {note && (
            <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              {note}
            </p>
          )}
          {error && <ErrorBox message={error} />}
          {done && <SuccessBox result={done} />}

          <Modal
            open={confirmAllocate}
            onOpenChange={(o) => !busy && setConfirmAllocate(o)}
            title="Allocate cards?"
            description={`${n.toLocaleString('en-IN')} ${club?.name ?? ''} card${n === 1 ? '' : 's'} to ${chosen ? erpLabel(chosen) : ''}.`}
          >
            <p className="text-sm text-gray-700">
              {pooled
                ? 'The cards leave the campaign pool and pass down through every level above them.'
                : 'The cards leave your balance and pass through every level between you and them.'}
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="outline" className="min-h-11 sm:min-h-0" onClick={() => setConfirmAllocate(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" className="min-h-11 sm:min-h-0" onClick={submitAllocate} loading={busy}>
                Confirm allocation
              </Button>
            </div>
          </Modal>

          <Modal open={!!preview} onOpenChange={(o) => !busy && !o && setPreview(null)} title="Retrieve cards?" description={preview?.summary}>
            {preview && preview.wholePathReversed > 0 && view.actor.kind === 'SALES' && (
              <p className="text-sm text-gray-700">
                {preview.wholePathReversed} of these cards reached them through a different manager (the team changed since). Their whole original
                route is undone.
              </p>
            )}
            {preview && preview.wholePathReversed > 0 && view.actor.kind === 'ZONAL' && (
              <p className="text-sm text-gray-700" data-testid="zonal-retrieve-note">
                {preview.wholePathReversed} of these cards were given into your zone by someone else (the NSM, head office or another{' '}
                {view.actor.zone?.label ?? 'zonal admin'}). They come back to you through the person who gave them, so everyone’s counts stay right.
              </p>
            )}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="outline" className="min-h-11 sm:min-h-0" onClick={() => setPreview(null)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" className="min-h-11 sm:min-h-0" onClick={submitRetrieve} loading={busy}>
                Confirm retrieval
              </Button>
            </div>
          </Modal>
        </CardContent>
      </Card>
    </div>
  );
}

/** Empty picker text — "nobody reports to you" is only true for a sales person; HO / Gifsy see the brand. */
function emptyTeamText(kind: ScratchTeamView['actor']['kind']): string {
  if (kind === 'SALES') return 'Nobody reports to you, so there is nobody to allocate to.';
  if (kind === 'ZONAL') return 'There is nobody in your zone yet, so there is nobody to give cards to.';
  return 'There is no one in this brand’s sales team yet, so there is nobody to allocate to. Add the team in the employee hierarchy first.';
}

// ── "Which HQ (Filter by)" ───────────────────────────────────────────────────────────────────────

function nodeText(p: ScratchTeamPerson): string {
  const lvl = levelText(p);
  const text = lvl ? `${erpLabel(p)} (${lvl})` : erpLabel(p);
  return p.removed ? `${text} (removed)` : text;
}

/**
 * Search + tree of managers. Every level with people under it folds: the top level starts closed (accordion, like the
 * old app), deeper levels start open; while searching everything matching is open.
 */
function HqFilter({
  tree,
  search,
  onSearch,
  ticked,
  onToggle,
  onClear,
}: {
  tree: HqNode[];
  search: string;
  onSearch: (v: string) => void;
  ticked: Set<string>;
  onToggle: (id: string) => void;
  onClear: () => void;
}) {
  /** Nodes the user flipped from their default (top: closed, deeper: open). */
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const q = search.trim().toLowerCase();
  const matches = useCallback(
    (nd: HqNode): boolean =>
      !q || nd.person.name.toLowerCase().includes(q) || (nd.person.employeeCode ?? '').toLowerCase().includes(q) || nd.children.some(matches),
    [q],
  );

  const row = (nd: HqNode, depth: number): React.ReactNode => {
    const kids = nd.children.filter(matches);
    const id = `hq-${nd.person.id}`;
    const text = nodeText(nd.person);
    const expanded = !!q || (depth === 0 ? flipped.has(nd.person.id) : !flipped.has(nd.person.id));
    const box = nd.tickable && (
      <input
        type="checkbox"
        id={id}
        aria-label={kids.length > 0 ? text : undefined}
        className="h-5 w-5 shrink-0 rounded border-gray-300"
        checked={ticked.has(nd.person.id)}
        onChange={() => onToggle(nd.person.id)}
      />
    );
    return (
      <li key={nd.person.id} className={depth === 0 ? 'border-b border-gray-100 last:border-b-0' : undefined}>
        <div className="flex min-h-11 items-center gap-2 rounded px-2 hover:bg-gray-50" style={{ paddingLeft: `${8 + depth * 16}px` }}>
          {box}
          {kids.length > 0 ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() =>
                setFlipped((cur) => {
                  const next = new Set(cur);
                  if (next.has(nd.person.id)) next.delete(nd.person.id);
                  else next.add(nd.person.id);
                  return next;
                })
              }
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium text-gray-800"
            >
              <span className="min-w-0 flex-1 break-words">{text}</span>
              {expanded ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />}
            </button>
          ) : nd.tickable ? (
            <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer break-words py-2 text-sm">
              {text}
            </label>
          ) : (
            <span className="min-w-0 flex-1 break-words py-2 text-sm font-medium text-gray-800">{text}</span>
          )}
        </div>
        {kids.length > 0 && expanded && <ul>{kids.map((k) => row(k, depth + 1))}</ul>}
      </li>
    );
  };

  const roots = tree.filter(matches);
  return (
    <div>
      <span className="mb-1 flex items-center gap-2 text-sm font-medium text-gray-700" id="hq-filter-label">
        <Filter className="w-4 h-4" aria-hidden="true" />
        Which HQ (Filter by)
      </span>
      <div className="rounded-lg border border-gray-200 bg-gray-50/60" role="group" aria-labelledby="hq-filter-label">
        <div className="border-b border-gray-200 p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
            <input
              type="search"
              aria-label="Search managers"
              placeholder={SEARCH_PLACEHOLDER}
              value={search}
              onChange={(e) => onSearch(e.target.value)}
              className="min-h-11 w-full rounded-lg border border-gray-300 bg-white py-2 pl-9 pr-3 text-sm"
            />
          </div>
        </div>
        <ul className="max-h-96 overflow-y-auto p-2" data-testid="hq-tree">
          {roots.length === 0 && <li className="px-2 py-2 text-sm text-gray-500">No manager matches “{search}”.</li>}
          {roots.map((nd) => row(nd, 0))}
        </ul>
        {ticked.size > 0 && (
          <div className="border-t border-gray-200 p-2">
            <Button type="button" variant="ghost" size="sm" className="min-h-11 w-full justify-center" onClick={onClear}>
              Clear All ({ticked.size} selected)
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
