'use client';

/**
 * Outlet-notification progress for a confirmed credit batch (incident 2026-12-23).
 *
 * The confirm no longer sends WhatsApp / SMS inside the request — it queues one message per outlet owner and returns as
 * soon as the money is committed; Gifsy's background sender delivers them (about 150 a minute). This panel polls
 * GET /api/admin/credits/batches/:id/notifications (counts + the first 20 problems) and shows sent / failed / not sent /
 * waiting until nothing is left, then a final summary. The full problem list is downloadable (paged endpoint); messages
 * that certainly did not go out can be resent; ones that may have gone out are labelled and never resent.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Download, Loader2, MessageCircle, RotateCcw } from 'lucide-react';
import { jsonToSheetSafe } from '@/lib/xlsx-safe';
import { downloadBlob } from '@/lib/download';

export interface NotificationItem {
  id?: string;
  kind: string;
  result?: 'FAILED' | 'NOT_SENT';
  recipient: string | null;
  phoneLast4: string | null;
  reason: string | null;
  mayHaveBeenSent?: boolean;
  resendable?: boolean;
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
  /** Of `pending`: waiting out a retry backoff after a certain non-send (not "stuck"). */
  retrying: number;
  tracked: boolean;
  status?: string;
  channels: ('WHATSAPP' | 'SMS')[];
  byKind: Record<string, Counts>;
  resendable: number;
  failures: NotificationItem[];
  skippedItems: NotificationItem[];
  itemsTruncated: boolean;
  oldestPendingAt: string | null;
}

/** Poll timing — mutable only so tests can run fast. */
export const NOTIFY_POLL = { intervalMs: 4000, errorIntervalMs: 30_000, stallMs: 3 * 60_000 };

/** "WhatsApp messages" / "SMS messages" / "WhatsApp/SMS messages" / "app notifications" — what is actually being sent. */
export function channelNoun(channels: ('WHATSAPP' | 'SMS')[]): string {
  const wa = channels.includes('WHATSAPP');
  const sms = channels.includes('SMS');
  if (wa && sms) return 'WhatsApp/SMS messages';
  if (wa) return 'WhatsApp messages';
  if (sms) return 'SMS messages';
  return 'app notifications';
}

/** What each kind of message is, in the tenant's actual channels. */
export function kindNoun(kind: string, channels: ('WHATSAPP' | 'SMS')[]): string {
  if (kind === 'POINTS_DEDUCTED') return 'points-deducted app notices';
  if (kind === 'POINTS_CREDITED') return channelNoun(channels);
  return kind;
}

const n = (x: number) => x.toLocaleString('en-IN');
const owners = (x: number) => `${n(x)} outlet owner${x === 1 ? '' : 's'}`;

function readSummary(body: unknown): BatchNotificationsSummary | null {
  const d = (body as { data?: unknown })?.data as Partial<BatchNotificationsSummary> | undefined;
  if (!d || typeof d.total !== 'number') return null;
  return {
    total: d.total,
    sent: Number(d.sent ?? 0),
    failed: Number(d.failed ?? 0),
    skipped: Number(d.skipped ?? 0),
    pending: Number(d.pending ?? 0),
    done: !!d.done,
    retrying: Number(d.retrying ?? 0),
    tracked: d.tracked ?? d.total > 0,
    status: d.status,
    channels: Array.isArray(d.channels) ? d.channels : [],
    byKind: d.byKind && typeof d.byKind === 'object' ? d.byKind : {},
    resendable: Number(d.resendable ?? 0),
    failures: Array.isArray(d.failures) ? d.failures : [],
    skippedItems: Array.isArray(d.skippedItems) ? d.skippedItems : [],
    itemsTruncated: !!d.itemsTruncated,
    oldestPendingAt: typeof d.oldestPendingAt === 'string' ? d.oldestPendingAt : null,
  };
}

