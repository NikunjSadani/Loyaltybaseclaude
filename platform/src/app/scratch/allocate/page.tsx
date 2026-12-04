'use client';

/**
 * /scratch/allocate — allocate / retrieve scratch cards down the hierarchy (WP-W4, design §4.6, §7.1).
 *
 * Roles (nav + backend): SALES (any rung — someone with no team simply has nobody to pick), CLIENT_ADMIN and
 * assumed GIFSY_ADMIN (pool operators). MIS_USER can open it read-only (balances only). The backend re-checks
 * everything: downline scope, self-allocation, removed / inactive targets, stock, closed campaign (OQ-14).
 *
 * - Balances per club (Received / Allocated / Held / Self-redeemed / Team-redeemed) for the caller and the team.
 * - "Cards held by removed users" (M3) with a one-click Retrieve per row.
 * - Retrieve shows the server's preview first: exactly which levels' counts drop (OQ-2′ / OQ-13).
 * - Every refusal is shown with the server's own wording (never swallowed). After close, a banner and no forms.
 * Built from components/ui (D24 restyle via the shell's `.scratch-theme`).
 *
 * UI/UX audit: after a move the balances refresh IN PLACE (no loading screen, nothing unmounts), so the success
 * message stays; a finished retrieval clears the person it was pre-filled with. Deep link from the dashboard:
 * `?campaign=…&club=…&retrieveFrom=<salesUserId>` opens Retrieve with that person (and club) chosen.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AlertTriangle, CheckCircle2, Loader2, Lock, UserX } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Tabs } from '@/components/ui/tabs';
import { DataTable, type Column } from '@/components/ui/data-table';
import { SearchableSelect } from '@/components/ui/searchable-select';
import {
  allocateTargets,
  availableToAllocate,
  balanceOf,
  countProblem,
  newRequestKey,
  retrieveSources,
  scratchAllocationApi,
  type ScratchAllocationCampaign,
  type ScratchMoveResult,
  type ScratchRetrievalPreview,
  type ScratchTeamView,
} from '@/lib/scratch/allocation';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';

type Load<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{message}</div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

function SuccessBox({ result }: { result: ScratchMoveResult }) {
  return (
    <div role="status" className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
      <div className="flex items-start gap-2">
        <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        <span>{result.message}</span>
      </div>
      {result.kind === 'RETRIEVE' && result.levelsDropped.length > 0 && (
        <p className="mt-1 ml-6 text-green-900">
          Counts reduced: {result.levelsDropped.map((l) => `${l.person.name}${l.person.removed ? ' (removed)' : ''} −${l.count}`).join(', ')}
        </p>
      )}
    </div>
  );
}

interface BalanceRow extends Record<string, unknown> {
  id: string;
  name: string;
  level: string;
  reportsTo: string;
  received: number;
  allocated: number;
  held: number;
  selfRedeemed: number;
  teamRedeemed: number;
  status: string;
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

const BALANCE_COLUMNS: Column<BalanceRow>[] = [
  { key: 'name', header: 'Name', sortable: true },
  { key: 'level', header: 'Level' },
  { key: 'reportsTo', header: 'Reports to' },
  { key: 'received', header: 'Received', className: 'text-right', headerClassName: 'text-right', render: (v) => inr(v) },
  { key: 'allocated', header: 'Allocated', className: 'text-right', headerClassName: 'text-right', render: (v) => inr(v) },
  { key: 'held', header: 'Held', className: 'text-right font-semibold', headerClassName: 'text-right', render: (v) => inr(v) },
  { key: 'selfRedeemed', header: 'Self-redeemed', className: 'text-right', headerClassName: 'text-right', render: (v) => inr(v) },
  { key: 'teamRedeemed', header: 'Team-redeemed', className: 'text-right', headerClassName: 'text-right', render: (v) => inr(v) },
  {
    key: 'status',
    header: '',
    render: (v) => (v ? <Badge variant={v === 'Removed' ? 'danger' : 'warning'}>{String(v)}</Badge> : null),
  },
];

export default function ScratchAllocatePage() {
  const [campaigns, setCampaigns] = useState<Load<ScratchAllocationCampaign[]>>({ status: 'loading' });
  const [campaignId, setCampaignId] = useState('');
  const [team, setTeam] = useState<Load<ScratchTeamView>>({ status: 'loading' });
  const [clubId, setClubId] = useState('');
  const [tab, setTab] = useState<'allocate' | 'retrieve'>('allocate');
  // Retrieve prefill from the removed-users tile or the dashboard deep link.
  const [retrieveFrom, setRetrieveFrom] = useState<{ id: string; n: number }>({ id: '', n: 0 });
  const setRetrieveFromId = (id: string) => setRetrieveFrom((r) => ({ id, n: r.n + 1 }));
  const deepLink = useRef<{ campaign: string; club: string; retrieveFrom: string } | null>(null);
  const teamSeq = useRef(0);
  /** A balance refresh failed after a move — the last good balances stay on screen, with this message. */
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const loadCampaigns = useCallback(async () => {
    setCampaigns({ status: 'loading' });
    const r = await scratchAllocationApi.campaigns();
    if (!r.ok) return setCampaigns({ status: 'error', message: r.message });
    setCampaigns({ status: 'ready', data: r.data });
    const wanted = deepLink.current?.campaign;
    setCampaignId(
      (cur) => cur || (wanted && r.data.some((c) => c.id === wanted) ? wanted : (r.data.find((c) => c.live) ?? r.data[0])?.id) || '',
    );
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
    setClubId((cur) => {
      if (link?.club && r.data.clubs.some((c) => c.id === link.club)) return link.club;
      return r.data.clubs.some((c) => c.id === cur) ? cur : r.data.clubs[0]?.id ?? '';
    });
    if (link?.retrieveFrom) {
      setRetrieveFrom((cur) => ({ id: link.retrieveFrom, n: cur.n + 1 }));
      setTab('retrieve');
    }
    deepLink.current = null; // applied once
  }, []);

  useEffect(() => {
    deepLink.current = readDeepLink();
    void loadCampaigns();
  }, [loadCampaigns]);
  useEffect(() => {
    void loadTeam(campaignId);
  }, [campaignId, loadTeam]);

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
          <CardTitle>Allocate cards</CardTitle>
          <CardDescription>There is no scratch-card campaign for this brand yet.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Allocate cards</h1>
          <p className="text-sm text-gray-500">Hand cards down to your team or take them back.</p>
        </div>
        <label className="flex w-full min-w-0 flex-col text-sm text-gray-700 sm:ml-auto sm:w-auto">
          Campaign
          <select
            aria-label="Campaign"
            className="mt-1 w-full max-w-full rounded-lg border border-gray-300 px-3 py-2 text-sm sm:w-auto"
            value={campaignId}
            onChange={(e) => {
              setRetrieveFromId('');
              setCampaignId(e.target.value);
            }}
          >
            {campaigns.data.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({LIVE_STATE_LABEL[c.liveState]})
              </option>
            ))}
          </select>
        </label>
      </div>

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
      {team.status === 'ready' && (
        <TeamBody
          view={team.data}
          clubId={clubId}
          onClub={setClubId}
          tab={tab}
          onTab={setTab}
          retrieveFromId={retrieveFrom.id ? `${retrieveFrom.id}#${retrieveFrom.n}` : ''}
          onRetrieveFrom={(id) => {
            setRetrieveFromId(id);
            setTab('retrieve');
          }}
          onMoved={() => loadTeam(campaignId, true)}
          onRetrieved={() => setRetrieveFromId('')}
        />
      )}
    </div>
  );
}

