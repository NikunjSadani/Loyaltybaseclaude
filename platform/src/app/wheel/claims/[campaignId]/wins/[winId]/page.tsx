'use client';

/**
 * /wheel/claims/[campaignId]/wins/[winId] — one claim: check it, correct it, send its gift, and everything that happened to it.
 * The address carries the queue it was opened from, for the way back and for "next claim".
 */
import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../../scratch/_components/scratch-shared';
import { LINK, Mobile } from '../../../../results/_components/results-ui';
import { outletPath } from '../../../../results/_lib/results-api';
import { claimText, plural } from '../../../../results/_lib/results-text';
import { HistoryList } from '../../../../setup/_components/history-list';
import { MessageRow, useResend } from '../../../../setup/_components/message-row';
import { DoneMessage, failureText, Notice, Section, useBringTo, useMessage, useUnsaved } from '../../../../setup/_components/setup-ui';
import { useFetch, useRecord } from '../../../../setup/_lib/hooks';
import { CheckSection, OtherFiles } from '../../../_components/claim-check';
import { DeliverySection } from '../../../_components/claim-delivery';
import { useDesk, type ClaimDone } from '../../../_components/claim-parts';
import { TaxNotice } from '../../../_components/claims-ui';
import { claimPaths, claimsApi, type ClaimDetail } from '../../../_lib/claims-api';
import { afterQuery, claimQuery, nextStep, queueQuery, readQueue, readSince, viewText, type QueueFilters } from '../../../_lib/claims-text';

