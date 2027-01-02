'use client';

/** Running a campaign: its figures, what still blocks switching on, and switch on / pause / resume / close. */
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { formatISTDateTime } from '@/lib/ist-date';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { LINK } from '../../results/_components/results-ui';
import { count, plural } from '../../results/_lib/results-text';
import { fixFor } from '../_lib/gaps';
import type { RecordStore } from '../_lib/hooks';
import { paths, setupApi, type Detail, type Failure, type SwitchAction, type Unwinnable } from '../_lib/setup-api';
import { ConfirmDialog, DoneNote, FailureBox, failureText, Figures, focusSection, Notice, Section, TextField, useMessage, useNewAction, useSave } from './setup-ui';

const SWITCH: Record<SwitchAction, { title: string; button: string; yes: string; text: string; done: string }> = {
  'switch-on': {
    title: 'Switch this campaign on?',
    button: 'Switch on',
    yes: 'Yes, switch on',
    text: 'Listed outlets can spin between the start and the end. The campaign can never become a draft again.',
    done: 'The campaign is switched on.',
  },
  pause: {
    title: 'Pause this campaign?',
    button: 'Pause',
    yes: 'Yes, pause',
    text: 'Outlets can do nothing until you resume it. Nobody loses a gift because of the pause, but the end date still applies: if it passes, the campaign stops for good.',
    done: 'The campaign is paused.',
  },
  resume: { title: 'Resume this campaign?', button: 'Resume', yes: 'Yes, resume', text: 'Outlets can spin and claim again straight away.', done: 'The campaign is running again.' },
};

/** What stopping means for winners who still have to send or correct their details. Outlets cannot do that after the stop. */
export function DetailsNotSent({ n, when }: { n: number; when: 'close' | 'end' | 'stopped' }) {
  if (!n) return null;
  const one = n === 1;
  return (
    <p data-testid="details-not-sent" className="font-semibold">
      {plural(n, 'winner')} {one ? 'has' : 'have'} chosen a gift but still {one ? 'has' : 'have'} to send or correct {one ? 'the' : 'their'} details.{' '}
      {when === 'end' ? 'Whoever has not done so by the new end cannot do it afterwards' : when === 'close' ? 'They cannot do that after closing' : 'They can no longer do that'}. Gifsy must then enter the details.
    </p>
  );
}

const WHY: Record<Unwinnable['why'], string> = {
  CHANCE_ZERO: 'the win chance is 0%',
  CAP_ZERO: 'the winner limit is 0',
  NO_GIFT: 'the tier has no gift left for a new winner',
};
/** A warning only: it may be meant. */
function CannotWin({ groups }: { groups: Unwinnable[] }) {
  if (groups.length === 0) return null;
  return (
    <div data-testid="cannot-win">
      <Notice>
        <p className="font-semibold">As things are set now, these outlets cannot win, however often they spin. Check that this is meant.</p>
        <ul className="list-disc pl-5">
          {groups.map((g) => (
            <li key={`${g.tierName}|${g.zoneName}|${g.why}`} className="break-words">
              {g.tierName}, {g.zoneName}: {plural(g.outlets, 'outlet')}, because {WHY[g.why] ?? 'no win is possible there'}.
            </li>
          ))}
        </ul>
      </Notice>
    </div>
  );
}

