/// <reference types="vitest/globals" />
/**
 * /admin/credits-payouts/payout — "Apply UTR Results" as a BACKGROUND job (owner 2027-01-01, Option B).
 *
 * Bajaj PD-2026-10-001 (2,887 rows): the synchronous apply outlived the browser's request, the answer was lost and the
 * page showed "couldn't confirm". Now Apply only STARTS a job (202) and the page polls it: progress "Applying… N /
 * total", the final summary (same figures + notices as before) + its payout messages, the server's reason on failure,
 * and the job is resumed after a reload / shown when the payout file is selected (24 h). Audit fixes B1–B4, S5–S10.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/admin/credits-payouts/payout',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-session')>();
  return { ...actual, useAdminSession: vi.fn() };
});

// Poll fast in tests (the page polls every 2 s in real use).
vi.mock('@/lib/utr-apply-job', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utr-apply-job')>();
  return { ...actual, UTR_JOB_POLL_MS: 15 };
});

import { useAdminSession } from '@/lib/admin-session';
import { UTR_JOB_STORAGE_KEY } from '@/lib/utr-apply-job';
import PayoutDownloadPage from '../page';

const DOWNLOAD = {
  id: 'd1', downloadCode: 'PD-2026-10-001', period: '2026-10', groupType: 'STANDARD', status: 'PARTIALLY_PAID',
  downloadedAt: '2026-10-26T00:00:00.000Z', totalAmountPaise: 1000000, _count: { entries: 2887 },
};
const PAID_DOWNLOAD = { ...DOWNLOAD, id: 'd2', downloadCode: 'PD-2026-10-002', status: 'PAID' };
const PREVIEW = {
  headerError: null, problemRows: [] as unknown[], problemRowCount: 0, problemRowsTruncated: false, hasErrors: false,
  canProceed: true, summary: { total: 2887, ok: 2887, skipped: 0, errors: 0, paidCount: 2880, failedCount: 7 },
};

type Job = Record<string, unknown>;
const job = (over: Job = {}): Job => ({
  id: 'job-1', downloadId: 'd1', downloadCode: 'PD-2026-10-001', requestId: null, status: 'QUEUED', stage: 'QUEUED',
  processed: 0, total: 2887, fileName: 'utr.xlsx', fileSha256: 'x', requestedBy: 'Gifsy Ops', createdAt: '2027-01-01T10:00:00.000Z',
  startedAt: null, finishedAt: null, heartbeatAt: null, secondsSinceUpdate: 1, secondsSinceFinished: null, attempts: 0,
  result: null, error: null, ...over,
});
const done = (result: Job, over: Job = {}) =>
  job({ status: 'DONE', stage: 'DONE', processed: 2887, finishedAt: '2027-01-01T10:05:00.000Z', secondsSinceFinished: 5, result, ...over });

const ok = (payload: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => payload, blob: async () => new Blob() });

interface Opts {
  start?: (body: FormData) => Promise<unknown>;
  polls?: Array<Job | (() => Promise<unknown>)>;
  latest?: Array<Job | null | 'error'>;
  /** latest: the newest DONE in 24 h returned alongside (item 3). */
  recentDone?: Job | null;
  /** latest answers only after this resolves (item 1 race). */
  latestDelay?: Promise<void>;
  /**
   * Explicit sequencing of `polls`: when given, GET utr-apply-jobs/:id returns polls[gate.at] and only moves on when
   * the TEST advances gate.at — no dependence on how many polls happened to run under load.
   */
  gate?: { at: number };
  byRequest?: 'echo' | 'none' | 'error';
  notify?: Job[];
  resend?: () => Promise<unknown>;
  downloads?: unknown[];
}

