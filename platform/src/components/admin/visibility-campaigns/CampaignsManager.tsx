'use client';

/**
 * Visibility CAMPAIGNS management (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens") — one surface used by BOTH:
 *   - the CLIENT_ADMIN page /admin/visibility-campaigns, and
 *   - the Gifsy "Campaigns" tab inside /admin/visibility (an assumed GIFSY_ADMIN).
 * List → create / open a campaign (details, outlets, photo form, history).
 *
 * Renders NOTHING campaign-related unless the tenant's campaigns switch is on (useVisibilityCampaignsOn — the same
 * rule the backend applies); a tenant without it (Bajaj) gets a plain "not turned on" note and no request is made.
 */

import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useVisibilityCampaignsOn } from '@/lib/visibility-campaigns-gate';
import type { CampaignDto } from '@/lib/visibility-campaigns';
import { CampaignList } from './CampaignList';
import { CampaignEditor } from './CampaignEditor';
import { CampaignDetail } from './CampaignDetail';

type View = { kind: 'list' } | { kind: 'create' } | { kind: 'detail'; id: string };

export const CAMPAIGNS_OFF_TEXT = 'Visibility campaigns are not turned on for this client.';

export function CampaignsManager() {
  const { ready, on } = useVisibilityCampaignsOn();
  const [view, setView] = useState<View>({ kind: 'list' });

  if (!ready) {
    return (
      <div className="py-16" data-testid="campaigns-settings-loading" aria-busy="true">
        <div className="mx-auto h-4 w-48 rounded bg-gray-100 animate-pulse" />
      </div>
    );
  }
  if (!on) {
    return (
      <p data-testid="campaigns-off" className="text-sm text-gray-600 bg-white rounded-2xl border border-gray-100 px-4 py-6 text-center">
        {CAMPAIGNS_OFF_TEXT}
      </p>
    );
  }

  if (view.kind === 'create') {
    return (
      <div className="space-y-3">
        <button type="button" onClick={() => setView({ kind: 'list' })} className="flex items-center gap-1 text-xs text-gray-600 hover:text-gray-800">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden /> All campaigns
        </button>
        <h2 className="text-base font-bold text-gray-900">New campaign</h2>
        <p className="text-xs text-gray-500">
          The campaign&apos;s photo form starts as a copy of the client&apos;s photo form — you can change it after creating.
        </p>
        <CampaignEditor
          onSaved={(c: CampaignDto) => setView({ kind: 'detail', id: c.id })}
          onCancel={() => setView({ kind: 'list' })}
        />
      </div>
    );
  }
  if (view.kind === 'detail') {
    return <CampaignDetail key={view.id} campaignId={view.id} onBack={() => setView({ kind: 'list' })} />;
  }
  return <CampaignList onOpen={(id) => setView({ kind: 'detail', id })} onCreate={() => setView({ kind: 'create' })} />;
}

export default CampaignsManager;
