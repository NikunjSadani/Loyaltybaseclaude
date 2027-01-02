'use client';

/** /wheel/setup/[campaignId]/messages — every message to the outlets, why one was not sent, and sending it again. */
import React, { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { Empty } from '../../../results/_components/results-ui';
import { count, plural, readPage } from '../../../results/_lib/results-text';
import { CampaignScreen } from '../../_components/campaign-screen';
import { MessageRow, useResend } from '../../_components/message-row';
import { SendWaiting } from '../../_components/send-waiting';
import { failureText, PageButtons, SelectField } from '../../_components/setup-ui';
import { useFetch, useKept } from '../../_lib/hooks';
import { MESSAGE_KINDS, queryOf, recordsApi, type MessageKind, type MessagePage, type MessageStatus } from '../../_lib/records-api';
import { kindText, NOT_DELIVERED_TEXT, statusText, WAITING_STATE } from '../../_lib/records-text';
import { paths } from '../../_lib/setup-api';

export default function SetupMessagesPage() {
  return <CampaignScreen tab="Messages">{({ data }) => <Messages campaignId={data.campaign.id} />}</CampaignScreen>;
}

const PAGE_SIZE = 50;
/** QUEUED is shown as its two parts. "Not delivered" is a part of "Sent". The API has its own filter for each. */
type Shown = Exclude<MessageStatus, 'QUEUED'> | 'WAITING' | 'NOT_CONFIRMED' | 'NOT_DELIVERED';
const SHOWN: Shown[] = ['WAITING', 'NOT_CONFIRMED', 'SENT', 'NOT_DELIVERED', 'FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'];
const FILTER: Partial<Record<Shown, Record<string, string>>> = { WAITING: { status: 'QUEUED', tried: 'false' }, NOT_CONFIRMED: { status: 'QUEUED', tried: 'true' }, NOT_DELIVERED: { delivery: 'FAILED' } };
const COUNT = { WAITING: 'waiting', NOT_CONFIRMED: 'notConfirmed', NOT_DELIVERED: 'notDelivered' } as const;
const filterOf = (s: Shown) => FILTER[s] ?? { status: s };
const countKey = (s: Shown) => (s in COUNT ? COUNT[s as keyof typeof COUNT] : (s as MessageStatus));
const shownText = (s: Shown) => (s === 'NOT_DELIVERED' ? NOT_DELIVERED_TEXT : s === 'WAITING' ? WAITING_STATE : statusText(s === 'NOT_CONFIRMED' ? 'QUEUED' : s));
interface Filters {
  status: Shown | null;
  kind: MessageKind | null;
}
const apiFilter = ({ status, kind }: Filters) => ({ ...(status && filterOf(status)), kind });

function Messages({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const status = SHOWN.find((s) => ['status', 'tried', 'delivery'].every((name) => params.get(name) === ((filterOf(s) as Record<string, string>)[name] ?? null))) ?? null;
  const kind = MESSAGE_KINDS.find((k) => k === params.get('kind')) ?? null;
  const page = readPage(params);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const query = queryOf({ ...apiFilter({ status, kind }), page, pageSize: PAGE_SIZE });
  const { load: latest, retry } = useFetch(`${revision} ${query}`, () => recordsApi.messages(campaignId, query));
  const { load, refreshing } = useKept(latest, query);
  const resend = useResend(campaignId, refresh);
  const go = (f: Filters, n = 1) => router.push(paths.messages(campaignId, queryOf({ ...apiFilter(f), page: n > 1 ? n : null })), { scroll: false });

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">Messages the wheel sent, or tried to send, to the outlets. All times are India time.</p>
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
        <SelectField className="flex-1 basis-40" label="Status" empty="Any" value={status ?? ''} onChange={(v) => go({ status: (v || null) as Filters['status'], kind })} options={SHOWN.map((s) => [s, shownText(s)])} />
        <SelectField className="flex-1 basis-40" label="Message" empty="Any" value={kind ?? ''} onChange={(v) => go({ status, kind: (v || null) as Filters['kind'] })} options={MESSAGE_KINDS.map((k) => [k, kindText(k)])} />
        <Button type="button" variant="outline" className="min-h-11" loading={refreshing} onClick={refresh}>
          Refresh
        </Button>
      </div>
      <SendWaiting campaignId={campaignId} revision={revision} onAnswer={refresh} />
      {resend.outcome}
      {load.status === 'loading' && <Loading label="Loading messages…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the messages: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && (
        <>
          <Counts counts={load.data.counts} status={status} onStatus={(s) => go({ status: s, kind })} />
          {load.data.items.length > 0 ? (
            <>
              <p role="status" className="text-sm text-gray-600">
                {plural(load.data.total, 'message')}, newest first.
              </p>
              <ul aria-label="Messages" className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
                {load.data.items.map((m) => (
                  <MessageRow key={m.id} message={m} resend={resend} />
                ))}
              </ul>
              <PageButtons page={page} pages={Math.ceil(load.data.total / PAGE_SIZE)} onPage={(n) => go({ status, kind }, n)} />
            </>
          ) : load.data.total > 0 ? (
            <Empty title={`Page ${count(page)} is past the end of this list`}>
              <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={() => go({ status, kind })}>
                Go to the first page
              </Button>
            </Empty>
          ) : status || kind ? (
            <Empty title="No messages match your filters">
              <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={() => go({ status: null, kind: null })}>
                Clear the filters
              </Button>
            </Empty>
          ) : (
            <Empty title="No messages yet" />
          )}
        </>
      )}
      {resend.dialog}
    </div>
  );
}

/** Press a figure to see only those messages; press it again to see all. */
function Counts({ counts, status, onStatus }: { counts: MessagePage['counts']; status: Shown | null; onStatus: (s: Shown | null) => void }) {
  return (
    <div role="group" aria-label="Messages by status" className="flex flex-wrap gap-2">
      {SHOWN.map((s) => (
        <button
          key={s}
          type="button"
          aria-pressed={s === status}
          onClick={() => onStatus(s === status ? null : s)}
          className={cn('min-h-11 rounded-full border px-3 text-sm tabular-nums', s === status ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700')}
        >
          {/* They are part of "Sent", and said so, because the figures would not add up. */}
          {s === 'NOT_DELIVERED' ? `Sent, but not delivered (${count(counts.notDelivered ?? 0)})` : `${shownText(s)} (${count(counts[countKey(s)] ?? 0)})`}
        </button>
      ))}
    </div>
  );
}
