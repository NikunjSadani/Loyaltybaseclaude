/// <reference types="vitest/globals" />
/**
 * Outlet-notification progress panel (incident 2026-12-23) — shown after confirm and on Payout Status.
 * Polls GET …/notifications until nothing is waiting; stops on 401/403/404; pauses while hidden; backs off on errors;
 * "no progress" alert only when the counts stall; failures listed, downloadable (paged), resendable when certain.
 */
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/download', () => ({ downloadBlob: vi.fn() }));
import { downloadBlob } from '@/lib/download';
import { BatchNotificationsProgress, NOTIFY_POLL, channelNoun, kindNoun } from '../batch-notifications-progress';

const counts = (o: Partial<Record<'total' | 'sent' | 'failed' | 'skipped' | 'pending', number>>) => ({ total: 3, sent: 0, failed: 0, skipped: 0, pending: 3, ...o });
const base = {
  ...counts({ sent: 1, pending: 2 }), done: false, tracked: true, channels: ['WHATSAPP'], resendable: 0, itemsTruncated: false,
  byKind: { POINTS_CREDITED: counts({ sent: 1, pending: 2 }) },
  failures: [], skippedItems: [], oldestPendingAt: new Date().toISOString(),
};
const reply = (data: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: async () => (status < 300 ? { success: true, data } : { success: false, error: 'x' }) } as Response);

let notifyReplies: Array<() => Promise<Response>>;
let urls: string[];
let other: (url: string, init?: RequestInit) => Promise<Response>;
const saved = { ...NOTIFY_POLL };