/** A fetch router. `polls` = the sequence GET utr-apply-jobs/:id returns (the last repeats). */
function mockFetch(o: Opts) {
  const calls: Array<{ url: string; method: string }> = [];
  let pi = 0;
  let li = 0;
  let ni = 0;
  let lastRequestId = '';
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.includes('/reversals')) return ok({ success: true, data: { reversals: [], pagination: null } });
    if (url.includes('/fields')) return ok({ success: true, data: [] });
    if (url.includes('/utr-apply-jobs/latest')) {
      const list = o.latest ?? [null];
      const v = list[Math.min(li++, list.length - 1)];
      if (v === 'error') return Promise.reject(new TypeError('Failed to fetch'));
      if (o.latestDelay) return o.latestDelay.then(() => ok({ success: true, data: { job: v, recentDone: o.recentDone ?? null } }));
      return ok({ success: true, data: { job: v, recentDone: o.recentDone ?? null } });
    }
    if (url.includes('/utr-apply-jobs?')) {
      const rid = new URLSearchParams(url.split('?')[1]).get('requestId') ?? '';
      if (o.byRequest === 'error') return Promise.reject(new TypeError('Failed to fetch'));
      return ok({ success: true, data: { job: o.byRequest === 'echo' ? job({ requestId: rid, status: 'RUNNING', stage: 'APPLYING', processed: 5 }) : null } });
    }
    if (url.includes('/payout-downloads/d1/utr-apply-jobs') && method === 'POST') {
      const body = init?.body as FormData;
      lastRequestId = String(body.get('requestId') ?? '');
      return (o.start ?? (() => ok({ success: true, data: { job: job({ requestId: lastRequestId }), alreadyRunning: false, sameFile: true, kicked: 'job' } }, 202)))(body);
    }
    if (url.includes('/notifications/resend')) return (o.resend ?? (() => ok({ success: true, data: { requeued: 1 } })))();
    if (url.includes('/notifications')) {
      const list = o.notify ?? [{ jobId: 'job-1', total: 0, sent: 0, failed: 0, skipped: 0, pending: 0, resendable: 0, done: true }];
      return ok({ success: true, data: list[Math.min(ni++, list.length - 1)] });
    }
    if (url.includes('/utr-apply-jobs/')) {
      const list = o.polls ?? [job()];
      const v = list[Math.min(o.gate ? o.gate.at : pi++, list.length - 1)];
      return typeof v === 'function' ? v() : ok({ success: true, data: v });
    }
    if (url.includes('/utr?apply=true')) throw new Error('the synchronous apply must not be called');
    if (url.includes('/utr')) return ok({ success: true, data: { parseResult: PREVIEW } });
    if (url.includes('/payout-downloads')) return ok({ success: true, data: o.downloads ?? [DOWNLOAD] });
    return ok({ success: true, data: [] });
  }) as unknown as typeof fetch;
  return { calls, requestId: () => lastRequestId };
}

async function select(id = 'd1') {
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: id } });
}
async function selectAndPreview(container: HTMLElement) {
  await select();
  const fileInput = await waitFor(() => {
    const el = container.querySelector('input[type="file"]') as HTMLInputElement | null;
    if (!el) throw new Error('no file input yet');
    return el;
  });
  fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array([1])], 'utr.xlsx')] } });
  return (await screen.findByText('Apply UTR Results')).closest('button') as HTMLButtonElement;
}

const DONE_RESULT = {
  applied: true, noop: false, paidCount: 2880, failedCount: 7, skippedCount: 0,
  notApplied: [{ outletId: 'O-9', rowNum: 44, reason: 'Not applied — no entry for this outlet was still awaiting a result' }],
  notices: [],
  tdsRaisedOnPaid: { invoices: 3, recoveryRows: 2 },
  tdsCreditReleased: [{ entryId: 'e7', amountPaise: 5000, note: '₹50.00 TDS credit returned to the PAN\'s credit balance — this payout failed' }],
};

