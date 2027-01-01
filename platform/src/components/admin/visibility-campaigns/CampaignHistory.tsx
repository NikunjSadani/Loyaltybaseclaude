'use client';

/** A campaign's append-only history (newest first): who did what, when, and the before → after of each change. */

import { useCallback, useEffect, useState } from 'react';
import { isIdentityChanged } from '@/lib/page-identity';
import { actorLine } from '@/lib/visibility-audit';
import { formatCampaignCount, formatCampaignMonth, formatCampaignMonthRange } from '@/lib/visibility-campaigns-shared';
import { visibilityCampaignsApi, type CampaignHistoryEvent } from '@/lib/visibility-campaigns';
import { ErrorBlock, LoadingBlock, formatWhen, outletsText } from './campaign-ui';

const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  startMonth: 'Start month',
  endMonth: 'End month',
  instructions: 'Instructions',
  sampleImageKeys: 'Reference images',
  archivedAt: 'Archived',
  archived: 'Archived',
  version: 'Photo form version',
};

const MONTH_RE = /^\d{4}-\d{2}$/;

/** One before / after value in plain words: months worded ("January 2027"), counts grouped, yes / no. */
export function showHistoryValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length === 0 ? 'none' : formatCampaignCount(v.length);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return formatCampaignCount(v);
  if (typeof v === 'string' && MONTH_RE.test(v)) return formatCampaignMonth(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * The flat (non before / after) details an outlets event carries, in plain words — the months as a range, each count
 * grouped. Returns null when the event has none of them.
 */
export function outletEventSummary(action: string, changes: Record<string, unknown>): string | null {
  const c = changes ?? {};
  if (action === 'OUTLETS_ADDED') {
    const parts: string[] = [];
    const from = str(c.fromMonth);
    const to = str(c.toMonth);
    if (from && to) parts.push(`For ${formatCampaignMonthRange(from, to)}`);
    const warn = num(c.addedWithWarning);
    if (warn) parts.push(`${formatCampaignCount(warn)} added with a warning`);
    const refused = num(c.refused);
    if (refused) parts.push(`${formatCampaignCount(refused)} not added`);
    return parts.length ? parts.join(' · ') : null;
  }
  if (action === 'OUTLETS_REMOVED') {
    const cur = str(c.currentMonth);
    const parts: string[] = [];
    const removed = num(c.removed);
    const ended = num(c.endedAtPreviousMonth);
    const keep = num(c.endsAfterThisMonth);
    if (removed != null) parts.push(`${formatCampaignCount(removed)} removed`);
    if (ended != null) parts.push(`${formatCampaignCount(ended)} left from ${cur ? formatCampaignMonth(cur) : 'this month'}`);
    if (keep != null) parts.push(`${formatCampaignCount(keep)} stay in ${cur ? formatCampaignMonth(cur) : 'this month'} and leave from the next month`);
    return parts.length ? parts.join(' · ') : null;
  }
  return null;
}

function ChangeLines({ changes }: { changes: Record<string, unknown> }) {
  const entries = Object.entries(changes ?? {}).filter(([, v]) => v && typeof v === 'object' && ('before' in (v as object) || 'after' in (v as object)));
  if (entries.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5">
      {entries.map(([k, v]) => {
        const c = v as { before?: unknown; after?: unknown };
        return (
          <li key={k} className="text-[11px] text-gray-600">
            {FIELD_LABEL[k] ?? k}: <span className="text-gray-400 line-through">{showHistoryValue(c.before)}</span> → <span className="text-gray-800">{showHistoryValue(c.after)}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function CampaignHistory({ campaignId, refreshKey = 0 }: { campaignId: string; refreshKey?: number }) {
  const [events, setEvents] = useState<CampaignHistoryEvent[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await visibilityCampaignsApi.history(campaignId);
    setLoading(false);
    if (res.success) setEvents(res.data?.events ?? []);
    else if (!isIdentityChanged(res)) setError(res.error || "Couldn't load the campaign history.");
  }, [campaignId]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  if (loading && !events) return <LoadingBlock label="Loading history" />;
  if (error) return <ErrorBlock message={error} onRetry={() => void load()} retrying={loading} />;
  if (!events || events.length === 0) {
    return <p className="text-sm text-gray-500 text-center py-6" data-testid="campaign-history-empty">No history yet.</p>;
  }
  return (
    <ol className="bg-white border border-gray-200 rounded-xl divide-y divide-gray-100" data-testid="campaign-history">
      {events.map((e) => {
        const summary = outletEventSummary(e.action, e.changes);
        return (
          <li key={e.id} className="px-4 py-2.5" data-testid={`campaign-history-event-${e.id}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-xs font-medium text-gray-800">
                {e.actionLabel}
                {e.outletCount != null && <span className="text-gray-500 font-normal"> · {outletsText(e.outletCount)}</span>}
              </p>
              <p className="text-[11px] text-gray-500">{actorLine(e.actor?.name, e.actor?.role)} · {formatWhen(e.createdAt)}</p>
            </div>
            {summary && <p className="text-[11px] text-gray-600 mt-0.5">{summary}</p>}
            <ChangeLines changes={e.changes} />
            {e.outletCodes && e.outletCodes.length > 0 && (
              <p className="text-[11px] text-gray-500 mt-0.5 font-mono break-words">
                {e.outletCodes.slice(0, 30).join(', ')}{e.outletCodes.length > 30 ? ` …and ${formatCampaignCount(e.outletCodes.length - 30)} more` : ''}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
