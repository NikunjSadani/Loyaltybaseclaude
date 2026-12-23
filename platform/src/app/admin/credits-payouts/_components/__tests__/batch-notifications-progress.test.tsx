/// <reference types="vitest/globals" />
/**
 * Outlet-notification progress panel (incident 2026-12-23) — shown after confirm and on Payout Status.
 * Polls GET /api/admin/credits/batches/:id/notifications until nothing is waiting; failures + not-sent are listed.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BatchNotificationsProgress, NOTIFY_POLL, channelNoun } from '../batch-notifications-progress';

const base = {
  total: 3, sent: 1, failed: 0, skipped: 0, pending: 2, done: false, tracked: true, channels: ['WHATSAPP'],
  byKind: { POINTS_CREDITED: { total: 3, sent: 1, failed: 0, skipped: 0, pending: 2 } },
  failures: [], skippedItems: [], oldestPendingAt: new Date().toISOString(),
};
const ok = (data: unknown, status = 200) => Promise.resolve({ ok: status < 300, status, json: async () => ({ success: true, data }) } as Response);

let replies: Array<() => Promise<Response>>;
let urls: string[];
const saved = { ...NOTIFY_POLL };

beforeEach(() => {
  Object.assign(NOTIFY_POLL, { intervalMs: 10, errorIntervalMs: 10 });
  urls = [];
  global.fetch = vi.fn((u: RequestInfo | URL) => {
    urls.push(String(u));
    const next = replies.length > 1 ? replies.shift()! : replies[0];
    return next();
  }) as unknown as typeof fetch;
});
afterEach(() => Object.assign(NOTIFY_POLL, saved));

describe('BatchNotificationsProgress', () => {
  it('shows live progress, keeps polling, and stops at the final summary', async () => {
    replies = [
      () => ok(base),
      () => ok({ ...base, sent: 2, pending: 1, byKind: { POINTS_CREDITED: { total: 3, sent: 2, failed: 0, skipped: 0, pending: 1 } } }),
      () => ok({ ...base, sent: 2, skipped: 1, pending: 0, done: true, oldestPendingAt: null,
        byKind: { POINTS_CREDITED: { total: 3, sent: 2, failed: 0, skipped: 1, pending: 0 } },
        skippedItems: [{ kind: 'POINTS_CREDITED', recipient: 'O3 · Ravi', phoneLast4: null, reason: 'No mobile number on file' }] }),
    ];
    // Slow enough that the first state is observable under full-suite load (no wall-clock race).
    NOTIFY_POLL.intervalMs = 400;
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByTestId('batch-notifications-headline')).toHaveTextContent('Sending WhatsApp messages to 3 outlets');
    expect(screen.getByTestId('batch-notifications-counts')).toHaveTextContent('1 sent · 0 failed · 0 not sent · 2 waiting');
    await waitFor(() => expect(screen.getByTestId('batch-notifications-counts')).toHaveTextContent('2 sent · 0 failed · 0 not sent · 1 waiting'), { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 2 sent · 1 not sent'), { timeout: 5000 });
    expect(screen.getByTestId('batch-notifications-problems')).toHaveTextContent('1 outlet not messaged');
    expect(screen.getByTestId('batch-notifications-problems')).toHaveTextContent('Not sent · O3 · Ravi');
    expect(screen.getByTestId('batch-notifications-problems')).toHaveTextContent('No mobile number on file');
    const calls = urls.length;
    await new Promise((r) => setTimeout(r, 900));
    expect(urls.length).toBe(calls); // done → no more polling
    expect(urls[0]).toBe('/api/admin/credits/batches/b1/notifications');
  });

  it('a progress read that fails is said out loud and retried — never a silent blank', async () => {
    replies = [() => Promise.reject(new TypeError('Failed to fetch')), () => ok({ ...base, sent: 3, pending: 0, done: true, oldestPendingAt: null })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByText(/Couldn't load the outlet message progress — trying again/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 3 sent'));
  });

  it('messages waiting over 5 minutes → a "taking longer than expected — tell Gifsy" warning', async () => {
    replies = [() => ok({ ...base, oldestPendingAt: new Date(Date.now() - 6 * 60_000).toISOString() })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-9" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/taking longer than expected.*tell Gifsy \(batch CB-9\)/);
  });

  it('a batch confirmed before tracking existed says so', async () => {
    replies = [() => ok({ ...base, total: 0, sent: 0, pending: 0, done: true, tracked: false, byKind: {} })];
    render(<BatchNotificationsProgress batchId="b1" batchCode="CB-1" />);
    expect(await screen.findByText(/No outlet message tracking for this batch/)).toBeInTheDocument();
  });

  it('channel wording follows what the tenant actually sends', () => {
    expect(channelNoun(['WHATSAPP'])).toBe('WhatsApp messages');
    expect(channelNoun(['SMS'])).toBe('SMS messages');
    expect(channelNoun(['WHATSAPP', 'SMS'])).toBe('WhatsApp/SMS messages');
    expect(channelNoun([])).toBe('app notifications');
  });
});