function TeamBody({
  view,
  clubId,
  onClub,
  tab,
  onTab,
  retrieveFromId,
  onRetrieveFrom,
  onMoved,
  onRetrieved,
}: {
  view: ScratchTeamView;
  clubId: string;
  onClub: (id: string) => void;
  tab: 'allocate' | 'retrieve';
  onTab: (t: 'allocate' | 'retrieve') => void;
  retrieveFromId: string;
  onRetrieveFrom: (id: string) => void;
  onMoved: () => void;
  onRetrieved: () => void;
}) {
  const club = view.clubs.find((c) => c.id === clubId);
  const readOnly = view.actor.kind === 'READ';

  const rows: BalanceRow[] = useMemo(() => {
    const toRow = (p: ScratchTeamView['members'][number]): BalanceRow => {
      const b = balanceOf(p, clubId);
      return {
        id: p.id,
        name: `${p.name} · ${p.employeeCode}`,
        level: p.levelName ?? '—',
        reportsTo: p.reportingToName ?? '—',
        ...b,
        status: p.removed ? 'Removed' : p.isActive ? '' : 'Inactive',
      };
    };
    return [...view.members.map(toRow), ...view.removedHolders.map(toRow)];
  }, [view, clubId]);

  if (view.clubs.length === 0) {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-gray-600">This campaign has no clubs yet — nothing to allocate.</CardContent>
      </Card>
    );
  }

  const me = view.actor.me;
  const myBal = balanceOf(me, clubId);
  const pool = view.pool?.[clubId];

  return (
    <div className="space-y-4">
      {!view.campaign.live && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
          <Lock className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{view.campaign.closedMessage ?? 'Allocation and retrieval are closed for this campaign.'}</span>
        </div>
      )}
      {readOnly && (
        <p className="text-sm text-gray-600" role="note">
          View only — MIS users can see balances but cannot move cards.
        </p>
      )}

      <div className="flex flex-wrap gap-2" role="group" aria-label="Club">
        {view.clubs.map((c) => (
          <Button key={c.id} size="sm" variant={c.id === clubId ? 'primary' : 'outline'} aria-pressed={c.id === clubId} onClick={() => onClub(c.id)}>
            {c.name}
          </Button>
        ))}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3" role="group" aria-label={me ? 'Your balance' : 'Campaign pool'}>
        {me ? (
          <>
            <Figure label="Received" value={myBal.received} />
            <Figure label="Allocated" value={myBal.allocated} />
            <Figure label="Held" value={myBal.held} strong />
            <Figure label="Self-redeemed" value={myBal.selfRedeemed} />
            <Figure label="Team-redeemed" value={myBal.teamRedeemed} />
          </>
        ) : (
          <>
            <Figure label="In pool" value={pool?.inPool ?? 0} strong />
            <Figure label="Allocated from pool" value={pool?.allocatedFromPool ?? 0} />
          </>
        )}
      </div>

      {/* Only when someone removed still holds cards — a "0" tile is noise (audit 2026-12-04). */}
      {view.removedHeldTotal > 0 && <RemovedTile view={view} clubId={clubId} canMove={view.actor.canMove} onRetrieve={onRetrieveFrom} />}

      {!readOnly && view.campaign.live && club && (
        <Card>
          <CardContent className="pt-4">
            <Tabs
              value={tab}
              onValueChange={(v) => onTab(v as 'allocate' | 'retrieve')}
              items={[
                {
                  value: 'allocate',
                  label: 'Allocate',
                  content: <AllocateForm view={view} clubId={clubId} clubName={club.name} onMoved={onMoved} />,
                },
                {
                  value: 'retrieve',
                  label: 'Retrieve',
                  content: (
                    <RetrieveForm
                      view={view}
                      clubId={clubId}
                      clubName={club.name}
                      initialFromId={retrieveFromId}
                      onMoved={() => {
                        onRetrieved();
                        onMoved();
                      }}
                    />
                  ),
                },
              ]}
            />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Team balances — {club?.name}</CardTitle>
          <CardDescription>
            Received = cards handed to them (minus taken back) · Allocated = cards they passed down (minus taken back) · Held = cards they
            have now.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable<BalanceRow>
            columns={BALANCE_COLUMNS}
            data={rows}
            rowKey={(r) => r.id}
            pageSize={25}
            searchPlaceholder="Search by name or code"
            emptyTitle="No team members"
            emptyDescription={emptyTeamText(view.actor.kind)}
          />
        </CardContent>
      </Card>
    </div>
  );
}

