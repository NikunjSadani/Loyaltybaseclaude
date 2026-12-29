'use client';

/** The frame of every screen of one campaign: loads it fresh, then shows its name, state, dates and tabs. */
import React, { useEffect } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../scratch/_components/scratch-shared';
import { LINK, StateBadge } from '../../results/_components/results-ui';
import { campaignDates } from '../../results/_lib/results-text';
import { summaryPath } from '../../results/_lib/results-api';
import { useFetch, useRecord, type RecordStore } from '../_lib/hooks';
import { paths, SETUP_PATH, setupApi, type Detail } from '../_lib/setup-api';
import { failureText, focusSection } from './setup-ui';

const TABS = [
  ['Campaign', paths.campaign],
  ['Tiers and gifts', paths.tiers],
  ['Outlets', (id: string) => paths.outlets(id)],
  ['Add outlets', paths.add],
  ['Previous uploads', paths.uploads],
  ['Messages', (id: string) => paths.messages(id)],
  ['History', (id: string) => paths.history(id)],
] as const;
export type SetupTab = (typeof TABS)[number][0];

export function CampaignScreen({ tab, children }: { tab: SetupTab; children: (store: RecordStore<Detail>, stopped: boolean) => React.ReactNode }) {
  const { campaignId } = useParams<{ campaignId: string }>();
  const { load, retry } = useFetch(campaignId, () => setupApi.campaign(campaignId));
  if (load.status === 'ready') {
    return (
      <Loaded key={campaignId} initial={load.data} tab={tab}>
        {children}
      </Loaded>
    );
  }
  return (
    <div className="space-y-4">
      <Back />
      {load.status === 'loading' ? <Loading label="Loading the campaign…" /> : <ErrorBox message={`Couldn't load the campaign: ${failureText(load.failure)}`} onRetry={retry} />}
    </div>
  );
}

const Back = () => (
  <Link href={SETUP_PATH} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
    ← All campaigns in setup
  </Link>
);

function Loaded({ initial, tab, children }: { initial: Detail; tab: SetupTab; children: (store: RecordStore<Detail>, stopped: boolean) => React.ReactNode }) {
  const store = useRecord(initial, (known) => setupApi.campaign(known.campaign.id));
  const c = store.data.campaign;
  // A "fix this" link may point at a part of the screen that exists only now.
  useEffect(() => focusSection(window.location.hash.slice(1)), []);
  return (
    <div className="space-y-5">
      <div>
        <Back />
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="break-words text-xl font-semibold text-gray-900">{c.name}</h1>
          <StateBadge state={c.state} closedAt={c.closedAt} />
        </div>
        <p className="mt-1 text-sm text-gray-600">{campaignDates(c)} (India time)</p>
        <Link href={summaryPath(c.id)} className={cn(LINK, 'inline-flex min-h-9 items-center text-sm')}>
          See the results
        </Link>
      </div>
      {/* On a phone the tabs take a second line: every one, and the open one, is always in view. */}
      <nav aria-label="Campaign setup" className="flex flex-wrap gap-x-1 border-b border-gray-200">
        {TABS.map(([name, href]) => (
          <Link
            key={name}
            href={href(c.id)}
            aria-current={name === tab ? 'page' : undefined}
            className={cn(
              'flex min-h-11 shrink-0 items-center border-b-2 px-3 text-sm',
              name === tab ? 'border-[var(--brand-primary)] font-semibold text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900',
            )}
          >
            {name}
          </Link>
        ))}
      </nav>
      {children(store, c.state === 'STOPPED')}
    </div>
  );
}
