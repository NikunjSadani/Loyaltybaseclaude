'use client';

/**
 * /wheel/setup/[campaignId]/uploads/[uploadId] — before saving: what would happen to every row, the choices still needed and
 * the warnings to accept. After saving: what was really saved, and every row that was not.
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../../scratch/_components/scratch-shared';
import { Empty, LINK, TableBox } from '../../../../results/_components/results-ui';
import { count, plural, readPage } from '../../../../results/_lib/results-text';
import { CampaignScreen } from '../../../_components/campaign-screen';
import { RejectedRows } from '../../../_components/rejected-rows';
import { ConfirmDialog, DoneNote, failureText, Notice, PageButtons, Section, STACK, STACK_CELL, TextField, useBringTo, useSave, useUnsaved } from '../../../_components/setup-ui';
import { useFetch, useRecord, type RecordStore } from '../../../_lib/hooks';
import { paths, setupApi, type Choice, type Detail, type Outcome, type RowChoice, type Upload, type UploadRow, type UploadWarning } from '../../../_lib/setup-api';
import { candidateText, changeLines, choiceText, decidedText, missingRows, OUTCOMES, outcomeText, savedMobileText, TWO_SETS, writes, writesText } from '../../../_lib/upload-text';

export default function SetupUploadPage() {
  const { uploadId } = useParams<{ uploadId: string }>();
  return <CampaignScreen tab="Previous uploads">{({ data }, stopped) => <LoadUpload key={uploadId} detail={data} uploadId={uploadId} stopped={stopped} />}</CampaignScreen>;
}

function LoadUpload({ detail, uploadId, stopped }: { detail: Detail; uploadId: string; stopped: boolean }) {
  const { load, retry } = useFetch(uploadId, () => setupApi.upload(detail.campaign.id, uploadId));
  if (load.status === 'loading') return <Loading label="Loading the upload…" />;
  if (load.status === 'error') return <ErrorBox message={`Couldn't load the upload: ${failureText(load.failure)}`} onRetry={retry} />;
  return <UploadView detail={detail} initial={load.data} stopped={stopped} />;
}

/** The API takes at most this many choices at once; the rest stay on screen for the next save. */
const CHOICES_PER_CALL = 2_000;
/** Picked on screen, not sent yet. NEW_ID may still have an empty ID. */
type Picked = ReadonlyMap<number, Choice>;
const isComplete = (c: Choice) => c.action !== 'NEW_ID' || c.outletCode.trim() !== '';

