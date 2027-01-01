'use client';

/** A campaign's append-only history (newest first): who did what, when, and the before → after of each change. */

import { useCallback, useEffect, useState } from 'react';
import { isIdentityChanged } from '@/lib/page-identity';
import { visibilityCampaignsApi, type CampaignHistoryEvent } from '@/lib/visibility-campaigns';
import { ErrorBlock, LoadingBlock, formatWhen } from './campaign-ui';

const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  startMonth: 'Start month',
  endMonth: 'End month',
  instructions: 'Instructions',
  sampleImageKeys: 'Reference images',
  archivedAt: 'Archived',
};

function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length === 0 ? 'none' : `${v.length}`;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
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
            {FIELD_LABEL[k] ?? k}: <span className="text-gray-400 line-through">{show(c.before)}</span> → <span className="text-gray-800">{show(c.after)}</span>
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
      {events.map((e) => (
        <li key={e.id} className="px-4 py-2.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-xs font-medium text-gray-800">
              {e.actionLabel}
              {e.outletCount != null && <span className="text-gray-500 font-normal"> · {e.outletCount === 1 ? '1 outlet' : `${e.outletCount} outlets`}</span>}
            </p>
            <p className="text-[11px] text-gray-500">{e.actor?.name ?? 'Someone'}{e.actor?.role ? ` (${e.actor.role})` : ''} · {formatWhen(e.createdAt)}</p>
          </div>
          <ChangeLines changes={e.changes} />
          {e.outletCodes && e.outletCodes.length > 0 && (
            <p className="text-[11px] text-gray-500 mt-0.5 font-mono break-words">
              {e.outletCodes.slice(0, 30).join(', ')}{e.outletCodes.length > 30 ? ` …and ${e.outletCodes.length - 30} more` : ''}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}
