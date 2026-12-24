'use client';

/**
 * "Bulk allocate with Excel" — pool operators (CLIENT_ADMIN / assumed GIFSY_ADMIN) only; also before the campaign is live, never after it ended.
 * Download template → choose file → Preview (counts, reasons it can't be confirmed, per-club totals vs the pool, rejected
 * rows, name warnings, the rows that will be allocated) → Confirm (dialog with totals) → the run goes to the BACKGROUND
 * (owner 2026-12-08): this card polls its progress every ~3 s and shows the summary; the full result (every row with
 * the reason) is on Downloads. A reload picks the campaign's latest run back up. Nothing moves before Confirm; the same
 * file is never allocated twice unless "Allocate this file again" is ticked on purpose. After a run ends: balances +
 * /scratch/me refresh (onMoved).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Loader2, Upload } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { downloadBlob } from '@/lib/download';
import { ADMIN_DOWNLOADS_FROM_SCRATCH } from '../../scratch-paths';
import {
  bulkFileProblem,
  confirmFailure,
  scratchBulkAllocationApi,
  type BlobResult,
  type BulkAllocationPreview,
  type BulkAllocationRun,
  type BulkClubTotal,
  type ScratchTeamView,
} from '@/lib/scratch/allocation';

const inr = (v: unknown) => Number(v ?? 0).toLocaleString('en-IN');
const plural = (n: number, w: string) => `${inr(n)} ${w}${n === 1 ? '' : 's'}`;
const POLL_MS = 3_000;
const ACTIVE = (s: BulkAllocationRun['state']) => s === 'QUEUED' || s === 'RUNNING';
/** A finished run confirmed this recently, found on page load, refreshes the balances once (load race). */
const RECENT_RUN_MS = 60 * 60_000;
const RUN_LABEL: Record<BulkAllocationRun['state'], string> = { QUEUED: 'waiting', RUNNING: 'running', DONE: 'done', STOPPED: 'stopped part-way', NOT_STARTED: 'nothing allocated' };

function Alert({ tone, children, testId }: { tone: 'error' | 'warn'; children: React.ReactNode; testId?: string }) {
  const cls = tone === 'error' ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-300 bg-amber-50 text-amber-900';
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} data-testid={testId} className={`rounded-lg border px-4 py-3 text-sm flex items-start gap-2 ${cls}`}>
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

