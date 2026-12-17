'use client';

/**
 * /scratch/setup/clubs/[campaignId] — clubs with case bands and per-club cap 1–6 (WP-W1, design §2.3 / §5.1, M7, D16).
 * Once a club has cards its name / sort order / minimum cases are greyed out (locked); bands and the cap are still
 * edited in place. Every refusal lists every reason; ladder warnings and outlets over a lowered cap are listed.
 * A save / delete refreshes the data WITHOUT remounting the other clubs, so their unsaved edits survive (UI/UX
 * audit); only the club that saved takes the server's values. Deleting a band or a club asks first.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { Lock, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import {
  problemsOf,
  scratchSetupApi,
  type ClubSaveResult,
  type ScratchCampaignDetail,
  type ScratchClub,
} from '@/lib/scratch/setup';
import type { FundResult } from '@/lib/fund';
import { CampaignTabs, ProblemList, SuccessNote, WarningList } from '../../campaigns/_components/setup-ui';
import { useRefreshScratchMe } from '@/lib/scratch/me';
import { outletListLabel } from '@/lib/scratch/outlet-id';
import {
  measureAmount,
  measureMinLabel,
  measureNoun,
  measureOf,
  rupeeInputText,
  rupeeThresholdProblem,
  type ScratchMeasure,
} from '@/lib/scratch/measure';

/**
 * Threshold inputs follow the campaign's measure (owner 2026-12-17). CASES: the number box exactly as before. VALUE_INR:
 * a text box with a decimal keypad so `1,00,000` / `₹ 15,000` can be typed; the TRIMMED TEXT is sent and the server
 * parses it (same rules as the rep's value, ₹0 allowed). An empty / invalid ₹ value is refused here, next to its box —
 * never sent as 0 / NaN.
 */
const thresholdInput = (m: ScratchMeasure) =>
  m === 'VALUE_INR' ? ({ type: 'text', inputMode: 'decimal' as const, placeholder: 'e.g. 1,00,000' }) : ({ type: 'number', step: '0.01' });
/** What a threshold box sends: CASES `Number(raw)` (exactly as before); ₹ the trimmed text, or the reason it can't go. */
function thresholdValue(raw: string, m: ScratchMeasure): { value: number | string } | { error: string } {
  if (m !== 'VALUE_INR') return { value: Number(raw) };
  const problem = rupeeThresholdProblem(raw);
  return problem ? { error: problem } : { value: raw.trim() };
}
/** A stored threshold as it goes into its box: CASES as the server sent it; ₹ en-IN grouped without the ₹ ("1,00,000"). */
const thresholdText = (v: string, m: ScratchMeasure) => (m === 'VALUE_INR' ? rupeeInputText(v) : v);

type Outcome = { problems: string[]; warnings: string[]; note: string | null };
const EMPTY: Outcome = { problems: [], warnings: [], note: null };

function outcomeOf(r: FundResult<ClubSaveResult | { deleted: true; id: string }>, done: string, m: ScratchMeasure = 'CASES'): Outcome {
  if (!r.ok) return { problems: problemsOf(r), warnings: [], note: null };
  const d = r.data as Partial<ClubSaveResult>;
  const warnings = [...(d.warnings ?? [])];
  if (d.firstBandMoved) warnings.push(`The first band moved to ${measureAmount(d.firstBandMoved, m)} with the club minimum.`);
  if (d.outletsOverCap?.length) {
    warnings.push(
      `${d.outletsOverCap.length} ${d.outletsOverCap.length === 1 ? 'outlet already holds' : 'outlets already hold'} more cards than the new cap and will get no more: ${d.outletsOverCap
        .map((o) => outletListLabel(null, o.outletCode, String(o.cardsIssued)))
        .join(', ')}.`,
    );
  }
  return { problems: [], warnings, note: done };
}

type BandEdits = Record<string, { minCases: string; cards: string }>;
const bandEditsOf = (club: ScratchClub, m: ScratchMeasure): BandEdits =>
  Object.fromEntries(club.bands.map((b) => [b.id, { minCases: thresholdText(b.minCases, m), cards: String(b.cards) }]));
/** Per-box threshold problems (₹ campaign): `min` = the club minimum, `new` = the new band, else a band id. */
type ThresholdErrors = Record<string, string>;