describe('Payout UTR — background apply job', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.mocked(useAdminSession).mockReturnValue({
      role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Test Admin', userId: '', canManageSchemes: true,
    } as ReturnType<typeof useAdminSession>);
  });

  it('Apply STARTS a job with a requestId (never the synchronous apply), shows "Applying… N / total", then the summary + its payout messages', async () => {
    // Poll responses advance ONLY when this test moves the gate (deterministic under any load).
    const gate = { at: 0 };
    const m = mockFetch({
      gate,
      polls: [
        job({ status: 'RUNNING', stage: 'CHECKING' }),
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 1200 }),
        done(DONE_RESULT),
      ],
      notify: [
        { jobId: 'job-1', total: 2880, sent: 2000, failed: 3, skipped: 0, pending: 877, resendable: 2, done: false },
      ],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));

    // The 202 answer (QUEUED) is shown first; the polls stay on CHECKING until the gate moves.
    const progress = await screen.findByTestId('utr-job-progress', {}, { timeout: 5000 });
    expect(progress.textContent).toMatch(/results are shown for 24 hours/);
    await waitFor(() => expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Checking the file'), { timeout: 5000 });

    gate.at = 1; // → APPLYING 1,200
    await waitFor(() => {
      expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Applying… 1,200 / 2,887');
      const bar = screen.getByRole('progressbar');
      expect(bar.getAttribute('aria-valuenow')).toBe('1200');
      expect(bar.getAttribute('aria-valuetext')).toBe('Applying… 1,200 / 2,887');
      // NIT11: the live region announces the stage, never the counts; the progress box itself is not live.
      expect(screen.getByTestId('utr-job-announce').textContent).toBe('Applying UTR results.');
    }, { timeout: 5000 });
    expect(screen.getByTestId('utr-job-progress').getAttribute('aria-live')).toBeNull();
    expect(screen.queryByText('Apply UTR Results')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)!)).toEqual({ downloadId: 'd1', jobId: 'job-1' });

    gate.at = 2; // → DONE
    // Final summary: the same figures + notices the synchronous apply showed.
    expect(await screen.findByText('Applied with issues', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId('utr-apply-summary').getAttribute('role')).toBe('status');
    expect(screen.getByText('2880 paid · 7 failed · 0 skipped')).toBeTruthy();
    expect(screen.getByTestId('utr-not-applied').textContent).toMatch(/Row 44 · O-9/);
    expect(screen.getByTestId('utr-tds-raised-on-paid').textContent).toMatch(/3 TDS invoices, 2 recovery rows/);
    expect(screen.getByTestId('utr-tds-credit-released').textContent).toMatch('₹50.00 TDS credit returned');
    expect(screen.getByTestId('utr-job-announce').textContent).toBe('UTR apply finished.');
    // S10: the payout messages of THIS job + resend of the definite failures.
    const msgs = await screen.findByTestId('utr-job-messages');
    await waitFor(() => expect(msgs.textContent).toMatch('Payout messages: 2,000 sent · 3 failed · 877 waiting.'));
    expect(msgs.textContent).toMatch('Payout messages are sent in the next minute or so.');
    fireEvent.click(screen.getByTestId('utr-job-messages-resend'));
    await waitFor(() => expect(screen.getByTestId('utr-job-messages').textContent).toMatch('1 message put back in the queue'));
    expect(m.calls.some((c) => c.method === 'POST' && c.url.includes('/utr-apply-jobs/job-1/notifications/resend'))).toBe(true);
    // S6: a finished result, once shown, is no longer remembered (it is found again by the 24 h rule).
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
    // ONE start POST (multipart with a requestId); the old "couldn't confirm" state never appears.
    expect(m.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/utr-apply-jobs'))).toHaveLength(1);
    expect(m.requestId()).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(m.calls.some((c) => c.url.includes('/utr?apply=true'))).toBe(false);
    expect(screen.queryByText(/couldn't confirm whether the UTRs/i)).toBeNull();
  });

  it('B1: START refused with 503 (no background worker) → the server text, nothing followed', async () => {
    mockFetch({ start: () => ok({ success: false, error: "The background worker isn't available — nothing was applied. Contact Gifsy tech." }, 503) });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByRole('alert')).textContent).toBe("The background worker isn't available — nothing was applied. Contact Gifsy tech.");
    expect(screen.queryByTestId('utr-job-progress')).toBeNull();
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('B1/S8: QUEUED for 3+ min (server clock) → "hasn\'t started — contact Gifsy tech (job id)"; RUNNING with no heartbeat → "no progress for N min"', async () => {
    const gate = { at: 0 };
    mockFetch({ gate, polls: [job({ secondsSinceUpdate: 200 }), job({ status: 'RUNNING', stage: 'APPLYING', processed: 50, secondsSinceUpdate: 130 })] });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    // The polls keep answering QUEUED (200 s) until the test moves the gate.
    await waitFor(() => expect(screen.getByTestId('utr-job-stall').textContent).toBe(
      "The apply hasn't started yet — the background worker may not be running. Contact Gifsy tech (job id job-1).",
    ), { timeout: 5000 });
    gate.at = 1; // → RUNNING, no heartbeat for 130 s
    await waitFor(() => expect(screen.getByTestId('utr-job-stall').textContent).toBe(
      'No progress for 2 min — the worker may have restarted; it will retry automatically.',
    ), { timeout: 5000 });
  });

  it('a FAILED job shows the server\'s reason (incl. "re-applying is safe") and Apply is available again', async () => {
    const reason = 'UTR apply race on outlet O7: expected 1 entries still awaiting a result but updated 0. Nothing was applied — re-check the file and retry. '
      + 'Nothing of this attempt was applied. Re-applying the same file is safe: rows already applied are skipped and no one is notified twice.';
    mockFetch({ polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 10 }), job({ status: 'FAILED', error: reason, finishedAt: '2027-01-01T10:02:00.000Z', secondsSinceFinished: 1 })] });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));

    const failed = await screen.findByTestId('utr-job-failed');
    expect(failed.getAttribute('role')).toBe('alert');
    expect(failed.textContent).toMatch('UTR results were not applied (PD-2026-10-001)');
    expect(failed.textContent).toMatch(reason);
    expect(failed.textContent).toMatch(/You can press Apply again/);
    expect(screen.queryByText('UTR results applied')).toBeNull();
    const btn = (await screen.findByText('Apply UTR Results')).closest('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('a refusal at START (400 parse errors) shows the server text; nothing is followed', async () => {
    mockFetch({ start: () => ok({ success: false, error: 'Cannot apply — parse result has errors or no valid rows' }, 400) });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByRole('alert')).textContent).toBe('Cannot apply — parse result has errors or no valid rows');
    expect(screen.queryByTestId('utr-job-progress')).toBeNull();
  });

  it('NIT12: a real 404 ("Payout download not found") is an answer — never a fallback to the synchronous apply', async () => {
    const m = mockFetch({ start: () => ok({ success: false, error: 'Payout download not found' }, 404) });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByRole('alert')).textContent).toBe('Payout download not found');
    expect(m.calls.some((c) => c.url.includes('/utr?apply=true'))).toBe(false);
  });

  it('B3: the START answer is lost → the page asks for the job of THIS click (requestId) and follows it', async () => {
    const m = mockFetch({
      start: () => Promise.reject(new TypeError('Failed to fetch')),
      byRequest: 'echo',
      polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 5 })],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch('Applying… 5 / 2,887');
    const lookup = m.calls.find((c) => c.url.includes('/utr-apply-jobs?'))!;
    const q = new URLSearchParams(lookup.url.split('?')[1]);
    expect(q.get('requestId')).toBe(m.requestId());
    expect(q.get('downloadId')).toBe('d1'); // item 4: my click for THIS payout file only
  });

  it.each([
    ['no job for this click yet', 'none' as const],
    ['the lookup itself failed', 'error' as const],
  ])('B3/B4: the START answer is lost and %s → "couldn\'t confirm — select the payout file again" (never "nothing was applied")', async (_l, byRequest) => {
    mockFetch({ start: () => Promise.reject(new TypeError('Failed to fetch')), byRequest });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("Couldn't confirm whether the apply started — select the payout file again to check.");
    expect(alert.textContent).not.toMatch(/nothing was applied/i);
  });

  it('B2: a second admin\'s DIFFERENT file while one runs → "Started by X" + a persistent "your file was NOT applied" notice; my preview stays, Apply paused', async () => {
    mockFetch({
      start: () => ok({ success: true, data: { job: job({ status: 'RUNNING', stage: 'APPLYING', processed: 700, requestedBy: 'Asha' }), alreadyRunning: true, sameFile: false, kicked: 'job' } }, 202),
      polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 900, requestedBy: 'Asha' }), done({ paidCount: 2887, failedCount: 0, skippedCount: 0 }, { requestedBy: 'Asha' })],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch('Started by Asha.');
    const notice = 'Your file was NOT applied — an apply by Asha was already running. Re-upload your file after it finishes.';
    expect(screen.getByTestId('utr-foreign-notice').textContent).toBe(notice);
    // Through DONE: the other apply's figures, my notice kept, MY preview back — Apply paused until I upload again.
    expect((await screen.findByTestId('utr-foreign-done')).textContent).toMatch('The apply by Asha finished: 2887 paid · 0 failed · 0 skipped.');
    expect(screen.getByTestId('utr-foreign-notice').textContent).toBe(notice);
    expect(screen.queryByText('UTR results applied')).toBeNull();
    const btn = (await screen.findByText('Apply UTR Results')).closest('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByTestId('utr-apply-paused-hint')).toBeTruthy();
    // Someone else's job is not remembered as mine.
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('RESUME after a reload: the remembered job is fetched and its progress shown, then its result (and then forgotten)', async () => {
    window.localStorage.setItem(UTR_JOB_STORAGE_KEY, JSON.stringify({ downloadId: 'd1', jobId: 'job-1' }));
    mockFetch({
      polls: [
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 2000 }),
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 2500 }),
        done({ ...DONE_RESULT, failedCount: 0, notApplied: [], tdsCreditReleased: [] }),
      ],
    });
    render(<PayoutDownloadPage />);
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch(/Applying… 2,[05]00 \/ 2,887/);
    expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Started by Gifsy Ops.');
    expect(await screen.findByText('UTR results applied')).toBeTruthy();
    expect(screen.getByText('2880 paid · 0 failed · 0 skipped')).toBeTruthy();
    expect(screen.getByTestId('utr-job-resumed-note').textContent).toMatch(/Result of the apply by Gifsy Ops that finished at/);
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('S5: selecting a payout file shows its apply that finished in the last 24 h — by X at T — with NO local memory; an older one is not shown', async () => {
    mockFetch({ latest: [done({ paidCount: 12, failedCount: 0, skippedCount: 0 }, { requestedBy: 'Asha', secondsSinceFinished: 3600 })] });
    render(<PayoutDownloadPage />);
    await select();
    expect(await screen.findByText('UTR results applied')).toBeTruthy();
    expect(screen.getByText('12 paid · 0 failed · 0 skipped')).toBeTruthy();
    expect(screen.getByTestId('utr-job-resumed-note').textContent).toMatch(/Result of the apply by Asha that finished at/);
  });

  it('S5: an apply that finished more than 24 h ago is not re-shown on selecting the file', async () => {
    mockFetch({ latest: [done({ paidCount: 12 }, { secondsSinceFinished: 90_000 })] });
    const { container } = render(<PayoutDownloadPage />);
    await select();
    await waitFor(() => expect(container.querySelector('input[type="file"]')).not.toBeNull());
    expect(screen.queryByText('UTR results applied')).toBeNull();
  });

  it('S5/S6: a PAID payout file stays selectable (its result can be seen)', async () => {
    mockFetch({ downloads: [DOWNLOAD, PAID_DOWNLOAD], latest: [done({ paidCount: 3 }, { downloadId: 'd2', downloadCode: 'PD-2026-10-002' })] });
    render(<PayoutDownloadPage />);
    const select2 = (await screen.findByRole('combobox')) as HTMLSelectElement;
    await waitFor(() => expect([...select2.options].map((o) => o.value)).toContain('d2'));
    fireEvent.change(select2, { target: { value: 'd2' } });
    expect(await screen.findByText('3 paid · 0 failed · 0 skipped')).toBeTruthy();
  });

  it('B4: the selected file\'s apply state can\'t be read → a "couldn\'t check" note (never silence)', async () => {
    mockFetch({ latest: ['error'] });
    render(<PayoutDownloadPage />);
    await select();
    expect((await screen.findByTestId('utr-job-stop')).textContent).toMatch("Couldn't check whether an apply of this payout file is running or just finished");
  });

  it('RESUME on selecting the payout file: a running apply of it (started elsewhere / before) is shown', async () => {
    mockFetch({ latest: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 42 })], polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 43 })] });
    render(<PayoutDownloadPage />);
    await select();
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch(/Applying… 4[23] \/ 2,887/);
  });

  it('S9: polling stops on 404 ("can\'t be found") and on 403 (sign-in / access) with the reason', async () => {
    mockFetch({ polls: [() => ok({ success: false, error: 'This UTR apply was not found.' }, 404)] });
    const a = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(a.container));
    expect((await screen.findByTestId('utr-job-stop')).textContent).toMatch("This apply can't be found");
    expect(screen.queryByTestId('utr-job-progress')).toBeNull();
    a.unmount();

    const m = mockFetch({ polls: [() => ok({ success: false, error: 'Forbidden' }, 403)] });
    const b = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(b.container));
    expect((await screen.findByTestId('utr-job-stop')).textContent).toMatch('Your session has ended or you no longer have access');
    const polls = m.calls.filter((c) => /\/utr-apply-jobs\/job-1$/.test(c.url)).length;
    await new Promise((r) => setTimeout(r, 80));
    expect(m.calls.filter((c) => /\/utr-apply-jobs\/job-1$/.test(c.url)).length).toBe(polls); // stopped
  });

  it('item 1: a late "latest apply" answer is dropped once the operator has previewed a file (no result replaces the preview)', async () => {
    let release: () => void = () => undefined;
    const latestDelay = new Promise<void>((r) => { release = r; });
    mockFetch({ latest: [done({ paidCount: 99 }, { secondsSinceFinished: 60 })], latestDelay });
    const { container } = render(<PayoutDownloadPage />);
    const btn = await selectAndPreview(container); // previewed BEFORE /latest answers
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('UTR results applied')).toBeNull();
    expect(screen.queryByText('99 paid · 0 failed · 0 skipped')).toBeNull();
    expect(btn.isConnected).toBe(true); // my preview + Apply are still there
  });

  it('item 1: a late answer for a PREVIOUS selection is dropped when the selection changed', async () => {
    let release: () => void = () => undefined;
    const latestDelay = new Promise<void>((r) => { release = r; });
    mockFetch({ downloads: [DOWNLOAD, PAID_DOWNLOAD], latest: [done({ paidCount: 99 }, { secondsSinceFinished: 60 })], latestDelay });
    render(<PayoutDownloadPage />);
    const sel = (await screen.findByRole('combobox')) as HTMLSelectElement;
    await waitFor(() => expect([...sel.options].map((o) => o.value)).toContain('d2'));
    fireEvent.change(sel, { target: { value: 'd1' } });
    fireEvent.change(sel, { target: { value: '' } });
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('99 paid · 0 failed · 0 skipped')).toBeNull();
  });

  it('item 2: a job handed back after an attempt shows "Retrying automatically (attempt N of 3)" — never "worker may not be running"', async () => {
    mockFetch({ polls: [job({ attempts: 1, maxAttempts: 3, retrying: true, secondsSinceUpdate: 400 })] });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    await waitFor(() => expect(screen.getByTestId('utr-job-stall').textContent).toBe(
      'Retrying automatically (attempt 2 of 3) — nothing has been applied yet.',
    ));
    expect(screen.getByTestId('utr-job-stall').textContent).not.toMatch(/may not be running/);
  });

  it('item 3: a later refused / cancelled apply never hides the successful one — success shown, the failure labelled on top', async () => {
    mockFetch({
      latest: [job({ id: 'job-2', status: 'FAILED', error: "The background worker isn't available — nothing was applied.", requestedBy: 'Asha', finishedAt: '2027-01-01T11:00:00.000Z', secondsSinceFinished: 30 })],
      recentDone: done({ paidCount: 2887, failedCount: 0, skippedCount: 0 }, { id: 'job-1', secondsSinceFinished: 3600 }),
    });
    render(<PayoutDownloadPage />);
    await select();
    expect(await screen.findByText('2887 paid · 0 failed · 0 skipped')).toBeTruthy();
    const later = screen.getByTestId('utr-later-failure');
    expect(later.textContent).toMatch('A later apply of this payout file by Asha was NOT applied');
    expect(later.textContent).toMatch("The background worker isn't available");
    expect(later.textContent).toMatch('The result below is the last apply that went through.');
  });

  it('item 5: a FAILED apply shown on selecting the file (no preview loaded) never says "press Apply again"', async () => {
    mockFetch({ latest: [job({ status: 'FAILED', error: 'Boom. Re-applying the same file is safe.', finishedAt: '2027-01-01T11:00:00.000Z', secondsSinceFinished: 30 })] });
    render(<PayoutDownloadPage />);
    await select();
    const failed = await screen.findByTestId('utr-job-failed');
    expect(failed.textContent).toMatch('Upload the file again to re-check it, then apply.');
    expect(failed.textContent).not.toMatch(/press Apply again/);
  });

  it('S9: a progress read that fails (network) says so — and keeps checking with a back-off', async () => {
    let n = 0;
    mockFetch({
      polls: [
        () => (n++ === 0 ? Promise.reject(new TypeError('Failed to fetch')) : ok({ success: true, data: job({ status: 'RUNNING', stage: 'APPLYING', processed: 1 }) })),
      ],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect(await screen.findByTestId('utr-job-poll-trouble')).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('utr-job-poll-trouble')).toBeNull());
    expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Applying… 1 / 2,887');
  });
});
