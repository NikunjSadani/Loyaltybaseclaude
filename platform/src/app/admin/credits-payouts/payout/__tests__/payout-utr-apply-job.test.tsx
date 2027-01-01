/// <reference types="vitest/globals" />
/**
 * /admin/credits-payouts/payout — "Apply UTR Results" as a BACKGROUND job (owner 2027-01-01, Option B).
 *
 * Bajaj PD-2026-10-001 (2,887 rows): the synchronous apply outlived the browser's request, the answer was lost and the
 * page showed "couldn't confirm". Now Apply only STARTS a job (202) and the page polls it: progress "Applying… N /
 * total", the final summary (same figures + notices as before), the server's reason on failure, and the job is resumed
 * after a reload. The "couldn't confirm" state is not reachable on this path.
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
const PREVIEW = {
  headerError: null, problemRows: [] as unknown[], problemRowCount: 0, problemRowsTruncated: false, hasErrors: false,
  canProceed: true, summary: { total: 2887, ok: 2887, skipped: 0, errors: 0, paidCount: 2880, failedCount: 7 },
};

type Job = Record<string, unknown>;
const job = (over: Job = {}): Job => ({
  id: 'job-1', downloadId: 'd1', downloadCode: 'PD-2026-10-001', status: 'QUEUED', stage: 'QUEUED', processed: 0,
  total: 2887, fileName: 'utr.xlsx', fileSha256: 'x', requestedBy: 'Gifsy Ops', createdAt: new Date().toISOString(),
  startedAt: null, finishedAt: null, attempts: 0, result: null, error: null, ...over,
});

const ok = (payload: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, json: async () => payload, blob: async () => new Blob() });

/**
 * A fetch router: `polls` is the sequence of job states GET utr-apply-jobs/:id returns (the last one repeats).
 * `start` answers POST …/utr-apply-jobs; `latest` answers GET …/utr-apply-jobs/latest.
 */
function mockFetch(o: { start?: () => Promise<unknown>; polls?: Job[]; latest?: Job | null | Array<Job | null> }) {
  const calls: Array<{ url: string; method: string }> = [];
  let i = 0;
  let li = 0;
  const latestNext = () => {
    if (!Array.isArray(o.latest)) return o.latest ?? null;
    return o.latest[Math.min(li++, o.latest.length - 1)] ?? null;
  };
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.includes('/reversals')) return ok({ success: true, data: { reversals: [], pagination: null } });
    if (url.includes('/fields')) return ok({ success: true, data: [] });
    if (url.includes('/utr-apply-jobs/latest')) return ok({ success: true, data: { job: latestNext() } });
    if (url.includes('/payout-downloads/d1/utr-apply-jobs') && method === 'POST') {
      return (o.start ?? (() => ok({ success: true, data: { job: job(), alreadyRunning: false, sameFile: true } }, 202)))();
    }
    if (url.includes('/utr-apply-jobs/')) {
      const list = o.polls ?? [job()];
      const j = list[Math.min(i++, list.length - 1)];
      return ok({ success: true, data: j });
    }
    if (url.includes('/utr?apply=true')) throw new Error('the synchronous apply must not be called');
    if (url.includes('/utr')) return ok({ success: true, data: { parseResult: PREVIEW } });
    if (url.includes('/payout-downloads')) return ok({ success: true, data: [DOWNLOAD] });
    return ok({ success: true, data: [] });
  }) as unknown as typeof fetch;
  return calls;
}

