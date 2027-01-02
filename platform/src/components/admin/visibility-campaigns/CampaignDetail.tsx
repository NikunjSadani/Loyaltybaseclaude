'use client';

/**
 * One campaign: header (status, months, outlets, photo form version) + lifecycle actions allowed for its status
 * (End now — live; Archive — scheduled; Un-archive — archived) + tabs Details / Outlets / Photo form / History.
 * Every refusal is the server's own words (an un-archive clash names the outlets + other campaigns).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { isIdentityChanged } from '@/lib/page-identity';
import { currentIstMonth } from '@/lib/visibility-report';
import { formatCampaignMonth as monthLabel, formatCampaignMonthRange as monthRangeLabel } from '@/lib/visibility-campaigns-shared';
import { visibilityCampaignsApi, type CampaignDto, type CampaignWriteFailure } from '@/lib/visibility-campaigns';
import { ErrorBlock, LoadingBlock, RefusalNote, StatusBadge, outletsText } from './campaign-ui';
import { CampaignEditor } from './CampaignEditor';
import { CampaignOutlets } from './CampaignOutlets';
import { CampaignFormPanel } from './CampaignFormPanel';
import { CampaignHistory } from './CampaignHistory';

type Tab = 'details' | 'outlets' | 'form' | 'history';
const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'details', label: 'Details' },
  { key: 'outlets', label: 'Outlets' },
  { key: 'form', label: 'Photo form' },
  { key: 'history', label: 'History' },
];

type Action = 'end' | 'archive' | 'unarchive';

export const UNSAVED_FORM_TEXT = 'You have unsaved photo form changes — leave without saving?';
export const UNSAVED_DETAILS_TEXT = 'You have unsaved changes to this campaign’s details — leave without saving?';

export function CampaignDetail({
  campaignId, onBack, onDirtyChange,
}: {
  campaignId: string;
  onBack: () => void;
  /** Whether this campaign has unsaved edits (details or photo form) — the caller guards its own exits with it. */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [campaign, setCampaign] = useState<CampaignDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('details');
  // Unsaved edits on the Details tab / the Photo form tab — ask before leaving that tab or the campaign.
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const tabDirty = (t: Tab) => (t === 'details' && detailsDirty) || (t === 'form' && formDirty);
  /** True when it is fine to leave the current tab (nothing unsaved, or the admin said leave). */
  const leaveTabOk = () => !tabDirty(tab) || window.confirm(tab === 'form' ? UNSAVED_FORM_TEXT : UNSAVED_DETAILS_TEXT);
  const selectTab = (next: Tab) => {
    if (next === tab) return;
    if (!leaveTabOk()) return;
    if (tab === 'form') setFormDirty(false);
    if (tab === 'details') setDetailsDirty(false);
    setTab(next);
  };
  const back = () => { if (!leaveTabOk()) return; onBack(); };
  const dirty = detailsDirty || formDirty;
  const dirtyCb = useRef(onDirtyChange);
  dirtyCb.current = onDirtyChange;
  useEffect(() => { dirtyCb.current?.(dirty); }, [dirty]);
  useEffect(() => () => { dirtyCb.current?.(false); }, []);
  const [busy, setBusy] = useState<Action | null>(null);
  const [refusal, setRefusal] = useState<CampaignWriteFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const r = await visibilityCampaignsApi.get(campaignId);
    setLoading(false);
    if (r.success) setCampaign(r.data.campaign);
    else if (!isIdentityChanged(r)) setError(r.error || "Couldn't load this campaign.");
  }, [campaignId]);
  useEffect(() => { void load(); }, [load]);

  const changed = (c: CampaignDto) => { setCampaign(c); setHistoryKey((k) => k + 1); };

  const act = async (a: Action) => {
    if (!campaign || busy) return;
    const question =
      a === 'end'
        ? `End "${campaign.name}" after ${monthLabel(currentIstMonth())}? Reps can still capture its outlets until the end of this month; nothing is asked of them after that.`
        : a === 'archive'
          ? `Archive "${campaign.name}"? It has not started, so no rep has captured it. You can un-archive it before its start month.`
          : `Un-archive "${campaign.name}"?`;
    // The action reloads the details from the server — unsaved edits there would be lost, so say so.
    const lost = tab === 'details' && detailsDirty ? '\n\nYour unsaved changes to the details will be lost.' : '';
    if (!window.confirm(question + lost)) return;
    setBusy(a);
    setRefusal(null);
    setNotice(null);
    const r = a === 'end'
      ? await visibilityCampaignsApi.endNow(campaign.id)
      : a === 'archive'
        ? await visibilityCampaignsApi.archive(campaign.id)
        : await visibilityCampaignsApi.unarchive(campaign.id);
    setBusy(null);
    if (r.success) {
      changed(r.data.campaign);
      setNotice(a === 'end' ? `Ends after ${monthLabel(r.data.campaign.endMonth)}.` : a === 'archive' ? 'Campaign archived.' : 'Campaign un-archived.');
    } else if (!isIdentityChanged(r)) {
      setRefusal(r);
    }
  };

  if (loading && !campaign) return <LoadingBlock label="Loading campaign" />;
  if (error || !campaign) {
    return (
      <div className="space-y-2">
        <button type="button" onClick={onBack} className="flex items-center gap-1 text-xs text-gray-600 hover:text-gray-800">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden /> All campaigns
        </button>
        <ErrorBlock message={error ?? "Couldn't load this campaign."} onRetry={() => void load()} retrying={loading} />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="campaign-detail">
      <button type="button" onClick={back} className="flex items-center gap-1 text-xs text-gray-600 hover:text-gray-800">
        <ArrowLeft className="w-3.5 h-3.5" aria-hidden /> All campaigns
      </button>

      <div className="bg-white border border-gray-200 rounded-xl p-4 flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-gray-900">{campaign.name}</h2>
            <StatusBadge status={campaign.status} label={campaign.statusLabel} />
          </div>
          <p className="text-xs text-gray-600">
            {monthRangeLabel(campaign.startMonth, campaign.endMonth)} · {outletsText(campaign.outletCount)} ·{' '}
            {campaign.formVersion != null
              ? `Photo form version ${campaign.formVersion}`
              : <span className="text-red-600">Photo form not published — reps cannot capture</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {campaign.status === 'LIVE' && (
            <ActionButton label="End now" busy={busy === 'end'} disabled={!!busy} onClick={() => void act('end')} danger />
          )}
          {campaign.status === 'SCHEDULED' && (
            <ActionButton label="Archive" busy={busy === 'archive'} disabled={!!busy} onClick={() => void act('archive')} danger />
          )}
          {campaign.status === 'ARCHIVED' && (
            <ActionButton label="Un-archive" busy={busy === 'unarchive'} disabled={!!busy} onClick={() => void act('unarchive')} />
          )}
        </div>
      </div>

      {refusal && <RefusalNote error={refusal.error} clashes={refusal.clashes} totalClashes={refusal.totalClashes} testId="campaign-action-refusal" />}
      {notice && <p role="status" className="text-xs text-green-700">{notice}</p>}

      {/* Same pattern as the /admin/visibility tabs: plain buttons, the open one aria-pressed. */}
      <div className="flex gap-1 border-b border-gray-200 overflow-x-auto" role="group" aria-label="Campaign sections">
        {TABS.map((t) => (
          <button key={t.key} type="button" aria-pressed={tab === t.key} onClick={() => selectTab(t.key)}
            className={`shrink-0 px-4 py-2 text-sm font-medium border-b-2 -mb-px ${tab === t.key ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {/* Keyed on updatedAt: any change (save, End now, un-archive) re-seeds the fields from the server's values. */}
      {tab === 'details' && (
        <CampaignEditor key={`${campaign.id}-${campaign.updatedAt}`} campaign={campaign} onDirtyChange={setDetailsDirty}
          onSaved={(c) => { changed(c); setRefusal(null); setNotice('Campaign saved.'); }} />
      )}
      {tab === 'outlets' && <CampaignOutlets campaign={campaign} onCampaignChange={changed} />}
      {tab === 'form' && (
        <CampaignFormPanel campaign={campaign} onDirtyChange={setFormDirty}
          onPublished={() => { void load(); setHistoryKey((k) => k + 1); }} />
      )}
      {tab === 'history' && <CampaignHistory campaignId={campaign.id} refreshKey={historyKey} />}
    </div>
  );
}

function ActionButton({ label, busy, disabled, onClick, danger }: { label: string; busy: boolean; disabled: boolean; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border disabled:opacity-50 ${danger ? 'border-red-300 text-red-600' : 'border-gray-300 text-gray-700'}`}>
      {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />}
      {busy ? 'Working…' : label}
    </button>
  );
}
