'use client';

/**
 * Sends the waiting messages of the whole campaign, call after call, until none waits. One call works for up to a minute. It
 * ends by itself when a call fails or sends nothing, and after the running call when someone presses Stop or leaves the page.
 * Also on a saved delivery upload.
 */
import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { count, plural } from '../../results/_lib/results-text';
import { useFetch } from '../_lib/hooks';
import { recordsApi, type MessagePage } from '../_lib/records-api';
import { paths } from '../_lib/setup-api';
import { DoneNote, failureText, Notice } from './setup-ui';

interface Props {
  campaignId: string;
  /** Start by itself when messages are waiting as the page opens. */
  auto?: boolean;
  /** Counts again when it changes. */
  revision?: number;
  /** After every call, for example to read the list again. */
  onAnswer?: () => void;
}

export function SendWaiting({ campaignId, auto = false, revision = 0, onAnswer }: Props) {
  // Without filters: the call sends every kind.
  const { load, retry } = useFetch(`${campaignId} ${revision}`, () => recordsApi.messages(campaignId, 'pageSize=1'));
  const [known, setKnown] = useState<{ from: MessagePage | null; waiting: number } | null>(null);
  if (load.status === 'ready' && known?.from !== load.data) setKnown({ from: load.data, waiting: load.data.counts.waiting ?? 0 });
  // Once known it stays on screen, so counting again never interrupts a run.
  return (
    <>
      {known && (
        <Sender
          campaignId={campaignId}
          auto={auto}
          waiting={known.waiting}
          onAnswer={(waiting) => {
            setKnown((k) => ({ from: k?.from ?? null, waiting }));
            onAnswer?.();
          }}
          onLost={() => {
            retry();
            onAnswer?.();
          }}
        />
      )}
      {load.status === 'error' && <ErrorBox message={`Couldn't see ${known ? 'how many' : 'if'} messages are still waiting: ${failureText(load.failure)}`} onRetry={retry} />}
    </>
  );
}

interface End {
  ok: boolean;
  title: string;
  text?: string;
  /** The reason is about a message template, which can be put right in the campaign. */
  setUp?: boolean;
}
const aboutTemplate = (reason: string) => /template/i.test(reason);
const LATER = 'The rest go out later, more slowly.';

/** `onLost` = no answer came, so the number that waits has to be read again. */
function Sender({ campaignId, auto, waiting, onAnswer, onLost }: { campaignId: string; auto: boolean; waiting: number; onAnswer: (waiting: number) => void; onLost: () => void }) {
  const [atOnce] = useState(auto && waiting > 0);
  const [running, setRunning] = useState(atOnce);
  const [stopping, setStopping] = useState(false);
  const [end, setEnd] = useState<End | null>(null);
  /** Why some cannot go out, while the others are still being sent. */
  const [blocked, setBlocked] = useState<string | null>(null);
  const looping = useRef(false);
  const stop = useRef(false);
  const here = useRef(true);

  const loop = async () => {
    if (looping.current) return;
    looping.current = true;
    stop.current = false;
    const all = { tried: 0, sent: 0, failed: 0 };
    let result: End | null = null;
    while (!result) {
      const r = await recordsApi.sendWaiting(campaignId);
      // Left the page: no further call.
      if (!here.current) break;
      if (r.ok) {
        all.tried += r.data.tried;
        all.sent += r.data.sent;
        all.failed += r.data.failed;
        onAnswer(r.data.waiting);
      }
      const lost = !r.ok && r.failure.kind === 'unknown';
      if (lost) onLost();
      const unclear = all.tried - all.sent - all.failed;
      const soFar = [
        lost ? `${all.sent > 0 ? `At least ${plural(all.sent, 'message')} sent; the` : 'The'} result of the last try is not known, and it may still be sending for up to a minute.` : `${plural(all.sent, 'message')} sent.`,
        all.failed > 0 && `${plural(all.failed, 'message')} could NOT be sent: each reason is on the Messages page.`,
        unclear > 0 && `For ${plural(unclear, 'message')} the result is not known yet.`,
      ]
        .filter(Boolean)
        .join(' ');
      const left = r.ok ? r.data.leftReason : null;
      setBlocked(left);
      // Not set up: they would not go out later either, so that is not promised.
      if (!r.ok && r.failure.kind === 'refused') result = { ok: false, title: all.tried > 0 ? 'The other messages cannot be sent now' : 'The messages cannot be sent', text: `${all.tried > 0 ? `${soFar} ` : ''}${failureText(r.failure)}`, setUp: aboutTemplate(failureText(r.failure)) };
      else if (r.ok && left && r.data.waiting > 0 && (r.data.sent === 0 || r.data.stopped || stop.current)) result = { ok: false, title: `The sending has stopped. ${plural(r.data.waiting, 'message')} still waiting.`, text: `${soFar} ${left}`, setUp: aboutTemplate(left) };
      else if (!r.ok) result = { ok: false, title: 'The sending has stopped', text: `${failureText(r.failure)} ${soFar} ${LATER}` };
      else if (r.data.waiting === 0) result = { ok: all.failed === 0 && unclear <= 0, title: 'No message is waiting any more.', text: soFar };
      else if (r.data.sent === 0) result = { ok: false, title: `The sending has stopped, because the last try sent nothing. ${plural(r.data.waiting, 'message')} still waiting.`, text: `${soFar} ${LATER}` };
      else if (stop.current) result = { ok: false, title: `Stopped. ${plural(r.data.waiting, 'message')} still waiting.`, text: `${soFar} ${LATER}` };
    }
    looping.current = false;
    if (!result) return;
    setEnd(result);
    setRunning(false);
    setStopping(false);
  };
  const first = useRef(loop);
  useEffect(() => {
    here.current = true;
    if (atOnce) void first.current();
    return () => void (here.current = false);
  }, [atOnce]);

  if (!running && !end && waiting === 0) return null;
  return (
    <div className="space-y-2">
      <div role="status">
        {running && (
          <p className="text-sm font-medium text-gray-900">
            Sending messages: {count(waiting)} still waiting. {stopping ? 'Stopping: this can take up to a minute, and more messages go out until then.' : 'You can leave; the rest go out later, more slowly.'}
          </p>
        )}
        {running && blocked && <p className="break-words text-sm font-medium text-amber-900">{blocked}</p>}
      </div>
      {(running || waiting > 0) && <p className="text-sm text-gray-700">{!running && `${plural(waiting, 'message')} waiting to be sent. `}This sends every waiting message of the campaign, whatever it is about.</p>}
      {end?.ok && (
        <DoneNote>
          {end.title} {end.text}
        </DoneNote>
      )}
      {end && !end.ok && (
        <div role="alert">
          <Notice>
            <p className="font-semibold">{end.title}</p>
            <p className="break-words">{end.text}</p>
            {end.setUp && (
              <Link href={`${paths.campaign(campaignId)}#messages`} className="inline-block py-1 font-medium underline">
                Open the message templates of this campaign
              </Link>
            )}
          </Notice>
        </div>
      )}
      {/* "Stop" stands beside it, not in its place: a double click must not start and stop at once. */}
      <div className="flex flex-wrap gap-2">
        {(running || waiting > 0) && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={running}
            onClick={() => {
              if (looping.current) return;
              setEnd(null);
              setRunning(true);
              void loop();
            }}
          >
            Send waiting messages now ({count(waiting)})
          </Button>
        )}
        {running && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={stopping}
            onClick={() => {
              stop.current = true;
              setStopping(true);
            }}
          >
            Stop sending
          </Button>
        )}
      </div>
    </div>
  );
}
