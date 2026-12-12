'use client';

/**
 * /scratch/payments — Gifsy pays the approved scratch-card prizes (WP-B2; design §5.2a, §5.2b, §6 rule 4 / M9 / OQ-17,
 * §7.1). Assumed Gifsy admin only; every other role sees a plain note (the API refuses them too).
 *
 * - Totals: ready to pay, "approved, no UPI — unpayable" (loud, with the list), awaiting approval, in open files, paid,
 *   failed.
 * - Create a numbered payment file (claims the cards — they can't be in two open files) → download it (re-download any
 *   time; it never changes anything).
 * - Upload the bank result (Status / UTR / Paid on / Failure reason) → preview lists every refused row with its reason,
 *   incl. "card is in two unreconciled exports … check the bank did not pay twice" and every FAILED → PAID correction
 *   ("Correction: was FAILED in PAY-x, now PAID — reason: …") → Apply. Up to 50,000 rows; preview lists are capped at
 *   500 rows each ("Showing the first 500 of N — the full list is in the result report"), the counts are complete.
 *   Apply runs IN THE BACKGROUND (Downloads pipeline, HTTP 202): a progress panel polls every ~3 s ("3 of 12 parts
 *   saved · 1,500 cards updated", failed parts loud), then shows the summary (parts, notes, counts) and re-reads the
 *   totals; the full result report (every applied / not-applied row with the reason) is on Downloads. A reload
 *   re-attaches to a running import (overview `activeImport`); Apply is disabled while one runs (409 shown as written).
 *   If the connection is cut while starting, the page never says "nothing was applied".
 * - Failed cards (re-paid by the next file), cards paid after the "credited" message (no second message, OQ-17),
 *   outlet messages that did not go out with "Send now", and the Gifsy UPI correction (reason required; blocked while
 *   the outlet's cards are in an open payment file).
 * - Works after the campaign is switched off or ended (OQ-9).
 * - 194R (B5b, §6A): each paid prize is recorded in Off-portal payments (TDS method not yet recorded); per-card state
 *   recorded / voided / already voided / voided outside scratch (loud, with the "start the narration with SCRATCH <card>"
 *   hint) / not yet paid.
 * - Owner 2026-12-03: bank returns are written RETURNED and listed whole in the preview; a "Paid on" dates box (per day /
 *   FY + warnings for dates before the file's creation day or in the future) sits right above Apply; a part that could
 *   not be saved names its problem card(s) + every row (also in the "rows not applied" workbook); approved cards with no
 *   amount are listed in red; a failed 194R "voided outside" check is shown in the result.
 * - UI audit 2026-12-04: Create file asks first (cards + ₹ for the chosen club); a failure with no answer / a 5xx says the
 *   file (message / UPI change) MAY have happened and re-reads the list — only a 4xx says "not created". A capped preview's
 *   "rows not applied" download is labelled "first N of M" and carries a PARTIAL sheet. "Send now" asks again when the
 *   message may already have gone out; message statuses are shown in plain words.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, Loader2, RefreshCw, Send, Upload } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { downloadBlob } from '@/lib/download';
import { DOWNLOADS_PAGE_HREF } from '@/lib/exports/download';
import { formatInrPaise } from '@/lib/money-format';
import type { ScratchMe, ScratchMeCampaign } from '@/lib/scratch/me';
import { istDateTime } from '@/lib/scratch/reports';
import { statusLabel } from '@/lib/scratch/redeem';
import {
  ACTION_TEXT,
  MESSAGE_KIND_TEXT,
  PAYOUT_EXPORT_MAX_ROWS,
  PAYOUT_IMPORT_MAX_ROWS,
  CONFIRM_CUT_MESSAGE,
  IMPORT_PROGRESS_POLL_MS,
  previewCapNote,
  progressErrorText,
  progressHeading,
  progressText,
  TDS_STATUS_SHORT,
  UPI_PATTERN,
  UPI_REASON_MIN,
  buildNotAppliedWorkbook,
  dayWords,
  notAppliedDownloadLabel,
  outcomeUnknown,
  unknownOutcomeWhy,
  scratchPaymentsApi,
  voidedOutsideHint,
  type OutletUpiLookup,
  type PaymentsOverview,
  type PayoutActiveImport,
  type PayoutDatesSummary,
  type PayoutImportPart,
  type PayoutImportPreview,
  type PayoutImportProgress,
  type PayoutApplyIssue,
  type PayoutImportSummary,
  type PayoutSkippedRow,
  type ScratchTdsStatus,
  type UnsentMessage,
} from '@/lib/scratch/payments';
import { ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { outletIdLabel } from '@/lib/scratch/outlet-id';
import { isIdentityChanged } from '@/lib/page-identity';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const n = (x: number) => x.toLocaleString('en-IN');
const cardsWord = (x: number) => `${n(x)} card${x === 1 ? '' : 's'}`;

export default function ScratchPaymentsPage() {
  return (
    <WithScratchCampaign>
      {(me, campaign, picker) =>
        me.kind === 'GIFSY' ? (
          <Payments key={campaign.id} me={me} campaign={campaign} picker={picker} />
        ) : (
          <Card>
            <CardContent className="py-6 text-sm text-gray-700" role="status">
              Prize payments are handled by Gifsy. You can follow each card’s payment under Transactions and Reports.
            </CardContent>
          </Card>
        )
      }
    </WithScratchCampaign>
  );
}

type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: PaymentsOverview };
type Flash = { tone: 'ok' | 'bad'; text: string } | null;

function Payments({ campaign, picker }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode }) {
  const [ov, setOv] = useState<Load>({ status: 'loading' });
  const [flash, setFlash] = useState<Flash>(null);

  const load = useCallback(async () => {
    const r = await scratchPaymentsApi.overview(campaign.id);
    setOv(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
  }, [campaign.id]);
  useEffect(() => {
    void load();
  }, [load]);
  const reload = useCallback(() => void load(), [load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Payments</h1>
          <p className="text-sm text-gray-500">
            Pay approved prizes by UPI: create a payment file, send it to the bank, then upload the bank’s result. Payments stay open after the
            campaign closes.
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>

      {flash && (
        <div
          role={flash.tone === 'bad' ? 'alert' : 'status'}
          className={
            flash.tone === 'bad'
              ? 'rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800'
              : 'rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800'
          }
        >
          {flash.text}
          <button type="button" className="ml-3 underline text-xs" onClick={() => setFlash(null)}>
            Dismiss
          </button>
        </div>
      )}

      {ov.status === 'loading' && <Loading label="Loading payments…" />}
      {ov.status === 'error' && <ErrorBox message={`Couldn't load payments: ${ov.message}`} onRetry={() => void load()} />}
      {ov.status === 'ready' && (
        <>
          <Totals data={ov.data} />
          <CreateExport campaignId={campaign.id} data={ov.data} onDone={(f) => (setFlash(f), void load())} />
          <ExportsTable data={ov.data} onError={(text) => setFlash({ tone: 'bad', text })} />
          <ImportSection campaignId={campaign.id} activeImport={ov.data.activeImport ?? null} applyIssue={ov.data.applyIssue ?? null} onApplied={reload} />
          <FailedList data={ov.data} />
          <PaidAfterCredited data={ov.data} />
          <Tds194R data={ov.data} />
        </>
      )}
      <UnsentMessages campaignId={campaign.id} />
      <UpiCorrection campaignId={campaign.id} onDone={() => void load()} />
    </div>
  );
}

// ── totals ────────────────────────────────────────────────────────────────────────────────────────────────────────

function TileBox({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'warn' | 'bad' }) {
  const border = tone === 'bad' ? 'border-red-300 bg-red-50' : tone === 'warn' ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white';
  return (
    <div className={`rounded-xl border p-3 ${border}`}>
      <p className="text-xs text-gray-600">{label}</p>
      <p className="text-lg font-semibold text-gray-900">{value}</p>
      {sub && <p className="text-xs text-gray-600">{sub}</p>}
    </div>
  );
}

function Totals({ data }: { data: PaymentsOverview }) {
  const t = data.totals;
  return (
    <section className="space-y-3" aria-label="Payment totals">
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <TileBox label="Ready to pay" value={cardsWord(t.eligible.cards)} sub={`${formatInrPaise(t.eligible.amountPaise)}${t.eligibleReExport.cards ? ` · ${n(t.eligibleReExport.cards)} failed earlier` : ''}`} />
        <TileBox label="Approved, no UPI — unpayable" value={cardsWord(t.unpayable.cards)} sub={formatInrPaise(t.unpayable.amountPaise)} tone={t.unpayable.cards ? 'bad' : undefined} />
        <TileBox label="Awaiting approval" value={cardsWord(t.pendingApproval.cards)} sub={formatInrPaise(t.pendingApproval.amountPaise)} />
        <TileBox label="In open payment files" value={cardsWord(t.exported.cards)} sub={formatInrPaise(t.exported.amountPaise)} tone={t.exported.cards ? 'warn' : undefined} />
        <TileBox label="Paid" value={cardsWord(t.paid.cards)} sub={formatInrPaise(t.paid.amountPaise)} />
        <TileBox label="Failed" value={cardsWord(t.failed.cards)} sub={formatInrPaise(t.failed.amountPaise)} tone={t.failed.cards ? 'warn' : undefined} />
      </div>
      {t.unpayable.cards > 0 && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 space-y-2" data-testid="unpayable">
          <p className="font-medium">{data.unpayableNote}</p>
          <p className="text-xs">They are left out of every payment file until the outlet adds its UPI ID from its link (the link must still be open).</p>
          <ul className="text-xs list-disc pl-5">
            {data.unpayable.map((u) => (
              <li key={u.cardId}>
                {outletIdLabel(u.outletCode)}
                {u.outletName ? ` · ${u.outletName}` : ''} — {u.ref} · {u.cardNumber} · {formatInrPaise(u.amountPaise)}
              </li>
            ))}
          </ul>
          {data.unpayableTruncated && <p className="text-xs">Only the first {n(data.unpayable.length)} are listed.</p>}
        </div>
      )}
      {(t.noAmount?.cards ?? 0) > 0 && (
        <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 space-y-2" data-testid="no-amount">
          <p className="font-medium">{data.noAmountNote || `Approved but no amount — cannot be paid: ${cardsWord(t.noAmount?.cards ?? 0)}.`}</p>
          <p className="text-xs">These cards are never put in a payment file. They are not counted in “Ready to pay”.</p>
          <ul className="text-xs list-disc pl-5">
            {(data.noAmount ?? []).map((u) => (
              <li key={u.cardId}>
                {u.cardNumber} — {u.ref} · {outletIdLabel(u.outletCode)}
                {u.outletName ? ` · ${u.outletName}` : ''}
              </li>
            ))}
          </ul>
          {data.noAmountTruncated && <p className="text-xs">Only the first {n((data.noAmount ?? []).length)} are listed.</p>}
        </div>
      )}
    </section>
  );
}

// ── create a payment file ─────────────────────────────────────────────────────────────────────────────────────────

function CreateExport({ campaignId, data, onDone }: { campaignId: string; data: PaymentsOverview; onDone: (f: Flash) => void }) {
  const [clubId, setClubId] = useState('');
  const [maxRows, setMaxRows] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The confirm step: what will go into the file (null = closed). */
  const [confirm, setConfirm] = useState<{ max: number | undefined } | null>(null);
  const club = clubId ? data.clubs.find((c) => c.clubId === clubId) : undefined;
  const readyTile = clubId ? (club?.eligible ?? { cards: 0, amountPaise: 0 }) : data.totals.eligible;
  const ready = readyTile.cards;
  const scopeName = clubId ? (club?.name ?? 'this club') : 'all clubs';

  const ask = () => {
    setError(null);
    const max = maxRows.trim() ? Number(maxRows) : undefined;
    if (max !== undefined && (!Number.isInteger(max) || max < 1)) return setError('“Most cards in this file” must be a whole number of at least 1.');
    setConfirm({ max });
  };

  const create = async (max: number | undefined) => {
    setConfirm(null);
    setError(null);
    setBusy(true);
    const r = await scratchPaymentsApi.createExport(campaignId, { ...(clubId ? { clubId } : {}), ...(max ? { maxRows: max } : {}) });
    if (!r.ok) {
      setBusy(false);
      if (!outcomeUnknown(r)) return setError(`No payment file was created: ${r.message}`);
      // No answer / a server error: the file MAY have been created (and its cards claimed) — never say "not created".
      // Shown in the page banner (survives the reload) and the overview + payment files list are re-read.
      return onDone({
        tone: 'bad',
        text: `We could not confirm whether the payment file was created (${unknownOutcomeWhy(r)}). It MAY have been created — the payment files list below is being reloaded. Check it before trying again (and before pressing Create again); if a new file is there, download it from the list.`,
      });
    }
    const dl = await scratchPaymentsApi.downloadExport(r.data.export.id);
    setBusy(false);
    if (dl.ok) downloadBlob(dl.data.blob, dl.data.fileName);
    const extra = r.data.unpayable.cards ? ` ${r.data.unpayable.note}` : '';
    onDone(
      dl.ok
        ? { tone: r.data.unpayable.cards ? 'bad' : 'ok', text: `${r.data.message}${extra}` }
        : { tone: 'bad', text: `${r.data.message} The download failed (${dl.message}) — use Download in the list below.${extra}` },
    );
  };

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-3" aria-label="Create a payment file">
      <p className="text-sm font-medium text-gray-900">Create a payment file</p>
      <p className="text-xs text-gray-500">
        Takes every approved card with a UPI ID that is not paid yet (and every failed card, to pay again). Once in a file, a card can’t go into
        another file until the bank result is uploaded.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="flex flex-col text-xs text-gray-600">
          Club
          <select aria-label="Club" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={clubId} onChange={(e) => setClubId(e.target.value)}>
            <option value="">All clubs</option>
            {data.clubs.map((c) => (
              <option key={c.clubId} value={c.clubId}>
                {c.name} ({cardsWord(c.eligible.cards)} ready)
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Most cards in this file (optional)
          <input
            aria-label="Most cards in this file"
            inputMode="numeric"
            className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm"
            value={maxRows}
            onChange={(e) => setMaxRows(e.target.value.replace(/[^\d]/g, ''))}
            placeholder="all"
          />
        </label>
        <div className="flex items-end">
          <Button onClick={ask} disabled={busy || ready === 0 || !!confirm}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Download className="w-4 h-4 mr-1" aria-hidden="true" />}
            {busy ? 'Creating the file…' : `Create file (${cardsWord(ready)})`}
          </Button>
        </div>
      </div>
      {ready === 0 && <p className="text-xs text-gray-600">No card is ready to pay right now.</p>}
      {error && <ErrorBox message={error} />}
      <Modal
        open={!!confirm}
        onOpenChange={(o) => {
          if (!o) setConfirm(null);
        }}
        title="Create this payment file?"
        description="The cards are claimed by the file: they can’t go into another file until its bank result is uploaded."
      >
        {confirm && (
          <div className="space-y-4" data-testid="create-confirm">
            {(() => {
              // The server caps every file at PAYOUT_EXPORT_MAX_ROWS whatever was typed (audit 2026-12-04): show THAT.
              const cap = Math.min(confirm.max ?? PAYOUT_EXPORT_MAX_ROWS, PAYOUT_EXPORT_MAX_ROWS);
              const capped = cap < ready;
              const cards = capped ? cap : ready;
              return (
                <p className="text-sm text-gray-800">
                  {capped ? 'Up to ' : ''}
                  <strong>{cardsWord(cards)}</strong> from {scopeName}
                  {capped ? (
                    <> (of {cardsWord(ready)} ready, {formatInrPaise(readyTile.amountPaise)} in all). The file’s total depends on which cards are taken — it is shown once the file is created.</>
                  ) : (
                    <>
                      , total <strong>{formatInrPaise(readyTile.amountPaise)}</strong>.
                    </>
                  )}
                </p>
              );
            })()}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button onClick={() => void create(confirm.max)} disabled={busy}>
                Create the file
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}

// ── payment files ─────────────────────────────────────────────────────────────────────────────────────────────────

function ExportsTable({ data, onError }: { data: PaymentsOverview; onError: (text: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const open = data.exports.filter((e) => e.status === 'OPEN');
  const get = async (id: string) => {
    setBusy(id);
    const r = await scratchPaymentsApi.downloadExport(id);
    setBusy(null);
    if (!r.ok) return onError(`Download failed: ${r.message}`);
    downloadBlob(r.data.blob, r.data.fileName);
  };
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-2" aria-label="Payment files">
      <p className="text-sm font-medium text-gray-900">Payment files</p>
      {open.length > 0 && (
        <p role="status" className="text-sm text-amber-800">
          {open.length} file{open.length === 1 ? ' is' : 's are'} waiting for the bank result ({open.map((e) => `${e.code}: ${cardsWord(e.open)}`).join(', ')}). If a file was
          never sent to the bank, upload it with Status FAILED and the reason “file not sent to bank”, then create a new file.
        </p>
      )}
      {data.exports.length === 0 ? (
        <p className="text-sm text-gray-600">No payment file yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm" aria-label="Payment files list">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-1 pr-3">File</th>
                <th className="py-1 pr-3">Created</th>
                <th className="py-1 pr-3">Cards</th>
                <th className="py-1 pr-3">Waiting for result</th>
                <th className="py-1 pr-3">Paid</th>
                <th className="py-1 pr-3">Failed</th>
                <th className="py-1 pr-3">Status</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {data.exports.map((e) => (
                <tr key={e.id} className="border-t border-gray-100" data-testid={`export-${e.code}`}>
                  <td className="py-1 pr-3 font-medium">{e.code}</td>
                  <td className="py-1 pr-3">
                    {istDateTime(e.createdAt)} · {e.createdBy}
                  </td>
                  <td className="py-1 pr-3">
                    {n(e.cardCount)} · {formatInrPaise(e.totalPaise)}
                  </td>
                  <td className={`py-1 pr-3 ${e.open ? 'font-medium text-amber-800' : ''}`}>{e.open ? `${n(e.open)} · ${formatInrPaise(e.openPaise)}` : '—'}</td>
                  <td className="py-1 pr-3">{n(e.paid)}</td>
                  <td className="py-1 pr-3">{n(e.failed)}</td>
                  <td className="py-1 pr-3">{e.status === 'OPEN' ? 'Open' : 'Reconciled'}</td>
                  <td className="py-1">
                    <Button size="sm" variant="outline" onClick={() => void get(e.id)} disabled={busy === e.id} aria-label={`Download ${e.code}`}>
                      {busy === e.id ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Download className="w-4 h-4" aria-hidden="true" />}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ── bank result upload ────────────────────────────────────────────────────────────────────────────────────────────

type Imp =
  | { step: 'idle' }
  | { step: 'previewing' }
  | { step: 'preview'; file: File; preview: PayoutImportPreview }
  | { step: 'applying'; file: File; preview: PayoutImportPreview };

/** The background apply this page follows (started here, or found running on load / by another admin). */
type Run = { importId: string; fileName: string; message: string | null };

function ImportSection({
  campaignId,
  activeImport,
  applyIssue,
  onApplied,
}: {
  campaignId: string;
  activeImport: PayoutActiveImport | null;
  /** The latest apply did not start in time / was interrupted — shown loudly unless this page already follows it. */
  applyIssue: PayoutApplyIssue | null;
  onApplied: () => void;
}) {
  const [imp, setImp] = useState<Imp>({ step: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [progress, setProgress] = useState<PayoutImportProgress | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  /** Runs already seen finished (or dismissed) — never re-attached from a stale overview. */
  const [closedIds, setClosedIds] = useState<string[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const onAppliedRef = useRef(onApplied);
  useEffect(() => {
    onAppliedRef.current = onApplied;
  }, [onApplied]);

  // Re-attach: an import of this campaign is still running (page reload, or another admin's) → follow it, unless this
  // page is already following an unfinished run.
  useEffect(() => {
    if (!activeImport || closedIds.includes(activeImport.importId)) return;
    setRun((cur) => (cur && !closedIds.includes(cur.importId) ? cur : { importId: activeImport.importId, fileName: activeImport.fileName, message: null }));
  }, [activeImport, closedIds]);

  // Poll the progress every ~3 s until it is finished. One request at a time; stops on unmount / a new run.
  const runId = run?.importId ?? null;
  useEffect(() => {
    if (!runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setProgress(null);
    setPollFailed(false);
    const tick = async () => {
      const r = await scratchPaymentsApi.importProgress(campaignId, runId);
      if (stopped) return;
      if (!r.ok) {
        setPollFailed(true); // keep trying — the apply itself carries on regardless
      } else {
        setPollFailed(false);
        setProgress(r.data);
        if (r.data.finished) {
          setClosedIds((ids) => (ids.includes(runId) ? ids : [...ids, runId]));
          onAppliedRef.current(); // the totals changed
          return;
        }
      }
      timer = setTimeout(() => void tick(), IMPORT_PROGRESS_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [campaignId, runId]);

  const runFinished = !!progress && progress.importId === runId && progress.finished;
  const running = (!!run && !runFinished) || (!!activeImport && !closedIds.includes(activeImport.importId));

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setImp({ step: 'previewing' });
    const r = await scratchPaymentsApi.preview(campaignId, file);
    if (fileRef.current) fileRef.current.value = '';
    if (!r.ok) {
      setImp({ step: 'idle' });
      // A preview changes nothing either way — but don't claim the server never read it when the reply was only lost.
      return setError(`The file could not be checked (a check never applies anything): ${r.message}`);
    }
    setImp({ step: 'preview', file, preview: r.data });
  };
  const apply = async () => {
    if (imp.step !== 'preview') return;
    setError(null);
    setImp({ step: 'applying', file: imp.file, preview: imp.preview });
    const r = await scratchPaymentsApi.confirm(campaignId, imp.file, imp.preview.fileSha256);
    if (!r.ok) {
      if (isIdentityChanged(r)) {
        // Identity refusal: nothing was applied; put the preview back and let the full-screen notice take over.
        setImp({ step: 'preview', file: imp.file, preview: imp.preview });
        return;
      }
      if (r.message === CONFIRM_CUT_MESSAGE) {
        // We can't tell whether it was queued: start again from the upload; a running apply re-attaches from the overview.
        setImp({ step: 'idle' });
        onApplied();
        return setError(CONFIRM_CUT_MESSAGE);
      }
      setImp({ step: 'preview', file: imp.file, preview: imp.preview });
      if (r.status === 409) onApplied(); // e.g. one is already running — the overview shows it and its progress
      return setError(r.message);
    }
    setImp({ step: 'idle' });
    setRun({ importId: r.data.importId, fileName: imp.preview.fileName, message: r.data.message });
  };
  const dismissRun = () => {
    if (run) setClosedIds((ids) => (ids.includes(run.importId) ? ids : [...ids, run.importId]));
    setRun(null);
    setProgress(null);
  };
  const saveNotApplied = (rows: PayoutSkippedRow[], noStatus: { rowNumber: number; cardNumber: string }[], shown: number, total: number, canApply: boolean) =>
    downloadBlob(
      new Blob([buildNotAppliedWorkbook(rows, noStatus, [], { shown, total, canApply })], { type: XLSX_TYPE }),
      shown < total ? 'scratch-payments-not-applied-PARTIAL.xlsx' : 'scratch-payments-not-applied.xlsx',
    );

  const p = imp.step === 'preview' || imp.step === 'applying' ? imp.preview : null;
  const toApply = p ? p.counts.paid + p.counts.failed + p.counts.returned : 0;
  // The preview lists are capped by the server (PREVIEW_LIST_CAP): the download holds only what is listed — say so.
  const naShown = p ? p.skipped.length + p.noStatus.length : 0;
  const naTotal = p
    ? Math.max(p.skippedTruncated ? (p.skippedTotal ?? p.skipped.length) : p.skipped.length, p.skipped.length) +
      Math.max(p.noStatusTruncated ? p.counts.noStatus : p.noStatus.length, p.noStatus.length)
    : 0;
  const naPartial = naShown < naTotal;
  const fileBusy = imp.step === 'previewing' || imp.step === 'applying';

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-3" aria-label="Upload the bank result">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium text-gray-900 mr-auto">Upload the bank result</p>
        <label
          className="inline-flex rounded-lg focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-gray-500"
          data-testid="upload-label"
          aria-disabled={fileBusy || undefined}
        >
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx"
            aria-label="Upload bank result Excel"
            className="sr-only"
            onChange={(e) => void choose(e.target.files?.[0])}
            disabled={fileBusy}
          />
          <span
            className={`inline-flex items-center rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 ${
              fileBusy ? 'cursor-not-allowed bg-gray-100 opacity-60' : 'cursor-pointer hover:bg-gray-50'
            }`}
          >
            {imp.step === 'previewing' ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Upload className="w-4 h-4 mr-1" aria-hidden="true" />}
            {imp.step === 'previewing' ? 'Checking the file…' : 'Upload result Excel'}
          </span>
        </label>
      </div>
      <p className="text-xs text-gray-500">
        Use the payment file from this page with “Status” (PAID or FAILED), “UTR”, “Paid on” and “Failure reason” filled in, and keep the “Export code”
        (a card that was in more than one payment file is refused without it). Every UTR must be at least 6 letters / digits and different for every payment.
        A paid card that came back from the bank: write <strong>RETURNED</strong> with the reason (FAILED is refused for a paid card). A failed card the bank did
        pay after all: upload it as PAID with the UTR and the date (only while it is not in a newer payment file). Up to {n(PAYOUT_IMPORT_MAX_ROWS)} rows per
        file — split a bigger result into smaller files. Apply runs in the background (you can leave this page) and saves the file in parts — if a part can’t
        be saved, the result names the card that stopped it; fix it and upload the same file again to apply the rest. The full result report is on Downloads.
      </p>
      {error && <ErrorBox message={error} />}
      {applyIssue && run?.importId !== applyIssue.importId && (
        <p
          role="alert"
          data-testid="apply-issue"
          className={`rounded-lg border px-3 py-2 text-sm font-medium ${applyIssue.kind === 'DID_NOT_START' || !applyIssue.restartable ? 'border-red-300 bg-red-50 text-red-800' : 'border-amber-300 bg-amber-50 text-amber-900'}`}
        >
          {applyIssue.fileName ? `${applyIssue.fileName}: ` : ''}
          {applyIssue.text}
        </p>
      )}
      {run && (
        <ImportProgressPanel run={run} progress={progress && progress.importId === run.importId ? progress : null} pollFailed={pollFailed} onDone={dismissRun} />
      )}

      {p && (
        <div className="space-y-2" data-testid="payments-preview">
          {p.alreadyImported && (
            <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {p.alreadyImported.text}
            </p>
          )}
          {p.counts.twoExports > 0 && (
            <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
              {cardsWord(p.counts.twoExports)} may have been paid twice — see the rows marked “check the bank did not pay twice” below. They are not applied.
            </p>
          )}
          <p className="text-sm text-gray-800">
            <strong>{p.fileName}</strong>: {n(p.rowsInFile)} rows.
            {p.parts && p.parts > 1 ? ` Applying saves it in ${n(p.parts)} parts of up to ${n(p.partSize ?? 500)} cards.` : ''}
          </p>
          <ul className="text-sm text-gray-800 list-disc pl-5">
            <li>
              Paid: <strong>{n(p.counts.paid)}</strong> ({formatInrPaise(p.counts.paidPaise)})
              {p.counts.paidAfterCredited ? ` — ${n(p.counts.paidAfterCredited)} after the outlet’s “credited” message (no second message)` : ''}
            </li>
            {(p.counts.corrected ?? 0) > 0 && (
              <li className="font-medium text-amber-800">
                Of the paid, corrections (failed → paid): {n(p.counts.corrected ?? 0)} ({formatInrPaise(p.counts.correctedPaise ?? 0)})
              </li>
            )}
            <li>
              Failed: <strong>{n(p.counts.failed)}</strong> ({formatInrPaise(p.counts.failedPaise)})
            </li>
            {p.counts.returned > 0 && (
              <li className="font-medium text-amber-800">
                Bank returns (paid → failed): {n(p.counts.returned)} ({formatInrPaise(p.counts.returnedPaise)})
              </li>
            )}
            <li>Already done (no change): {n(p.counts.alreadyDone)}</li>
            <li className={p.counts.refused ? 'font-medium text-red-700' : ''}>Refused: {n(p.counts.refused)}</li>
            <li>No status entered (left as they are): {n(p.counts.noStatus)}</li>
          </ul>
          {p.tdsNotes.map((t) => (
            <p key={t} role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {t}
            </p>
          ))}
          <ReturnsList rows={p.returns ?? []} total={Math.max(p.counts.returned, (p.returns ?? []).length)} truncated={!!p.returnsTruncated} />
          <CorrectionsList rows={p.corrections ?? []} total={Math.max(p.counts.corrected ?? 0, (p.corrections ?? []).length)} truncated={!!p.correctionsTruncated} />
          <SkippedTable rows={p.skipped} />
          {p.skippedTruncated && (
            <p className="text-xs text-gray-600" data-testid="skipped-cap">
              Rows not applied: {previewCapNote(p.skipped.length, p.skippedTotal ?? p.skipped.length, toApply > 0)}
            </p>
          )}
          {p.noStatusTruncated && (
            <p className="text-xs text-gray-600" data-testid="no-status-cap">
              Rows with no status: {previewCapNote(p.noStatus.length, p.counts.noStatus, toApply > 0)}
            </p>
          )}
          <NotesList rows={p.toApply} />
          {p.dates && <PaidDates dates={p.dates} />}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void apply()} disabled={imp.step === 'applying' || toApply === 0 || running}>
              {imp.step === 'applying' ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
              {toApply === 0 ? 'Nothing to apply' : `Apply ${n(toApply)} result${toApply === 1 ? '' : 's'}`}
            </Button>
            {naShown > 0 && (
              <Button variant="outline" onClick={() => saveNotApplied(p.skipped, p.noStatus, naShown, naTotal, toApply > 0)}>
                {notAppliedDownloadLabel(naShown, naTotal)}
              </Button>
            )}
            <Button variant="outline" onClick={() => setImp({ step: 'idle' })} disabled={imp.step === 'applying'}>
              Cancel
            </Button>
          </div>
          {naShown > 0 && naPartial && (
            <p role="status" className="text-xs font-medium text-amber-800" data-testid="not-applied-partial">
              This download has only the {n(naShown)} rows listed here, not all {n(naTotal)} rows not applied.{' '}
              {toApply > 0 ? (
                <>
                  The full list — every row not applied, with the reason — is in the result report on{' '}
                  <Link href={DOWNLOADS_PAGE_HREF} className="underline">
                    Downloads
                  </Link>{' '}
                  after you apply.
                </>
              ) : (
                'Nothing in this file can be applied, so no result report will be made — fix these rows and upload the file again to see the rest.'
              )}
            </p>
          )}
          {running && imp.step !== 'applying' && (
            <p role="status" className="text-sm text-amber-800" data-testid="apply-blocked">
              A result file is already being applied for this campaign — wait for it to finish (its progress is shown above) before applying another.
            </p>
          )}
          {imp.step === 'applying' && (
            <p role="status" className="text-sm text-gray-700">
              Starting the apply…
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** A background apply: live progress while it runs, then its summary; the full result report is on Downloads. */
function ImportProgressPanel({ run, progress, pollFailed, onDone }: { run: Run; progress: PayoutImportProgress | null; pollFailed: boolean; onDone: () => void }) {
  const finished = !!progress?.finished;
  const res = finished ? progress?.result ?? null : null;
  const { heading, tone } = progressHeading(progress);
  // "k of N parts saved / X applied" whenever the run classified the file — also when it ended early (never hidden behind
  // an error); only an apply that never started and saved nothing shows the error alone.
  const showCounts = !!progress && (progress.partsTotal != null || !progress.error);
  const errorText = progress ? progressErrorText(progress) : null;
  const pct = progress?.partsTotal ? Math.min(100, Math.round(((progress.partsDone + progress.partsFailed) / progress.partsTotal) * 100)) : null;
  const box =
    tone === 'error' ? 'border-red-300 bg-red-50' : tone === 'warn' ? 'border-amber-300 bg-amber-50' : tone === 'ok' ? 'border-gray-200 bg-white' : 'border-sky-200 bg-sky-50';
  return (
    <div
      className={`rounded-lg border px-3 py-3 space-y-2 ${box}`}
      data-testid="payments-progress"
      aria-label="Bank result apply"
    >
      <p className="text-sm font-medium text-gray-900">
        {!finished && <Loader2 className="inline w-4 h-4 animate-spin mr-1 align-text-bottom" aria-hidden="true" />}
        {heading} — {run.fileName}
      </p>
      {run.message && <p className="text-sm text-gray-800">{run.message}</p>}
      {progress && showCounts && (
        <div className="space-y-1">
          <p role="status" className="text-sm text-gray-800" data-testid="progress-text">
            {progressText(progress)}
            {progress.partsTotal != null && progress.rowsInFile ? ` · ${n(progress.rowsInFile)} rows in the file` : ''}
          </p>
          {pct != null && (
            <div className="h-2 w-full overflow-hidden rounded bg-gray-200" role="progressbar" aria-label="Parts done" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <div className={`h-full ${progress.partsFailed ? 'bg-red-500' : 'bg-emerald-600'}`} style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}
      {!progress && !pollFailed && <p className="text-sm text-gray-700">Checking progress…</p>}
      {progress && progress.partsFailed > 0 && (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800" data-testid="parts-failed">
          {n(progress.partsFailed)} part{progress.partsFailed === 1 ? '' : 's'} could not be saved — {progress.partsFailed === 1 ? 'its' : 'their'} rows were NOT applied. The
          result report names the card that stopped each part; fix it and upload the same file again to apply the rest.
        </p>
      )}
      {errorText && (
        <p role="alert" className={`text-sm font-medium ${tone === 'warn' ? 'text-amber-900' : 'text-red-800'}`} data-testid="progress-error">
          {errorText}
        </p>
      )}
      {pollFailed && (
        <p role="status" className="text-xs text-gray-600">
          Couldn’t refresh the progress — trying again. The apply carries on either way.
        </p>
      )}
      {res && <ImportSummary result={res} />}
      <p className="text-xs text-gray-700">
        {finished ? 'The full result report' : 'You can leave this page — the apply keeps running. When it finishes, the full result report'} — every applied and
        not-applied row with the reason — {finished ? 'is' : 'will be'} on{' '}
        <Link href={DOWNLOADS_PAGE_HREF} className="font-medium underline">
          Downloads
        </Link>
        .
      </p>
      {finished && (
        <Button variant="outline" size="sm" onClick={onDone}>
          Done
        </Button>
      )}
    </div>
  );
}

/** The summary of a finished apply (no long row lists — those are in the result report on Downloads). */
function ImportSummary({ result }: { result: PayoutImportSummary }) {
  const c = (x: number | undefined) => n(x ?? 0);
  return (
    <div className="space-y-2" data-testid="payments-result">
      {result.partsNote && (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
          {result.partsNote}
        </p>
      )}
      {result.voidedOutsideError && (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
          {result.voidedOutsideError}
        </p>
      )}
      {result.message && (
        <p role="status" className="text-sm text-emerald-800">
          {result.message}
        </p>
      )}
      <ul className="text-sm text-gray-800 list-disc pl-5" aria-label="Apply totals">
        <li>
          Paid: <strong>{c(result.paid)}</strong> ({formatInrPaise(result.paidPaise ?? 0)})
        </li>
        {(result.corrected ?? 0) > 0 && (
          <li className="font-medium text-amber-800">
            Of the paid, corrections (failed → paid): {c(result.corrected)} ({formatInrPaise(result.correctedPaise ?? 0)})
          </li>
        )}
        <li>
          Failed: <strong>{c(result.failed)}</strong> ({formatInrPaise(result.failedPaise ?? 0)})
        </li>
        {(result.returned ?? 0) > 0 && (
          <li className="font-medium text-amber-800">
            Bank returns (paid → failed): {c(result.returned)} ({formatInrPaise(result.returnedPaise ?? 0)})
          </li>
        )}
        <li>Already done (no change): {c(result.alreadyDone)}</li>
        <li className={result.refused ? 'font-medium text-red-700' : ''}>Refused: {c(result.refused)}</li>
        {(result.notApplied ?? 0) > 0 && <li className="font-medium text-red-700">Not applied (part not saved): {c(result.notApplied)}</li>}
        <li>No status entered (left as they are): {c(result.noStatus)}</li>
      </ul>
      {(result.tdsNotes ?? []).map((t) => (
        <p key={t} role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {t}
        </p>
      ))}
      <PartsTable parts={result.parts ?? []} />
      {(result.refused ?? 0) > 0 && (
        <p role="alert" className="text-sm font-medium text-red-700">
          {n(result.refused ?? 0)} row{result.refused === 1 ? ' was' : 's were'} refused — the reasons are in the result report on Downloads.
        </p>
      )}
    </div>
  );
}

function CorrectionsList({ rows, total, truncated }: { rows: PayoutImportPreview['toApply']; total: number; truncated: boolean }) {
  if (!rows.length) return null;
  return (
    <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="payments-corrections">
      <p className="font-medium">
        {cardsWord(total)} marked failed earlier will be marked PAID — check each one before applying:
      </p>
      {truncated && <p className="text-xs">{previewCapNote(rows.length, total)}</p>}
      <ul className="mt-1 list-disc pl-5 text-xs">
        {rows.map((r) => (
          <li key={r.rowNumber}>
            Row {r.rowNumber} · {r.cardNumber} · {formatInrPaise(r.amountPaise)} · UTR {r.utr}: {r.notes.join(' ')}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Every bank return (RETURNED) in the file, listed whole (owner 2026-12-03, Q3). */
function ReturnsList({ rows, total, truncated }: { rows: PayoutImportPreview['toApply']; total: number; truncated: boolean }) {
  if (!rows.length) return null;
  return (
    <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="payments-returns">
      <p className="font-medium">
        {cardsWord(total)} paid earlier came back from the bank (RETURNED) — each becomes FAILED, its 194R row is voided and it can be paid again in a
        new file. Check each one before applying:
      </p>
      {truncated && <p className="text-xs">{previewCapNote(rows.length, total)}</p>}
      <ul className="mt-1 list-disc pl-5 text-xs">
        {rows.map((r) => (
          <li key={r.rowNumber}>
            Row {r.rowNumber} · {r.cardNumber} · {formatInrPaise(r.amountPaise)} · {r.exportCode}
            {r.utr ? ` · returned UTR ${r.utr}` : ''}: {r.reason ?? ''}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "Paid on" dates before Apply (owner 2026-12-03, Q5): per day / FY, and a loud warning list. Never blocks. */
function PaidDates({ dates }: { dates: PayoutDatesSummary }) {
  if (!dates.byDay.length && !dates.warnings.length) return null;
  const warn = dates.warnings.length > 0;
  return (
    <div
      role={warn ? 'alert' : 'status'}
      data-testid="payments-dates"
      className={`rounded-lg border px-3 py-2 text-sm ${warn ? 'border-red-300 bg-red-50 text-red-900' : 'border-gray-200 bg-gray-50 text-gray-800'}`}
    >
      <p className="font-medium">
        “Paid on” dates in this file — check before applying{warn ? `: ${cardsWord(dates.warnings.length)} with a date to check` : ''}
      </p>
      {warn && (
        <ul className="mt-1 list-disc pl-5 text-xs font-medium" aria-label="Paid-on date warnings">
          {dates.warnings.map((w) => (
            <li key={w.rowNumber}>{w.text}</li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-xs">
        By financial year: {dates.byFy.map((f) => `FY ${f.fy}: ${cardsWord(f.cards)} (${formatInrPaise(f.amountPaise)})`).join(' · ')}
      </p>
      <p className="text-xs">
        By day: {dates.byDay.map((d) => `${dayWords(d.day)}: ${cardsWord(d.cards)} (${formatInrPaise(d.amountPaise)})`).join(' · ')}
      </p>
    </div>
  );
}

function PartsTable({ parts }: { parts: PayoutImportPart[] }) {
  if (parts.length < 2 && parts.every((x) => x.ok)) return null;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm" aria-label="Parts of this file">
        <thead>
          <tr className="text-left text-xs text-gray-500">
            <th className="py-1 pr-3">Part</th>
            <th className="py-1 pr-3">Rows</th>
            <th className="py-1 pr-3">Applied</th>
            <th className="py-1">Result</th>
          </tr>
        </thead>
        <tbody>
          {parts.map((x) => (
            <tr key={x.part} className={`border-t border-gray-100 align-top ${x.ok ? '' : 'bg-red-50'}`}>
              <td className="py-1 pr-3">
                {x.part} of {parts.length}
              </td>
              <td className="py-1 pr-3">{n(x.rows)}</td>
              <td className="py-1 pr-3">{n(x.applied)}</td>
              <td className={`py-1 ${x.ok ? 'text-emerald-800' : 'font-medium text-red-700'}`}>
                {x.ok ? (
                  'Saved'
                ) : (
                  <>
                    {(x.problems ?? []).length > 0 ? (
                      <ul className="list-disc pl-5" aria-label={`Problem cards in part ${x.part}`}>
                        {(x.problems ?? []).map((pr) => (
                          <li key={pr.cardNumber}>
                            Fix {pr.rowNumber != null ? `row ${pr.rowNumber} · ` : ''}card {pr.cardNumber}: {pr.reason}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span>Not saved — {x.error ?? 'unknown error'}. </span>
                    )}
                    <span>
                      {(x.problems ?? []).length > 0 ? 'Not saved. ' : ''}Rows {x.rowNumbers.join(', ')}
                      {x.rowNumbersTotal && x.rowNumbersTotal > x.rowNumbers.length ? ` and ${n(x.rowNumbersTotal - x.rowNumbers.length)} more (all in the result report)` : ''} were not applied.
                    </span>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SkippedTable({ rows }: { rows: PayoutSkippedRow[] }) {
  if (!rows.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm" aria-label="Rows not applied">
        <thead>
          <tr className="text-left text-xs text-gray-500">
            <th className="py-1 pr-3">Row</th>
            <th className="py-1 pr-3">Card</th>
            <th className="py-1 pr-3">Status</th>
            <th className="py-1 pr-3">Result</th>
            <th className="py-1">Reason</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.rowNumber}-${r.cardNumber}`} className={`border-t border-gray-100 align-top ${r.code === 'TWO_EXPORTS' || r.code === 'PART_FAILED' ? 'bg-red-50' : ''}`}>
              <td className="py-1 pr-3">{r.rowNumber}</td>
              <td className="py-1 pr-3">{r.cardNumber || '—'}</td>
              <td className="py-1 pr-3">{r.status ?? ''}</td>
              <td className={`py-1 pr-3 ${r.kind === 'REFUSED' ? 'font-medium text-red-700' : 'text-gray-600'}`}>
                {r.code === 'PART_FAILED' ? 'Not applied' : r.kind === 'REFUSED' ? 'Refused' : r.kind === 'ALREADY_DONE' ? 'Already done' : 'No status'}
              </td>
              <td className={`py-1 ${r.code === 'TWO_EXPORTS' ? 'font-medium text-red-800' : ''}`}>{r.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NotesList({ rows }: { rows: PayoutImportPreview['toApply'] }) {
  const noted = rows.filter((r) => r.notes.length > 0 || r.action === 'RETURN');
  if (!noted.length) return null;
  return (
    <details className="text-sm text-gray-700" open>
      <summary>
        {noted.length} row{noted.length === 1 ? '' : 's'} with a note
      </summary>
      <ul className="mt-1 list-disc pl-5 text-xs">
        {noted.map((r) => (
          <li key={r.rowNumber}>
            Row {r.rowNumber} · {r.cardNumber} · {ACTION_TEXT[r.action]}: {r.notes.join(' ')}
          </li>
        ))}
      </ul>
    </details>
  );
}

// ── failures + late payments ──────────────────────────────────────────────────────────────────────────────────────

function FailedList({ data }: { data: PaymentsOverview }) {
  if (!data.failed.length) return null;
  return (
    <section className="rounded-xl border border-amber-200 bg-white p-3 space-y-2" aria-label="Failed payments">
      <p className="text-sm font-medium text-gray-900">Failed payments ({cardsWord(data.totals.failed.cards)})</p>
      <p className="text-xs text-gray-500">These go into the next payment file automatically. Correct the UPI ID first if it was wrong.</p>
      <ul className="text-sm list-disc pl-5">
        {data.failed.map((f) => (
          <li key={f.cardId}>
            {outletIdLabel(f.outletCode)}
            {f.outletName ? ` · ${f.outletName}` : ''} — {f.ref} · {f.cardNumber} · {formatInrPaise(f.amountPaise)} · {f.lastExportCode ?? ''}: {f.reason ?? 'no reason'}
            {!f.hasUpi && <span className="ml-1 font-medium text-red-700">(no UPI — unpayable)</span>}
          </li>
        ))}
      </ul>
      {data.failedTruncated && <p className="text-xs text-gray-600">Only the latest {n(data.failed.length)} are listed.</p>}
    </section>
  );
}

function PaidAfterCredited({ data }: { data: PaymentsOverview }) {
  if (!data.paidAfterCredited.length) return null;
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-2" aria-label="Paid after the credited message">
      <p className="text-sm font-medium text-gray-900">Paid after the outlet’s “credited” message ({cardsWord(data.paidAfterCredited.length)})</p>
      <p className="text-xs text-gray-500">Each outlet gets one “credited” message per redemption, so these later payments were not messaged.</p>
      <ul className="text-sm list-disc pl-5">
        {data.paidAfterCredited.map((p) => (
          <li key={p.cardId}>
            {outletIdLabel(p.outletCode)} — {p.ref} · {p.cardNumber} · {formatInrPaise(p.amountPaise)}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── 194R in Off-portal payments (B5b, §6A.6 Loudness, OQ-18 A) ─────────────────────────────────────────────────

const TDS_ORDER: ScratchTdsStatus[] = ['VOIDED_OUTSIDE', 'PAID_NOT_RECORDED', 'LIVE_NOT_PAID', 'RECORDED', 'VOIDED', 'ALREADY_VOIDED', 'NOT_PAID'];
const TDS_ATTENTION = new Set<ScratchTdsStatus>(['VOIDED_OUTSIDE', 'PAID_NOT_RECORDED', 'LIVE_NOT_PAID']);

function Tds194R({ data }: { data: PaymentsOverview }) {
  const t = data.tds194R;
  if (!t) return null;
  const shown = TDS_ORDER.filter((s) => t.counts[s]?.cards > 0 || s === 'RECORDED' || s === 'NOT_PAID');
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-2" aria-label="194R in Off-portal payments">
      <p className="text-sm font-medium text-gray-900">194R in Off-portal payments</p>
      <p className="text-xs text-gray-500">
        Every paid prize is recorded in Off-portal payments (TDS method not yet recorded); a bank return voids its row.
      </p>
      {t.voidedOutsideNote && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
          {t.voidedOutsideNote} — these cards are still paid but their row was voided in Off-portal payments. Fix them by hand there.
        </p>
      )}
      <ul className="flex flex-wrap gap-2 text-xs" aria-label="194R status totals">
        {shown.map((s) => (
          <li key={s} className={`rounded border px-2 py-1 ${TDS_ATTENTION.has(s) && t.counts[s].cards ? 'border-red-200 bg-red-50 text-red-800' : 'border-gray-200 text-gray-700'}`}>
            {TDS_STATUS_SHORT[s]}: {cardsWord(t.counts[s].cards)} ({formatInrPaise(t.counts[s].amountPaise)})
          </li>
        ))}
      </ul>
      {t.cards.length > 0 && (
        <details className="text-sm" open={t.cards.some((c) => TDS_ATTENTION.has(c.status))}>
          <summary>Per card ({cardsWord(t.cards.length)}{t.cardsTruncated ? ', first ones only' : ''})</summary>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm" aria-label="194R per card">
              <thead>
                <tr className="text-left text-xs text-gray-500">
                  <th className="py-1 pr-3">Card</th>
                  <th className="py-1 pr-3">Outlet</th>
                  <th className="py-1 pr-3">Amount</th>
                  <th className="py-1">194R</th>
                </tr>
              </thead>
              <tbody>
                {t.cards.map((c) => (
                  <tr key={c.cardId} className={`border-t border-gray-100 align-top ${TDS_ATTENTION.has(c.status) ? 'bg-red-50' : ''}`}>
                    <td className="py-1 pr-3">
                      {c.cardNumber}
                      {c.ref ? ` · ${c.ref}` : ''}
                    </td>
                    <td className="py-1 pr-3">{c.outletCode == null ? '' : outletIdLabel(c.outletCode)}</td>
                    <td className="py-1 pr-3">{formatInrPaise(c.amountPaise)}</td>
                    <td className={`py-1 ${TDS_ATTENTION.has(c.status) ? 'font-medium text-red-800' : ''}`}>
                      {c.text}
                      {c.registerVoidReason ? ` (${c.registerVoidReason})` : ''}
                      {c.status === 'VOIDED_OUTSIDE' && <span className="block text-xs font-normal text-red-900">{voidedOutsideHint(c.cardNumber)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

// ── outlet messages not sent (§6 rule 4) ──────────────────────────────────────────────────────────────────────────

function UnsentMessages({ campaignId }: { campaignId: string }) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; items: UnsentMessage[]; truncated: boolean }>({ status: 'loading' });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Flash>(null);

  const load = useCallback(async () => {
    const r = await scratchPaymentsApi.unsent(campaignId);
    setState(r.ok ? { status: 'ready', items: r.data.items, truncated: r.data.truncated } : { status: 'error', message: r.message });
  }, [campaignId]);
  useEffect(() => {
    void load();
  }, [load]);

  /** A message the page itself says may already have reached the outlet waits for an explicit "send again". */
  const [confirmResend, setConfirmResend] = useState<UnsentMessage | null>(null);

  const send = async (m: UnsentMessage) => {
    setConfirmResend(null);
    setBusy(m.messageId);
    setNote(null);
    const r = await scratchPaymentsApi.sendNow(campaignId, m.messageId);
    setBusy(null);
    if (!r.ok)
      setNote({
        tone: 'bad',
        text: outcomeUnknown(r)
          ? `${m.ref}: we could not confirm whether the message was sent (${unknownOutcomeWhy(r)}). It MAY have gone out — the list is being reloaded; check it before sending again.`
          : `${m.ref}: not sent — ${r.message}`,
      });
    else setNote({ tone: r.data.outcome.status === 'SENT' || r.data.outcome.status === 'QUEUED' ? 'ok' : 'bad', text: `${m.ref}: ${r.data.message}` });
    void load();
  };
  const askSend = (m: UnsentMessage) => (m.mayHaveGoneOut ? setConfirmResend(m) : void send(m));

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-2" aria-label="Outlet messages not sent">
      <div className="flex items-center gap-2">
        <p className="text-sm font-medium text-gray-900 mr-auto">Outlet messages not sent</p>
        <Button size="sm" variant="outline" onClick={() => void load()} aria-label="Reload messages">
          <RefreshCw className="w-4 h-4" aria-hidden="true" />
        </Button>
      </div>
      {note && (
        <p role={note.tone === 'bad' ? 'alert' : 'status'} className={`text-sm ${note.tone === 'bad' ? 'text-red-700' : 'text-emerald-700'}`}>
          {note.text}
        </p>
      )}
      {state.status === 'loading' && <Loading label="Loading messages…" />}
      {state.status === 'error' && <ErrorBox message={`Couldn't load the messages: ${state.message}`} onRetry={() => void load()} />}
      {state.status === 'ready' &&
        (state.items.length === 0 ? (
          <p className="text-sm text-gray-600">Every “approved” and “credited” message went out.</p>
        ) : (
          <ul className="space-y-2">
            {state.items.map((m) => (
              <li key={m.messageId} className="flex flex-wrap items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-2 text-sm" data-testid={`unsent-${m.messageId}`}>
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-red-800">
                    {MESSAGE_KIND_TEXT[m.kind]} — {m.ref} · {outletIdLabel(m.outletCode)}
                    {m.outletName ? ` · ${m.outletName}` : ''} · {m.phoneMasked}
                  </p>
                  <p className="text-xs text-red-800" data-testid={`unsent-status-${m.messageId}`}>
                    {statusLabel(m.status)}
                    {m.error && m.error !== m.status ? ` — ${/^[A-Z0-9_]+$/.test(m.error) ? statusLabel(m.error) : m.error}` : ''}
                  </p>
                  {m.mayHaveGoneOut && <p className="text-xs text-amber-800">The first try was interrupted — the outlet may already have it.</p>}
                </div>
                <Button size="sm" onClick={() => askSend(m)} disabled={busy !== null || confirmResend !== null} aria-label={`Send now ${m.ref} ${m.kind}`}>
                  {busy === m.messageId ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Send className="w-4 h-4 mr-1" aria-hidden="true" />}
                  Send now
                </Button>
              </li>
            ))}
          </ul>
        ))}
      <Modal
        open={!!confirmResend}
        onOpenChange={(o) => {
          if (!o) setConfirmResend(null);
        }}
        title="Send this message again?"
        description="Its first try was interrupted, so the outlet may already have it."
      >
        {confirmResend && (
          <div className="space-y-4" data-testid="resend-confirm">
            <p className="text-sm text-gray-800">
              This message may already have reached the outlet ({MESSAGE_KIND_TEXT[confirmResend.kind]} — {confirmResend.ref} · {outletIdLabel(confirmResend.outletCode)} ·{' '}
              {confirmResend.phoneMasked}): the first try was interrupted. Sending now may give the outlet the same message twice. Send again anyway?
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmResend(null)}>
                Don’t send
              </Button>
              <Button onClick={() => void send(confirmResend)}>Send again anyway</Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}

// ── UPI correction (M5, §5.2b) ────────────────────────────────────────────────────────────────────────────────────

function UpiCorrection({ campaignId, onDone }: { campaignId: string; onDone: () => void }) {
  const [code, setCode] = useState('');
  const [found, setFound] = useState<OutletUpiLookup | null>(null);
  const [lookErr, setLookErr] = useState<string | null>(null);
  const [upi, setUpi] = useState('');
  const [upi2, setUpi2] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const look = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setLookErr(null);
    setFound(null);
    setDone(null);
    setError(null);
    if (!code.trim()) return setLookErr('Enter the outlet ID.');
    const r = await scratchPaymentsApi.lookupOutlet(campaignId, code);
    if (!r.ok) return setLookErr(r.message);
    setFound(r.data);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!found) return;
    setError(null);
    if (!UPI_PATTERN.test(upi.trim())) return setError('Enter a valid UPI ID (for example name@bank).');
    if (upi.trim().toLowerCase() !== upi2.trim().toLowerCase()) return setError('The two UPI IDs do not match.');
    if (reason.trim().length < UPI_REASON_MIN) return setError(`Write the reason (at least ${UPI_REASON_MIN} characters).`);
    setBusy(true);
    const r = await scratchPaymentsApi.correctUpi(campaignId, found.outlet.id, upi, reason);
    setBusy(false);
    if (!r.ok) {
      if (!outcomeUnknown(r)) return setError(r.message);
      // No answer / a server error: the change MAY have been saved — never imply it wasn't.
      onDone();
      return setError(
        `We could not confirm whether the new UPI ID was saved (${unknownOutcomeWhy(r)}). It MAY have been saved — press “Find outlet” again to see the current UPI ID before trying again.`,
      );
    }
    setDone(r.data.message);
    setUpi('');
    setUpi2('');
    setReason('');
    setFound(null);
    onDone();
  };

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-3" aria-label="Correct an outlet's UPI ID">
      <p className="text-sm font-medium text-gray-900">Correct an outlet’s UPI ID</p>
      <p className="text-xs text-gray-500">
        Only for an outlet that already gave a UPI ID. Not possible while its cards are in a payment file waiting for the bank result. Paid cards keep the UPI
        ID they were paid to. Every change is recorded with your reason.
      </p>
      <form onSubmit={(e) => void look(e)} className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col text-xs text-gray-600">
          Outlet ID
          <input aria-label="Outlet ID" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={code} onChange={(e) => setCode(e.target.value)} />
        </label>
        <Button type="submit" variant="outline">
          Find outlet
        </Button>
      </form>
      {lookErr && <ErrorBox message={lookErr} />}
      {done && (
        <p role="status" className="text-sm text-emerald-700">
          {done}
        </p>
      )}
      {found && (
        <div className="space-y-2" data-testid="upi-outlet">
          <p className="text-sm text-gray-800">
            <strong>{outletIdLabel(found.outlet.outletCode)}</strong>
            {found.outlet.name ? ` · ${found.outlet.name}` : ''} — current UPI ID: <strong>{found.outlet.upiId ?? 'none'}</strong>
          </p>
          {found.outlet.lastCorrection && (
            <p className="text-xs text-gray-600">
              Last corrected {istDateTime(found.outlet.lastCorrection.at)} by {found.outlet.lastCorrection.by ?? 'unknown'} (was {found.outlet.lastCorrection.previous ?? '—'}):{' '}
              {found.outlet.lastCorrection.reason}
            </p>
          )}
          {!found.canCorrect ? (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              {found.blockedReason}
            </p>
          ) : (
            <form onSubmit={(e) => void submit(e)} className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col text-xs text-gray-600">
                New UPI ID
                <input aria-label="New UPI ID" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={upi} onChange={(e) => setUpi(e.target.value)} autoComplete="off" />
              </label>
              <label className="flex flex-col text-xs text-gray-600">
                New UPI ID again
                <input aria-label="New UPI ID again" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={upi2} onChange={(e) => setUpi2(e.target.value)} autoComplete="off" />
              </label>
              <label className="flex flex-col text-xs text-gray-600 sm:col-span-2">
                Reason (required)
                <textarea aria-label="Reason" rows={2} className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              {error && (
                <div className="sm:col-span-2">
                  <ErrorBox message={error} />
                </div>
              )}
              <div className="sm:col-span-2">
                <Button type="submit" disabled={busy}>
                  {busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
                  Save new UPI ID
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
