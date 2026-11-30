'use client';

/**
 * Shared bits of the WP-W7 staff screens (dashboard + transactions): the campaign picker driven by /scratch/me, the
 * loud error box, the "closed" banner and the /me loading / error states. Built from components/ui (D24 restyle via
 * the shell's `.scratch-theme` wrapper — no edits to components/ui/*).
 */
import React, { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { pickCampaignId, recallCampaign, rememberPortalCampaign, useScratchMe, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{message}</div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="py-10 text-center text-sm text-gray-500" role="status">
      <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
      {label}
    </div>
  );
}

export function ClosedBanner({ reason, what }: { reason: string | null; what: string }) {
  return (
    <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
      <Lock className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>
        {reason ?? 'This campaign is closed.'} {what}
      </span>
    </div>
  );
}

/**
 * Resolves /scratch/me + the chosen campaign. Renders the loading / error / "no campaign" states itself and calls
 * `children(me, campaign, picker)` once there is a campaign to show.
 */
export function WithScratchCampaign({
  children,
}: {
  children: (me: ScratchMe, campaign: ScratchMeCampaign, picker: React.ReactNode) => React.ReactNode;
}) {
  const state = useScratchMe();
  const [campaignId, setCampaignId] = useState('');
  const campaigns = state.status === 'ready' ? state.me.campaigns : null;

  useEffect(() => {
    if (!campaigns) return;
    setCampaignId((cur) => (cur && campaigns.some((c) => c.id === cur) ? cur : pickCampaignId(campaigns, recallCampaign())));
  }, [campaigns]);

  if (state.status === 'loading') return <Loading label="Loading your scratch cards…" />;
  if (state.status === 'error') return <ErrorBox message={`Couldn't load your scratch-card profile: ${state.message}`} onRetry={state.retry} />;
  const me = state.me;
  if (me.campaigns.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No campaign yet</CardTitle>
          <CardDescription>
            There is no scratch-card campaign for this brand yet.
            {me.kind === 'GIFSY' ? ' Create one under Setup.' : ' Your Gifsy account manager sets it up.'}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const campaign = me.campaigns.find((c) => c.id === campaignId);
  if (!campaign) return <Loading label="Loading…" />;
  const picker = (
    <label className="flex w-full min-w-0 flex-col text-sm text-gray-700 sm:w-auto">
      Campaign
      <select
        aria-label="Campaign"
        className="mt-1 w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm sm:w-auto"
        value={campaign.id}
        onChange={(e) => {
          setCampaignId(e.target.value);
          rememberPortalCampaign(e.target.value);
        }}
      >
        {me.campaigns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} ({LIVE_STATE_LABEL[c.liveState]})
          </option>
        ))}
      </select>
    </label>
  );
  return <>{children(me, campaign, picker)}</>;
}
