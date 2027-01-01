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

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useVisibilityCampaignsOn } from '@/lib/visibility-campaigns-gate';
import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard';
import type { CampaignDto } from '@/lib/visibility-campaigns';
import { CampaignList } from './CampaignList';
import { CampaignEditor } from './CampaignEditor';
import { CampaignDetail } from './CampaignDetail';

type View = { kind: 'list' } | { kind: 'create' } | { kind: 'detail'; id: string };

export const CAMPAIGNS_OFF_TEXT = 'Visibility campaigns are not turned on for this client.';
/** Asked before leaving the campaign screens (a link, Back, reload, the outer Visibility tabs) with unsaved edits. */
export const UNSAVED_CAMPAIGN_TEXT = 'You have unsaved campaign changes — leave without saving?';
export const UNSAVED_NEW_CAMPAIGN_TEXT = 'This new campaign has not been created yet — leave without saving?';

export function CampaignsManager({ onDirtyChange }: {
  /** Whether any campaign screen has unsaved edits — the host page (the /admin/visibility tabs) guards its exits. */
  onDirtyChange?: (dirty: boolean) => void;
} = {}) {
  const { ready, on } = useVisibilityCampaignsOn();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [createDirty, setCreateDirty] = useState(false);
  const [detailDirty, setDetailDirty] = useState(false);
  const dirty = on && ((view.kind === 'create' && createDirty) || (view.kind === 'detail' && detailDirty));
  // Reload / close / in-app links / browser Back → asked first while anything is unsaved.
  useUnsavedChangesGuard(dirty, UNSAVED_CAMPAIGN_TEXT);
  const dirtyCb = useRef(onDirtyChange);
  dirtyCb.current = onDirtyChange;
  useEffect(() => { dirtyCb.current?.(dirty); }, [dirty]);
  useEffect(() => () => { dirtyCb.current?.(false); }, []);

  const toList = () => { setCreateDirty(false); setDetailDirty(false); setView({ kind: 'list' }); };

  if (!ready) {
    return (
      <div className="py-16" data-testid="campaigns-settings-loading" role="status" aria-live="polite" aria-busy="true">
        <div className="mx-auto h-4 w-48 rounded bg-gray-100 animate-pulse" aria-hidden />
        <span className="sr-only">Loading…</span>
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
        <button type="button"
          onClick={() => { if (createDirty && !window.confirm(UNSAVED_NEW_CAMPAIGN_TEXT)) return; toList(); }}
          className="flex items-center gap-1 text-xs text-gray-600 hover:text-gray-800">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden /> All campaigns
        </button>
        <h2 className="text-base font-bold text-gray-900">New campaign</h2>
        <p className="text-xs text-gray-500">
          The campaign&apos;s photo form starts as a copy of the client&apos;s photo form — you can change it after creating.
        </p>
        <CampaignEditor
          onDirtyChange={setCreateDirty}
          onSaved={(c: CampaignDto) => { setCreateDirty(false); setView({ kind: 'detail', id: c.id }); }}
          // Cancel is an explicit "discard" — no second question.
          onCancel={toList}
        />
      </div>
    );
  }
  if (view.kind === 'detail') {
    // CampaignDetail asks before its own Back when its tab has unsaved edits.
    return <CampaignDetail key={view.id} campaignId={view.id} onBack={toList} onDirtyChange={setDetailDirty} />;
  }
  return <CampaignList onOpen={(id) => setView({ kind: 'detail', id })} onCreate={() => setView({ kind: 'create' })} />;
}

export default CampaignsManager;