function ClubTotalsTable({ totals }: { totals: BulkClubTotal[] }) {
  const th = 'px-3 py-2 font-medium text-gray-600 whitespace-nowrap';
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full text-sm" aria-label="Cards to allocate per club versus the pool" data-testid="bulk-club-totals">
        <thead>
          <tr className="border-b border-gray-200">
            <th scope="col" className={`${th} text-left`}>Club</th>
            <th scope="col" className={`${th} text-right`}>To allocate</th>
            <th scope="col" className={`${th} text-right`}>In the pool</th>
            <th scope="col" className={`${th} text-right`}>Short by</th>
          </tr>
        </thead>
        <tbody>
          {totals.map((t) => (
            <tr key={t.clubId} className="border-b border-gray-100">
              <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900 whitespace-nowrap">{t.clubName}</th>
              <td className="px-3 py-2 text-right tabular-nums">{inr(t.requested)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{inr(t.inPool)}</td>
              <td className={`px-3 py-2 text-right tabular-nums ${t.short > 0 ? 'font-semibold text-red-700' : 'text-gray-500'}`}>{t.short > 0 ? inr(t.short) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RunPanel({ run }: { run: BulkAllocationRun }) {
  const ref = useRef<HTMLDivElement>(null);
  const ended = !ACTIVE(run.state);
  useEffect(() => {
    if (ended) ref.current?.focus();
  }, [ended]);
  const bad = run.state === 'NOT_STARTED' || run.state === 'STOPPED' || (ended && run.allocatedNow === 0 && run.alreadyDone === 0);
  const tone = !ended ? 'border-blue-200 bg-blue-50 text-blue-900' : run.state === 'NOT_STARTED' ? 'border-red-200 bg-red-50 text-red-800' : bad || run.notAppliedTotal > 0 ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-green-200 bg-green-50 text-green-800';
  const pct = run.rowsToAllocate > 0 ? Math.min(100, Math.round((run.rowsDone / run.rowsToAllocate) * 100)) : 0;
  return (
    <div ref={ref} tabIndex={-1} data-testid="bulk-run" data-state={run.state} className={`rounded-lg border px-4 py-3 text-sm space-y-2 focus:outline-none ${tone}`}>
      <div role="status" aria-live="polite" className="flex items-start gap-2">
        {!ended ? <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin" aria-hidden="true" /> : bad ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> : <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />}
        <div className="min-w-0 break-words">
          {run.state === 'QUEUED' && <p>Waiting to start ({run.fileName}) — {plural(run.rowsToAllocate, 'row')} to allocate.</p>}
          {run.state === 'RUNNING' && (
            <p>
              {run.interrupted ? 'Interrupted — it restarts automatically and carries on. ' : 'Allocating in the background… '}
              {inr(run.rowsDone)} of {plural(run.rowsToAllocate, 'row')} done ({pct}%), {plural(run.cardsAllocatedNow, 'card')} allocated so far.
            </p>
          )}
          {run.state === 'DONE' && (
            <p>
              Done: {plural(run.cardsAllocatedNow, 'card')} allocated on {plural(run.allocatedNow, 'row')}
              {run.alreadyDone ? ` (${plural(run.alreadyDone, 'row')} had already been allocated by an earlier run of this file — not again)` : ''}
              {run.notAppliedTotal ? `; ${plural(run.notAppliedTotal, 'row')} not allocated.` : '.'}
            </p>
          )}
          {run.state === 'STOPPED' && (
            <p>
              Stopped part-way: {plural(run.cardsAllocatedNow, 'card')} allocated on {plural(run.allocatedNow, 'row')} (they stay allocated);{' '}
              {plural(run.notAppliedTotal, 'row')} not allocated. Preview the same file again to continue — rows already allocated are skipped.
            </p>
          )}
          {run.state === 'NOT_STARTED' && <p>Nothing was allocated.</p>}
          {run.byClub.length > 0 && <p className="mt-1">{run.byClub.map((c) => `${c.clubName}: ${inr(c.cards)}`).join(' · ')}</p>}
        </div>
      </div>
      {!ended && run.rowsToAllocate > 0 && (
        <div className="h-2 w-full rounded bg-white/70" role="progressbar" aria-label="Rows done" aria-valuemin={0} aria-valuemax={run.rowsToAllocate} aria-valuenow={run.rowsDone}>
          <div className="h-2 rounded bg-blue-500" style={{ width: `${pct}%` }} />
        </div>
      )}
      {(run.stoppedReason || run.error) && <p className="break-words font-medium">{run.stoppedReason ?? run.error}</p>}
      {ended && run.notApplied.length > 0 && (
        <ul className="list-disc pl-5" data-testid="bulk-not-applied">
          {run.notApplied.slice(0, 10).map((r) => (
            <li key={r.rowNumber} className="break-words">
              Row {r.rowNumber} ({r.employeeCode || 'no ID'}): {r.reason}
            </li>
          ))}
          {run.notAppliedTotal > 10 && <li>…and {inr(run.notAppliedTotal - 10)} more.</li>}
        </ul>
      )}
      {run.mine ? (
        <p>
          {ended ? 'The full result (every row allocated / not allocated, with the reason) is on ' : 'When it finishes, the full result will be on '}
          <Link href={ADMIN_DOWNLOADS_FROM_SCRATCH} className="font-medium underline">
            Downloads
          </Link>
          .
        </p>
      ) : (
        <p data-testid="bulk-run-other">
          Confirmed by {run.confirmedBy ?? 'another user'} — the full result {ended ? 'is' : 'will be'} on {run.confirmedBy ? `${run.confirmedBy}’s` : 'their'} Downloads.
        </p>
      )}
    </div>
  );
}

export function BulkAllocateCard({ view, onMoved }: { view: ScratchTeamView; onMoved: () => void }) {
  const campaignId = view.campaign.id;
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<'template' | 'preview' | 'confirm' | 'download' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<BulkAllocationPreview | null>(null);
  const [again, setAgain] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [run, setRun] = useState<BulkAllocationRun | null>(null);
  /** A new file was chosen after a run ENDED: its full result box collapses to one "last run" line (UAT 2026-12-10). */
  const [runCollapsed, setRunCollapsed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Campaign-switch guard: an answer for another campaign is dropped. */
  const current = useRef(campaignId);
  const notified = useRef<string | null>(null);
  /** The page passes a new onMoved each render — read it through a ref so polling is not restarted by it. */
  const onMovedRef = useRef(onMoved);
  useEffect(() => {
    onMovedRef.current = onMoved;
  }, [onMoved]);

  const reset = useCallback(() => {
    setFile(null);
    setPreview(null);
    setAgain(false);
    setRun(null);
    setRunCollapsed(false);
    setError(null);
    if (inputRef.current) inputRef.current.value = '';
  }, []);

  // A campaign switch drops everything of the other campaign, then picks up this campaign's latest run.
  useEffect(() => {
    current.current = campaignId;
    reset();
    let live = true;
    void scratchBulkAllocationApi.latest(campaignId).then((r) => {
      if (!live || current.current !== campaignId || !r.ok || !r.data.run) return;
      const lr = r.data.run;
      // An old finished run is not "new" (the page's balances were loaded after it). A run confirmed within the last
      // hour may have finished WHILE the page's balances were loading (the two requests race) — refresh once so the
      // "Done" box never sits above pre-run figures (training-video UAT 2026-12-10).
      const recent = Date.now() - Date.parse(lr.confirmedAt) < RECENT_RUN_MS;
      notified.current = ACTIVE(lr.state) || recent ? null : lr.runId;
      setRun(lr);
    });
    return () => {
      live = false;
    };
  }, [campaignId, reset]);

  // Poll while a run is queued / running; when it ends, refresh balances once.
  useEffect(() => {
    if (!run) return;
    if (!ACTIVE(run.state)) {
      if (notified.current !== run.runId) {
        notified.current = run.runId;
        onMovedRef.current();
      }
      return;
    }
    const forCampaign = campaignId;
    const t = setTimeout(async () => {
      const r = await scratchBulkAllocationApi.run(forCampaign, run.runId);
      if (current.current !== forCampaign) return;
      if (r.ok) setRun(r.data);
      else if (r.status === 404 || r.status === 403) {
        // N5: the run is gone / not ours to see — stop polling and say so (never spin forever).
        setRun(null);
        setError(r.message);
      } else setRun((cur) => (cur ? { ...cur } : cur)); // keep polling on a blip (same state, new object)
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [run, campaignId]);

  async function save(kind: 'template' | 'download', p: () => Promise<BlobResult>) {
    setBusy(kind);
    setError(null);
    try {
      const r = await p();
      if (!r.ok) setError(r.message);
      else downloadBlob(r.data.blob, r.data.fileName);
    } finally {
      setBusy(null);
    }
  }

  async function runPreview() {
    const problem = bulkFileProblem(file);
    if (problem || !file) return setError(problem);
    const forCampaign = campaignId;
    setBusy('preview');
    setError(null);
    setPreview(null);
    setAgain(false);
    try {
      const r = await scratchBulkAllocationApi.preview(forCampaign, file);
      if (current.current !== forCampaign) return;
      if (!r.ok) setError(r.message);
      else setPreview(r.data);
    } finally {
      setBusy(null);
    }
  }

  async function runConfirm() {
    if (!preview) return;
    const forCampaign = campaignId;
    const clickedAt = Date.now();
    setBusy('confirm');
    setError(null);
    try {
      const r = await scratchBulkAllocationApi.confirm(forCampaign, {
        previewId: preview.previewId,
        fileSha256: preview.fileSha256,
        ...(again && preview.repeat ? { acceptRepeatToken: preview.repeat.token } : {}),
      });
      if (current.current !== forCampaign) return;
      setConfirming(false);
      if (!r.ok) {
        const f = confirmFailure(r);
        setError(f.clearPreview ? `${f.message} Choose the file and preview it again.` : f.message);
        if (f.clearPreview) setPreview(null);
        if (f.kind === 'RUNNING' || f.kind === 'NETWORK') {
          // S4: a network / 5xx error may hide a run that DID start — show it if so.
          const l = await scratchBulkAllocationApi.latest(forCampaign);
          const lr = l.ok ? l.data.run : null;
          // A running run, or one confirmed by this very click — never an older finished run.
          if (lr && current.current === forCampaign && (f.kind === 'RUNNING' || ACTIVE(lr.state) || Date.parse(lr.confirmedAt) >= clickedAt - 5_000)) {
            setRunCollapsed(false);
            setRun(lr);
          }
        }
        return;
      }
      setPreview(null);
      setFile(null);
      setAgain(false);
      if (inputRef.current) inputRef.current.value = '';
      notified.current = null;
      setRunCollapsed(false);
      setRun({
        runId: r.data.runId,
        fileName: preview.fileName,
        confirmedAt: new Date().toISOString(),
        confirmedBy: null,
        mine: true,
        state: 'QUEUED',
        interrupted: false,
        repeat: !!(again && preview.repeat),
        rowsToAllocate: r.data.rowsToAllocate,
        rowsDone: 0,
        allocatedNow: 0,
        cardsAllocatedNow: 0,
        alreadyDone: 0,
        notAppliedTotal: 0,
        notApplied: [],
        byClub: [],
        stoppedReason: null,
        error: null,
        exportRequestId: r.data.exportRequestId,
        downloadReady: false,
      });
    } finally {
      setBusy(null);
    }
  }

  const running = !!run && ACTIVE(run.state);
  const useRepeat = again && !!preview?.repeat;
  const totals = useRepeat ? preview!.repeat!.clubTotals : preview?.clubTotals ?? [];
  const blockers = useRepeat ? preview!.repeat!.blockers : preview?.blockers ?? [];
  const canConfirm = useRepeat ? preview!.repeat!.canConfirm : !!preview?.canConfirm;
  const cards = useRepeat ? preview!.repeat!.cards : preview?.counts.cards ?? 0;
  const rowsToGo = useRepeat ? preview!.counts.ok : preview?.counts.toAllocate ?? 0;
  const th = 'px-3 py-2 text-left font-medium text-gray-600 whitespace-nowrap';
  const td = 'px-3 py-2 align-top';

  return (
    <Card data-testid="bulk-allocate">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />
          Bulk allocate with Excel
        </CardTitle>
        <CardDescription>
          Allocate from the campaign pool to many people at once. Each row: Employee ID, Club, Number of cards. The cards pass down through every level
          above each person — exactly like allocating one by one. Nothing moves until you confirm; the allocation then runs in the background and the
          full result appears on Downloads.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 min-w-0">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <Button variant="outline" className="min-h-11 justify-center" onClick={() => save('template', () => scratchBulkAllocationApi.template(campaignId))} loading={busy === 'template'} disabled={!!busy}>
            <Download className="w-4 h-4 mr-2" aria-hidden="true" />
            Download template
          </Button>
          <label className="flex min-w-0 flex-col text-sm text-gray-700">
            Filled-in file (.xlsx)
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              data-testid="bulk-file"
              className="mt-1 min-h-11 w-full max-w-full text-sm file:mr-3 file:min-h-11 file:rounded-lg file:border file:border-gray-300 file:bg-white file:px-3"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                // A finished run's result gives way to the new file (a running run always stays in full view).
                setRunCollapsed(true);
                setPreview(null);
                setAgain(false);
                setError(null);
              }}
            />
          </label>
          <Button variant="primary" className="min-h-11 justify-center" onClick={runPreview} loading={busy === 'preview'} disabled={!file || !!busy}>
            <Upload className="w-4 h-4 mr-2" aria-hidden="true" />
            Preview
          </Button>
        </div>

        {error && <Alert tone="error" testId="bulk-error">{error}</Alert>}
        {run && (runCollapsed && !ACTIVE(run.state) ? (
          <p className="text-xs text-gray-600 break-words" data-testid="bulk-last-run">
            Last bulk run ({run.fileName}): {RUN_LABEL[run.state]}
            {run.state === 'DONE' || run.state === 'STOPPED' ? ` — ${plural(run.cardsAllocatedNow, 'card')} allocated` : ''}. Full result on{' '}
            <Link href={ADMIN_DOWNLOADS_FROM_SCRATCH} className="underline">
              Downloads
            </Link>
            .
          </p>
        ) : (
          <RunPanel run={run} />
        ))}

        {preview && (
          <section aria-label="Preview of the file" data-testid="bulk-preview" className="space-y-3">
            <p className="text-sm text-gray-800" role="status">
              <span className="font-medium">{preview.fileName}</span>: {plural(preview.rowsInFile, 'row')} read —{' '}
              <span className="font-semibold text-green-800">
                {plural(rowsToGo, 'row')} to allocate ({plural(cards, 'card')})
              </span>
              , <span className={preview.counts.rejected ? 'font-semibold text-red-800' : ''}>{plural(preview.counts.rejected, 'row')} rejected</span>
              {preview.counts.warnings ? `, ${plural(preview.counts.warnings, 'name warning')}` : ''}
              {preview.blankRows ? ` (${plural(preview.blankRows, 'blank row')} skipped)` : ''}. Nothing has moved yet. This preview can be confirmed for{' '}
              {preview.previewValidMinutes} minutes.
            </p>

            {preview.earlierRunsWarning && (
              <Alert tone="warn" testId="bulk-earlier-runs">
                <p>{preview.earlierRunsWarning}</p>
                {preview.repeat && (
                  <label className="mt-2 flex min-h-11 items-center gap-2 font-medium">
                    <input type="checkbox" className="h-5 w-5" checked={again} onChange={(e) => setAgain(e.target.checked)} data-testid="bulk-again" />
                    Allocate this file again ({plural(preview.repeat.cards, 'card')} more)
                  </label>
                )}
              </Alert>
            )}

            {preview.priorBulkWarning && (
              <Alert tone="warn" testId="bulk-prior">
                <p className="font-semibold">{preview.priorBulkWarning}</p>
                <div className="mt-2 max-w-full overflow-x-auto max-h-64 overflow-y-auto">
                  <table className="w-full text-sm" aria-label="Rows whose person and club already received cards from a bulk file">
                    <thead>
                      <tr className="border-b border-amber-300">
                        <th scope="col" className="px-2 py-1 text-left font-medium">Row</th>
                        <th scope="col" className="px-2 py-1 text-left font-medium">Person</th>
                        <th scope="col" className="px-2 py-1 text-left font-medium">Club</th>
                        <th scope="col" className="px-2 py-1 text-right font-medium">Now</th>
                        <th scope="col" className="px-2 py-1 text-right font-medium">Given before</th>
                        <th scope="col" className="px-2 py-1 text-left font-medium">Last given</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.priorBulk.rows.map((r) => (
                        <tr key={r.rowNumber} className="border-b border-amber-200 align-top">
                          <td className="px-2 py-1 tabular-nums">{r.rowNumber}</td>
                          <td className="px-2 py-1 break-words">
                            {r.employeeCode} – {r.employeeName}
                          </td>
                          <td className="px-2 py-1">{r.clubName}</td>
                          <td className="px-2 py-1 text-right tabular-nums">{inr(r.count)}</td>
                          <td className="px-2 py-1 text-right tabular-nums">{inr(r.cardsBefore)}</td>
                          <td className="px-2 py-1 whitespace-nowrap">
                            {new Date(r.lastAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
                            {r.lastBy ? ` by ${r.lastBy}` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.priorBulk.truncated && (
                  <p className="mt-1 text-xs">
                    The first {inr(preview.priorBulk.rows.length)} of {inr(preview.priorBulk.total)} such rows are shown.
                  </p>
                )}
              </Alert>
            )}

            {blockers.map((b) => (
              <Alert key={b} tone="error" testId="bulk-blocker">
                {b}
              </Alert>
            ))}

            <ClubTotalsTable totals={totals} />

            {preview.rejectedTotal > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-gray-900">Rejected rows — these will NOT be allocated</h3>
                <div className="max-w-full overflow-x-auto max-h-80 overflow-y-auto rounded border border-gray-200">
                  <table className="w-full text-sm" aria-label="Rejected rows" data-testid="bulk-rejected">
                    <thead className="sticky top-0 bg-white">
                      <tr className="border-b border-gray-200">
                        <th scope="col" className={th}>Row</th>
                        <th scope="col" className={th}>Employee ID</th>
                        <th scope="col" className={th}>Club</th>
                        <th scope="col" className={th}>Cards</th>
                        <th scope="col" className={th}>Why</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rejected.map((r) => (
                        <tr key={r.rowNumber} className="border-b border-gray-100">
                          <td className={`${td} tabular-nums`}>{r.rowNumber}</td>
                          <td className={`${td} break-all`}>{r.employeeCode || '—'}</td>
                          <td className={td}>{r.clubName || '—'}</td>
                          <td className={`${td} tabular-nums`}>{r.count ?? '—'}</td>
                          <td className={`${td} min-w-[16rem] text-red-800`}>{r.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.rejectedTruncated && (
                  <p className="text-xs text-gray-600">
                    The first {inr(preview.rejected.length)} of {inr(preview.rejectedTotal)} rejected rows are shown — download the full list.
                  </p>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-0"
                  disabled={!!busy || !file}
                  loading={busy === 'download'}
                  onClick={() => file && save('download', () => scratchBulkAllocationApi.previewRejectedXlsx(campaignId, file))}
                >
                  <Download className="w-4 h-4 mr-2" aria-hidden="true" />
                  Download rejected rows
                </Button>
              </div>
            )}

            {preview.warningsTotal > 0 && (
              <div className="space-y-1" data-testid="bulk-warnings">
                <h3 className="text-sm font-semibold text-gray-900">Check these names (the rows are allocated by Employee ID)</h3>
                <ul className="list-disc pl-5 text-sm text-amber-900">
                  {preview.warnings.map((r) => (
                    <li key={r.rowNumber} className="break-words">
                      Row {r.rowNumber}: {r.warning}
                    </li>
                  ))}
                </ul>
                {preview.warningsTruncated && (
                  <p className="text-xs text-gray-600">
                    The first {inr(preview.warnings.length)} of {inr(preview.warningsTotal)} name warnings are shown.
                  </p>
                )}
              </div>
            )}

            {preview.toApplyTotal > 0 && (
              <details className="rounded border border-gray-200 text-sm" data-testid="bulk-to-apply">
                <summary className="min-h-11 cursor-pointer px-3 py-2 font-medium text-gray-900">Rows that will be allocated ({inr(preview.toApplyTotal)})</summary>
                <div className="max-w-full overflow-x-auto max-h-80 overflow-y-auto">
                  <table className="w-full text-sm" aria-label="Rows that will be allocated">
                    <thead className="sticky top-0 bg-white">
                      <tr className="border-b border-gray-200">
                        <th scope="col" className={th}>Row</th>
                        <th scope="col" className={th}>Employee</th>
                        <th scope="col" className={th}>Club</th>
                        <th scope="col" className={th}>Cards</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.toApply.map((r) => (
                        <tr key={r.rowNumber} className="border-b border-gray-100">
                          <td className={`${td} tabular-nums`}>{r.rowNumber}</td>
                          <td className={`${td} break-words`}>
                            {r.employeeCode} – {r.employeeName}
                          </td>
                          <td className={td}>{r.clubName}</td>
                          <td className={`${td} tabular-nums`}>{r.count}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.toApplyTruncated && <p className="px-3 py-2 text-xs text-gray-600">The first {inr(preview.toApply.length)} rows are shown.</p>}
              </details>
            )}

            <Button
              variant="primary"
              size="lg"
              className="min-h-11 w-full justify-center"
              disabled={!canConfirm || !!busy || running}
              onClick={() => setConfirming(true)}
              data-testid="bulk-confirm-open"
            >
              {running ? 'A bulk allocation is running — wait for it to finish' : canConfirm ? `Allocate ${plural(cards, 'card')} (${plural(rowsToGo, 'row')})` : 'Cannot allocate this file — see above'}
            </Button>
          </section>
        )}

        <Modal
          open={confirming && !!preview}
          onOpenChange={(o) => busy !== 'confirm' && setConfirming(o)}
          title={useRepeat ? 'Allocate this file AGAIN?' : 'Allocate from the pool?'}
          description={preview ? `${plural(cards, 'card')} on ${plural(rowsToGo, 'row')} of ${preview.fileName}.` : undefined}
        >
          {preview && (
            <div className="space-y-2 text-sm text-gray-700">
              <ul className="list-disc pl-5">
                {totals
                  .filter((t) => t.requested > 0)
                  .map((t) => (
                    <li key={t.clubId}>
                      {t.clubName}: {inr(t.requested)} of {inr(t.inPool)} in the pool
                    </li>
                  ))}
              </ul>
              {preview.counts.rejected > 0 && <p className="text-red-800">{plural(preview.counts.rejected, 'rejected row')} will not be allocated.</p>}
              {!useRepeat && preview.priorBulk.total > 0 && (
                <p className="font-medium text-amber-900" data-testid="bulk-confirm-prior">
                  {plural(preview.priorBulk.total, 'row')} name someone who already received cards of that club from a bulk file — they are allocated
                  AGAIN if you confirm.
                </p>
              )}
              {useRepeat && <p className="font-medium text-amber-900">This file was allocated before — these cards are allocated AGAIN.</p>}
              <p>The cards leave the campaign pool and pass down through every level above each person. It runs in the background — you can leave this page; the result appears on Downloads.</p>
            </div>
          )}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button variant="outline" className="min-h-11 sm:min-h-0" onClick={() => setConfirming(false)} disabled={busy === 'confirm'}>
              Cancel
            </Button>
            <Button variant="primary" className="min-h-11 sm:min-h-0" onClick={runConfirm} loading={busy === 'confirm'} data-testid="bulk-confirm">
              Confirm allocation
            </Button>
          </div>
        </Modal>
      </CardContent>
    </Card>
  );
}
