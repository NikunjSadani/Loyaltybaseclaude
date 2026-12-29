'use client';

/**
 * The history of a campaign, or of one win or outlet in it. Also for the claim page:
 * `<HistoryList campaignId winId />` loads and pages by itself; `<HistoryItems items />` only draws.
 */
import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { formatISTDateTime } from '@/lib/ist-date';
import { ErrorBox, Loading } from '../../../scratch/_components/scratch-shared';
import { Empty } from '../../results/_components/results-ui';
import { count } from '../../results/_lib/results-text';
import { useFetch, useKept } from '../_lib/hooks';
import { queryOf, recordsApi, type HistoryGroup, type HistoryItem } from '../_lib/records-api';
import { changeText, groupText, whoText } from '../_lib/records-text';
import { failureText, PageButtons } from './setup-ui';

const PAGE_SIZE = 50;

interface HistoryListProps {
  campaignId: string;
  winId?: string | null;
  entryId?: string | null;
  group?: HistoryGroup | null;
  /** Leave both out and the list keeps its own page. */
  page?: number;
  onPage?: (page: number) => void;
  /** Raise it after a save, and the list loads again. */
  revision?: string | number;
  /** Draws what belongs under one item, for example buttons to open its files. */
  extra?: (item: HistoryItem) => React.ReactNode;
  /** Leave out the "file opened" lines until a person asks for them. */
  foldViews?: boolean;
}

export function HistoryList(props: HistoryListProps) {
  // Another win, outlet or group starts at its own first page.
  return <Pages key={queryOf({ c: props.campaignId, w: props.winId, e: props.entryId, g: props.group })} {...props} />;
}

function Pages({ campaignId, winId, entryId, group, page: asked, onPage, revision = 0, extra, foldViews = false }: HistoryListProps) {
  const [showViews, setShowViews] = useState(false);
  const [own, setOwn] = useState(1);
  const page = asked ?? own;
  const go = onPage ?? setOwn;
  const query = queryOf({ winId, entryId, group, page, pageSize: PAGE_SIZE });
  const { load: latest, retry } = useFetch(`${revision} ${campaignId} ${query}`, () => recordsApi.history(campaignId, query));
  const { load } = useKept(latest, `${campaignId} ${query}`);

  if (load.status === 'loading') return <Loading label="Loading the history…" />;
  if (load.status === 'error') return <ErrorBox message={`Couldn't load the history: ${failureText(load.failure)}`} onRetry={retry} />;
  const { items, total } = load.data;
  if (items.length === 0) {
    return total > 0 ? (
      <Empty title={`Page ${count(page)} is past the end of the history`}>
        <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={() => go(1)}>
          Go to the first page
        </Button>
      </Empty>
    ) : (
      <Empty title="Nothing in the history here" />
    );
  }
  const views = foldViews ? items.filter((h) => h.action === 'PAN_PHOTO_VIEW').length : 0;
  const shown = views > 0 && !showViews ? items.filter((h) => h.action !== 'PAN_PHOTO_VIEW') : items;
  return (
    <div className="space-y-3">
      <p role="status" className="text-sm text-gray-600">
        {count(total)} {total === 1 ? 'entry' : 'entries'}, newest first. All times are India time.
        {shown !== items && ` ${count(views)} of them on this page only say that a file was opened, and ${views === 1 ? 'is' : 'are'} not shown.`}
      </p>
      {views > 0 && (
        <label className="flex min-h-11 items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" checked={showViews} onChange={(e) => setShowViews(e.target.checked)} />
          Show file views ({count(views)})
        </label>
      )}
      {shown.length > 0 && <HistoryItems items={shown} extra={extra} />}
      <PageButtons page={page} pages={Math.ceil(total / PAGE_SIZE)} onPage={go} />
    </div>
  );
}

export function HistoryItems({ items, extra }: { items: HistoryItem[]; extra?: (item: HistoryItem) => React.ReactNode }) {
  return (
    <ol aria-label="History" className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
      {items.map((h) => (
        <li key={h.id} className="space-y-1 px-4 py-3 text-sm text-gray-700">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <p className="min-w-0 break-words font-semibold text-gray-900">{h.actionText || h.action}</p>
            <time dateTime={h.at} className="text-xs text-gray-600">
              {formatISTDateTime(h.at)}
            </time>
          </div>
          {h.subject && <p className="break-words">{h.subject}</p>}
          <p className="break-words text-xs text-gray-600">
            {whoText(h)} · {groupText(h.group)}
          </p>
          {h.reason && <p className="break-words">Reason: {h.reason}</p>}
          {h.changes.length > 0 && (
            <ul aria-label="What changed" className="list-disc space-y-0.5 pl-5">
              {h.changes.map((c, i) => (
                <li key={i} className="whitespace-pre-line break-words">
                  {changeText(c)}
                </li>
              ))}
            </ul>
          )}
          {extra?.(h)}
        </li>
      ))}
    </ol>
  );
}