export function RunPanel({ store }: { store: RecordStore<Detail> }) {
  const { campaign: c, totals, switchOnGaps: gaps, runFacts } = store.data;
  const [dialog, setDialog] = useState<SwitchAction | 'close' | null>(null);
  const [note, setNote] = useMessage<React.ReactNode>();
  const begin = useNewAction();
  const check = useSave(store);
  const open = (d: SwitchAction | 'close') => {
    begin();
    setDialog(d);
  };
  const finish = (text: React.ReactNode) => {
    setDialog(null);
    setNote(text);
  };
  const stopped = c.state === 'STOPPED';
  const actions: SwitchAction[] = stopped ? [] : c.status === 'DRAFT' ? ['switch-on'] : c.status === 'PAUSED' ? ['resume'] : ['pause'];
  const blocked = !!gaps?.length;
  const lost = totals.claims.FORFEITED ?? 0;

  return (
    <Section id="run" title="Run the campaign" intro={c.status === 'DRAFT' ? 'First tiers and zones, then gifts, then outlets.' : undefined}>
      <Figures
        label="Campaign figures"
        items={[
          ['Outlets listed', count(totals.outlets)],
          ['Spins used', `${count(totals.spinsUsed)} of ${count(totals.spinsTotal)}`],
          ['Winners', count(totals.winners)],
          ['Winners who have not chosen a gift', count(totals.unchosenWinners)],
          ['Winners who lost their gift', count(lost)],
        ]}
      />

      {c.closedAt ? (
        <Notice tone="plain">
          <p>
            Closed on {formatISTDateTime(c.closedAt)}. {c.closedForfeited ? `${plural(c.closedForfeited, 'winner')} had not chosen a gift and lost it.` : 'No winner lost a gift by closing it.'}
          </p>
          <DetailsNotSent n={runFacts.chosenNotSubmitted} when="stopped" />
          {c.closeReason && <p className="break-words">Reason: {c.closeReason}</p>}
        </Notice>
      ) : (
        stopped && (
          <Notice>
            <p>
              This campaign stopped at its end date. Outlets can no longer do anything.
              {lost > 0 && ` ${plural(lost, 'winner')} had not chosen a gift and lost it.`} You can close it to record that it is finished.
            </p>
            <DetailsNotSent n={runFacts.chosenNotSubmitted} when="stopped" />
          </Notice>
        )
      )}

      {gaps && <Readiness gaps={gaps} store={store} onCheck={() => void check.reload()} />}
      {/* While something is still missing, the list above says what. */}
      {gaps?.length === 0 && <CannotWin groups={runFacts.unwinnable} />}
      {check.outcome}
      {note && <DoneNote>{note}</DoneNote>}

      <div className="flex flex-wrap items-center gap-2">
        {actions.map((a) => (
          <Button key={a} variant={a === 'pause' ? 'outline' : 'primary'} className="min-h-11" disabled={store.busy || (a !== 'pause' && blocked)} onClick={() => open(a)}>
            {SWITCH[a].button}
          </Button>
        ))}
        {!c.closedAt && c.status !== 'DRAFT' && (
          <Button variant="destructive" className="min-h-11" disabled={store.busy} onClick={() => open('close')}>
            Close for good
          </Button>
        )}
        {blocked && actions.some((a) => a !== 'pause') && <p className="text-sm text-gray-600">Fix everything listed above first.</p>}
      </div>

      {dialog === 'close' && <CloseDialog store={store} onCancel={() => setDialog(null)} onClosed={finish} />}
      {/* Gone as soon as the campaign is no longer in a state where the action makes sense. */}
      {dialog && dialog !== 'close' && actions.includes(dialog) && <SwitchDialog action={dialog} store={store} onCancel={() => setDialog(null)} onDone={finish} />}
    </Section>
  );
}