/** Empty team table text — "nobody reports to you" is only true for a sales person; HO / Gifsy / MIS see the brand. */
function emptyTeamText(kind: ScratchTeamView['actor']['kind']): string {
  if (kind === 'SALES') return 'Nobody reports to you, so there is nobody to allocate to.';
  if (kind === 'POOL') return 'There is no one in this brand’s sales team yet, so there is nobody to allocate to. Add the team in the employee hierarchy first.';
  return 'There is no one in this brand’s sales team yet.';
}

function Figure({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2">
      <div className="text-xs text-gray-500">{label}</div>
      <div className={strong ? 'text-xl font-semibold text-gray-900' : 'text-lg text-gray-800'}>{value.toLocaleString('en-IN')}</div>
    </div>
  );
}

function RemovedTile({ view, clubId, canMove, onRetrieve }: { view: ScratchTeamView; clubId: string; canMove: boolean; onRetrieve: (id: string) => void }) {
  const holders = view.removedHolders.filter((p) => balanceOf(p, clubId).held > 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserX className="w-4 h-4" aria-hidden="true" />
          Cards held by removed users: {view.removedHeldTotal.toLocaleString('en-IN')}
        </CardTitle>
        {view.removedHeldTotal > 0 && (
          <CardDescription>These people have left the team but still hold cards. Retrieve them so they can be used.</CardDescription>
        )}
      </CardHeader>
      {holders.length > 0 && (
        <CardContent>
          <ul className="divide-y divide-gray-100">
            {holders.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words">
                  {p.name} · {p.employeeCode} — holds {inr(balanceOf(p, clubId).held)}
                </span>
                {canMove && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-0"
                    onClick={() => onRetrieve(p.id)}
                    aria-label={`Retrieve from ${p.name}`}
                  >
                    Retrieve
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </CardContent>
      )}
    </Card>
  );
}

function AllocateForm({ view, clubId, clubName, onMoved }: { view: ScratchTeamView; clubId: string; clubName: string; onMoved: () => void }) {
  const { options, excluded } = useMemo(() => allocateTargets(view), [view]);
  const [label, setLabel] = useState('');
  const [count, setCount] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<ScratchMoveResult | null>(null);
  // One key per intended movement: a retry of the SAME confirm re-sends it (server replays); any edit makes a new one.
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const available = availableToAllocate(view, clubId);
  const target = options.find((o) => o.label === label)?.person;
  const problem = count ? countProblem(count, available) : null;
  const source = view.actor.kind === 'SALES' ? 'you hold' : 'are in the campaign pool';

  useEffect(() => {
    setRequestKey(newRequestKey());
  }, [label, count, clubId]);

  if (options.length === 0) {
    return (
      <div className="py-3 text-sm text-gray-600 space-y-1">
        <p>There is nobody in your team you can allocate cards to.</p>
        {excluded.length > 0 && <p>Not allocatable: {excluded.map((e) => `${e.person.name} (${e.reason})`).join('; ')}.</p>}
      </div>
    );
  }

  async function submit() {
    if (!target) return;
    setBusy(true);
    setError(null);
    const r = await scratchAllocationApi.allocate(view.campaign.id, { idempotencyKey: requestKey, clubId, toSalesUserId: target.id, count: Number(count) });
    setBusy(false);
    setConfirm(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setDone(r.data);
    setLabel('');
    setCount('');
    onMoved();
  }

  return (
    <div className="space-y-3 pt-3">
      <p className="text-sm text-gray-600">
        {available.toLocaleString('en-IN')} {clubName} card{available === 1 ? '' : 's'} {source}.
      </p>
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr_auto] sm:items-end">
        <div>
          <span className="block text-sm font-medium text-gray-700 mb-1">Give cards to</span>
          <SearchableSelect value={label} onChange={setLabel} options={options.map((o) => o.label)} placeholder="Search your team" aria-label="Give cards to" testIdPrefix="allocate-target" />
        </div>
        <Input id="allocate-count" label="Number of cards" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} error={problem ?? undefined} />
        <Button variant="primary" disabled={!target || !count || !!problem || busy} onClick={() => { setDone(null); setError(null); setConfirm(true); }}>
          Allocate
        </Button>
      </div>
      {excluded.length > 0 && (
        <p className="text-xs text-gray-500">Not listed: {excluded.map((e) => `${e.person.name} (${e.reason})`).join('; ')}.</p>
      )}
      {error && <ErrorBox message={error} />}
      {done && <SuccessBox result={done} />}
      <Modal open={confirm} onOpenChange={(o) => !busy && setConfirm(o)} title="Allocate cards?" description={`${count} ${clubName} card${count === '1' ? '' : 's'} to ${target?.name ?? ''}.`}>
        <p className="text-sm text-gray-700">
          {view.actor.kind === 'SALES'
            ? 'The cards leave your balance and pass through every level between you and them.'
            : 'The cards leave the campaign pool and pass down through every level above them.'}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={() => setConfirm(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={busy}>
            Confirm allocation
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function RetrieveForm({
  view,
  clubId,
  clubName,
  initialFromId,
  onMoved,
}: {
  view: ScratchTeamView;
  clubId: string;
  clubName: string;
  initialFromId: string;
  onMoved: () => void;
}) {
  const sources = useMemo(() => retrieveSources(view, clubId), [view, clubId]);
  const all = useMemo(() => [...sources.team, ...sources.removed], [sources]);
  const [teamLabel, setTeamLabel] = useState('');
  const [removedLabel, setRemovedLabel] = useState('');
  const [count, setCount] = useState('');
  const [preview, setPreview] = useState<ScratchRetrievalPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<ScratchMoveResult | null>(null);
  const [requestKey, setRequestKey] = useState(newRequestKey);
  /** The pre-fill is applied once per request — a balance refresh must not re-select the person. */
  const appliedFrom = useRef('');

  useEffect(() => {
    if (!initialFromId) {
      appliedFrom.current = '';
      return;
    }
    if (appliedFrom.current === initialFromId) return;
    // `<id>#<n>`: n changes on every tile click, so picking the same person again re-applies.
    const personId = initialFromId.split('#')[0];
    const hit = all.find((o) => o.person.id === personId);
    if (!hit) return;
    appliedFrom.current = initialFromId;
    if (hit.person.removed) {
      setRemovedLabel(hit.label);
      setTeamLabel('');
    } else {
      setTeamLabel(hit.label);
      setRemovedLabel('');
    }
  }, [initialFromId, all]);

  const chosen = all.find((o) => o.label === (removedLabel || teamLabel))?.person;
  const held = chosen ? balanceOf(chosen, clubId).held : 0;
  const problem = count && chosen ? countProblem(count, held) : null;

  useEffect(() => {
    setRequestKey(newRequestKey());
  }, [teamLabel, removedLabel, count, clubId]);

  if (all.length === 0) {
    return <p className="py-3 text-sm text-gray-600">Nobody in your scope holds {clubName} cards right now.</p>;
  }

  async function review() {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    setDone(null);
    const r = await scratchAllocationApi.previewRetrieval(view.campaign.id, { clubId, fromSalesUserId: chosen.id, count: Number(count) });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    if (r.data.short) return setError(r.data.summary);
    setPreview(r.data);
  }

  async function submit() {
    if (!chosen) return;
    setBusy(true);
    const r = await scratchAllocationApi.retrieve(view.campaign.id, { idempotencyKey: requestKey, clubId, fromSalesUserId: chosen.id, count: Number(count) });
    setBusy(false);
    setPreview(null);
    if (!r.ok) return setError(r.message);
    setDone(r.data);
    setTeamLabel('');
    setRemovedLabel('');
    setCount('');
    onMoved();
  }

  return (
    <div className="space-y-3 pt-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <span className="block text-sm font-medium text-gray-700 mb-1">Take back from (team)</span>
          <SearchableSelect
            value={teamLabel}
            onChange={(v) => {
              setTeamLabel(v);
              if (v) setRemovedLabel('');
            }}
            options={sources.team.map((o) => o.label)}
            placeholder={sources.team.length ? 'Search your team' : 'Nobody in your team holds cards'}
            disabled={sources.team.length === 0}
            aria-label="Take back from (team)"
            testIdPrefix="retrieve-team"
          />
        </div>
        <div>
          <span className="block text-sm font-medium text-gray-700 mb-1">…or from a removed user</span>
          <SearchableSelect
            value={removedLabel}
            onChange={(v) => {
              setRemovedLabel(v);
              if (v) setTeamLabel('');
            }}
            options={sources.removed.map((o) => o.label)}
            placeholder={sources.removed.length ? 'Removed users holding cards' : 'No removed users hold cards'}
            disabled={sources.removed.length === 0}
            aria-label="Take back from a removed user"
            testIdPrefix="retrieve-removed"
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <Input id="retrieve-count" label="Number of cards" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} error={problem ?? undefined} />
        <Button variant="primary" disabled={!chosen || !count || !!problem || busy} loading={busy && !preview} onClick={review}>
          Review retrieval
        </Button>
      </div>
      <p className="text-xs text-gray-500">
        {view.actor.kind === 'SALES'
          ? 'Retrieved cards come to you. Every level the cards passed through on the way down has its count reduced.'
          : 'Retrieved cards go back to the campaign pool. Every level the cards passed through has its count reduced.'}
      </p>
      {error && <ErrorBox message={error} />}
      {done && <SuccessBox result={done} />}
      <Modal open={!!preview} onOpenChange={(o) => !busy && !o && setPreview(null)} title="Retrieve cards?" description={preview?.summary}>
        {preview && preview.wholePathReversed > 0 && view.actor.kind === 'SALES' && (
          <p className="text-sm text-gray-700">
            {preview.wholePathReversed} of these cards reached them through a different manager (the team changed since). Their whole original
            route is undone.
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={() => setPreview(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={busy}>
            Confirm retrieval
          </Button>
        </div>
      </Modal>
    </div>
  );
}
