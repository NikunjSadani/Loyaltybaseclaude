'use client';

/**
 * /wheel/claims/[campaignId]/delivery/uploads/[uploadId] — before saving: what would happen to every row, and the warnings to
 * accept. After saving: what was really saved, and every row that was not, with its reason. A long file is saved in several
 * calls; it can be continued when it was interrupted.
 */
import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { formatISTDate, formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../../../scratch/_components/scratch-shared';
import { Empty, LINK, TableBox } from '../../../../../results/_components/results-ui';
import { count, plural, readPage } from '../../../../../results/_lib/results-text';
import { SendWaiting } from '../../../../../setup/_components/send-waiting';
import { ConfirmDialog, DoneNote, failureText, Notice, PageButtons, Section, STACK, STACK_CELL, useBringTo, useSave } from '../../../../../setup/_components/setup-ui';
import { useFetch, useKept, useRecord, type RecordStore } from '../../../../../setup/_lib/hooks';
import { paths, type UploadWarning } from '../../../../../setup/_lib/setup-api';
import { DownloadButton } from '../../../../_components/download-button';
import { claimPaths, claimsApi, ROW_STATUSES, xlsxUrls, type DeliveryRow, type DeliveryUpload, type RowStatus } from '../../../../_lib/claims-api';
import { badRows, ROW_TEXT, TYPE_TEXT, whatText } from '../../../../_lib/upload-text';

export default function DeliveryUploadPage() {
  const { campaignId, uploadId } = useParams<{ campaignId: string; uploadId: string }>();
  const { load, retry } = useFetch(`${campaignId} ${uploadId}`, () => claimsApi.upload(campaignId, uploadId, 'pageSize=1'));
  return (
    <div className="space-y-5">
      <Link href={claimPaths.delivery(campaignId)} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
        ← Back to sending many at once
      </Link>
      {load.status === 'loading' && <Loading label="Loading the upload…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the upload: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && <UploadView key={uploadId} campaignId={campaignId} initial={load.data} />}
    </div>
  );
}

const READ_EVERY_MS = 3000;

/**
 * How far a running confirm call is, read from the upload itself, one read at a time. Kept apart from the record: only the
 * answer of the call is the result. The numbers never go back, and an answer that comes after the call is dropped.
 */
function useProgress(campaignId: string, u: DeliveryUpload, running: boolean): { left: number; saved: number } {
  const [seen, setSeen] = useState({ left: Infinity, saved: 0 });
  useEffect(() => {
    if (!running) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const later = () => (timer = setTimeout(() => void read(), READ_EVERY_MS));
    const read = async () => {
      const r = await claimsApi.upload(campaignId, u.id, 'pageSize=1');
      if (!current) return;
      if (r.ok) setSeen((s) => ({ left: Math.min(s.left, r.data.remaining), saved: Math.max(s.saved, r.data.counts.SAVED) }));
      later();
    };
    later();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [running, campaignId, u.id]);
  return { left: Math.min(seen.left, u.remaining), saved: Math.max(seen.saved, u.counts.SAVED) };
}

function UploadView({ campaignId, initial }: { campaignId: string; initial: DeliveryUpload }) {
  const store = useRecord(initial, (known) => claimsApi.upload(campaignId, known.id, 'pageSize=1'));
  const u = store.data;
  // The rows are read again whenever a newer copy of the upload arrives, also by a reload.
  const [rowsOf, setRowsOf] = useState({ upload: u, revision: 0 });
  const [saving, setSaving] = useState(false);
  /** The last call gave no answer, and the upload was not loaded again since. */
  const [lost, setLost] = useState(false);
  if (rowsOf.upload !== u) {
    setRowsOf({ upload: u, revision: rowsOf.revision + 1 });
    setLost(false);
  }
  const progress = useProgress(campaignId, u, saving && store.busy);
  // The form it was saved from is gone then; the result is at the top.
  const { ref, bring } = useBringTo<HTMLDivElement>();
  const shown = useRef(u.status);
  useEffect(() => {
    if (shown.current === u.status) return;
    shown.current = u.status;
    if (u.status !== 'SAVING') bring();
  }, [u.status, bring]);

  return (
    <>
      <div>
        <h1 className="break-all text-xl font-semibold text-gray-900">{u.fileName ?? 'Excel file'}</h1>
        <p className="text-sm text-gray-600">
          {TYPE_TEXT[u.type]}, {formatISTDateTime(u.createdAt)}. {plural(u.rowsInFile, 'row')} in the file.
          {u.blankRows > 0 && ` ${plural(u.blankRows, 'blank row')} ignored.`}
        </p>
      </div>
      {u.ignoredColumns.length > 0 && (
        <Notice>
          These columns of the file are not known and were not used: <strong className="break-words">{u.ignoredColumns.join(', ')}</strong>.
        </Notice>
      )}
      <div ref={ref} tabIndex={-1} className="scroll-mt-28 space-y-3">
        <StatusNote campaignId={campaignId} upload={u} savedHere={initial.status !== 'CONFIRMED'} phase={saving ? 'saving' : lost ? 'lost' : null} saved={progress.saved} />
      </div>
      {badRows(u) > 0 && u.status !== 'DISCARDED' && (
        <DownloadButton url={xlsxUrls.rejected(campaignId, u.id)} fallbackName="wheel-rejected-rows.xlsx" label="Download rejected rows" then="Each row has its reason. Correct them and upload the file again." />
      )}
      {(u.status === 'PREVIEWED' || u.status === 'SAVING') && <Decide campaignId={campaignId} store={store} saving={saving} setSaving={setSaving} onLost={setLost} progress={progress} />}
      <Rows campaignId={campaignId} upload={u} revision={rowsOf.revision} />
    </>
  );
}

/** Messages that cannot go out now, why, and the way to the templates. */
function Held({ campaignId, title, reason, then }: { campaignId: string; title: string; reason: string | null; then: string }) {
  return (
    <Notice>
      <p className="font-semibold">{title}</p>
      {reason && <p className="break-words">{reason}</p>}
      <p>
        {then}{' '}
        <Link href={`${paths.campaign(campaignId)}#messages`} className="font-medium underline">
          Open the message templates of this campaign
        </Link>
      </p>
    </Notice>
  );
}

/** `savedHere` = the saving was finished while this page was open, so the messages follow by themselves. `saved` = at least so many rows. */
function StatusNote({ campaignId, upload: u, savedHere, phase, saved }: { campaignId: string; upload: DeliveryUpload; savedHere: boolean; phase: 'saving' | 'lost' | null; saved: number }) {
  const bad = badRows(u);
  /** At least one message of this file can go out now. */
  const canGo = u.type === 'DISPATCH' && u.counts.SAVED > u.savedWithoutMessage + u.messagesHeld;
  if (u.status === 'DISCARDED') {
    return (
      <Notice tone="plain">
        <p>This upload was discarded, so its rows can no longer be downloaded.</p>
        <p>Nothing from it was saved.</p>
      </Notice>
    );
  }
  // Claims change from the moment Save is pressed, long before the upload says so.
  if (phase) {
    return (
      <Notice>
        <p className="font-semibold">{phase === 'saving' ? 'This file is being saved now. Claims are changing.' : 'It is not known yet how much of this file was saved.'}</p>
        {saved > 0 && <p>Saved so far, at least: {whatText(u.type, saved)}.</p>}
        {phase === 'saving' && <p>The list below is brought up to date later.</p>}
      </Notice>
    );
  }
  if (u.status === 'PREVIEWED') {
    return (
      <Notice tone={bad > 0 ? 'warning' : 'plain'}>
        <p className="font-semibold">This is a preview. No claim has changed yet.</p>
        {bad > 0 && <p>{plural(bad, 'row')} cannot be saved. Each reason is in the list below.</p>}
      </Notice>
    );
  }
  return (
    <>
      {u.status === 'SAVING' ? (
        <Notice>
          <p className="font-semibold">Not finished: {plural(u.remaining, 'row')} still to save.</p>
          <p>Saved so far: {whatText(u.type, u.counts.SAVED)}.</p>
        </Notice>
      ) : u.counts.SAVED > 0 ? (
        <DoneNote>
          Saved{u.confirmedAt && ` on ${formatISTDateTime(u.confirmedAt)}`}: {whatText(u.type, u.counts.SAVED)}.
        </DoneNote>
      ) : (
        <Notice>Nothing from this file was saved.</Notice>
      )}
      {u.savedWithoutMessage > 0 && (
        <div role="alert">
          <Notice>
            <p className="font-semibold">{plural(u.savedWithoutMessage, 'gift')} saved, but the outlet gets NO message.</p>
            <p>
              Each reason is in the list below, under &quot;Saved&quot;. Tell {u.savedWithoutMessage === 1 ? 'this outlet' : 'these outlets'} another way.
            </p>
          </Notice>
        </div>
      )}
      {u.messagesHeld > 0 && (
        <div role="alert">
          <Held campaignId={campaignId} title={`${plural(u.messagesHeld, 'gift')} saved, but the message to the outlet has NOT gone out: it waits.`} reason={u.messagesHeldReason} then='When this is fixed, press "Send waiting messages now".' />
        </div>
      )}
      {/* They are sent after the rows are saved, so how they went is not known here. */}
      {canGo && (
        <Notice tone="plain">
          The messages to the outlets go out after saving.{' '}
          <Link href={paths.messages(campaignId)} className="font-medium underline">
            See which messages were sent
          </Link>
        </Notice>
      )}
      {/* Only when the whole file is saved: until then the saving sends them too. */}
      {u.type === 'DISPATCH' && u.status === 'CONFIRMED' && u.counts.SAVED > u.savedWithoutMessage && <SendWaiting campaignId={campaignId} auto={savedHere && canGo} />}
      {bad > 0 && (
        <div role="alert">
          <Notice>
            {u.counts.REJECTED > 0 && <p>{plural(u.counts.REJECTED, 'row')} rejected.</p>}
            {u.counts.NOT_SAVED > 0 && <p className="font-semibold">{plural(u.counts.NOT_SAVED, 'row')} could NOT be saved.</p>}
            <p>
              Each reason is in the list below.{' '}
              <Link href={claimPaths.upload(campaignId, u.id, `show=${u.counts.NOT_SAVED > 0 ? 'NOT_SAVED' : 'REJECTED'}`)} scroll={false} className="font-medium underline">
                Show only these rows
              </Link>
            </p>
          </Notice>
        </div>
      )}
    </>
  );
}

/* ── Save or discard ── */

const keyOf = (w: UploadWarning) => `${w.code} ${w.count}`;

interface DecideProps {
  campaignId: string;
  store: RecordStore<DeliveryUpload>;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onLost: (lost: boolean) => void;
  progress: { left: number };
}

function Decide({ campaignId, store, saving, setSaving, onLost, progress }: DecideProps) {
  const u = store.data;
  const { save, outcome, unsure } = useSave(store, { bringTo: true });
  /** Raised only when saving: something changed after the preview. */
  const [late, setLate] = useState<UploadWarning[]>([]);
  /** Accepted together with its count: if the count changes, it has to be accepted again. */
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [discarding, setDiscarding] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const busy = saving || store.busy;
  const started = u.status === 'SAVING';
  const told = u.type === 'DISPATCH' ? u.remaining - u.readyWithoutMessage - u.readyMessagesHeld : 0;
  const warnings = [...late, ...u.warnings.filter((w) => !late.some((l) => l.code === w.code))];
  const open = warnings.filter((w) => !accepted.has(keyOf(w)));
  const why = unsure ? 'Load the latest version first, to see what was saved.' : !started && u.remaining === 0 ? 'There is nothing to save in this file.' : open.length > 0 ? 'Tick every warning to accept it first.' : null;

  const confirm = async () => {
    if (busy) return;
    setSaving(true);
    onLost(false);
    let left = Infinity;
    // Leaving the page stops it after the current call; it can be continued later.
    while (here.current) {
      const r = await save((d) => claimsApi.confirmUpload(campaignId, d.id, warnings.map((w) => w.code)), () => ({ text: null }));
      if (r && !r.ok && r.failure.kind === 'confirm') setLate(r.failure.warnings.filter((w): w is UploadWarning => typeof w !== 'string'));
      if (r && !r.ok && r.failure.kind === 'unknown') onLost(true);
      // A call that got nothing done is not repeated by itself.
      if (!r?.ok || r.data.status !== 'SAVING' || r.data.remaining >= left) break;
      left = r.data.remaining;
    }
    setSaving(false);
  };
  const discard = async () => {
    await save((d) => claimsApi.discardUpload(campaignId, d.id), () => ({ text: null }));
    setDiscarding(false);
  };

  return (
    <Section title={started ? 'Continue saving' : 'Save or discard'}>
      <p className="text-sm text-gray-700">
        {started ? 'Saving goes on with' : 'Saving records'} {whatText(u.type, u.remaining)}.{u.type === 'DISPATCH' && ' It cannot be removed afterwards.'}
        {told > 0 && ` ${plural(told, 'outlet')} will get a message with the courier and tracking number. After a large file this can take a while.`}
        {u.counts.NOT_FILLED > 0 && ` ${plural(u.counts.NOT_FILLED, 'row')} not filled in: nothing happens to ${u.counts.NOT_FILLED === 1 ? 'it' : 'them'}.`}
      </p>
      {u.readyWithoutMessage > 0 && (
        <Notice>
          <p className="font-semibold">{plural(u.readyWithoutMessage, 'outlet')} will get NO message.</p>
          <p>
            You can still save. Each reason is in the list below.{' '}
            <Link href={claimPaths.upload(campaignId, u.id, 'show=READY')} scroll={false} className="font-medium underline">
              Show the rows to save
            </Link>
          </p>
        </Notice>
      )}
      {u.readyMessagesHeld > 0 && (
        <Held campaignId={campaignId} title={`The message to ${plural(u.readyMessagesHeld, 'outlet')} cannot go out now: it will wait.`} reason={u.messagesHeldReason} then="You can still save, but it is better to fix this first." />
      )}
      {warnings.length > 0 && (
        <fieldset className="min-w-0 space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" disabled={busy}>
          <legend className="px-1 font-semibold">Warnings to accept</legend>
          {late.length > 0 && <p role="alert">Not saved: check these warnings and accept them first.</p>}
          {warnings.map((w) => (
            <label key={w.code} className="flex min-h-9 items-start gap-2 py-1">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={accepted.has(keyOf(w))}
                onChange={(e) => {
                  const next = new Set(accepted);
                  if (e.target.checked) next.add(keyOf(w));
                  else next.delete(keyOf(w));
                  setAccepted(next);
                }}
              />
              <span className="min-w-0 break-words">
                {w.message}
                {w.code !== 'REPEAT_FILE' && ` (${plural(w.count, 'row')})`}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {saving && (
        <p className="text-sm font-medium text-gray-900">
          At most {plural(progress.left, 'row')} left. This number can stand still for up to a minute while rows are being saved.
        </p>
      )}
      {/* Without the number: it would be read out every few seconds. */}
      <div role="status">{saving && <p className="text-sm text-gray-900">Saving… If you leave this page, the saving stops. Nothing is lost: open this upload again to continue.</p>}</div>
      {outcome}
      {why && !saving && <p className="text-sm text-gray-600">{why}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" className="min-h-11" loading={busy} disabled={!u.canConfirm || why !== null} onClick={() => void confirm()}>
          {started ? 'Continue saving' : `Save ${plural(u.remaining, 'row')}`}
        </Button>
        {u.canDiscard && (
          <Button variant="outline" className="min-h-11" disabled={busy || unsure} onClick={() => setDiscarding(true)}>
            Discard
          </Button>
        )}
      </div>
      {discarding && (
        <ConfirmDialog
          title="Discard this upload?"
          description="Nothing from it is saved. You can upload the file again."
          confirmText="Yes, discard it"
          destructive
          busy={store.busy}
          onConfirm={() => void discard()}
          onCancel={() => setDiscarding(false)}
        />
      )}
    </Section>
  );
}

/* ── Rows ── */

const PAGE_SIZE = 50;

function Rows({ campaignId, upload: u, revision }: { campaignId: string; upload: DeliveryUpload; revision: number }) {
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get('show');
  // Decided once: saving changes the counts, and the list must not jump to other rows while someone reads it.
  const [first] = useState<RowStatus | 'ALL'>(u.counts.NOT_SAVED > 0 ? 'NOT_SAVED' : u.counts.REJECTED > 0 ? 'REJECTED' : 'ALL');
  const show: RowStatus | 'ALL' = asked === 'ALL' || ROW_STATUSES.includes(asked as RowStatus) ? (asked as RowStatus | 'ALL') : first;
  const page = readPage(params);
  const query = new URLSearchParams({ ...(show === 'ALL' ? {} : { status: show }), page: String(page), pageSize: String(PAGE_SIZE) }).toString();
  const { load: latest, retry } = useFetch(`${revision} ${query}`, () => claimsApi.upload(campaignId, u.id, query));
  const { load, refreshing } = useKept(latest, query);
  const go = (s: string, n = 1) => router.push(claimPaths.upload(campaignId, u.id, `show=${s}${n > 1 ? `&page=${n}` : ''}`), { scroll: false });
  const all = ROW_STATUSES.reduce((sum, s) => sum + u.counts[s], 0);
  const filters: [RowStatus | 'ALL', string][] = [['ALL', `All (${count(all)})`], ...ROW_STATUSES.filter((s) => u.counts[s] > 0 || s === show).map((s): [RowStatus, string] => [s, `${ROW_TEXT[s]} (${count(u.counts[s])})`])];

  return (
    <section aria-label="Rows of this file" aria-busy={refreshing} className="space-y-3">
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
        {filters.map(([s, text]) => (
          <button
            key={s}
            type="button"
            aria-pressed={s === show}
            onClick={() => go(s)}
            className={cn('min-h-11 rounded-full border px-3 text-sm', s === show ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700')}
          >
            {text}
          </button>
        ))}
      </div>
      {load.status === 'loading' && <Loading label="Loading rows…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the rows: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' &&
        (load.data.rows.length === 0 ? (
          <Empty title={load.data.total > 0 ? `Page ${count(page)} is past the end` : 'No rows here'}>
            <button type="button" className={cn(LINK, 'min-h-11')} onClick={() => go(load.data.total > 0 ? show : 'ALL')}>
              {load.data.total > 0 ? 'Go to the first page' : 'Show all rows'}
            </button>
          </Empty>
        ) : (
          <>
            <TableBox label="Rows">
              <table {...STACK.table}>
                <caption className="sr-only">Rows of this file</caption>
                <thead {...STACK.head}>
                  <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
                    {['Row', 'Outlet and gift', 'Status', 'Details'].map((h) => (
                      <th key={h} scope="col" className="px-3 py-2">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody {...STACK.body}>
                  {load.data.rows.map((r) => (
                    <Row key={r.rowNumber} campaignId={campaignId} r={r} upload={u} />
                  ))}
                </tbody>
              </table>
            </TableBox>
            <PageButtons page={page} pages={Math.ceil(load.data.total / PAGE_SIZE)} onPage={(n) => go(show, n)} />
          </>
        ))}
    </section>
  );
}

function Row({ campaignId, r, upload: u }: { campaignId: string; r: DeliveryRow; upload: DeliveryUpload }) {
  const bad = r.status === 'REJECTED' || r.status === 'NOT_SAVED';
  const name = r.outletName || `Claim ID ${r.claimId || '(empty)'}`;
  const facts = [
    r.outcome && (r.outcome === 'DELIVERED' ? 'Delivered' : 'Delivery failed'),
    r.on && `${u.type === 'DISPATCH' ? 'Sent on ' : ''}${formatISTDate(`${r.on}T00:00:00+05:30`)}`,
    r.courier,
    r.trackingNumber && `Tracking number ${r.trackingNumber}`,
  ].filter(Boolean);
  return (
    <tr {...STACK.row}>
      <th scope="row" role="rowheader" data-label="Row" className={cn(STACK_CELL, 'font-normal tabular-nums')}>
        {count(r.rowNumber)}
      </th>
      <td role="cell" className={STACK_CELL}>
        {r.winId ? (
          <Link href={claimPaths.claim(campaignId, r.winId, 'view=ALL')} className={cn(LINK, 'inline-block break-words py-2 md:py-1')}>
            {name}
          </Link>
        ) : (
          <span className="break-words">{name}</span>
        )}
        {r.giftName && <span className="block text-xs text-gray-600">{r.giftName}</span>}
      </td>
      <td role="cell" className={cn(STACK_CELL, 'font-medium', bad && 'text-red-700')}>
        {ROW_TEXT[r.status] ?? r.status}
      </td>
      <td role="cell" className={cn(STACK_CELL, 'space-y-1 text-gray-700')}>
        {r.reasons.map((x, i) => (
          <p key={`r${i}`} className={cn('break-words', bad && 'text-red-700')}>
            {x}
          </p>
        ))}
        {r.warnings.map((x, i) => (
          <p key={`w${i}`} className="break-words font-medium text-amber-800">
            Warning: {x}
          </p>
        ))}
        {facts.length > 0 && <p className="break-words">{facts.join(', ')}</p>}
        {r.note && <p className="break-words">Note: {r.note}</p>}
      </td>
    </tr>
  );
}
