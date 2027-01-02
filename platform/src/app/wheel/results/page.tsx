'use client';

/**
 * /wheel/results — the menu's "Results": opens the campaign that is running now, else the most recent one, so sales staff
 * reach today's figures in one tap. Other campaigns are one tap away under "All campaigns".
 */
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { ErrorBox, Loading } from '../../scratch/_components/scratch-shared';
import { Empty, ScopeNotice } from './_components/results-ui';
import { CAMPAIGNS_URL, summaryPath, useLoad, type Campaign, type CampaignsReply } from './_lib/results-api';

/** The list comes newest first. */
function currentCampaign(list: Campaign[]): Campaign | undefined {
  return list.find((c) => c.state === 'LIVE') ?? list.find((c) => c.state === 'PAUSED') ?? list.find((c) => c.state === 'STOPPED') ?? list[0];
}

export default function WheelResultsPage() {
  const router = useRouter();
  const { load, retry } = useLoad<CampaignsReply>(CAMPAIGNS_URL);
  const target = load.status === 'ready' ? currentCampaign(load.data.campaigns)?.id : undefined;
  useEffect(() => {
    if (target) router.replace(summaryPath(target));
  }, [target, router]);

  if (load.status === 'error') return <ErrorBox message={`Couldn't load the campaigns: ${load.message}`} onRetry={retry} />;
  if (load.status === 'loading' || target) return <Loading label="Opening the results…" />;
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold text-gray-900">Results</h1>
      <ScopeNotice scope={load.data.scope} />
      <Empty title="No campaigns yet">
        <p>Results appear here once there is a campaign.</p>
      </Empty>
    </div>
  );
}