async function selectAndPreview(container: HTMLElement) {
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'd1' } });
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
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

  it('Apply STARTS a job (never the synchronous apply) and shows progress "Applying… N / total", then the final summary', async () => {
    const calls = mockFetch({
      polls: [
        job({ status: 'RUNNING', stage: 'CHECKING' }),
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 1200 }),
        job({ status: 'RUNNING', stage: 'FINISHING', processed: 2887 }),
        job({ status: 'DONE', stage: 'DONE', processed: 2887, finishedAt: new Date().toISOString(), result: DONE_RESULT }),
      ],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));

    // Progress while it runs — the file picker and the Apply button are gone (no second apply from this page).
    const progress = await screen.findByTestId('utr-job-progress');
    expect(progress.textContent).toMatch(/PD-2026-10-001: Waiting for the apply to start/);
    expect(progress.textContent).toMatch(/You can leave this page/);
    await waitFor(() => expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Applying… 1,200 / 2,887'));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1200');
    expect(screen.queryByText('Apply UTR Results')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    // Remembered, so a reload resumes it.
    expect(JSON.parse(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)!)).toEqual({ downloadId: 'd1', jobId: 'job-1' });

    // Final summary: the same figures + notices the synchronous apply showed.
    expect(await screen.findByText('Applied with issues')).toBeTruthy();
    expect(screen.getByText('2880 paid · 7 failed · 0 skipped')).toBeTruthy();
    expect(screen.getByTestId('utr-not-applied').textContent).toMatch(/Row 44 · O-9/);
    expect(screen.getByTestId('utr-tds-raised-on-paid').textContent).toMatch(/3 TDS invoices, 2 recovery rows/);
    expect(screen.getByTestId('utr-tds-credit-released').textContent).toMatch('₹50.00 TDS credit returned');
    expect(screen.queryByTestId('utr-job-progress')).toBeNull();
    // The start was ONE multipart POST to the job route; the old "couldn't confirm" state never appears.
    expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/utr-apply-jobs'))).toHaveLength(1);
    expect(calls.some((c) => c.url.includes('/utr?apply=true'))).toBe(false);
    expect(screen.queryByText(/couldn't confirm/i)).toBeNull();
  });

  it('a FAILED job shows the server\'s reason (incl. "re-applying is safe") and Apply is available again', async () => {
    const reason = 'UTR apply race on outlet O7: expected 1 entries still awaiting a result but updated 0. Nothing was applied — re-check the file and retry. '
      + 'Nothing of this attempt was applied. Re-applying the same file is safe: rows already applied are skipped and no one is notified twice.';
    mockFetch({ polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 10 }), job({ status: 'FAILED', error: reason })] });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));

    const failed = await screen.findByTestId('utr-job-failed');
    expect(failed.getAttribute('role')).toBe('alert');
    expect(failed.textContent).toMatch('UTR results were not applied (PD-2026-10-001)');
    expect(failed.textContent).toMatch(reason);
    expect(failed.textContent).toMatch(/You can press Apply again/);
    // Never a success banner; Apply is back (the server re-checks the file at start).
    expect(screen.queryByText('UTR results applied')).toBeNull();
    const btn = (await screen.findByText('Apply UTR Results')).closest('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(screen.queryByText(/couldn't confirm/i)).toBeNull();
  });

  it('a refusal at START (400 parse errors) shows the server text; nothing is followed', async () => {
    mockFetch({ start: () => ok({ success: false, error: 'Cannot apply — parse result has errors or no valid rows' }, 400) });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByRole('alert')).textContent).toBe('Cannot apply — parse result has errors or no valid rows');
    expect(screen.queryByTestId('utr-job-progress')).toBeNull();
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('the START answer is lost (network): the page looks the job up instead of guessing — and follows it', async () => {
    mockFetch({
      start: () => Promise.reject(new TypeError('Failed to fetch')),
      // Nothing when the file is selected; the job the lost start created when the page looks it up.
      latest: [null, job({ status: 'RUNNING', stage: 'APPLYING', processed: 5 })],
      polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 5 })],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch('Applying… 5 / 2,887');
    expect(screen.queryByText(/couldn't confirm/i)).toBeNull();
  });

  it('the START answer is lost and NO job exists → "didn\'t start — nothing was applied" (honest, Apply available)', async () => {
    mockFetch({ start: () => Promise.reject(new TypeError('Failed to fetch')), latest: null });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect((await screen.findByRole('alert')).textContent).toMatch("The apply didn't start (the server couldn't be reached) — nothing was applied.");
    expect(((await screen.findByText('Apply UTR Results')).closest('button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a second Start while one is running shows THAT job (the server returns it — no duplicate)', async () => {
    mockFetch({
      start: () => ok({ success: true, data: { job: job({ status: 'RUNNING', stage: 'APPLYING', processed: 700, requestedBy: 'Asha' }), alreadyRunning: true, sameFile: false } }, 202),
      polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 700 })],
    });
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    const progress = await screen.findByTestId('utr-job-progress');
    expect(progress.textContent).toMatch('Applying… 700 / 2,887');
    expect(screen.getByTestId('utr-job-note').textContent).toMatch(/already running \(started with a different file\)/);
  });

  it('RESUME after a reload: the remembered job is fetched and its progress shown, then its result', async () => {
    window.localStorage.setItem(UTR_JOB_STORAGE_KEY, JSON.stringify({ downloadId: 'd1', jobId: 'job-1' }));
    mockFetch({
      polls: [
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 2000 }),
        job({ status: 'RUNNING', stage: 'APPLYING', processed: 2500 }),
        job({ status: 'DONE', stage: 'DONE', processed: 2887, finishedAt: '2027-01-01T10:05:00.000Z', result: { ...DONE_RESULT, failedCount: 0, notApplied: [], tdsCreditReleased: [] } }),
      ],
    });
    render(<PayoutDownloadPage />);
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch(/Applying… 2,000 \/ 2,887|Applying… 2,500 \/ 2,887/);
    expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Started by Gifsy Ops.');
    expect(await screen.findByText('UTR results applied')).toBeTruthy();
    expect(screen.getByText('2880 paid · 0 failed · 0 skipped')).toBeTruthy();
    expect(screen.getByTestId('utr-job-resumed-note').textContent).toMatch(/Result of the apply by Gifsy Ops that finished/);
    // "Upload another" forgets it.
    fireEvent.click(screen.getByText('Upload another'));
    expect(window.localStorage.getItem(UTR_JOB_STORAGE_KEY)).toBeNull();
  });

  it('RESUME on selecting the payout file: a running apply of it (started elsewhere / before) is shown', async () => {
    mockFetch({ latest: job({ status: 'RUNNING', stage: 'APPLYING', processed: 42 }), polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 43 })] });
    render(<PayoutDownloadPage />);
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'd1' } });
    expect((await screen.findByTestId('utr-job-progress')).textContent).toMatch(/Applying… 4[23] \/ 2,887/);
  });

  it('a progress read that fails says so — and keeps checking (the apply runs on the server regardless)', async () => {
    let n = 0;
    mockFetch({ polls: [job({ status: 'RUNNING', stage: 'APPLYING', processed: 1 })] });
    const base = global.fetch as unknown as (i: RequestInfo | URL, init?: RequestInit) => Promise<unknown>;
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/utr-apply-jobs/job-1') && n++ === 0) return Promise.reject(new TypeError('Failed to fetch'));
      return base(input, init);
    }) as unknown as typeof fetch;
    const { container } = render(<PayoutDownloadPage />);
    fireEvent.click(await selectAndPreview(container));
    expect(await screen.findByTestId('utr-job-poll-trouble')).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('utr-job-poll-trouble')).toBeNull());
    expect(screen.getByTestId('utr-job-progress').textContent).toMatch('Applying… 1 / 2,887');
  });
});
