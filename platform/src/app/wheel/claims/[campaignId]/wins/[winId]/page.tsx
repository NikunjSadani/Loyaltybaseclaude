'use client';

/**
 * /wheel/claims/[campaignId]/wins/[winId] — one claim: check it, correct it, send its gift, and everything that happened to it.
 * The address carries the queue it was opened from, for the way back and for "next claim".
 */
import React, { useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../../scratch/_components/scratch-shared';
import { LINK, Mobile } from '../../../../results/_components/results-ui';
import { outletPath } from '../../../../results/_lib/results-api';
import { claimText, count } from '../../../../results/_lib/results-text';
import { HistoryList } from '../../../../setup/_components/history-list';
import { MessageRow, useResend } from '../../../../setup/_components/message-row';
import { DoneMessage, failureText, Notice, Section, useBringTo, useMessage, type Done } from '../../../../setup/_components/setup-ui';
import { useFetch, useRecord } from '../../../../setup/_lib/hooks';
import { CheckSection, OtherFiles } from '../../../_components/claim-check';
import { DeliverySection } from '../../../_components/claim-delivery';
import { TaxNotice } from '../../../_components/claims-ui';
import { claimPaths, claimsApi, type ClaimDetail } from '../../../_lib/claims-api';
import { nextClaim, nextStep, queueApiQuery, queueQuery, readQueue, VIEW_TEXT, type QueueFilters } from '../../../_lib/claims-text';

export default function ClaimPage() {
  const { campaignId, winId } = useParams<{ campaignId: string; winId: string }>();
  const queue = readQueue(useSearchParams());
  const { load, retry } = useFetch(`${campaignId} ${winId}`, () => claimsApi.claim(campaignId, winId));
  return (
    <div className="space-y-5">
      <Link href={claimPaths.queue(campaignId, queueQuery(queue))} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
        ← Back to the claims: {VIEW_TEXT[queue.view].tab}
      </Link>
      {load.status === 'loading' && <Loading label="Loading the claim…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load this claim: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && <Claim key={winId} campaignId={campaignId} initial={load.data} queue={queue} />}
    </div>
  );
}

/** Which of the two it was, and when. Null while the campaign can still run. */
function stoppedText({ closedAt, endAt }: Pick<ClaimDetail, 'closedAt' | 'endAt'>): string | null {
  if (closedAt) return `Campaign closed on ${formatISTDateTime(closedAt)}`;
  return endAt && new Date(endAt) <= new Date() ? `Campaign ended on ${formatISTDateTime(endAt)}` : null;
}

const FINAL = ['FORFEITED', 'CANCELLED'];

function Claim({ campaignId, initial, queue }: { campaignId: string; initial: ClaimDetail; queue: QueueFilters }) {
  const store = useRecord(initial, (known) => claimsApi.claim(campaignId, known.winId));
  const c = store.data;
  const stopped = stoppedText(c);
  const [done, setDone] = useMessage<Done & { next: boolean }>();
  const { ref, bring } = useBringTo<HTMLDivElement>();
  const [steps, setSteps] = useState(0);
  const { load, retry } = useFetch(`${steps} ${campaignId} ${queueQuery(queue)}`, () => claimsApi.queue(campaignId, queueApiQuery(queue)));
  const [before, setBefore] = useState<string[] | null>(null);
  if (before === null && load.status === 'ready') setBefore(load.data.items.map((r) => r.winId));
  const [taxRecorded, setTaxRecorded] = useState<boolean | null>(null);
  if (load.status === 'ready' && load.data.campaign.taxRecorded !== taxRecorded) setTaxRecorded(load.data.campaign.taxRecorded);

  const onDone = (d: Done, next: boolean) => {
    setDone({ ...d, next });
    setSteps((n) => n + 1);
    bring();
  };
  /** A message was sent again, but the claim on screen is still the one from before. */
  const [old, setOld] = useState(false);
  const reload = async () => {
    const r = await store.reload();
    setOld(!r?.ok);
  };
  const resend = useResend(campaignId, () => void reload());
  const next = load.status === 'ready' ? nextClaim(c.winId, before ?? [], load.data.items) : null;
  const tab = VIEW_TEXT[queue.view].tab;
  const left = load.status === 'ready' ? load.data.total - (load.data.items.some((r) => r.winId === c.winId) ? 1 : 0) : 0;
  const nextLink = (
    <div role="status" className="text-sm">
      {load.status === 'loading' && <p className="text-gray-600">Looking for the next claim…</p>}
      {load.status === 'ready' &&
        (next ? (
          <Link href={claimPaths.claim(campaignId, next.winId, queueQuery(queue))} className={cn(LINK, 'inline-flex min-h-11 items-center break-words')}>
            Next claim: {next.outletName} →
          </Link>
        ) : (
          <p className="text-gray-700">{left > 0 ? `This page of the list is done; ${count(left)} more in "${tab}". Go back to the claims to see them.` : `No other claim in "${tab}".`}</p>
        ))}
    </div>
  );
  const part = { campaignId, store, onDone };

  return (
    <>
      <div className="space-y-1">
        <h1 className="break-words text-xl font-semibold text-gray-900">{c.outletName}</h1>
        <p className="text-base font-medium text-gray-900">{nextStep(c)}</p>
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
          {done.next && nextLink}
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
        <HistoryList campaignId={campaignId} winId={c.winId} revision={`${c.version} ${c.messages.length}`} />
      </Section>
    </>
  );
}
