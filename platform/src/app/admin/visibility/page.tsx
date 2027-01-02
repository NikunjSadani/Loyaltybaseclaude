'use client';

/**
 * Admin Visibility (POSM) — the GIFSY_ADMIN capture-management surface
 * (VISIBILITY-POSM-DESIGN.md). REPLACES the dead fake photo-approval queue
 * (local-state mutation + hardcoded fraud log).
 *
 * MODE-BRANCHED on the tenant's `visibilityCaptureMode` (D3):
 *   - PHOTO_APPROVAL → the in-app photo-capture programme (five tabs):
 *       - Config   : VisibilityConfigEditor  (per-tenant scope / frequency / levels / geo-fence)
 *       - Form     : VisibilityFormBuilder    (versioned capture form; camera instruction + sample)
 *       - Captures : VisibilityCaptureQueue   (real approve / reject queue)
 *       - Report   : VisibilityReportView     (per-window coverage + Excel export)
 *       - Guide    : VisibilityGuideEditor    (monthly "what to photograph" guide; VISIBILITY-GUIDE-DESIGN.md)
 *       - Campaigns: CampaignsManager         (ONLY when the tenant's campaigns switch is on — VISIBILITY-CAMPAIGNS-DESIGN.md)
 *   - AMOUNT_UPLOAD → the back-office Excel bulk-upload surface
 *       (VisibilityAmountUploadPanel — records into OutletVisibilityRecord).
 *
 * GIFSY-only (enforced by ./layout.tsx). The master `visibilityEnabled` switch gates the
 * whole surface here so a tenant with Visibility OFF sees nothing to manage.
 */

import { useState } from 'react';
import { Settings2, ClipboardList, Camera, BarChart3, BookOpen, Flag } from 'lucide-react';
import { useVisibilityCampaignsOn } from '@/lib/visibility-campaigns-gate';
import { CampaignsManager, UNSAVED_CAMPAIGN_TEXT } from '@/components/admin/visibility-campaigns/CampaignsManager';
import { useGifsySettings, useGifsySettingsReady } from '@/lib/gifsy-settings';
import { VisibilityConfigEditor } from '@/components/admin/VisibilityConfigEditor';
import { VisibilityFormBuilder } from '@/components/admin/VisibilityFormBuilder';
import { VisibilityCaptureQueue } from '@/components/admin/VisibilityCaptureQueue';
import { VisibilityReportView } from '@/components/admin/VisibilityReportView';
import { VisibilityAmountUploadPanel } from '@/components/admin/VisibilityAmountUploadPanel';
import { VisibilityGuideEditor } from '@/components/admin/VisibilityGuideEditor';
import { confirmLeaveGuide } from '@/components/admin/VisibilityGuideEditorGuard';

type Tab = 'config' | 'form' | 'captures' | 'report' | 'guide' | 'campaigns';

const TABS: { key: Tab; label: string; Icon: typeof Settings2 }[] = [
  { key: 'config',   label: 'Config',   Icon: Settings2 },
  { key: 'form',     label: 'Form',     Icon: Camera },
  { key: 'captures', label: 'Captures', Icon: ClipboardList },
  { key: 'report',   label: 'Report',   Icon: BarChart3 },
  // Visibility Guide (VISIBILITY-GUIDE-DESIGN.md §7) — what to photograph each month; display only.
  { key: 'guide',    label: 'Guide',    Icon: BookOpen },
];
// Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens") — ONLY when the tenant's campaigns switch is on.
const CAMPAIGNS_TAB: { key: Tab; label: string; Icon: typeof Settings2 } = { key: 'campaigns', label: 'Campaigns', Icon: Flag };

export default function VisibilityAdminPage() {
  const settings = useGifsySettings();
  const visibilityEnabled = settings.visibilityEnabled === true;
  const captureMode = settings.visibilityCaptureMode ?? 'PHOTO_APPROVAL';
  const [tab, setTab] = useState<Tab>('config');
  // Unsaved guide edits (or an in-flight guide image upload) — ask before leaving the Guide tab.
  const [guideDirty, setGuideDirty] = useState(false);
  // Unsaved campaign edits (details / photo form / a new campaign) — ask before leaving the Campaigns tab. Only a
  // campaigns tenant ever has that tab, so every other tenant (Bajaj) is unaffected.
  const [campaignsDirty, setCampaignsDirty] = useState(false);
  const selectTab = (next: Tab) => {
    if (next === tab) return;
    if (tab === 'guide' && !confirmLeaveGuide(guideDirty)) return;
    if (tab === 'guide') setGuideDirty(false);
    if (tab === 'campaigns' && campaignsDirty && !window.confirm(UNSAVED_CAMPAIGN_TEXT)) return;
    if (tab === 'campaigns') setCampaignsDirty(false);
    setTab(next);
  };
  // false only while hydrating (settings = SSR defaults, Visibility OFF) — never show the
  // "disabled" note on that default; render a neutral skeleton instead.
  const settingsReady = useGifsySettingsReady();
  const { on: campaignsOn } = useVisibilityCampaignsOn();
  const tabs = campaignsOn ? [...TABS, CAMPAIGNS_TAB] : TABS;
  // The switch can go off while the tab is open (another tab / a save) — fall back to Config, never a blank panel.
  const activeTab: Tab = tab === 'campaigns' && !campaignsOn ? 'config' : tab;

  if (!settingsReady) {
    return (
      <div className="py-20" data-testid="visibility-settings-loading" aria-busy="true">
        <div className="mx-auto h-4 w-48 rounded bg-gray-100 animate-pulse" />
      </div>
    );
  }

  if (!visibilityEnabled) {
    return (
      <div className="text-center py-20">
        <p className="text-gray-500 text-sm">Visibility is disabled for this tenant.</p>
      </div>
    );
  }

  // AMOUNT_UPLOAD (D3): the in-app photo-capture programme does not apply — show the
  // back-office Excel bulk-upload surface instead of the config/form/captures/report tabs.
  if (captureMode === 'AMOUNT_UPLOAD') {
    return (
      <div className="space-y-4 fade-in">
        <div>
          <h1 className="text-lg font-bold text-gray-900">Visibility (POSM)</h1>
          <p className="text-xs text-gray-500">Bulk-upload the monthly visibility records captured off-app.</p>
        </div>
        <VisibilityAmountUploadPanel />
      </div>
    );
  }

  return (
    <div className="space-y-4 fade-in">
      <div>
        <h1 className="text-lg font-bold text-gray-900">Visibility (POSM)</h1>
        <p className="text-xs text-gray-500">Configure the capture programme, review submitted photos, and track coverage.</p>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-gray-200 overflow-x-auto">
        {tabs.map(({ key, label, Icon }) => (
          <button key={key} type="button" onClick={() => selectTab(key)} aria-pressed={activeTab === key}
            className={`flex shrink-0 items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${activeTab === key ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </div>

      {activeTab === 'config' && <VisibilityConfigEditor />}
      {activeTab === 'form' && <VisibilityFormBuilder />}
      {activeTab === 'captures' && <VisibilityCaptureQueue />}
      {activeTab === 'report' && <VisibilityReportView variant="admin" />}
      {activeTab === 'guide' && <VisibilityGuideEditor audience="gifsy" onDirtyChange={setGuideDirty} />}
      {activeTab === 'campaigns' && <CampaignsManager onDirtyChange={setCampaignsDirty} />}
    </div>
  );
}