function ClubEditor({ club, measure, onDone }: { club: ScratchClub; measure: ScratchMeasure; onDone: (o: Outcome) => void }) {
  const [name, setName] = useState(club.name);
  const [sortOrder, setSortOrder] = useState(String(club.sortOrder));
  const [minCases, setMinCases] = useState(() => thresholdText(club.minCases, measure));
  const [cap, setCap] = useState(String(club.capPerOutlet));
  const [bandEdits, setBandEdits] = useState<BandEdits>(() => bandEditsOf(club, measure));
  const [newBand, setNewBand] = useState({ minCases: '', cards: '' });
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState<ThresholdErrors>({});
  const dropErr = (k: string) => setFieldErr((s) => (s[k] ? Object.fromEntries(Object.entries(s).filter(([x]) => x !== k)) : s));
  /** The value to send for box `k`, or null after putting its problem next to the box. */
  const valueFor = (k: string, raw: string): number | string | null => {
    const v = thresholdValue(raw, measure);
    if ('error' in v) {
      setFieldErr((s) => ({ ...s, [k]: v.error }));
      return null;
    }
    dropErr(k);
    return v.value;
  };
  const [confirmDelete, setConfirmDelete] = useState<null | { kind: 'band'; id: string; label: string } | { kind: 'club' }>(null);
  const locked = club.hasCards;
  /** Set after THIS club saved: the next server copy of the club replaces its fields (others keep their edits). */
  const resync = useRef(false);

  useEffect(() => {
    if (!resync.current) return;
    resync.current = false;
    setName(club.name);
    setSortOrder(String(club.sortOrder));
    setMinCases(thresholdText(club.minCases, measure));
    setCap(String(club.capPerOutlet));
    setBandEdits(bandEditsOf(club, measure));
    setNewBand({ minCases: '', cards: '' });
    setFieldErr({});
  }, [club]); // eslint-disable-line react-hooks/exhaustive-deps -- the measure only changes with the campaign

  async function run<T extends ClubSaveResult | { deleted: true; id: string }>(p: Promise<FundResult<T>>, done: string) {
    setBusy(true);
    const r = await p;
    setBusy(false);
    if (r.ok) resync.current = true;
    onDone(outcomeOf(r, done, measure));
  }

  function doDelete() {
    const c = confirmDelete;
    setConfirmDelete(null);
    if (!c) return;
    if (c.kind === 'club') void run(scratchSetupApi.deleteClub(club.id), `Club "${club.name}" deleted.`);
    else void run(scratchSetupApi.deleteBand(c.id), 'Band removed.');
  }

  function saveClub() {
    const body: Record<string, number | string> = { capPerOutlet: Number(cap) };
    if (!locked) {
      const min = valueFor('min', minCases);
      if (min === null) return;
      body.name = name.trim();
      body.sortOrder = Number(sortOrder);
      body.minCases = min;
    }
    void run(scratchSetupApi.updateClub(club.id, body), `Club "${name.trim() || club.name}" saved.`);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {club.name}
          {locked ? (
            <Badge variant="locked">
              <Lock className="mr-1 inline h-3 w-3" aria-hidden /> {club.cardCount} cards — identity locked
            </Badge>
          ) : (
            <Badge variant="info">No cards yet</Badge>
          )}
        </CardTitle>
        <CardDescription>
          {measure === 'VALUE_INR'
            ? `Outlets with a purchase value of at least ${measureAmount(club.minCases, measure)} (up to the next club) belong here.`
            : `Outlets with at least ${club.minCases} cases (up to the next club) belong here.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <Input id={`n-${club.id}`} label="Name" value={name} onChange={(e) => setName(e.target.value)} disabled={locked} />
          <Input id={`o-${club.id}`} type="number" label="Sort order" value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} disabled={locked} />
          <Input id={`m-${club.id}`} {...thresholdInput(measure)} label={measureMinLabel(measure)} value={minCases} onChange={(e) => { setMinCases(e.target.value); dropErr('min'); }} disabled={locked} error={fieldErr.min} aria-invalid={fieldErr.min ? true : undefined} />
          <Input id={`c-${club.id}`} type="number" min={1} max={6} label="Cap per outlet (1–6)" value={cap} onChange={(e) => setCap(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" onClick={saveClub} loading={busy} disabled={busy}>
            Save club
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy || locked}
            title={locked ? 'A club with cards cannot be deleted' : undefined}
            onClick={() => setConfirmDelete({ kind: 'club' })}
          >
            <Trash2 className="mr-1 h-4 w-4" aria-hidden /> Delete club
          </Button>
        </div>

        {/* Scrolls on its own on a phone (the inputs make the bands table wider than 375 px). */}
        <div className="overflow-x-auto" data-testid={`bands-scroll-${club.id}`}>
        <table className="w-full text-sm" aria-label={`Bands of ${club.name}`}>
          <thead>
            <tr className="text-left text-gray-500">
              <th className="py-1 font-medium">{measure === 'VALUE_INR' ? 'From purchase value (₹)' : 'From cases'}</th>
              <th className="py-1 font-medium">Cards in total</th>
              <th className="py-1" />
            </tr>
          </thead>
          <tbody>
            {club.bands.map((b) => {
              const e = bandEdits[b.id] ?? { minCases: b.minCases, cards: String(b.cards) };
              const set = (patch: Partial<typeof e>) => setBandEdits((s) => ({ ...s, [b.id]: { ...e, ...patch } }));
              return (
                <tr key={b.id}>
                  <td className="py-1 pr-2">
                    <Input aria-label={measure === 'VALUE_INR' ? 'From purchase value (₹)' : 'From cases'} {...thresholdInput(measure)} value={e.minCases} onChange={(ev) => { set({ minCases: ev.target.value }); dropErr(b.id); }} error={fieldErr[b.id]} aria-invalid={fieldErr[b.id] ? true : undefined} />
                  </td>
                  <td className="py-1 pr-2">
                    <Input aria-label="Cards" type="number" min={1} max={6} value={e.cards} onChange={(ev) => set({ cards: ev.target.value })} />
                  </td>
                  <td className="flex gap-2 py-1">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        const min = valueFor(b.id, e.minCases);
                        if (min === null) return;
                        void run(scratchSetupApi.updateBand(b.id, { minCases: min, cards: Number(e.cards) }), 'Band saved.');
                      }}
                    >
                      Save
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label="Remove band"
                      onClick={() => setConfirmDelete({ kind: 'band', id: b.id, label: `from ${measureAmount(b.minCases, measure)} → ${b.cards} ${b.cards === 1 ? 'card' : 'cards'}` })}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </Button>
                  </td>
                </tr>
              );
            })}
            <tr>
              <td className="py-1 pr-2">
                <Input
                  aria-label={measure === 'VALUE_INR' ? 'New band from purchase value (₹)' : 'New band from cases'}
                  {...thresholdInput(measure)}
                  value={newBand.minCases} onChange={(e) => { setNewBand({ ...newBand, minCases: e.target.value }); dropErr('new'); }}
                  error={fieldErr.new} aria-invalid={fieldErr.new ? true : undefined} />
              </td>
              <td className="py-1 pr-2">
                <Input aria-label="New band cards" type="number" min={1} max={6} value={newBand.cards} onChange={(e) => setNewBand({ ...newBand, cards: e.target.value })} />
              </td>
              <td className="py-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !newBand.minCases || !newBand.cards}
                  onClick={() => {
                    const min = valueFor('new', newBand.minCases);
                    if (min === null) return;
                    void run(scratchSetupApi.addBand(club.id, { minCases: min, cards: Number(newBand.cards) }), 'Band added.');
                  }}
                >
                  <Plus className="mr-1 h-4 w-4" aria-hidden /> Add band
                </Button>
              </td>
            </tr>
          </tbody>
        </table>
        </div>
      </CardContent>
      <Modal
        open={confirmDelete !== null}
        onOpenChange={(o) => !o && setConfirmDelete(null)}
        title={confirmDelete?.kind === 'club' ? `Delete the club "${club.name}"?` : `Remove this band of ${club.name}?`}
        description={
          confirmDelete?.kind === 'club'
            ? 'The club and all its bands are deleted.'
            : confirmDelete
              ? `The band ${confirmDelete.label} is removed. Outlets in that range then get the band below it.`
              : undefined
        }
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmDelete(null)}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={doDelete}>
            {confirmDelete?.kind === 'club' ? 'Yes, delete the club' : 'Yes, remove the band'}
          </Button>
        </div>
      </Modal>
    </Card>
  );
}

function NewClub({ campaignId, nextOrder, measure, onDone }: { campaignId: string; nextOrder: number; measure: ScratchMeasure; onDone: (o: Outcome) => void }) {
  const [name, setName] = useState('');
  const [order, setOrder] = useState(String(nextOrder));
  const [minCases, setMinCases] = useState('');
  const [cap, setCap] = useState('');
  const [cards, setCards] = useState('1');
  const [busy, setBusy] = useState(false);
  const [minErr, setMinErr] = useState<string | null>(null);
  const created = useRef(false);
  // After a successful create the form clears and the next sort order is suggested.
  useEffect(() => {
    if (!created.current) return;
    created.current = false;
    setOrder(String(nextOrder));
  }, [nextOrder]);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const min = thresholdValue(minCases, measure);
    if ('error' in min) {
      setMinErr(min.error);
      return;
    }
    setMinErr(null);
    setBusy(true);
    const r = await scratchSetupApi.createClub(campaignId, {
      name: name.trim(),
      sortOrder: Number(order),
      minCases: min.value,
      capPerOutlet: Number(cap),
      bands: [{ minCases: min.value, cards: Number(cards) }],
    });
    setBusy(false);
    if (r.ok) {
      created.current = true;
      setName('');
      setMinCases('');
      setCap('');
      setCards('1');
    }
    onDone(outcomeOf(r, `Club "${name.trim()}" added. Add more bands below it if needed.`, measure));
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a club</CardTitle>
        <CardDescription>Clubs go in ascending {measureNoun(measure)}. The first band starts at the club minimum.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={create} className="grid gap-3 sm:grid-cols-6 sm:items-end" aria-label="Add a club">
          <Input id="nc-name" label="Name" value={name} onChange={(e) => setName(e.target.value)} required />
          <Input id="nc-order" type="number" min={1} label="Sort order" value={order} onChange={(e) => setOrder(e.target.value)} required />
          <Input id="nc-min" {...thresholdInput(measure)} min={0} label={measureMinLabel(measure)} value={minCases} onChange={(e) => { setMinCases(e.target.value); setMinErr(null); }} required error={minErr ?? undefined} aria-invalid={minErr ? true : undefined} />
          <Input id="nc-cap" type="number" min={1} max={6} label="Cap per outlet (1–6)" value={cap} onChange={(e) => setCap(e.target.value)} required />
          <Input id="nc-cards" type="number" min={1} max={6} label="Cards at the minimum" value={cards} onChange={(e) => setCards(e.target.value)} required />
          <Button type="submit" variant="primary" loading={busy} disabled={busy}>
            Add club
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export default function ScratchClubsPage() {
  const params = useParams<{ campaignId: string }>();
  const campaignId = String(params?.campaignId ?? '');
  const [detail, setDetail] = useState<ScratchCampaignDetail | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<Outcome>(EMPTY);
  // Clubs feed the portal's club filters (/scratch/me) — re-read it after every saved change, no reload needed.
  const refreshMe = useRefreshScratchMe();

  const load = useCallback(async () => {
    const r = await scratchSetupApi.campaign(campaignId);
    if (r.ok) {
      setDetail(r.data);
      setLoadError([]);
    } else setLoadError(problemsOf(r));
  }, [campaignId]);

  useEffect(() => {
    if (campaignId) void load();
  }, [campaignId, load]);

  const onDone = (o: Outcome) => {
    setOutcome(o);
    if (!o.problems.length) {
      void load();
      void refreshMe();
    }
  };

  // What the campaign measures outlets by (owner 2026-12-17): the threshold words and formats follow it.
  const measure = measureOf(detail?.campaign);
  if (!campaignId) return null;
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <CampaignTabs campaignId={campaignId} active="clubs" />
      <h1 className="text-xl font-semibold text-gray-900">Clubs &amp; bands{detail ? ` — ${detail.campaign.name}` : ''}</h1>
      {detail && measure === 'VALUE_INR' && (
        <p className="text-sm text-gray-600" data-testid="clubs-measure-note">
          This campaign measures outlets by their total purchase value in rupees — every minimum below is in ₹.
        </p>
      )}
      <ProblemList title={detail ? "Couldn't refresh this campaign — the figures below may be out of date" : "Couldn't load this campaign"} problems={loadError} />
      <ProblemList title="Not saved" problems={outcome.problems} />
      <SuccessNote text={outcome.note} />
      <WarningList title="Please note" warnings={outcome.warnings} />
      {!detail ? (
        !loadError.length && (
          <div className="py-10 text-center">
            <Spinner />
          </div>
        )
      ) : (
        <>
          {detail.clubs.length === 0 && <p className="text-sm text-gray-500">No clubs yet — add the first one below.</p>}
          {detail.clubs.map((k) => (
            <ClubEditor key={k.id} club={k} measure={measure} onDone={onDone} />
          ))}
          <NewClub
            campaignId={campaignId}
            measure={measure}
            nextOrder={detail.clubs.reduce((m, k) => Math.max(m, k.sortOrder), 0) + 1}
            onDone={onDone}
          />
        </>
      )}
    </div>
  );
}
