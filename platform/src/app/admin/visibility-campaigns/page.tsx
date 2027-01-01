'use client';

/**
 * /admin/visibility-campaigns — the CLIENT_ADMIN's Visibility campaigns screen (list, create/edit, outlets, photo
 * form, history). Shows only a "not turned on" note for a tenant without the campaigns switch (Bajaj) — the nav entry
 * (lane C) is hidden there too, via useVisibilityCampaignsOn.
 */

import { Flag } from 'lucide-react';
import { CampaignsManager } from '@/components/admin/visibility-campaigns/CampaignsManager';

export default function VisibilityCampaignsPage() {
  return (
    <div className="space-y-5 fade-in">
      <div>
        <h1 className="text-lg font-bold text-gray-900 flex items-center gap-2">
          <Flag className="w-5 h-5 text-[var(--brand-primary)]" aria-hidden /> Visibility campaigns
        </h1>
        <p className="text-xs text-gray-500">
          Choose which outlets reps photograph each month, for how long, and with which photo form.
        </p>
      </div>
      <CampaignsManager />
    </div>
  );
}