function UploadView({ detail, initial, stopped }: { detail: Detail; initial: Upload; stopped: boolean }) {
  const campaignId = detail.campaign.id;
  const store = useRecord(initial, (known) => setupApi.upload(campaignId, known.id));
  const u = store.data;
  const open = u.status === 'PREVIEWED' && !stopped;
  const [picked, setPicked] = useState<Picked>(new Map());
  /** The rows on screen are read again whenever a newer copy of the upload arrives, also by a reload. */
  const [rowsOf, setRowsOf] = useState({ upload: u, revision: 0 });
  if (rowsOf.upload !== u) setRowsOf({ upload: u, revision: rowsOf.revision + 1 });
  /** What the preview promised when "save" was pressed. */
  const [promised, setPromised] = useState<number | null>(null);
  const choosing = useSave(store, { bringTo: true });
  // Saved or discarded, also when only a reload shows it: the form it was done from is gone, and the result is at the top.
  const { ref: statusRef, bring: bringToStatus } = useBringTo<HTMLDivElement>();
  const shownStatus = useRef(u.status);
  useEffect(() => {
    if (shownStatus.current === u.status) return;
    shownStatus.current = u.status;
    bringToStatus();
  }, [u.status, bringToStatus]);
  useUnsaved(open && picked.size > 0);

  const choose = async (choices: RowChoice[] | 'SAME_FOR_ALL') => {
    const all = choices === 'SAME_FOR_ALL';
    const r = await choosing.save((d) => setupApi.choose(campaignId, d.id, all ? { sameOutletForAll: true } : { choices }), (after) =>
      decidedText(u.outcomes, after.outcomes, !all && choices.every((c) => c.action === 'UNDO')),
    );
    if (all) return;
    if (!r?.ok) return;
    const sent = new Set(choices.map((c) => c.rowNumber));
    setPicked((old) => new Map([...old].filter(([n]) => !sent.has(n))));
  };
  const ready = (): RowChoice[] =>
    [...picked]
      .filter(([, c]) => isComplete(c))
      .slice(0, CHOICES_PER_CALL)
      .map(([rowNumber, c]) => ({ rowNumber, ...(c.action === 'NEW_ID' ? { action: 'NEW_ID' as const, outletCode: c.outletCode.trim() } : c) }));
  const incomplete = [...picked.values()].some((c) => !isComplete(c));
  const missing = missingRows(u);

  return (
    <div className="space-y-5">
      <div>
        <h2 className="break-all text-lg font-semibold text-gray-900">{u.source === 'PICKER' ? 'Picked from Loyaltybase' : (u.fileName ?? 'Excel file')}</h2>
        <p className="text-sm text-gray-600">
          {formatISTDateTime(u.createdAt)}. The spins in this {u.source === 'EXCEL' ? 'file' : 'upload'} {u.spinsMode === 'ADD' ? 'are added to what each outlet already has' : 'replace the total each outlet has now'}.
          {u.blankRows > 0 && ` ${plural(u.blankRows, 'blank row')} in the file ${u.blankRows === 1 ? 'was' : 'were'} ignored.`}
        </p>
      </div>
      {missing && <Loud>{missing}</Loud>}
      {u.ignoredColumns.length > 0 && (
        <Notice>
          These columns of the file are not known and were not used: <strong className="break-words">{u.ignoredColumns.join(', ')}</strong>. If one of them matters, correct its heading and upload the file again.
        </Notice>
      )}

      <div ref={statusRef} tabIndex={-1} className="scroll-mt-28">
        <StatusNote upload={u} stopped={stopped} promised={promised} campaignId={campaignId} />
        {u.status === 'CONFIRMED' && u.spinsBefore !== null && u.spinsAfter !== null && (
          <p className="mt-2 text-sm text-gray-700">
            This upload took the spins in the list from {count(u.spinsBefore)} to {count(u.spinsAfter)}.
          </p>
        )}
      </div>

      {open && u.outcomes.HELD > 0 && (
        <Section title={`${plural(u.outcomes.HELD, 'row')} need${u.outcomes.HELD === 1 ? 's' : ''} your choice`} intro="Nothing can be saved until every one has an answer. Answer them in the list below.">
          {u.sameOutletForAllCount > 0 && <SameForAll rows={u.sameOutletForAllCount} picks={picked.size} busy={store.busy} disabled={choosing.unsure} onYes={() => choose('SAME_FOR_ALL')} />}
        </Section>
      )}

      {u.outcomes.REJECTED + u.outcomes.SKIPPED > 0 && (
        <div className="space-y-1">
          <RejectedRows campaignId={campaignId} uploadId={u.id} />
          <p className="text-xs text-gray-600">The rejected rows and the rows left out by choice, each with its reason. Correct them in the file and upload it again.</p>
        </div>
      )}

      <Rows detail={detail} upload={u} open={open} busy={store.busy || choosing.unsure} revision={rowsOf.revision} picked={picked} onPick={(n, c) => setPicked((old) => new Map(old).set(n, c))} onUndo={(n) => void choose([{ rowNumber: n, action: 'UNDO' }])} />

      {u.status === 'PREVIEWED' && ((open && picked.size > 0) || choosing.said) && (
        <div role="group" aria-label="Your choices" className="sticky bottom-20 z-10 max-h-[60vh] space-y-3 overflow-y-auto rounded-xl border border-gray-300 bg-white p-3 shadow-lg lg:bottom-4">
          {choosing.outcome}
          {open && picked.size > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="mr-auto text-sm text-gray-700">
                {plural(picked.size, 'choice')} not kept yet.{incomplete && ' Rows where you still need to type an outlet ID are left as they are.'}
              </p>
              <Button variant="primary" className="min-h-11" loading={store.busy} disabled={ready().length === 0 || choosing.unsure} onClick={() => void choose(ready())}>
                Keep my choices
              </Button>
              <Button variant="outline" className="min-h-11" disabled={store.busy} onClick={() => setPicked(new Map())}>
                Clear them
              </Button>
            </div>
          )}
        </div>
      )}

      {u.status === 'PREVIEWED' && (
        <Decide
          campaignId={campaignId}
          store={store}
          canSave={open && !missing}
          stopped={stopped}
          running={detail.campaign.state === 'LIVE'}
          waiting={picked.size}
          choicesUnsure={choosing.unsure}
          onSaving={() => setPromised(writes(u))}
          onDone={() => setPicked(new Map())}
        />
      )}
    </div>
  );
}

