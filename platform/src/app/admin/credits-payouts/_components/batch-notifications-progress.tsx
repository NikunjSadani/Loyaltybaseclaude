'use client';

/**
 * Outlet-notification progress for a confirmed credit batch (incident 2026-12-23).
 *
 * The confirm no longer sends WhatsApp / SMS inside the request — it queues one message per outlet and returns as soon
 * as the money is committed; Gifsy's background sender delivers them (a few hundred a minute). This panel polls
 * GET /api/admin/credits/batches/:id/notifications and shows sent / failed / skipped / waiting until nothing is left,
 * then a final summary. Failed and skipped outlets are listed with the reason and downloadable (no silent pass-through).
 */
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Download, Loader2, MessageCircle } from 'lucide-react';
import { jsonToSheetSafe } from '@/lib/xlsx-safe';
import { downloadBlob } from '@/lib/download';

export interface NotificationItem {
  kind: string;
  recipient: string | null;
  phoneLast4: string | null;
  reason: string | null;
}

interface Counts {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
}

export interface BatchNotificationsSummary extends Counts {
  done: boolean;
  tracked: boolean;
  status?: string;
  channels: ('WHATSAPP' | 'SMS')[];
  byKind: Record<string, Counts>;
  failures: NotificationItem[];
  skippedItems: NotificationItem[];
  oldestPendingAt: string | null;
}

/** Poll timing — mutable only so tests can run fast. */
export const NOTIFY_POLL = { intervalMs: 4000, errorIntervalMs: 8000, slowAfterMs: 5 * 60_000 };

const KIND_LABEL: Record<string, string> = {
  POINTS_CREDITED: 'Points credited',
  POINTS_DEDUCTED: 'Points deducted (app notice)',
};

