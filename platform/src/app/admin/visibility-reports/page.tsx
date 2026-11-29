'use client';

/**
 * Tenant Visibility (POSM) page for the CLIENT ADMIN — two tabs (no new sidebar item):
 *
 *   - Reports : read-only month-wise report (VISIBILITY-POSM-DESIGN.md D15 + §17). The backend `report/tenant[/outlets]`
 *               routes are @Roles('CLIENT_ADMIN') (a MIS_USER gets a 403 there today). A client admin cannot configure
 *               Visibility or review captures (GIFSY-only), but can view the month report — tiles, breakdowns and the
 *               outlet list behind them — and download their own tenant's Visibility Excel (one window or the whole
 *               month; owner 2026-11-20 — the photo links open via the signed-in /visibility/photo viewer, the export
 *               endpoint pins a client admin to their own clientId). Reads via visibilityReportApi.getReport('tenant').
 *   - Guide   : the Visibility Guide editor (VISIBILITY-GUIDE-DESIGN.md D3 / §7) — FULL edit for the client admin;
 *               every change is audit-logged and applies immediately. Only in PHOTO_APPROVAL mode with Visibility on
 *               (the guide routes 403 otherwise) AND only once a guide row EXISTS for the client (Gifsy created it —
 *               GET /visibility/guide → updatedAt ≠ null), ON or OFF: while off the client admin can still prepare it
 *               (owner 2026-11-29; only Gifsy flips the switch). Clients without a guide (Deoleo) see the page as before.
 *               A failed check shows "Couldn't check the guide · Retry" (never a silently missing tab).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, BookOpen, FileSpreadsheet } from 'lucide-react';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { useAdminSession } from '@/lib/admin-session';
import { VisibilityReportView } from '@/components/admin/VisibilityReportView';
import { VisibilityGuideEditor } from '@/components/admin/VisibilityGuideEditor';
import { confirmLeaveGuide } from '@/components/admin/VisibilityGuideEditorGuard';
import { visibilityGuideApi } from '@/lib/visibility-guide';

type Tab = 'reports' | 'guide';

export default function VisibilityReportsPage() {
  const settings = useGifsySettings();
  const captureMode = settings.visibilityCaptureMode ?? 'PHOTO_APPROVAL';
  const photoMode = settings.visibilityEnabled === true && captureMode === 'PHOTO_APPROVAL';
  const { role } = useAdminSession();
  const [tab, setTab] = useState<Tab>('reports');
  // The client admin gets the Guide tab once a guide row exists for this client — on OR off (Gifsy creates it with the
  // switch; Deoleo / any client without one: no tab, page unchanged). Once shown it stays for the visit.
  const [guideOn, setGuideOn] = useState(false);
  /** U-F8: the overview check failed → say so with Retry instead of silently hiding the tab. */
  const [guideCheckFailed, setGuideCheckFailed] = useState(false);
  const [guideChecking, setGuideChecking] = useState(false);
  const [guideDirty, setGuideDirty] = useState(false);
  const isClientAdmin = role === 'CLIENT_ADMIN';
  const liveRef = useRef(true);
  const checkGuide = useCallback(async () => {
    setGuideCheckFailed(false);
    setGuideChecking(true);
    try {
      const res = await visibilityGuideApi.getOverview();
      if (!liveRef.current) return;
      if (!res.success) setGuideCheckFailed(true);
      else if (res.data.updatedAt !== null) setGuideOn(true);
    } catch {
      if (liveRef.current) setGuideCheckFailed(true);
    } finally {
      if (liveRef.current) setGuideChecking(false);
    }
  }, [liveRef]);
  useEffect(() => {
    liveRef.current = true;
    if (photoMode && isClientAdmin) void checkGuide();
    return () => { liveRef.current = false; };
  }, [photoMode, isClientAdmin, checkGuide, liveRef]);
  const guideAvailable = photoMode && guideOn;
  const selectTab = (next: Tab) => {
    if (next === tab) return;
    if (tab === 'guide' && !confirmLeaveGuide(guideDirty)) return;
    if (tab === 'guide') setGuideDirty(false);
    setTab(next);
  };

  // The report/tenant routes are CLIENT_ADMIN-only — say so plainly instead of showing a generic 403.
  if (role && role !== 'CLIENT_ADMIN') {
    return (
      <div className="space-y-5 fade-in">
        <h1 className="text-lg font-bold text-gray-900 flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-[var(--brand-primary)]" /> Visibility Reports
        </h1>
        <p data-testid="visibility-reports-client-admin-only" className="text-sm text-gray-600 bg-white rounded-2xl border border-gray-100 px-4 py-6">
          Visibility reports are available to client admins.
        </p>
      </div>
    );
  }

  const activeTab: Tab = guideAvailable ? tab : 'reports';

  return (
    <div className="space-y-5 fade-in">
      <div>
        <h1 className="text-lg font-bold text-gray-900 flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-[var(--brand-primary)]" /> Visibility Reports
        </h1>
        <p className="text-xs text-gray-500">
          {activeTab === 'guide'
            ? 'What your reps should photograph each month, and what reviewers check against.'
            : 'Read-only monthly POSM coverage for your tenant — pick a month, tap any number to see the outlets.'}
        </p>
      </div>

      {photoMode && !guideAvailable && guideCheckFailed && (
        <p role="status" data-testid="guide-check-error" className="flex flex-wrap items-center gap-2 text-xs text-amber-800">
          Couldn&apos;t check the guide
          <span aria-hidden>·</span>
          <button type="button" className="font-medium underline disabled:opacity-50" disabled={guideChecking} onClick={() => void checkGuide()}>
            {guideChecking ? 'Retrying…' : 'Retry'}
          </button>
        </p>
      )}

      {guideAvailable && (
        <div className="flex gap-1 border-b border-gray-200 overflow-x-auto">
          {([
            { key: 'reports' as const, label: 'Reports', Icon: BarChart3 },
            { key: 'guide' as const, label: 'Guide', Icon: BookOpen },
          ]).map(({ key, label, Icon }) => (
            <button key={key} type="button" onClick={() => selectTab(key)} aria-pressed={activeTab === key}
              className={`flex shrink-0 items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${activeTab === key ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
              <Icon className="w-4 h-4" aria-hidden /> {label}
            </button>
          ))}
        </div>
      )}

      {activeTab === 'guide' ? (
        <VisibilityGuideEditor audience="client" onDirtyChange={setGuideDirty} />
      ) : captureMode === 'AMOUNT_UPLOAD' ? (
        // Per-window PHOTO_APPROVAL coverage is not meaningful in amount-upload mode (there
        // are no photo captures / windows) — the record of truth is OutletVisibilityRecord,
        // exported from the GIFSY admin bulk-upload surface (D3).
        <div
          data-testid="visibility-reports-amount-upload"
          className="flex flex-col items-center gap-2 py-12 text-center text-gray-500 bg-white rounded-2xl border border-gray-100"
        >
          <FileSpreadsheet className="h-8 w-8 text-gray-300" />
          <p className="text-sm font-medium text-gray-600">Amount-upload mode</p>
          <p className="text-xs text-gray-400 max-w-sm">
            Your organization records visibility via the back-office monthly Excel upload, so there is
            no per-window photo coverage to report here. Visibility records are exported from the
            bulk-upload surface.
          </p>
        </div>
      ) : (
        <VisibilityReportView variant="tenant" />
      )}
    </div>
  );
}