beforeEach(() => {
  Object.assign(NOTIFY_POLL, { intervalMs: 15, errorIntervalMs: 15, stallMs: 3 * 60_000 });
  urls = [];
  other = () => reply({}, 404);
  global.fetch = vi.fn((u: RequestInfo | URL, init?: RequestInit) => {
    const url = String(u);
    urls.push(url);
    if (url.endsWith('/notifications')) {
      const next = notifyReplies.length > 1 ? notifyReplies.shift()! : notifyReplies[0];
      return next();
    }
    return other(url, init);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  Object.assign(NOTIFY_POLL, saved);
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
});
const polls = () => urls.filter((u) => u.endsWith('/notifications')).length;

describe('BatchNotificationsProgress', () => {
  it('shows live progress to outlet owners, keeps polling, and stops at the final summary', async () => {
    NOTIFY_POLL.intervalMs = 400; // first state observable under suite load
    notifyReplies = [
      () => reply(base),
      () => reply({ ...base, ...counts({ sent: 2, skipped: 1, pending: 0 }), done: true, oldestPendingAt: null,
        byKind: { POINTS_CREDITED: counts({ sent: 2, skipped: 1, pending: 0 }) },
        skippedItems: [{ id: 'o3', kind: 'POINTS_CREDITED', result: 'NOT_SENT', recipient: 'O3', phoneLast4: null, reason: 'No mobile number on file' }] }),
    ];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByTestId('batch-notifications-headline')).toHaveTextContent('Sending WhatsApp messages to 3 outlet owners');
    expect(screen.getByTestId('batch-notifications-counts')).toHaveTextContent('1 sent · 0 failed · 0 not sent · 2 waiting');
    await waitFor(() => expect(screen.getByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 2 sent · 1 not sent'), { timeout: 5000 });
    expect(screen.getByTestId('batch-notifications-problems')).toHaveTextContent('1 outlet owner not messaged');
    expect(screen.getByTestId('batch-notifications-problems')).toHaveTextContent('Not sent · O3');
    const n = polls();
    await new Promise((r) => setTimeout(r, 900));
    expect(polls()).toBe(n); // done → no more polling
  });

  it('names the real channels per kind: no paid channel → "app notifications"; deductions → "app notices"; never "WhatsApp"', async () => {
    notifyReplies = [() => reply({ ...base, ...counts({ total: 3, pending: 3 }), channels: [],
      byKind: { POINTS_CREDITED: counts({ total: 2, pending: 2 }), POINTS_DEDUCTED: counts({ total: 1, pending: 1 }) } })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" justConfirmed />);
    const h = await screen.findByTestId('batch-notifications-headline');
    expect(h).toHaveTextContent('Confirmed — sending app notifications to 2 outlet owners and points-deducted app notices to 1 outlet owner');
    expect(h).not.toHaveTextContent(/WhatsApp/);
    expect(kindNoun('POINTS_DEDUCTED', ['WHATSAPP'])).toBe('points-deducted app notices');
    expect(channelNoun(['SMS'])).toBe('SMS messages');
    expect(channelNoun(['WHATSAPP', 'SMS'])).toBe('WhatsApp/SMS messages');
  });

  it.each([[404, /not found/], [403, /don’t have access/], [401, /session has ended/]])('stops polling on %s and says why', async (status, msg) => {
    notifyReplies = [() => reply(null, status)];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(msg);
    await new Promise((r) => setTimeout(r, 120));
    expect(polls()).toBe(1);
  });

  it('a failed read is said out loud and retried after the (backed-off) error interval', async () => {
    NOTIFY_POLL.errorIntervalMs = 300;
    notifyReplies = [() => Promise.reject(new TypeError('Failed to fetch')), () => reply({ ...base, ...counts({ sent: 3, pending: 0 }), done: true })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByText(/Couldn't load the outlet message progress — trying again/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 100));
    expect(polls()).toBe(1); // not hammered — waits the error interval
    await waitFor(() => expect(screen.getByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 3 sent'), { timeout: 5000 });
  });

  it('pauses while the tab is hidden and resumes when it is visible again', async () => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    notifyReplies = [() => reply(base)];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    await screen.findByTestId('batch-notifications-headline');
    hidden = true;
    await new Promise((r) => setTimeout(r, 60));
    const n = polls();
    await new Promise((r) => setTimeout(r, 120));
    expect(polls()).toBe(n);
    hidden = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(polls()).toBeGreaterThan(n));
  });

  it('no "no progress" alert when every waiting message is in a retry backoff (counts static, but not stuck)', async () => {
    NOTIFY_POLL.stallMs = 60;
    notifyReplies = [() => reply({ ...base, ...counts({ sent: 2, pending: 1 }), retrying: 1 })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-9" />);
    expect(await screen.findByTestId('batch-notifications-counts')).toHaveTextContent('(1 retrying shortly after a temporary provider error)');
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('only ONE poll loop runs — repeated visibility events while a load is in flight never start a second loop; nothing fires after unmount', async () => {
    let release!: () => void;
    let calls = 0;
    notifyReplies = [() => {
      calls++;
      return calls === 1 ? new Promise<Response>((r) => { release = () => r(reply(base) as unknown as Response); }).then((x) => x) : reply(base);
    }];
    const { unmount } = render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    await waitFor(() => expect(calls).toBe(1));
    act(() => {
      for (let i = 0; i < 5; i++) document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls).toBe(1); // still in flight → no parallel loads
    await act(async () => {
      release();
    });
    NOTIFY_POLL.intervalMs = 60;
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 30));
    // One loop: polls arrive roughly once per interval, never in a burst.
    const before = calls;
    await new Promise((r) => setTimeout(r, 200));
    expect(calls - before).toBeLessThanOrEqual(5);
    unmount();
    const atUnmount = calls;
    await new Promise((r) => setTimeout(r, 250));
    expect(calls).toBe(atUnmount);
  });

  it('the "no progress" alert fires only when the counts stop changing — never just because messages are old', async () => {
    NOTIFY_POLL.stallMs = 150;
    let sentN = 0;
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    notifyReplies = [() => reply({ ...base, ...counts({ sent: Math.min(++sentN, 2), pending: 3 - Math.min(sentN, 2) }), oldestPendingAt: old })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-9" />);
    await screen.findByTestId('batch-notifications-headline');
    // While counts move (first polls) there is no alert despite the hour-old queue time…
    expect(screen.queryByRole('alert')).toBeNull();
    // …once they stall for stallMs, there is.
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent(/No progress for over 3 minutes.*tell Gifsy \(batch CB-9\)/);
  });

  it('ambiguous failures are labelled "may have been sent"; Resend re-queues only the certain ones; the full list downloads page by page', async () => {
    const done = { ...base, ...counts({ total: 3, sent: 1, failed: 2, pending: 0 }), done: true, resendable: 1, itemsTruncated: true,
      byKind: { POINTS_CREDITED: counts({ total: 3, sent: 1, failed: 2, pending: 0 }) },
      failures: [
        { id: 'o1', kind: 'POINTS_CREDITED', result: 'FAILED', recipient: 'O1', phoneLast4: '0041', reason: 'WhatsApp failed: rejected', mayHaveBeenSent: false, resendable: true },
        { id: 'o2', kind: 'POINTS_CREDITED', result: 'FAILED', recipient: 'O2', phoneLast4: '0042', reason: 'WhatsApp failed: timeout', mayHaveBeenSent: true, resendable: false },
      ] };
    notifyReplies = [() => reply(done)];
    const posts: string[] = [];
    other = (url, init) => {
      if (url.endsWith('/resend') && init?.method === 'POST') {
        posts.push(url);
        return reply({ requeued: 1 });
      }
      if (url.includes('/notifications/items')) {
        return url.includes('cursor=')
          ? reply({ items: [done.failures[1]], nextCursor: null })
          : reply({ items: [done.failures[0]], nextCursor: 'o1' });
      }
      return reply({}, 404);
    };
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    const box = await screen.findByTestId('batch-notifications-problems');
    expect(box).toHaveTextContent('Failed · O1 · ••••0041');
    expect(box).toHaveTextContent('Failed — may have been sent · O2 · ••••0042');
    expect(box).toHaveTextContent(/never resent automatically/);
    expect(box).toHaveTextContent('Showing the first 2 of 2 — use Download list');
    fireEvent.click(screen.getByRole('button', { name: /Resend 1 failed/ }));
    expect(await screen.findByText(/1 message queued again/)).toBeInTheDocument();
    expect(posts).toEqual(['/api/admin/credits/batches/b1/notifications/resend']);
    fireEvent.click(screen.getByRole('button', { name: /Download list/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(urls.filter((u) => u.includes('/notifications/items'))).toEqual([
      '/api/admin/credits/batches/b1/notifications/items?take=1000',
      '/api/admin/credits/batches/b1/notifications/items?cursor=o1&take=1000',
    ]);
    expect((downloadBlob as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe('CB-1-messages-not-delivered.xlsx');
  });

  it('a download that fails says so (never a silent no-op)', async () => {
    notifyReplies = [() => reply({ ...base, ...counts({ failed: 1, pending: 0, sent: 2 }), done: true,
      failures: [{ id: 'o1', kind: 'POINTS_CREDITED', result: 'FAILED', recipient: 'O1', phoneLast4: null, reason: 'x' }] })];
    other = () => reply(null, 500);
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Download list/ }));
    expect(await screen.findByText(/Couldn't build the download \(HTTP 500\) — try again\./)).toBeInTheDocument();
  });

  it('a batch confirmed before tracking existed says so', async () => {
    notifyReplies = [() => reply({ ...base, ...counts({ total: 0, pending: 0 }), done: true, tracked: false, byKind: {} })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByText(/No outlet message records for this batch .* or its message records were cleared after 90 days\./)).toBeInTheDocument();
  });
});