/** Answers every row that can only be one outlet. The API counts and decides them, so it must know every choice first. */
function SameForAll({ rows, picks, busy, disabled, onYes }: { rows: number; picks: number; busy: boolean; disabled: boolean; onYes: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const id = useId();
  const have = `${plural(rows, 'row')} ${rows === 1 ? 'has' : 'have'} exactly one possible outlet`;
  return (
    <>
      <p id={id} className="text-sm text-gray-600">
        {have}. {picks > 0 ? 'To answer them together, first keep or clear the choices you have picked below.' : 'If they are all repeats of that outlet, answer them together.'}
      </p>
      <Button variant="outline" className="min-h-11" aria-describedby={id} disabled={busy || disabled || picks > 0} onClick={() => setAsking(true)}>
        Same outlet for all
      </Button>
      {asking && (
        <ConfirmDialog
          title="Treat them all as the same outlet?"
          description={`${have} and will be taken as that outlet. If two of them mean the same outlet, both are rejected. Every other row is left for you to answer. You can undo each one before saving.`}
          confirmText="Yes, same outlet for all"
          busy={busy}
          onConfirm={() => void onYes().then(() => setAsking(false))}
          onCancel={() => setAsking(false)}
        />
      )}
    </>
  );
}

const Loud = ({ children }: { children: React.ReactNode }) => (
  <div role="alert" className="flex items-start gap-2 rounded-lg border-2 border-red-500 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">
    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

function StatusNote({ upload: u, stopped, promised, campaignId }: { upload: Upload; stopped: boolean; promised: number | null; campaignId: string }) {
  if (u.status === 'DISCARDED') return <Notice tone="plain">This upload was discarded. Nothing from it was saved.</Notice>;
  if (u.status === 'PREVIEWED') {
    return <Notice tone="plain">{stopped ? 'The campaign stopped before this upload was saved, so it can no longer be saved.' : 'This is a preview. The outlet list has not changed yet.'}</Notice>;
  }
  const fewer = promised === null ? 0 : promised - writes(u);
  return (
    <div className="space-y-3" data-testid="saved-summary">
      <DoneNote>
        Saved{u.confirmedAt && ` on ${formatISTDateTime(u.confirmedAt)}`}: {writesText(u)}.{' '}
        <Link href={paths.outlets(campaignId)} className="font-medium underline">
          See the outlet list
        </Link>
      </DoneNote>
      {fewer > 0 && (
        <Loud>
          {plural(fewer, 'outlet')} shown in the preview {fewer === 1 ? 'was' : 'were'} NOT saved, because something about {fewer === 1 ? 'it' : 'them'} changed after the preview. The reasons are in the list below.
        </Loud>
      )}
      {u.outcomes.REJECTED + u.outcomes.SKIPPED > 0 && (
        <Notice>
          {u.outcomes.REJECTED > 0 && <p>{plural(u.outcomes.REJECTED, 'row')} not saved. Each reason is in the list below. Correct them and upload those rows again.</p>}
          {u.outcomes.SKIPPED > 0 && <p>{plural(u.outcomes.SKIPPED, 'row')} left out by choice.</p>}
        </Notice>
      )}
    </div>
  );
}

/* ── Rows ── */

const PAGE_SIZE = 50;
type Show = Outcome | 'WARNING' | 'ALL';

function Rows({
  detail,
  upload: u,
  open,
  busy,
  revision,
  picked,
  onPick,
  onUndo,
}: {
  detail: Detail;
  upload: Upload;
  open: boolean;
  busy: boolean;
  revision: number;
  picked: Picked;
  onPick: (rowNumber: number, c: Choice) => void;
  onUndo: (rowNumber: number) => void;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const campaignId = detail.campaign.id;
  const asked = params.get('show');
  // What needs attention comes first.
  const show: Show = asked === 'ALL' || asked === 'WARNING' || OUTCOMES.includes(asked as Outcome) ? (asked as Show) : u.outcomes.HELD > 0 ? 'HELD' : u.outcomes.REJECTED > 0 ? 'REJECTED' : 'ALL';
  const page = readPage(params);
  const query = new URLSearchParams({ ...(show === 'ALL' ? {} : { outcome: show }), page: String(page), pageSize: String(PAGE_SIZE) }).toString();
  const { load, retry } = useFetch(`${revision} ${query}`, () => setupApi.uploadRows(campaignId, u.id, query));
  const go = (s: Show, n = 1) => router.push(paths.upload(campaignId, u.id, `show=${s}${n > 1 ? `&page=${n}` : ''}`), { scroll: false });
  const all = OUTCOMES.reduce((sum, o) => sum + u.outcomes[o], 0);
  const filters: [Show, string][] = [
    ['ALL', `All (${count(all)})`],
    ...OUTCOMES.filter((o) => u.outcomes[o] > 0).map((o): [Show, string] => [o, `${outcomeText(o, u.status)} (${count(u.outcomes[o])})`]),
    ...(u.warnings.some((w) => w.code !== 'REPEAT_FILE') ? [['WARNING', 'With a warning'] as [Show, string]] : []),
  ];

  return (
    <section aria-label="Rows of this upload" className="space-y-3">
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
        {filters.map(([s, text]) => (
          <button
            key={s}
            type="button"
            aria-pressed={s === show}
            onClick={() => go(s)}
            className={cn('min-h-10 rounded-full border px-3 text-sm', s === show ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700')}
          >
            {text}
          </button>
        ))}
      </div>
      {load.status === 'loading' && <Loading label="Loading rows…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the rows: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' &&
        (load.data.items.length === 0 ? (
          <Empty title={load.data.total > 0 ? `Page ${count(page)} is past the end` : 'No rows here'}>
            <button type="button" className={cn(LINK, 'min-h-11')} onClick={() => go(load.data.total > 0 ? show : 'ALL')}>
              {load.data.total > 0 ? 'Go to the first page' : 'Show all rows'}
            </button>
          </Empty>
        ) : (
          <>
            <TableBox label="Rows">
              <table {...STACK.table}>
                <caption className="sr-only">Rows of this upload</caption>
                <thead {...STACK.head}>
                  <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
                    <th scope="col" className="px-3 py-2">Row</th>
                    <th scope="col" className="px-3 py-2">Outlet</th>
                    <th scope="col" className="px-3 py-2">Result</th>
                    <th scope="col" className="px-3 py-2">Details</th>
                  </tr>
                </thead>
                <tbody {...STACK.body}>
                  {load.data.items.map((r) => (
                    <tr key={r.rowNumber} {...STACK.row}>
                      <th scope="row" role="rowheader" data-label="Row" className={cn(STACK_CELL, 'font-normal tabular-nums')}>{count(r.rowNumber)}</th>
                      <td role="cell" className={STACK_CELL}>
                        <span className="break-words">{r.name || '(no name)'}</span>
                        <span className="block text-xs text-gray-600">
                          {r.outletCode ? `ID ${r.outletCode}` : 'No ID'}
                          {r.mobile && ` · ${r.mobile}`}
                        </span>
                      </td>
                      <td role="cell" className={cn(STACK_CELL, 'font-medium md:whitespace-nowrap')}>{outcomeText(r.outcome, u.status)}</td>
                      <td role="cell" className={cn(STACK_CELL, 'space-y-1 text-gray-700 md:min-w-64')}>
                        <RowDetails row={r} detail={detail} />
                        {open && r.outcome === 'HELD' && <HeldChoice row={r} value={picked.get(r.rowNumber)} disabled={busy} onPick={(c) => onPick(r.rowNumber, c)} />}
                        {open && r.outcome !== 'HELD' && r.choice && (
                          <button type="button" disabled={busy} onClick={() => onUndo(r.rowNumber)} className={cn(LINK, 'min-h-9')} aria-label={`Undo the choice for row ${r.rowNumber}`}>
                            Undo this choice
                          </button>
                        )}
                      </td>
                    </tr>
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

function RowDetails({ row: r, detail }: { row: UploadRow; detail: Detail }) {
  // The API's own notes say it too, so this is only for a row that has none.
  const savedMobile = r.notes.length === 0 ? savedMobileText(r) : null;
  return (
    <>
      {/* On a held row the first is the question; any other is something the person must know before answering. */}
      {r.reasons.map((x, i) => (
        <p key={`r${i}`} className={cn('break-words', r.outcome === 'REJECTED' ? 'text-red-700' : r.outcome === 'HELD' && i > 0 && 'font-semibold text-red-700')}>
          {x}
        </p>
      ))}
      {r.warnings.map((w) => (
        <p key={w.code} className="font-medium text-amber-800">
          Warning: {w.message}
        </p>
      ))}
      {changeLines(r, detail.tiers).map((line) => (
        <p key={line} className="break-words">
          {line}
        </p>
      ))}
      {savedMobile && <p className="font-semibold text-gray-900">{savedMobile}</p>}
      {r.notes.map((n, i) => (
        <p key={`n${i}`} className="break-words font-semibold text-gray-900">
          {n}
        </p>
      ))}
      {r.choice && <p className="text-gray-600">{choiceText(r.choice)}</p>}
      {r.outcome === 'NEW' &&
        r.candidates.map((c) => (
          <p key={`${c.type} ${c.id}`} className="break-words font-medium text-amber-800">
            Decided: not the same outlet as {candidateText(c)}. It gets its own spins.
            {c.blocked && ` That outlet cannot sign in now: ${c.blocked}`}
          </p>
        ))}
    </>
  );
}

function HeldChoice({ row: r, value, disabled, onPick }: { row: UploadRow; value: Choice | undefined; disabled: boolean; onPick: (c: Choice) => void }) {
  const option = (checked: boolean, choice: Choice, text: React.ReactNode, key: string) => (
    <label key={key} className="flex min-h-9 items-start gap-2 py-1">
      <input type="radio" name={`row-${r.rowNumber}`} checked={checked} onChange={() => onPick(choice)} className="mt-0.5" />
      <span className="min-w-0 break-words">{text}</span>
    </label>
  );
  const onlySkip = !r.canGiveId && !r.canBeDifferent && r.candidates.every((c) => c.cannotSave);
  return (
    <fieldset disabled={disabled} className="min-w-0 rounded-lg border border-amber-300 bg-amber-50 p-2">
      <legend className="sr-only">Your choice for row {r.rowNumber}</legend>
      {r.candidates.map((c) => {
        const key = `${c.type} ${c.id}`;
        if (!c.cannotSave) return option(value?.action === 'SAME_OUTLET' && value.type === c.type && value.id === c.id, { action: 'SAME_OUTLET', type: c.type, id: c.id }, `Same outlet as ${candidateText(c)}`, key);
        // Not a choice: the row would only be rejected.
        return (
          <p key={key} className="break-words py-1">
            It may be {candidateText(c)}. <span className="font-medium text-red-700">It cannot be chosen: {c.cannotSave}</span>
          </p>
        );
      })}
      {r.candidatesTotal > r.candidates.length && (
        <p className="py-1 font-semibold">
          Only {count(r.candidates.length)} of {count(r.candidatesTotal)} possible outlets are shown here.
        </p>
      )}
      {r.canGiveId && option(value?.action === 'NEW_ID', { action: 'NEW_ID', outletCode: value?.action === 'NEW_ID' ? value.outletCode : '' }, 'A different outlet, with its own ID', 'new')}
      {value?.action === 'NEW_ID' && (
        <TextField label="Its outlet ID" fullLabel={`Outlet ID for row ${r.rowNumber}`} value={value.outletCode} onChange={(outletCode) => onPick({ action: 'NEW_ID', outletCode })} maxLength={64} />
      )}
      {r.canBeDifferent && option(value?.action === 'DIFFERENT_OUTLET', { action: 'DIFFERENT_OUTLET' }, 'Really a different outlet', 'different')}
      <div role="status">{(value?.action === 'DIFFERENT_OUTLET' || value?.action === 'NEW_ID') && <p className="py-1 font-medium text-red-800">{TWO_SETS}</p>}</div>
      {option(value?.action === 'SKIP', { action: 'SKIP' }, onlySkip ? <strong>Leave this row out (the only answer possible)</strong> : 'Leave this row out', 'skip')}
    </fieldset>
  );
}

/* ── Save or discard ── */

function Decide({
  campaignId,
  store,
  canSave,
  stopped,
  running,
  waiting,
  choicesUnsure,
  onSaving,
  onDone,
}: {
  campaignId: string;
  store: RecordStore<Upload>;
  canSave: boolean;
  stopped: boolean;
  /** Outlets can spin right now. */
  running: boolean;
  waiting: number;
  /** The last choices may or may not have been kept. */
  choicesUnsure: boolean;
  onSaving: () => void;
  onDone: () => void;
}) {
  const u = store.data;
  const { save, outcome, unsure } = useSave(store, { bringTo: true });
  const { ref: lateRef, bring: bringToLate } = useBringTo<HTMLParagraphElement>();
  /** Raised only when saving: something changed after the preview. */
  const [late, setLate] = useState<UploadWarning[]>([]);
  /** Accepted together with its count: if the count changes, it has to be accepted again. */
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [discarding, setDiscarding] = useState(false);
  const warnings = [...late, ...u.warnings.filter((w) => !late.some((l) => l.code === w.code))];
  const keyOf = (w: UploadWarning) => `${w.code} ${w.count}`;
  const unaccepted = warnings.filter((w) => !accepted.has(keyOf(w)));

  const why = !canSave
    ? null
    : unsure || choicesUnsure
      ? 'Load the latest version first, to see what was saved.'
      : u.outcomes.HELD > 0
      ? `${plural(u.outcomes.HELD, 'row')} still need${u.outcomes.HELD === 1 ? 's' : ''} your choice.`
      : waiting > 0
        ? 'Keep or clear your choices first.'
        : writes(u) === 0
          ? 'There is nothing to save in this upload.'
          : unaccepted.length > 0
            ? 'Tick every warning to accept it first.'
            : null;

  const confirm = async () => {
    onSaving();
    const r = await save((d) => setupApi.confirmUpload(campaignId, d.id, warnings.map((w) => w.code)), 'Saved.');
    if (r?.ok) onDone();
    else if (r && r.failure.kind === 'confirm') {
      setLate(r.failure.warnings.filter((w): w is UploadWarning => typeof w !== 'string'));
      bringToLate();
    }
  };
  const discard = async () => {
    const r = await save((d) => setupApi.discard(campaignId, d.id), 'Discarded.');
    setDiscarding(false);
    if (r?.ok) onDone();
  };

  return (
    <Section title={stopped ? 'Discard this upload' : 'Save or discard'}>
      {canSave && (
        <p className="text-sm text-gray-700">
          Saving writes {writesText(u)}.
          {u.outcomes.REJECTED > 0 && ` ${plural(u.outcomes.REJECTED, 'rejected row')} will not be saved.`}
          {u.outcomes.SKIPPED > 0 && ` ${plural(u.outcomes.SKIPPED, 'row')} left out.`}
        </p>
      )}
      {canSave && running && <Notice>This campaign is live. While this is being saved, spinning may pause for a few seconds. For a large list, choose a quiet moment.</Notice>}
      {canSave && warnings.length > 0 && (
        <fieldset className="min-w-0 space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" disabled={store.busy}>
          <legend className="px-1 font-semibold">Warnings to accept</legend>
          {late.length > 0 && (
            <p ref={lateRef} tabIndex={-1} role="alert" className="scroll-mt-28">
              Nothing was saved yet: check these warnings and accept them.
            </p>
          )}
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
              <span className="min-w-0">
                {w.message} ({w.code === 'REPEAT_FILE' ? `saved ${plural(w.count, 'time')} before` : plural(w.count, 'row')})
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {outcome}
      {why && <p className="text-sm text-gray-600">{why}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {canSave && (
          <Button variant="primary" className="min-h-11" loading={store.busy} disabled={!u.canConfirm || why !== null} onClick={() => void confirm()}>
            Save to the outlet list
          </Button>
        )}
        <Button variant="outline" className="min-h-11" disabled={store.busy || unsure} onClick={() => setDiscarding(true)}>
          Discard
        </Button>
        {canSave && u.spinsBefore !== null && u.spinsAfter !== null && (
          <p data-testid="spins-change" className="text-sm font-medium tabular-nums text-gray-900">
            Spins in the list go from {count(u.spinsBefore)} to {count(u.spinsAfter)}.{u.highestSpins > 0 && ` Highest for one outlet in this upload: ${count(u.highestSpins)}.`}
            {u.outcomes.HELD > 0 && ' Rows still waiting for your choice are not counted yet.'}
          </p>
        )}
      </div>
      {discarding && (
        <ConfirmDialog title="Discard this upload?" confirmText="Yes, discard it" destructive busy={store.busy} onConfirm={() => void discard()} onCancel={() => setDiscarding(false)}
          description="Nothing from it is saved, and your choices are lost. You can upload the file again."
        />
      )}
    </Section>
  );
}
