'use client';

/**
 * /scratch/setup/cards/[campaignId] — card creation (WP-W3, design §5.1 / M7, OQ-11), GIFSY_ADMIN assumed.
 *  - Pool per club: every denomination with cards created / values drawn / remaining / share of the mix.
 *  - Create by form: lines of club + denomination (whole ₹) + number of cards → confirm dialog with the totals.
 *  - Create by Excel: template → Preview (every row classified; EVERY rejected row + reason, downloadable) → Confirm
 *    with the SAME file. All or nothing; a stale preview or a file applied before is refused with the reason.
 *  - Batches: every batch with its state; Cancel (reason required) only until the campaign is first switched on
 *    (owner rule — after that: "gone live, add cards instead") and while all its cards are in the pool — otherwise
 *    the server's reasons (cancelBlockers) are shown next to the disabled button. Never a silent failure.
 *  - Lost replies (2026-12-04): a form batch carries ONE request key from "Review & create" until it succeeds or its
 *    lines change, so pressing Create again after a dropped connection returns the SAME batch (never a duplicate).
 *    A failure with an unknown outcome (no reply / 5xx) says the cards MAY have been created and reloads the batches
 *    list — never "not created". Same honesty for the Excel confirm (a repeat of the same file is refused anyway).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { Download, FileSpreadsheet, Plus, Trash2, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import { problemsOf } from '@/lib/scratch/setup';
import { istDateTime } from '@/lib/scratch/reports';
import {
  buildRejectedCardsWorkbook,
  CANCEL_REASON_MIN,
  createOutcomeUncertain,
  MAY_HAVE_BEEN_APPLIED,
  MAY_HAVE_BEEN_CREATED,
  formatCount,
  formatPaise,
  formLineProblems,
  newRequestKey,
  scratchCardsApi,
  type FormLineInput,
  type ScratchBatch,
  type ScratchCardsPreview,
  type ScratchCardsSummary,
} from '@/lib/scratch/cards';
import { CampaignTabs, ProblemList, SuccessNote, WarningList } from '../../campaigns/_components/setup-ui';

const BLANK: FormLineInput = { clubId: '', amountRupees: '', count: '' };


function downloadRejected(p: ScratchCardsPreview) {
  const buf = buildRejectedCardsWorkbook(p.rejectedRows);
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `rejected-rows-${p.fileName.replace(/\.xlsx$/i, '')}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
}

function PoolCard({ data }: { data: ScratchCardsSummary }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Prize pool</CardTitle>
        <CardDescription>
          The created cards are the pool. Values are drawn only when a rep shares an outlet&apos;s link, balancing each zone toward this mix.
          Card numbers look like {data.campaign.cardPrefix}-7K3M9Q2X.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.clubs.length === 0 && <p className="text-sm text-gray-600">Add clubs first (Clubs &amp; bands tab).</p>}
        {data.clubs.map((c) => (
          <div key={c.id}>
            <p className="flex flex-wrap items-center gap-2 font-medium">
              {c.name}
              {c.cardCount > 0 ? (
                <Badge variant="info">
                  {formatCount(c.cardCount)} cards · {formatPaise(c.totalValuePaise)} · {formatCount(c.drawnCount)} drawn
                </Badge>
              ) : (
                <Badge variant="warning">No cards yet — this club blocks switch-on</Badge>
              )}
            </p>
            {c.denominations.length > 0 && (
              <div className="overflow-x-auto">
                <table className="mt-2 w-full text-sm" aria-label={`Pool of ${c.name}`}>
                  <thead>
                    <tr className="text-left text-gray-500">
                      <th className="py-1 font-medium">Denomination</th>
                      <th className="py-1 font-medium">Cards created</th>
                      <th className="py-1 font-medium">Share of mix</th>
                      <th className="py-1 font-medium">Drawn</th>
                      <th className="py-1 font-medium">Remaining</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.denominations.map((d) => (
                      <tr key={d.amountPaise} className="border-t border-gray-100">
                        <td className="py-1">{formatPaise(d.amountPaise)}</td>
                        <td className="py-1">{formatCount(d.totalCount)}</td>
                        <td className="py-1">{d.sharePct}%</td>
                        <td className="py-1">{formatCount(d.drawnCount)}</td>
                        <td className="py-1">{formatCount(d.remaining)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function FormCard({
  data,
  onCreated,
  onReload,
}: {
  data: ScratchCardsSummary;
  onCreated: (note: string) => void;
  onReload: () => void;
}) {
  const [lines, setLinesRaw] = useState<FormLineInput[]>([{ ...BLANK }]);
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [uncertain, setUncertain] = useState<string[]>([]);
  /**
   * ONE key per confirmed batch CONTENT (audit 2026-12-04, m1): the key is tied to the normalised lines it was minted
   * for (blank lines ignored, "1,000" = "1000"), so touching a field without changing what would be created keeps the
   * same key and a retry stays safe. A different body ⇒ a new key. Dropped after a success or a definite refusal.
   */
  const requestKey = useRef<string | null>(null);
  const keyBody = useRef<string | null>(null);
  const bodyOf = (ls: FormLineInput[]) =>
    JSON.stringify(
      ls
        .filter((l) => l.clubId || l.amountRupees.trim() || l.count.trim())
        .map((l) => [l.clubId, Number(l.amountRupees.replace(/[₹,\s]/g, '')) || l.amountRupees.trim(), Number(l.count.replace(/[,\s]/g, '')) || l.count.trim()]),
    );
  const dropKey = () => {
    requestKey.current = null;
    keyBody.current = null;
  };
  const setLines: typeof setLinesRaw = (v) => {
    setLinesRaw((prev) => {
      const next = typeof v === 'function' ? v(prev) : v;
      // Only a change to WHAT would be created retires the key (and the "may have been created" warning).
      if (keyBody.current !== null && bodyOf(next) !== keyBody.current) {
        dropKey();
        setUncertain([]);
      }
      return next;
    });
  };
  const ensureKey = () => {
    const body = bodyOf(lines);
    if (!requestKey.current || keyBody.current !== body) {
      requestKey.current = newRequestKey();
      keyBody.current = body;
    }
  };
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const clubName = (id: string) => data.clubs.find((c) => c.id === id)?.name;
  const filled = lines.filter((l) => l.clubId || l.amountRupees.trim() || l.count.trim());
  const totalCards = filled.reduce((s, l) => s + (Number(l.count.replace(/[,\s]/g, '')) || 0), 0);
  const totalPaise = filled.reduce(
    (s, l) => s + BigInt(Math.trunc(Number(l.amountRupees.replace(/[₹,\s]/g, '')) || 0)) * BigInt(100) * BigInt(Math.trunc(Number(l.count.replace(/[,\s]/g, '')) || 0)),
    BigInt(0),
  );

  const set = (i: number, patch: Partial<FormLineInput>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  function review() {
    const p = formLineProblems(lines, clubName);
    setProblems(p);
    if (!p.length) {
      ensureKey();
      setConfirming(true);
    }
  }

  async function create() {
    ensureKey();
    setBusy(true);
    const r = await scratchCardsApi.create(data.campaign.id, lines, note, requestKey.current!);
    setBusy(false);
    setConfirming(false);
    if (!r.ok) {
      if (createOutcomeUncertain(r)) {
        // The batch may exist: keep the lines AND the key (a retry is answered with that batch), reload the list.
        setProblems([]);
        setUncertain([MAY_HAVE_BEEN_CREATED]);
        onReload();
      } else {
        // A definite refusal (e.g. "the batch this request created was cancelled") — nothing exists under this key
        // for these lines any more, so the next try gets a fresh key.
        dropKey();
        setUncertain([]);
        setProblems(problemsOf(r));
      }
      return;
    }
    dropKey(); // the next batch gets a new key
    setLines([{ ...BLANK }]);
    setNote('');
    setProblems([]);
    const locked = r.data.clubsLocked.length ? ` Club identity is now locked for: ${r.data.clubsLocked.join(', ')}.` : '';
    const what = `${formatCount(r.data.cardCount)} cards worth ${formatPaise(r.data.totalPaise)}`;
    onCreated(
      r.data.alreadyCreated
        ? `Your earlier try already created these ${what} — nothing was created twice (the note from that first try was kept).${locked}`
        : `Created ${what}.${locked}`,
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Create cards</CardTitle>
        <CardDescription>One line per club and denomination. All lines are created together, or none.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {lines.map((l, i) => (
          <div key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
            <div>
              <label htmlFor={`club-${i}`} className="text-sm font-medium text-gray-700">
                Club
              </label>
              <select
                id={`club-${i}`}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                value={l.clubId}
                onChange={(e) => set(i, { clubId: e.target.value })}
              >
                <option value="">Choose a club</option>
                {data.clubs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <Input id={`amt-${i}`} inputMode="numeric" label="Denomination (₹)" value={l.amountRupees} onChange={(e) => set(i, { amountRupees: e.target.value })} />
            <Input id={`cnt-${i}`} inputMode="numeric" label="Number of cards" value={l.count} onChange={(e) => set(i, { count: e.target.value })} />
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove line ${i + 1}`}
              disabled={lines.length === 1}
              onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        ))}
        <Input id="cards-note" label="Note (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        <ProblemList title="Cards not created" problems={problems} />
        <WarningList title="Cards may have been created" warnings={uncertain} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setLines((ls) => [...ls, { ...BLANK }])}>
            <Plus className="mr-1 h-4 w-4" aria-hidden /> Add line
          </Button>
          <Button size="sm" variant="primary" onClick={review} disabled={busy || data.clubs.length === 0}>
            Review &amp; create
          </Button>
        </div>
        <Modal open={confirming} onOpenChange={(o) => !busy && setConfirming(o)} title="Create these cards?" description="Check the counts. A batch can be cancelled only until the campaign is first switched on, and only while all its cards are still in the pool — after that, wrong cards cannot be removed.">
          <ul className="space-y-1 text-sm">
            {filled.map((l, i) => (
              <li key={i}>
                {clubName(l.clubId)}: {formatCount(Number(l.count.replace(/[,\s]/g, '')))} × ₹{Number(l.amountRupees.replace(/[₹,\s]/g, '')).toLocaleString('en-IN')}
              </li>
            ))}
          </ul>
          <p className="mt-3 font-semibold">
            Total: {formatCount(totalCards)} cards worth {formatPaise(totalPaise)}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setConfirming(false)} disabled={busy}>
              Back
            </Button>
            <Button size="sm" variant="primary" onClick={() => void create()} loading={busy} disabled={busy}>
              Create {formatCount(totalCards)} cards
            </Button>
          </div>
        </Modal>
      </CardContent>
    </Card>
  );
}

function ExcelCard({
  data,
  onCreated,
  onReload,
}: {
  data: ScratchCardsSummary;
  onCreated: (note: string) => void;
  onReload: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ScratchCardsPreview | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [uncertain, setUncertain] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [inputKey, setInputKey] = useState(0);

  async function doPreview() {
    if (!file) return;
    setBusy(true);
    setPreview(null);
    const r = await scratchCardsApi.preview(data.campaign.id, file);
    setBusy(false);
    if (!r.ok) setProblems(problemsOf(r));
    else {
      setProblems([]);
      setPreview(r.data);
    }
  }

  async function doConfirm() {
    if (!file || !preview) return;
    setBusy(true);
    const r = await scratchCardsApi.confirm(data.campaign.id, preview.previewId, file);
    setBusy(false);
    if (!r.ok) {
      if (createOutcomeUncertain(r)) {
        setProblems([]);
        setUncertain([MAY_HAVE_BEEN_APPLIED]);
        onReload();
      } else {
        setUncertain([]);
        setProblems(problemsOf(r));
      }
      setPreview(null);
      return;
    }
    setUncertain([]);
    setFile(null);
    setPreview(null);
    setProblems([]);
    setInputKey((k) => k + 1);
    onCreated(`Created ${formatCount(r.data.cardCount)} cards worth ${formatPaise(r.data.totalPaise)} from the file.`);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Create cards from Excel</CardTitle>
        <CardDescription>Columns: Club, Denomination (₹), Number of cards. Preview first; the whole file is applied or nothing.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <a
          href={scratchCardsApi.templateUrl(data.campaign.id)}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--brand-primary)] hover:underline"
        >
          <Download className="h-4 w-4" aria-hidden /> Download template
        </a>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <label htmlFor="cards-file" className="text-sm font-medium text-gray-700">
              Cards file (.xlsx)
            </label>
            <input
              key={inputKey}
              id="cards-file"
              type="file"
              accept=".xlsx"
              className="mt-1 block w-full text-sm"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
                setProblems([]);
                setUncertain([]);
              }}
            />
          </div>
          <Button size="sm" variant="outline" onClick={() => void doPreview()} disabled={!file || busy} loading={busy && !preview}>
            <FileSpreadsheet className="mr-1 h-4 w-4" aria-hidden /> Preview
          </Button>
        </div>
        <ProblemList title="Not applied" problems={problems} />
        <WarningList title="The file may have been applied" warnings={uncertain} />
        {preview && (
          <div className="space-y-3 rounded-lg border border-gray-200 p-3 text-sm">
            <p>
              <strong>{preview.fileName}</strong>: {preview.rowsInFile} {preview.rowsInFile === 1 ? 'row' : 'rows'} — {preview.validRows.length} valid, {preview.rejectedCount} rejected
              {preview.blankRows ? `, ${preview.blankRows} blank (ignored)` : ''}.
            </p>
            {preview.totals.perClub.length > 0 && (
              <ul className="list-disc pl-6">
                {preview.totals.perClub.map((c) => (
                  <li key={c.clubId}>
                    {c.clubName}: {formatCount(c.cards)} cards · {formatPaise(c.valuePaise)}
                  </li>
                ))}
              </ul>
            )}
            {preview.rejectedRows.length > 0 && (
              <div>
                <p className="flex items-center gap-2 font-semibold text-red-800">
                  <XCircle className="h-4 w-4" aria-hidden /> Rejected rows ({preview.rejectedCount})
                  {preview.rejectedRowsTruncated ? ` — only the first ${preview.rejectedRows.length} are listed; fix them and preview again to see the rest` : ''}
                </p>
                <ul className="mt-1 list-disc space-y-1 pl-6 text-red-800">
                  {preview.rejectedRows.map((r) => (
                    <li key={r.rowNumber}>
                      Row {r.rowNumber} ({r.club || 'no club'}, {r.denomination || '—'}, {r.count || '—'}): {r.reasons.join('; ')}
                    </li>
                  ))}
                </ul>
                <Button size="sm" variant="outline" className="mt-2" onClick={() => downloadRejected(preview)}>
                  <Download className="mr-1 h-4 w-4" aria-hidden /> Download rejected rows
                </Button>
              </div>
            )}
            <WarningList title="Can't apply this file yet" warnings={preview.blocking} />
            <Button size="sm" variant="primary" onClick={() => void doConfirm()} disabled={!preview.canConfirm || busy} loading={busy}>
              Confirm — create {formatCount(preview.totals.cards)} cards worth {formatPaise(preview.totals.valuePaise)}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function BatchesCard({ data, onCancelled }: { data: ScratchCardsSummary; onCancelled: (note: string) => void }) {
  const [target, setTarget] = useState<ScratchBatch | null>(null);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  async function cancel() {
    if (!target) return;
    setBusy(true);
    const r = await scratchCardsApi.cancel(data.campaign.id, target.id, reason);
    setBusy(false);
    if (!r.ok) {
      setProblems(problemsOf(r));
      return;
    }
    setTarget(null);
    setReason('');
    setProblems([]);
    const unlocked = r.data.clubsWithoutCards.length ? ` Now without cards (switch-on blocked until new cards exist): ${r.data.clubsWithoutCards.join(', ')}.` : '';
    onCancelled(`Batch cancelled — ${formatCount(r.data.cardsDeleted)} cards removed from the pool.${unlocked}`);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Batches</CardTitle>
        <CardDescription>Every card-creation action. A batch can be cancelled only until the campaign is first switched on (after that, add cards instead), and only while all its cards are still in the pool.</CardDescription>
      </CardHeader>
      <CardContent>
        {data.batches.length === 0 ? (
          <p className="text-sm text-gray-600">No cards created yet.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {data.batches.map((b) => (
              <li key={b.id} className="space-y-1 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{istDateTime(b.createdAt)}</span>
                  <Badge variant="default">{b.source === 'EXCEL' ? `Excel: ${b.fileName ?? ''}` : 'Form'}</Badge>
                  {b.cancelledAt ? (
                    <Badge variant="danger">Cancelled</Badge>
                  ) : (
                    <Badge variant="success">
                      {formatCount(b.cardsInPool)} in pool · {formatCount(b.cardsHeld)} with reps · {formatCount(b.cardsIssued)} issued
                    </Badge>
                  )}
                  <span className="text-gray-600">by {b.createdByName ?? 'unknown user'}</span>
                </div>
                <p>
                  {b.lines.map((l) => `${l.clubName} ${formatCount(l.count)} × ${formatPaise(l.amountPaise)}`).join(' · ')} — total{' '}
                  {formatCount(b.cardCount)} cards, {formatPaise(b.totalPaise)}
                </p>
                {b.cancelledAt ? (
                  <p className="text-gray-600">
                    Cancelled {istDateTime(b.cancelledAt)} by {b.cancelledByName ?? 'unknown user'}: {b.cancelReason}
                  </p>
                ) : (
                  <div className="flex flex-wrap items-start gap-2">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={!b.cancellable}
                      onClick={() => {
                        setTarget(b);
                        setProblems([]);
                      }}
                    >
                      Cancel batch
                    </Button>
                    {!b.cancellable && (
                      <ul className="list-disc pl-5 text-amber-900" aria-label="Why this batch can't be cancelled">
                        {b.cancelBlockers.map((x, i) => (
                          <li key={i}>{x}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <Modal
          open={!!target}
          onOpenChange={(o) => !busy && !o && setTarget(null)}
          title="Cancel this batch?"
          description={target ? `${formatCount(target.cardCount)} cards worth ${formatPaise(target.totalPaise)} will be deleted from the pool.` : undefined}
        >
          <Input id="cancel-reason" label="Reason (required)" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          <div className="mt-3">
            <ProblemList title="Batch not cancelled" problems={problems} />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setTarget(null)} disabled={busy}>
              Keep batch
            </Button>
            <Button size="sm" variant="destructive" onClick={() => void cancel()} disabled={busy || reason.trim().length < CANCEL_REASON_MIN} loading={busy}>
              Cancel batch
            </Button>
          </div>
        </Modal>
      </CardContent>
    </Card>
  );
}

export default function ScratchCardsPage() {
  const params = useParams<{ campaignId: string }>();
  const campaignId = params?.campaignId ?? '';
  const [data, setData] = useState<ScratchCardsSummary | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await scratchCardsApi.summary(campaignId);
    if (r.ok) {
      setData(r.data);
      setLoadError([]);
    } else setLoadError(problemsOf(r));
  }, [campaignId]);

  useEffect(() => {
    void load();
  }, [load]);

  const done = (text: string) => {
    setNote(text);
    void load();
  };

  return (
    <div className="space-y-4">
      <CampaignTabs campaignId={campaignId} active="cards" />
      <h1 className="text-xl font-semibold">{data ? `Cards — ${data.campaign.name} (${data.campaign.code})` : 'Cards'}</h1>
      <ProblemList title="Could not load the cards" problems={loadError} />
      <SuccessNote text={note} />
      {!data && !loadError.length && <Spinner />}
      {data && (
        <>
          <PoolCard data={data} />
          <FormCard data={data} onCreated={done} onReload={() => void load()} />
          <ExcelCard data={data} onCreated={done} onReload={() => void load()} />
          <BatchesCard data={data} onCancelled={done} />
        </>
      )}
    </div>
  );
}