const sig = (s: Counts) => `${s.sent}/${s.failed}/${s.skipped}/${s.pending}`;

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
  /** 401 / 403 / 404 — polling stopped for good. */
  const [stopped, setStopped] = useState<string | null>(null);
  const [stalled, setStalled] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [resendState, setResendState] = useState<{ busy: boolean; text: string; error: boolean }>({ busy: false, text: '', error: false });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const lastSig = useRef<{ sig: string; at: number } | null>(null);
  const finished = useRef(false);
  const halted = useRef(false);
  /** One poll loop only: bumped on mount / batch change; a stale loop's timer or reply is ignored. */
  const generation = useRef(0);
  /** A load is in flight — a second call (visibility / resend) only asks for one more right after it. */
  const inFlight = useRef(false);
  const again = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    const gen = generation.current;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    let nextIn: number | null = null;
    const live = () => alive.current && gen === generation.current;
    try {
      const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}/notifications`, { cache: 'no-store' });
      if (!live()) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        halted.current = true;
        inFlight.current = false;
        setStopped(
          res.status === 404
            ? 'This batch was not found, so its message progress can’t be shown.'
            : res.status === 401
              ? 'Your session has ended — sign in again to see the message progress.'
              : 'You don’t have access to this batch’s message progress.',
        );
        return;
      }
      const body = await res.json().catch(() => null);
      const s = res.ok ? readSummary(body) : null;
      if (!s) throw new Error('bad reply');
      setSummary(s);
      setLoadError(false);
      const now = Date.now();
      const cur = sig(s);
      if (!lastSig.current || lastSig.current.sig !== cur) lastSig.current = { sig: cur, at: now };
      // Stalled = counts unchanged for stallMs while rows are READY to send (rows waiting out a retry backoff don't count).
      setStalled(!s.done && s.pending - s.retrying > 0 && now - lastSig.current.at >= NOTIFY_POLL.stallMs);
      finished.current = s.done;
      nextIn = NOTIFY_POLL.intervalMs;
    } catch {
      if (!live()) return;
      // Never silent: say we couldn't read the progress, and keep trying (backed off).
      setLoadError(true);
      nextIn = NOTIFY_POLL.errorIntervalMs;
    } finally {
      inFlight.current = false;
    }
    if (!live() || finished.current || halted.current) {
      again.current = false;
      return;
    }
    if (again.current) {
      again.current = false;
      void load();
      return;
    }
    // Hidden tab: don't poll — visibilitychange resumes.
    if (nextIn !== null && !(typeof document !== 'undefined' && document.hidden)) {
      timer.current = setTimeout(() => {
        timer.current = null;
        if (live()) void load();
      }, nextIn);
    }
  }, [batchId]);

  useEffect(() => {
    alive.current = true;
    generation.current += 1;
    inFlight.current = false;
    again.current = false;
    finished.current = false;
    halted.current = false;
    lastSig.current = null;
    load();
    const onVisible = () => {
      if (!document.hidden && !finished.current && !halted.current && !timer.current) load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive.current = false;
      generation.current += 1;
      document.removeEventListener('visibilitychange', onVisible);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [load]);

  async function downloadList() {
    setDownloadError('');
    setDownloading(true);
    try {
      const items: NotificationItem[] = [];
      let cursor: string | null = null;
      do {
        const qs: string = cursor ? `?cursor=${encodeURIComponent(cursor)}&take=1000` : '?take=1000';
        const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}/notifications/items${qs}`, { cache: 'no-store' });
        const body = (await res.json().catch(() => null)) as { data?: { items?: NotificationItem[]; nextCursor?: string | null } } | null;
        if (!res.ok || !Array.isArray(body?.data?.items)) throw new Error(`HTTP ${res.status}`);
        items.push(...body!.data!.items!);
        cursor = body!.data!.nextCursor ?? null;
      } while (cursor);
      const XLSX = await import('xlsx');
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, jsonToSheetSafe(items.map(itemRow)), 'Messages not delivered');
      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
      downloadBlob(
        new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        `${batchCode}-messages-not-delivered.xlsx`,
      );
    } catch (e) {
      setDownloadError(`Couldn't build the download (${e instanceof Error ? e.message : String(e)}) — try again.`);
    } finally {
      setDownloading(false);
    }
  }

  async function resend() {
    setResendState({ busy: true, text: '', error: false });
    try {
      const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}/notifications/resend`, { method: 'POST' });
      const body = (await res.json().catch(() => null)) as { data?: { requeued?: number }; error?: string } | null;
      if (!res.ok || typeof body?.data?.requeued !== 'number') {
        throw new Error(res.status === 403 ? 'you don’t have permission to resend' : (body?.error ?? `HTTP ${res.status}`));
      }
      const q = body.data.requeued;
      setResendState({ busy: false, error: false, text: q > 0 ? `${n(q)} message${q === 1 ? '' : 's'} queued again — they go out within about a minute.` : 'Nothing to resend.' });
      finished.current = false;
      halted.current = false;
      load();
    } catch (e) {
      setResendState({ busy: false, error: true, text: `Couldn't resend (${e instanceof Error ? e.message : String(e)}).` });
    }
  }

  if (stopped) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-left" data-testid="batch-notifications" role="alert">
        <p className="text-xs text-amber-800">{stopped}</p>
      </div>
    );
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
          No outlet message records for this batch — it was confirmed before message tracking was added, credited no outlet,
          or its message records were cleared after 90 days.
        </p>
      </div>
    );
  }

  const kinds = Object.entries(summary.byKind);
  const finishedCount = summary.sent + summary.failed + summary.skipped;
  const pct = summary.total > 0 ? Math.round((finishedCount / summary.total) * 100) : 100;
  const problems = summary.failed + summary.skipped;
  const box = summary.done
    ? summary.failed > 0
      ? 'border-amber-200 bg-amber-50'
      : 'border-emerald-200 bg-emerald-50'
    : 'border-blue-200 bg-blue-50';
  const lead = justConfirmed ? 'Confirmed — ' : '';
  const headline = summary.done
    ? `${lead}${kinds.length === 1 ? `${kindNoun(kinds[0][0], summary.channels)} finished` : 'Outlet messages finished'}: ` +
      `${n(summary.sent)} sent${summary.failed ? ` · ${n(summary.failed)} failed` : ''}${summary.skipped ? ` · ${n(summary.skipped)} not sent` : ''}`
    : `${lead}${justConfirmed ? 's' : 'S'}ending ` +
      kinds.map(([k, c]) => `${kindNoun(k, summary.channels)} to ${owners(c.total)}`).join(' and ');
  const problemList = [...summary.failures, ...summary.skippedItems];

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
            aria-label="Outlet message progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <div className="h-full bg-blue-500 transition-all" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-xs text-gray-700" data-testid="batch-notifications-counts">
            {n(summary.sent)} sent · {n(summary.failed)} failed · {n(summary.skipped)} not sent · {n(summary.pending)} waiting
            {summary.retrying > 0 && ` (${n(summary.retrying)} retrying shortly after a temporary provider error)`}
          </p>
          <p className="text-xs text-gray-600">
            The credits are already in the wallets. Messages go out in the background (they start within about a minute) —
            you can leave this page; progress is also shown on Payout Status.
          </p>
        </>
      )}

      {stalled && (
        <p className="text-xs text-amber-800" role="alert">
          No progress for over 3 minutes. If the numbers don&apos;t move soon, tell Gifsy (batch {batchCode}).
        </p>
      )}

      {loadError && <p className="text-xs text-amber-800">Couldn&apos;t refresh the progress just now — trying again.</p>}

      {kinds.length > 1 && (
        <ul className="text-xs text-gray-700 list-disc pl-4">
          {kinds.map(([k, c]) => (
            <li key={k}>
              {kindNoun(k, summary.channels)}: {n(c.sent)} sent · {n(c.failed)} failed · {n(c.skipped)} not sent
              {c.pending ? ` · ${n(c.pending)} waiting` : ''}
            </li>
          ))}
        </ul>
      )}

      {problems > 0 && (
        <div className="bg-white/80 border border-amber-200 rounded-lg overflow-hidden" data-testid="batch-notifications-problems">
          <div className="px-3 py-2 border-b border-amber-100 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-amber-800">
              {summary.failed > 0 && `${n(summary.failed)} message${summary.failed === 1 ? '' : 's'} failed`}
              {summary.failed > 0 && summary.skipped > 0 && ' · '}
              {summary.skipped > 0 && `${owners(summary.skipped)} not messaged`}
            </p>
            <div className="flex items-center gap-3">
              {summary.resendable > 0 && (
                <button
                  type="button"
                  onClick={resend}
                  disabled={resendState.busy}
                  className="flex items-center gap-1 text-xs text-amber-800 underline hover:no-underline disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> {resendState.busy ? 'Resending…' : `Resend ${n(summary.resendable)} failed`}
                </button>
              )}
              <button
                type="button"
                onClick={downloadList}
                disabled={downloading}
                className="flex items-center gap-1 text-xs text-amber-800 underline hover:no-underline disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" /> {downloading ? 'Preparing…' : 'Download list'}
              </button>
            </div>
          </div>
          {summary.failed > summary.resendable && (
            <p className="px-3 py-1.5 text-xs text-gray-600 border-b border-amber-100">
              Messages marked “may have been sent” are never resent automatically, to avoid a duplicate WhatsApp.
            </p>
          )}
          {resendState.text && (
            <p className={`px-3 py-1.5 text-xs border-b border-amber-100 ${resendState.error ? 'text-red-700' : 'text-gray-700'}`} role={resendState.error ? 'alert' : 'status'}>
              {resendState.text}
            </p>
          )}
          {downloadError && (
            <p className="px-3 py-1.5 text-xs text-red-700 border-b border-amber-100" role="alert">{downloadError}</p>
          )}
          <ul className="divide-y divide-amber-100 max-h-52 overflow-y-auto">
            {problemList.map((f, i) => (
              <li key={f.id ?? i} className="px-3 py-1.5">
                <p className="text-xs font-medium text-gray-800">
                  {statusLabel(f)} · {f.recipient ?? 'Unknown outlet'}
                  {f.phoneLast4 ? ` · ••••${f.phoneLast4}` : ''}
                </p>
                <p className="text-xs text-amber-700">{f.reason ?? 'No reason recorded'}</p>
              </li>
            ))}
          </ul>
          {(summary.itemsTruncated || problems > problemList.length) && (
            <p className="px-3 py-1.5 text-xs text-amber-700">
              Showing the first {n(problemList.length)} of {n(problems)} — use Download list for all of them.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function statusLabel(f: NotificationItem): string {
  if ((f.result ?? 'FAILED') === 'NOT_SENT') return 'Not sent';
  if (f.mayHaveBeenSent) return 'Failed — may have been sent';
  return 'Failed';
}

function itemRow(f: NotificationItem): Record<string, string> {
  return {
    Result: statusLabel(f),
    Message: f.kind === 'POINTS_DEDUCTED' ? 'Points deducted (app notice)' : f.kind === 'POINTS_CREDITED' ? 'Points credited' : f.kind,
    Outlet: f.recipient ?? '',
    'Mobile (last 4)': f.phoneLast4 ?? '',
    Reason: f.reason ?? '',
    'Can be resent': f.resendable ? 'Yes' : 'No',
  };
}