export default function ClaimPage() {
  const { campaignId, winId } = useParams<{ campaignId: string; winId: string }>();
  const params = useSearchParams();
  const queue = readQueue(params);
  const { load, retry } = useFetch(`${campaignId} ${winId}`, () => claimsApi.claim(campaignId, winId));
  return (
    <div className="space-y-5">
      <Link href={claimPaths.queue(campaignId, queueQuery(queue))} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
        ← Back to the claims: {viewText(queue.view, load.status === 'ready' && stoppedText(load.data) !== null).tab}
      </Link>
      {load.status === 'loading' && <Loading label="Loading the claim…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load this claim: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && <Claim key={winId} campaignId={campaignId} initial={load.data} queue={queue} since={readSince(params)} />}
    </div>
  );
}

/** Which of the two it was, and when. Null while the campaign can still run. */
function stoppedText({ closedAt, endAt }: Pick<ClaimDetail, 'closedAt' | 'endAt'>): string | null {
  if (closedAt) return `Campaign closed on ${formatISTDateTime(closedAt)}`;
  return endAt && new Date(endAt) <= new Date() ? `Campaign ended on ${formatISTDateTime(endAt)}` : null;
}

const FINAL = ['FORFEITED', 'CANCELLED'];

function Claim({ campaignId, initial, queue, since }: { campaignId: string; initial: ClaimDetail; queue: QueueFilters; since?: string }) {
  const store = useRecord(initial, (known) => claimsApi.claim(campaignId, known.winId));
  const c = store.data;
  const stopped = stoppedText(c);
  const [done, setDone] = useMessage<ClaimDone>();
  const { ref, bring } = useBringTo<HTMLDivElement>();
  const [steps, setSteps] = useState(0);
  // Before any step the server finds the place of this claim by itself. After one, the claim may have left the list.
  const place = since ?? (steps > 0 && queue.view !== 'ALL' ? initial.waitingSince : undefined);
  const { load, retry } = useFetch(`${steps} ${campaignId} ${queueQuery(queue)}`, () => claimsApi.queue(campaignId, afterQuery(queue, initial.winId, place)));
  const [taxRecorded, setTaxRecorded] = useState<boolean | null>(null);
  if (load.status === 'ready' && load.data.campaign.taxRecorded !== taxRecorded) setTaxRecorded(load.data.campaign.taxRecorded);

  const { desk, dialog } = useDesk();
  // Leaving now would hide whether it was saved.
  useUnsaved(store.busy);
  // Also after "Next claim": a screen reader starts at the new claim, not at the top of the page.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  const onDone = (d: ClaimDone) => {
    setDone(d);
    setSteps((n) => n + 1);
    bring();
  };
  /** A message was sent again, but the claim on screen is still the one from before. */
  const [old, setOld] = useState(false);
  const reload = async () => {
    const r = await store.reload();
    setOld(!r?.ok);
  };
  const resend = useResend(campaignId, (sentAgain) => {
    const kind = c.messages.find((m) => m.id === sentAgain)?.kind;
    const solved = kind && done?.unsent[kind];
    if (done && solved) setDone({ ...done, notes: done.notes?.filter((n) => n !== solved) });
    void reload();
  });
  const next = load.status === 'ready' ? load.data.items.at(0) : undefined;
  const { tab } = viewText(queue.view, stopped !== null);
  const nextLink = (
    <div role="status" className="text-sm">
      {store.busy && <p className="text-gray-600">Please wait. The next claim is offered when this is finished.</p>}
      {!store.busy && load.status === 'loading' && <p className="text-gray-600">Looking for the next claim…</p>}
      {!store.busy &&
        load.status === 'ready' &&
        (next ? (
          <Link href={claimPaths.claim(campaignId, next.winId, claimQuery(queue, next))} className={cn(LINK, 'inline-flex min-h-11 items-center break-words')}>
            Next claim: {next.outletName} →
          </Link>
        ) : (
          <p className="text-gray-700">{load.data.total > 0 ? `End of the list: no claim comes after this one in "${tab}". It has ${plural(load.data.total, 'claim')} now; go back to the claims to see ${load.data.total === 1 ? 'it' : 'them'}.` : `End of the list: no claim is left in "${tab}".`}</p>
        ))}
    </div>
  );
  const part = { campaignId, store, onDone, desk };

  return (
    <>
      <div className="space-y-1">
        <h1 ref={heading} tabIndex={-1} className="scroll-mt-28 break-words text-xl font-semibold text-gray-900">{c.outletName}</h1>
        <p className="text-base font-medium text-gray-900">{nextStep(c, stopped !== null)}</p>
        <p className="break-words text-sm text-gray-600">
          {c.outletCode && `ID ${c.outletCode} · `}
          {c.tierName}, {c.zoneName} · Won on {formatISTDateTime(c.wonAt)}
        </p>
        {stopped && <p className="text-sm font-medium text-gray-900">{stopped}</p>}
        <div className="text-sm">
          <Mobile outlet={{ name: c.outletName, mobile: c.mobile, mobileProblem: c.mobileProblem }} className={cn(LINK, 'inline-flex min-h-9 items-center')} />
        </div>
        <Link href={outletPath(campaignId, c.entryId, 'winners')} className={cn(LINK, 'inline-flex min-h-9 items-center text-sm')}>
          See the outlet and its spins
        </Link>
      </div>

      {done ? (
        <div ref={ref} tabIndex={-1} data-testid="claim-done" className="scroll-mt-28 space-y-3">
          <DoneMessage done={done} />
          {nextLink}
        </div>
      ) : (
        nextLink
      )}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the list this claim is in, so the next claim is not known: ${failureText(load.failure)}`} onRetry={retry} />}

      {c.recheckNeeded && (
        <Notice>
          <p className="font-semibold">Re-check needed: the details changed after the gift was sent.</p>
        </Notice>
      )}
      {c.cancelledAt && (
        <Notice tone="plain">
          Cancelled on {formatISTDateTime(c.cancelledAt)}. Reason: {c.cancelReason ?? 'none recorded'}
        </Notice>
      )}
      {c.claimStatus === 'FORFEITED' && <Notice tone="plain">{claimText(c.claimStatus)}.</Notice>}
      {taxRecorded === false && !FINAL.includes(c.claimStatus) && <TaxNotice campaignId={campaignId} />}

      <CheckSection {...part} />
      <DeliverySection {...part} />
      {dialog}
      <OtherFiles campaignId={campaignId} claim={c} />

      <Section title="Messages to the outlet">
        {resend.outcome}
        {old && <ErrorBox message="The list below could not be loaded again, so it does not show the newest message." onRetry={() => void reload()} />}
        {c.messages.length === 0 ? (
          <p className="text-sm text-gray-600">No message was made for this claim yet.</p>
        ) : (
          <ul aria-label="Messages" className="divide-y divide-gray-100 rounded-lg border border-gray-200">
            {c.messages.map((m) => (
              <MessageRow key={m.id} message={m} resend={resend} hideOutlet />
            ))}
          </ul>
        )}
        {resend.dialog}
      </Section>

      <Section title="History of this claim">
        <HistoryList campaignId={campaignId} winId={c.winId} revision={`${c.version} ${c.messages.length}`} foldViews />
      </Section>
    </>
  );
}