/** "WhatsApp messages" / "SMS messages" / "WhatsApp/SMS messages" / "app notifications" — what is actually being sent. */
export function channelNoun(channels: ('WHATSAPP' | 'SMS')[]): string {
  const wa = channels.includes('WHATSAPP');
  const sms = channels.includes('SMS');
  if (wa && sms) return 'WhatsApp/SMS messages';
  if (wa) return 'WhatsApp messages';
  if (sms) return 'SMS messages';
  return 'app notifications';
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

function readSummary(body: unknown): BatchNotificationsSummary | null {
  const d = (body as { success?: boolean; data?: unknown })?.data as Partial<BatchNotificationsSummary> | undefined;
  if (!d || typeof d.total !== 'number') return null;
  return {
    total: d.total,
    sent: Number(d.sent ?? 0),
    failed: Number(d.failed ?? 0),
    skipped: Number(d.skipped ?? 0),
    pending: Number(d.pending ?? 0),
    done: !!d.done,
    tracked: d.tracked ?? d.total > 0,
    status: d.status,
    channels: Array.isArray(d.channels) ? d.channels : [],
    byKind: d.byKind && typeof d.byKind === 'object' ? d.byKind : {},
    failures: Array.isArray(d.failures) ? d.failures : [],
    skippedItems: Array.isArray(d.skippedItems) ? d.skippedItems : [],
    oldestPendingAt: typeof d.oldestPendingAt === 'string' ? d.oldestPendingAt : null,
  };
}

export function BatchNotificationsProgress({
  batchId,
  batchCode,
  /** Upload screen right after confirm: the headline starts with "Confirmed —". */
  justConfirmed = false,
}: {
  batchId: string;
  batchCode: string;
  justConfirmed?: boolean;
}) {
  const [summary, setSummary] = useState<BatchNotificationsSummary | null>(null);
  const [loadError, setLoadError] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    const schedule = (ms: number) => {
      timer.current = setTimeout(load, ms);
    };
    async function load() {
      try {
        const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}/notifications`, { cache: 'no-store' });
        const body = await res.json().catch(() => null);
        const s = res.ok ? readSummary(body) : null;
        if (!alive) return;
        if (!s) throw new Error('bad reply');
        setSummary(s);
        setLoadError(false);
        if (!s.done) schedule(NOTIFY_POLL.intervalMs);
      } catch {
        if (!alive) return;
        // Never silent: say we couldn't read the progress, and keep trying.
        setLoadError(true);
        schedule(NOTIFY_POLL.errorIntervalMs);
      }
    }
    load();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [batchId]);

  function downloadList() {
    if (!summary) return;
    const rows = [
      ...summary.failures.map((f) => ({ Result: 'FAILED', ...itemRow(f) })),
      ...summary.skippedItems.map((f) => ({ Result: 'NOT SENT', ...itemRow(f) })),
    ];
    import('xlsx').then((XLSX) => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, jsonToSheetSafe(rows), 'Messages not delivered');
      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
      downloadBlob(
        new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        `${batchCode}-messages-not-delivered.xlsx`,
      );
    });
  }

  if (!summary) {
    return (
      <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-left" data-testid="batch-notifications" role="status">
        <p className="text-xs text-gray-600 flex items-center gap-2">
          {loadError ? (
            <>
              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
              Couldn&apos;t load the outlet message progress — trying again. The credits themselves are confirmed.
            </>
          ) : (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading outlet message progress…
            </>
          )}
        </p>
      </div>
    );
  }

  if (!summary.tracked) {
    return (
      <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-left" data-testid="batch-notifications">
        <p className="text-xs text-gray-600">
          No outlet message tracking for this batch — it was confirmed before message tracking was added (or credited no outlet).
        </p>
      </div>
    );
  }

  const credited = summary.byKind.POINTS_CREDITED;
  const outlets = credited?.total ?? summary.total;
  const noun = channelNoun(summary.channels);
  const finished = summary.sent + summary.failed + summary.skipped;
  const pct = summary.total > 0 ? Math.round((finished / summary.total) * 100) : 100;
  const slow =
    !summary.done &&
    summary.oldestPendingAt !== null &&
    Date.now() - new Date(summary.oldestPendingAt).getTime() > NOTIFY_POLL.slowAfterMs;
  const problems = summary.failed + summary.skipped;
  const tone = summary.done ? (summary.failed > 0 ? 'amber' : 'emerald') : 'blue';
  const box =
    tone === 'amber' ? 'border-amber-200 bg-amber-50' : tone === 'emerald' ? 'border-emerald-200 bg-emerald-50' : 'border-blue-200 bg-blue-50';

  const headline = summary.done
    ? `${justConfirmed ? 'Confirmed — ' : ''}${noun} finished: ${plural(summary.sent, 'sent', 'sent')}` +
      `${summary.failed ? ` · ${plural(summary.failed, 'failed', 'failed')}` : ''}` +
      `${summary.skipped ? ` · ${plural(summary.skipped, 'not sent', 'not sent')}` : ''}`
    : `${justConfirmed ? 'Confirmed — s' : 'S'}ending ${noun} to ${plural(outlets, 'outlet')}`;

  return (
    <div className={`rounded-xl border px-4 py-3 text-left space-y-2 ${box}`} data-testid="batch-notifications">
      <p className="text-sm font-semibold text-gray-900 flex items-center gap-2" aria-live="polite" data-testid="batch-notifications-headline">
        {summary.done ? (
          summary.failed > 0 ? <AlertTriangle className="w-4 h-4 text-amber-500" /> : <CheckCircle className="w-4 h-4 text-emerald-600" />
        ) : (
          <MessageCircle className="w-4 h-4 text-blue-600" />
        )}
        {headline}
      </p>

      {!summary.done && (
        <>
          <div
            className="h-2 rounded-full bg-white/70 overflow-hidden"
            role="progressbar"
            aria-label={`${noun} progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <div className="h-full bg-blue-500 transition-all" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-xs text-gray-700" data-testid="batch-notifications-counts">
            {plural(summary.sent, 'sent', 'sent')} · {plural(summary.failed, 'failed', 'failed')} ·{' '}
            {plural(summary.skipped, 'not sent', 'not sent')} · {plural(summary.pending, 'waiting', 'waiting')}
          </p>
          <p className="text-xs text-gray-600">
            The credits are already in the wallets. Messages go out in the background (they start within about a minute) —
            you can leave this page; progress is also shown on Payout Status.
          </p>
        </>
      )}

      {slow && (
        <p className="text-xs text-amber-800" role="alert">
          This is taking longer than expected — some messages have been waiting over 5 minutes. If the numbers don&apos;t move,
          tell Gifsy (batch {batchCode}).
        </p>
      )}

      {loadError && (
        <p className="text-xs text-amber-800">Couldn&apos;t refresh the progress just now — trying again.</p>
      )}

      {Object.keys(summary.byKind).length > 1 && (
        <ul className="text-xs text-gray-700 list-disc pl-4">
          {Object.entries(summary.byKind).map(([k, c]) => (
            <li key={k}>
              {KIND_LABEL[k] ?? k}: {c.sent} sent · {c.failed} failed · {c.skipped} not sent{c.pending ? ` · ${c.pending} waiting` : ''}
            </li>
          ))}
        </ul>
      )}

      {problems > 0 && (
        <div className="bg-white/80 border border-amber-200 rounded-lg overflow-hidden" data-testid="batch-notifications-problems">
          <div className="px-3 py-2 border-b border-amber-100 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-amber-800">
              {summary.failed > 0 && `${plural(summary.failed, 'message')} failed`}
              {summary.failed > 0 && summary.skipped > 0 && ' · '}
              {summary.skipped > 0 && `${plural(summary.skipped, 'outlet')} not messaged`}
            </p>
            <button
              type="button"
              onClick={downloadList}
              className="flex items-center gap-1 text-xs text-amber-800 underline hover:no-underline"
            >
              <Download className="w-3.5 h-3.5" /> Download list
            </button>
          </div>
          <ul className="divide-y divide-amber-100 max-h-52 overflow-y-auto">
            {[...summary.failures.map((f) => ({ f, failed: true })), ...summary.skippedItems.map((f) => ({ f, failed: false }))]
              .slice(0, 20)
              .map(({ f, failed }, i) => (
                <li key={i} className="px-3 py-1.5">
                  <p className="text-xs font-medium text-gray-800">
                    {failed ? 'Failed' : 'Not sent'} · {f.recipient ?? 'Unknown outlet'}
                    {f.phoneLast4 ? ` · ••••${f.phoneLast4}` : ''}
                  </p>
                  <p className="text-xs text-amber-700">{f.reason ?? 'No reason recorded'}</p>
                </li>
              ))}
          </ul>
          {problems > 20 && (
            <p className="px-3 py-1.5 text-xs text-amber-700">…and {(problems - 20).toLocaleString('en-IN')} more — use Download list.</p>
          )}
        </div>
      )}
    </div>
  );
}

function itemRow(f: NotificationItem): Record<string, string> {
  return {
    Message: KIND_LABEL[f.kind] ?? f.kind,
    Outlet: f.recipient ?? '',
    'Mobile (last 4)': f.phoneLast4 ?? '',
    Reason: f.reason ?? '',
  };
}
