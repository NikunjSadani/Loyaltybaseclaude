'use client';

/**
 * The ONE campaign choice of the scratch staff portal, in the shell header (owner item 4, SCRATCH-OLD-VS-NEW-UI §1 —
 * the old app's header CampaignToggle). Backed by the portal store in lib/scratch/me (`?c=` + `scratch.portal.campaign`
 * + a change event), so switching here switches every page that reads it (WithScratchCampaign, and anything else using
 * recallCampaign / usePortalCampaign).
 *
 *   - no campaigns → nothing (the page explains "No campaign yet");
 *   - one campaign → its name as plain text (nothing to choose);
 *   - 2–4 campaigns → segmented buttons from 640 px up, a compact select on phones (tabs don't fit 375 px);
 *   - 5+ campaigns → the select at every width.
 * Closed campaigns stay selectable (read-only screens still show them); their state is written next to the name.
 */
import React from 'react';
import { cn } from '@/lib/utils';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { usePortalCampaign, type ScratchMeCampaign } from '@/lib/scratch/me';

/** True inside the /scratch shell once the header carries the campaign choice — pages then hide their own picker. */
export const ScratchHeaderCampaignContext = React.createContext(false);

/** Most campaigns shown as buttons; more than this → the select. */
export const MAX_CAMPAIGN_TABS = 4;

function stateSuffix(c: ScratchMeCampaign): string {
  return c.live ? '' : ` (${LIVE_STATE_LABEL[c.liveState] ?? 'Closed'})`;
}

export function ScratchCampaignSwitch({ campaigns }: { campaigns: ScratchMeCampaign[] }) {
  const [currentId, choose] = usePortalCampaign(campaigns);
  if (campaigns.length === 0) return null;

  if (campaigns.length === 1) {
    const only = campaigns[0];
    return (
      <p data-testid="scratch-campaign-single" className="min-w-0 truncate text-xs text-gray-600">
        Campaign: <span className="font-semibold text-gray-900">{only.name}</span>
        {stateSuffix(only)}
      </p>
    );
  }

  const tabs = campaigns.length <= MAX_CAMPAIGN_TABS;
  return (
    <div data-testid="scratch-campaign-switch" className="min-w-0">
      {tabs && (
        <div
          role="group"
          aria-label="Campaign"
          className="hidden max-w-full gap-1 overflow-x-auto rounded-[10px] border border-gray-200 bg-gray-100 p-1 sm:inline-flex"
        >
          {campaigns.map((c) => {
            const active = c.id === currentId;
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (!active) choose(c.id);
                }}
                className={cn(
                  'min-h-9 shrink-0 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors',
                  active ? 'bg-[var(--brand-primary)] text-white shadow-sm' : 'text-gray-700 hover:bg-white',
                )}
              >
                {c.name}
                {stateSuffix(c)}
              </button>
            );
          })}
        </div>
      )}
      <label className={cn('flex min-w-0 items-center gap-2 text-xs font-medium text-gray-700', tabs && 'sm:hidden')}>
        <span className="shrink-0">Campaign</span>
        <select
          aria-label="Campaign"
          className="min-h-11 w-full min-w-0 max-w-full rounded-lg border border-gray-300 bg-white px-3 text-sm text-gray-900 sm:min-h-9"
          value={currentId}
          onChange={(e) => choose(e.target.value)}
        >
          {currentId === '' && <option value="">Loading…</option>}
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {stateSuffix(c)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
