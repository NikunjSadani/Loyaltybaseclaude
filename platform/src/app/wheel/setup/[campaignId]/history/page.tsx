'use client';

/** /wheel/setup/[campaignId]/history — who changed what and when. Filters are in the address bar: `?group=&outlet=&page=`. */
import React, { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { count, plural, readPage } from '../../../results/_lib/results-text';
import { CampaignScreen } from '../../_components/campaign-screen';
import { HistoryList } from '../../_components/history-list';
import { failureText, SelectField, TextField } from '../../_components/setup-ui';
import { useFetch } from '../../_lib/hooks';
import { HISTORY_GROUPS, queryOf, type HistoryGroup } from '../../_lib/records-api';
import { groupText } from '../../_lib/records-text';
import { paths, setupApi, type Entry } from '../../_lib/setup-api';

export default function SetupHistoryPage() {
  return <CampaignScreen tab="History">{({ data }) => <History campaignId={data.campaign.id} />}</CampaignScreen>;
}

function History({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const group = HISTORY_GROUPS.find((g) => g === params.get('group')) ?? null;
  const outlet = params.get('outlet');
  const page = readPage(params);
  const [chosen, setChosen] = useState<Entry | null>(null);
  const [revision, setRevision] = useState(0);
  const go = (to: { group: HistoryGroup | null; outlet: string | null }, n = 1) => router.push(paths.history(campaignId, queryOf({ ...to, page: n > 1 ? n : null })), { scroll: false });

  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-3">
        <SelectField
          className="max-w-sm"
          label="What was changed"
          empty="Everything"
          value={group ?? ''}
          onChange={(g) => go({ group: (g || null) as HistoryGroup | null, outlet })}
          options={HISTORY_GROUPS.map((g) => [g, groupText(g)])}
        />
        {outlet ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-gray-700">
            <p className="min-w-0 break-words">Only {chosen?.id === outlet ? <strong>{chosen.name}</strong> : 'the outlet you chose'} is shown.</p>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => go({ group, outlet: null })}>
              Show all outlets
            </Button>
          </div>
        ) : (
          <OutletSearch
            campaignId={campaignId}
            onChoose={(e) => {
              setChosen(e);
              go({ group, outlet: e.id });
            }}
          />
        )}
        <Button type="button" variant="outline" className="min-h-11" onClick={() => setRevision((n) => n + 1)}>
          Check for new entries
        </Button>
      </div>
      <HistoryList campaignId={campaignId} group={group} entryId={outlet} page={page} onPage={(n) => go({ group, outlet }, n)} revision={revision} />
    </div>
  );
}

const SHOWN = 10;

/** The history itself has no text search, so the outlet is looked up in the outlet list first. */
function OutletSearch({ campaignId, onChoose }: { campaignId: string; onChoose: (e: Entry) => void }) {
  const [typed, setTyped] = useState('');
  const [asked, setAsked] = useState('');
  return (
    <div className="space-y-3">
      <form
        role="search"
        aria-label="Find an outlet"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(typed.trim());
        }}
      >
        <TextField className="min-w-0 flex-1 basis-56" label="Only one outlet: its name, outlet ID or mobile" type="search" value={typed} onChange={setTyped} maxLength={100} />
        <Button type="submit" className="min-h-11">
          Find
        </Button>
      </form>
      {asked && <Found key={asked} campaignId={campaignId} q={asked} onChoose={onChoose} />}
    </div>
  );
}

function Found({ campaignId, q, onChoose }: { campaignId: string; q: string; onChoose: (e: Entry) => void }) {
  const { load, retry } = useFetch(q, () => setupApi.outlets(campaignId, queryOf({ q, page: 1, pageSize: SHOWN })));
  if (load.status === 'loading') return <Loading label="Looking for the outlet…" />;
  if (load.status === 'error') return <ErrorBox message={`Couldn't look for the outlet: ${failureText(load.failure)}`} onRetry={retry} />;
  const { items, total } = load.data;
  return (
    <div className="space-y-2">
      <p role="status" className="text-sm text-gray-600">
        {total === 0 ? 'No outlet of this campaign matches.' : `${plural(total, 'outlet')} found. Choose one.`}
        {total > items.length && ` The first ${count(items.length)} are shown: type more to find another.`}
      </p>
      {items.length > 0 && (
        <ul aria-label="Outlets found" className="space-y-2">
          {items.map((e) => (
            <li key={e.id}>
              <button type="button" onClick={() => onChoose(e)} className="min-h-11 w-full break-words rounded-lg border border-gray-300 bg-white px-3 py-2 text-left text-sm text-gray-900 hover:bg-gray-50">
                <span className="font-medium">{e.name}</span>
                <span className="block text-xs text-gray-600">
                  {e.outletCode && `ID ${e.outletCode} · `}
                  {e.mobile || 'No usable mobile'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