function Readiness({ gaps, store, onCheck }: { gaps: string[]; store: RecordStore<Detail>; onCheck: () => void }) {
  const { campaign: c, tiers } = store.data;
  const running = c.status === 'LIVE';
  if (gaps.length === 0) {
    return running ? null : (
      <p role="status" className="flex items-center gap-2 text-sm font-medium text-green-800">
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        Everything needed is in place.
      </p>
    );
  }
  const here = `${paths.campaign(c.id)}#`;
  return (
    <div data-testid="readiness" className="rounded-lg border border-amber-300 bg-amber-50 p-4">
      <h3 className="text-sm font-semibold text-amber-900">
        {running ? `This running campaign needs attention (${gaps.length})` : `Not ready to ${c.status === 'DRAFT' ? 'switch on' : 'resume'}: ${gaps.length} to fix`}
      </h3>
      <ul className="mt-2 divide-y divide-amber-200">
        {gaps.map((gap) => {
          const fix = fixFor(gap, c.id, tiers);
          const link = 'inline-flex min-h-9 items-center gap-1 font-medium text-amber-900 underline underline-offset-2';
          return (
            <li key={gap} className="flex flex-wrap items-center justify-between gap-x-4 py-1 text-sm text-amber-900">
              <span className="min-w-0 break-words">{gap}</span>
              {fix.href === null ? (
                <span className="font-medium">{fix.label}</span>
              ) : fix.href.startsWith(here) ? (
                <a href={fix.href.slice(here.length - 1)} className={link} onClick={() => focusSection(fix.href!.slice(here.length))}>
                  {fix.label} <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              ) : (
                <Link href={fix.href} className={link}>
                  {fix.label} <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" onClick={onCheck} disabled={store.busy} className={`${LINK} mt-2 min-h-9 text-sm`}>
        Check again
      </button>
    </div>
  );
}

function SwitchDialog({ action, store, onCancel, onDone }: { action: SwitchAction; store: RecordStore<Detail>; onCancel: () => void; onDone: (note: string) => void }) {
  const [reason, setReason] = useState('');
  const { save, outcome } = useSave(store);
  const text = SWITCH[action];
  const id = store.data.campaign.id;
  const go = async () => {
    const r = await save((d) => setupApi.switchCampaign(id, action, { version: d.campaign.version, reason: reason.trim() || undefined }), text.done);
    if (r?.ok) onDone(text.done);
  };
  return (
    <ConfirmDialog title={text.title} description={text.text} confirmText={text.yes} busy={store.busy} onConfirm={() => void go()} onCancel={onCancel}>
      {action === 'switch-on' && <SwitchOnFacts detail={store.data} />}
      <TextField label="Reason (optional, kept in the history)" value={reason} onChange={setReason} maxLength={500} />
      {outcome}
    </ConfirmDialog>
  );
}

function SwitchOnFacts({ detail: { campaign: c, runFacts: f } }: { detail: Detail }) {
  const [now] = useState(() => Date.now());
  const started = !!c.startAt && Date.parse(c.startAt) <= now;
  const facts: [string, string][] = [
    ['Outlets', count(f.outlets)],
    ['Total spins', count(f.spinsTotal)],
    ['Most possible winners', count(f.maxWinners)],
    ['Gifts in stock', count(f.freeGifts)],
    ['Start', c.startAt ? formatISTDateTime(c.startAt) : 'Not set'],
    ['End', c.endAt ? formatISTDateTime(c.endAt) : 'Not set'],
  ];
  return (
    <>
      <dl aria-label="What will be switched on" className="divide-y divide-gray-100 rounded-lg border border-gray-200 px-3">
        {facts.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-4 py-1.5">
            <dt>{name}</dt>
            <dd className="text-right font-semibold tabular-nums text-gray-900">{value}</dd>
          </div>
        ))}
      </dl>
      {started && (
        <Notice>
          <p className="font-semibold">Outlets can spin as soon as you press this.</p>
        </Notice>
      )}
      <CannotWin groups={f.unwinnable} />
      <div>
        <p className="font-medium text-gray-900">What can no longer change:</p>
        <ul className="list-disc pl-5">
          <li>{started ? 'The start date, from now on.' : 'The start date, once the campaign has started.'}</li>
          <li>An outlet’s tier and zone, after its first spin.</li>
          <li>The campaign code, from now on.</li>
        </ul>
      </div>
    </>
  );
}

/** Asks the API first how many winners would lose their gift, and shows that before anything can be confirmed. */
function CloseDialog({ store, onCancel, onClosed }: { store: RecordStore<Detail>; onCancel: () => void; onClosed: (note: React.ReactNode) => void }) {
  const { campaign: c, totals, runFacts } = store.data;
  const [notSent, setNotSent] = useState(0);
  const [atRisk, setAtRisk] = useState<number | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string>();
  const [understood, setUnderstood] = useState(false);
  const ended = c.state === 'STOPPED';

  /** How many lost their gift is said by the closed notice above it. */
  const closedNote = (lost: number, shown: number | null) =>
    `The campaign is closed.${shown !== null && !ended && shown !== lost ? ` Just before, ${plural(shown, 'winner')} had not chosen a gift; that number changed in the meantime.` : ''}`;
  /** Without `confirm` the API closes nothing: it answers with the number of winners at risk. */
  const ask = async () => {
    const r = await store.write((d) => setupApi.close(d.campaign.id, { version: d.campaign.version }));
    if (!r) return;
    if (r.ok) onClosed(closedNote(r.data.forfeited, null));
    else if (r.failure.kind === 'confirm') {
      setAtRisk(r.failure.unchosenWinners ?? totals.unchosenWinners);
      setNotSent(r.failure.chosenNotSubmitted ?? runFacts.chosenNotSubmitted);
    } else setFailure(r.failure);
  };
  useEffect(() => {
    void ask();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the dialog opens
  }, []);
  const close = async () => {
    if (!reason.trim()) return setReasonError('Give a reason for closing the campaign.');
    setReasonError(undefined);
    setFailure(null);
    const r = await store.write((d) => setupApi.close(d.campaign.id, { version: d.campaign.version, confirm: true, reason: reason.trim() }));
    if (!r) return;
    if (r.ok) onClosed(closedNote(r.data.forfeited, atRisk));
    else setFailure(r.failure);
  };
  const reload = async () => {
    const r = await store.reload();
    if (!r) return;
    if (!r.ok) return setFailure(r.failure);
    // The reply to our own close was lost, or someone else closed it.
    if (r.data.campaign.closedAt) return onClosed(closedNote(r.data.campaign.closedForfeited ?? 0, null));
    setFailure(null);
    setAtRisk(null);
    setUnderstood(false);
    await ask();
  };

  const losers = ended ? (totals.claims.FORFEITED ?? 0) : atRisk;
  return (
    <ConfirmDialog
      title="Close this campaign for good?"
      description={ended ? 'It has already stopped at its end date. Closing records that it is finished.' : 'Closing is final. Spinning, gift choice and claim details stop at once, and it can never be opened again.'}
      confirmText="Close for good"
      destructive
      busy={store.busy}
      disabled={atRisk === null || (!!losers && !understood)}
      onConfirm={() => void close()}
      onCancel={onCancel}
    >
      {atRisk === null && !failure && <p role="status">Counting the winners who would lose their gift…</p>}
      {atRisk !== null && (
        <div data-testid="close-count" className="space-y-3">
          {losers ? (
            <Notice>
              <p className="text-base font-semibold">
                {plural(losers, 'winner')} {ended ? 'had not chosen a gift and lost it' : `${losers === 1 ? 'has' : 'have'} not chosen a gift yet and will lose it`}.
              </p>
              <label className="flex min-h-9 items-center gap-2">
                <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
                I understand that {losers === 1 ? 'this winner gets' : 'these winners get'} no gift.
              </label>
            </Notice>
          ) : (
            <p className="font-medium">No winner is waiting to choose a gift.</p>
          )}
          {notSent > 0 && (
            <Notice>
              <DetailsNotSent n={notSent} when={ended ? 'stopped' : 'close'} />
            </Notice>
          )}
        </div>
      )}
      <TextField label="Reason (kept in the history)" required value={reason} onChange={setReason} error={reasonError} maxLength={500} />
      {failure && atRisk === null ? (
        <ErrorBox message={`Couldn't count the winners who would lose their gift, so nothing was closed. ${failureText(failure)}`} onRetry={() => void reload()} />
      ) : (
        <FailureBox failure={failure} title="Not closed" busy={store.busy} onReload={() => void reload()} />
      )}
    </ConfirmDialog>
  );
}
