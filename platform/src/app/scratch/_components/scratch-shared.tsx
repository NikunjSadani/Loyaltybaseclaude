'use client';

/**
 * Shared bits of the WP-W7 staff screens (dashboard + transactions): the campaign picker driven by /scratch/me, the
 * loud error box, the "closed" banner and the /me loading / error states. Built from components/ui (D24 restyle via
 * the shell's `.scratch-theme` wrapper — no edits to components/ui/*).
 */
import React, { useContext } from 'react';
import { AlertTriangle, Loader2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { pickCampaignId, usePortalCampaign, useScratchMe, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { ScratchHeaderCampaignContext } from './scratch-campaign-switch';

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
 * The campaign is the ONE portal choice (usePortalCampaign: `?c=` + remembered + change event), so it always agrees with
 * the header switch. Inside the /scratch shell the header carries the choice and `picker` is null; outside it (a page
 * rendered on its own, e.g. in a unit test) `picker` is the same choice as a select, shown only with 2+ campaigns.
 */
export function WithScratchCampaign({
  children,
}: {
  children: (me: ScratchMe, campaign: ScratchMeCampaign, picker: React.ReactNode) => React.ReactNode;
}) {
  const state = useScratchMe();
  const headerHasChoice = useContext(ScratchHeaderCampaignContext);
  const campaigns = state.status === 'ready' ? state.me.campaigns : null;
  const [campaignId, choose] = usePortalCampaign(campaigns);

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
  const picker = headerHasChoice || me.campaigns.length < 2 ? null : (
    <label className="flex w-full min-w-0 flex-col text-sm text-gray-700 sm:w-auto">
      Campaign
      <select
        aria-label="Campaign"
        className="mt-1 w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm sm:w-auto"
        value={campaign.id}
        onChange={(e) => choose(e.target.value)}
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

/**
 * For a page that loads its OWN campaign list (Redeem: held cards per club; Allocate: its allocation view): the campaign
 * comes from the ONE portal choice (header `?c=` / remembered). If that campaign isn't in this page's list, the page
 * falls back the same way the header does (first live, else first) — and `notice` says so in plain words, so the page
 * never silently shows a different campaign from the header.
 */
export function usePageCampaign<T extends { id: string; name: string; live: boolean }>(
  list: T[] | null,
): { id: string; campaign: T | null; notice: string | null } {
  const [id, , requested] = usePortalCampaign(list);
  const meState = useScratchMe();
  const campaign = (list && list.find((c) => c.id === id)) ?? null;
  let notice: string | null = null;
  if (campaign && meState.status === 'ready' && meState.me.campaigns.length > 0) {
    const headerId = pickCampaignId(meState.me.campaigns, requested);
    if (headerId && headerId !== campaign.id) {
      const header = meState.me.campaigns.find((c) => c.id === headerId);
      notice = `${header ? `“${header.name}”` : 'The campaign chosen at the top'} isn't available on this screen — showing “${campaign.name}” instead.`;
    }
  }
  return { id, campaign, notice };
}

/** The plain-words "showing a different campaign" note for usePageCampaign (amber, never hidden). */
export function CampaignFallbackNote({ notice }: { notice: string | null }) {
  if (!notice) return null;
  return (
    <div role="status" data-testid="campaign-fallback" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>{notice}</span>
    </div>
  );
}
