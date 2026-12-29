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
import { failureText, PageButtons, SelectField } from '../../_components/setup-ui';
import { useFetch } from '../../_lib/hooks';
import { MESSAGE_KINDS, MESSAGE_STATUSES, queryOf, recordsApi, type MessageKind, type MessagePage, type MessageStatus } from '../../_lib/records-api';
import { kindText, statusText } from '../../_lib/records-text';
import { paths } from '../../_lib/setup-api';

export default function SetupMessagesPage() {
  return <CampaignScreen tab="Messages">{({ data }) => <Messages campaignId={data.campaign.id} />}</CampaignScreen>;
}

const PAGE_SIZE = 50;
interface Filters {
  status: MessageStatus | null;
  kind: MessageKind | null;
}

function Messages({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const status = MESSAGE_STATUSES.find((s) => s === params.get('status')) ?? null;
  const kind = MESSAGE_KINDS.find((k) => k === params.get('kind')) ?? null;
  const page = readPage(params);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const query = queryOf({ status, kind, page, pageSize: PAGE_SIZE });
  const { load, retry } = useFetch(`${revision} ${query}`, () => recordsApi.messages(campaignId, query));
  const resend = useResend(campaignId, refresh);
  const go = (f: Filters, n = 1) => router.push(paths.messages(campaignId, queryOf({ ...f, page: n > 1 ? n : null })), { scroll: false });

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">Messages the wheel sent, or tried to send, to the outlets. All times are India time.</p>
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
        <SelectField className="flex-1 basis-40" label="Status" empty="Any" value={status ?? ''} onChange={(v) => go({ status: (v || null) as Filters['status'], kind })} options={MESSAGE_STATUSES.map((s) => [s, statusText(s)])} />
        <SelectField className="flex-1 basis-40" label="Message" empty="Any" value={kind ?? ''} onChange={(v) => go({ status, kind: (v || null) as Filters['kind'] })} options={MESSAGE_KINDS.map((k) => [k, kindText(k)])} />
        <Button type="button" variant="outline" className="min-h-11" onClick={refresh}>
          Refresh
        </Button>
      </div>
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
function Counts({ counts, status, onStatus }: { counts: MessagePage['counts']; status: MessageStatus | null; onStatus: (s: MessageStatus | null) => void }) {
  return (
    <div role="group" aria-label="Messages by status" className="flex flex-wrap gap-2">
      {MESSAGE_STATUSES.map((s) => (
        <button
          key={s}
          type="button"
          aria-pressed={s === status}
          onClick={() => onStatus(s === status ? null : s)}
          className={cn('min-h-11 rounded-full border px-3 text-sm tabular-nums', s === status ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700')}
        >
          {statusText(s)} ({count(counts[s] ?? 0)})
        </button>
      ))}
    </div>
  );
}
