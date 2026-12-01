/// <reference types="vitest/globals" />
/**
 * OrderPodPanel — every state is shown in words: loading, load error (+ retry), empty, uploading (per-file
 * progress), per-file failures, the cap / status block, client-admin read-only, vendor privacy window, legacy link,
 * remove with a confirm step.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { OrderPodPanel, type PodUploader, NoPodBadge } from '../OrderPodPanel';
import type { PodList } from '@/lib/pod';

const LIST = '/api/rewards/orders/o1/pod';

function listOf(over: Partial<PodList> = {}): PodList {
  return {
    orderId: 'o1',
    orderNumber: 'BAJ-1',
    status: 'DELIVERED',
    files: [],
    maxFiles: 5,
    legacyPodUrl: null,
    canUpload: true,
    uploadBlockedReason: null,
    canRemove: true,
    noPod: true,
    ...over,
  };
}

const fileRow = (id: string, name = `${id}.pdf`) => ({
  id,
  fileName: name,
  contentType: name.endsWith('.png') ? 'image/png' : 'application/pdf',
  sizeBytes: 2048,
  createdAt: new Date().toISOString(),
  uploadedBy: 'Gifsy' as const,
});

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

/** GET list → successive bodies (the last one repeats); DELETE → recorded. */
function mockFetch(lists: Array<PodList | 'error' | 'net'>) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  let i = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body as string | undefined });
    if (method === 'DELETE') return ok(listOf({ files: [] }));
    const next = lists[Math.min(i++, lists.length - 1)];
    if (next === 'net') throw new TypeError('Failed to fetch');
    if (next === 'error') return { ok: false, status: 500, json: async () => ({ success: false, error: 'Database unavailable' }) };
    return ok(next);
  }) as unknown as typeof fetch;
  return calls;
}

const pdf = (name: string) => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], name, { type: 'application/pdf' });

function pick(files: File[]) {
  fireEvent.change(screen.getByTestId('pod-input'), { target: { files } });
}

describe('OrderPodPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loading → empty: says so, shows the cap and the "no proof yet" flag', async () => {
    mockFetch([listOf()]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    expect(screen.getByTestId('pod-loading')).toBeTruthy();
    expect(await screen.findByTestId('pod-empty')).toBeTruthy();
    expect(screen.getByTestId('pod-count').textContent).toBe('(0 of 5)');
    expect(screen.getByTestId('pod-none-flag').textContent).toMatch(/no proof of delivery yet/);
  });

  it('a load failure is an alert with the server reason and a working Retry — never an empty list', async () => {
    mockFetch(['error', listOf({ files: [fileRow('a')] , noPod: false })]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    const alert = await screen.findByTestId('pod-load-error');
    expect(alert.textContent).toMatch(/Database unavailable/);
    expect(screen.queryByTestId('pod-empty')).toBeNull();
    fireEvent.click(within(alert).getByText('Retry'));
    expect(await screen.findByText('a.pdf')).toBeTruthy();
  });

  it('uploads ONE file per request in order, shows progress, then lists failures by name with the reason', async () => {
    mockFetch([listOf(), listOf({ files: [fileRow('a')], noPod: false })]);
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const uploader: PodUploader = vi.fn(async (url, file, onProgress) => {
      seen.push(`${url}|${file.name}`);
      onProgress(40);
      if (file.name === 'a.pdf') {
        await gate;
        return { ok: true, status: 201, json: { success: true } };
      }
      if (file.name === 'b.pdf') return { ok: false, status: 400, json: { success: false, error: '"b.pdf" is not a PDF, JPG or PNG file (checked from the file\'s contents).' } };
      return { ok: false, status: 0, json: null, networkError: true };
    });
    const onChanged = vi.fn();
    render(<OrderPodPanel orderId="o1" audience="portal" uploader={uploader} onChanged={onChanged} />);
    await screen.findByTestId('pod-empty');
    pick([pdf('a.pdf'), pdf('b.pdf'), pdf('c.pdf')]);

    // Uploading: the button is disabled, the progress bar announces the file + percent.
    expect(await screen.findByText(/Uploading 1 of 3: a\.pdf — 40%/)).toBeTruthy();
    expect((screen.getByTestId('pod-input') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    release();

    const summary = await screen.findByTestId('pod-summary');
    expect(summary.getAttribute('role')).toBe('alert');
    expect(summary.textContent).toMatch(/Uploaded 1 of 3 files\. 1 wasn't saved\. 1 may or may not have been saved/);
    expect(summary.textContent).toMatch(/b\.pdf.*not a PDF, JPG or PNG/);
    expect(summary.textContent).toMatch(/c\.pdf.*Couldn't reach the server/);
    expect(seen).toEqual([`${LIST}|a.pdf`, `${LIST}|b.pdf`, `${LIST}|c.pdf`]);
    expect(await screen.findByText('a.pdf')).toBeTruthy(); // reloaded list
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ noPod: false }));
  });

  it('refuses before sending: more files than the slots left, a file over 10 MB, a non-PDF/JPG/PNG', async () => {
    mockFetch([listOf({ files: [fileRow('a'), fileRow('b'), fileRow('c'), fileRow('d')] })]);
    const uploader = vi.fn() as unknown as PodUploader;
    render(<OrderPodPanel orderId="o1" audience="portal" uploader={uploader} />);
    await screen.findByText('a.pdf');
    pick([pdf('x.pdf'), pdf('y.pdf')]);
    expect((await screen.findByTestId('pod-error')).textContent).toMatch(/only 1 more can be added \(4 of 5 used\)/);
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.pdf', { type: 'application/pdf' });
    pick([big]);
    expect((await screen.findByTestId('pod-error')).textContent).toMatch(/big\.pdf" is larger than 10 MB/);
    pick([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' })]);
    expect((await screen.findByTestId('pod-error')).textContent).toMatch(/setup\.exe" is not a PDF, JPG or PNG/);
    expect(uploader).not.toHaveBeenCalled();
  });

  it('at the cap the upload is disabled and the reason is shown', async () => {
    mockFetch([listOf({ files: ['a', 'b', 'c', 'd', 'e'].map((x) => fileRow(x)), canUpload: false, uploadBlockedReason: 'This order already has the maximum of 5 proof-of-delivery files. Remove one to add another.' })]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    expect((await screen.findByTestId('pod-blocked')).textContent).toMatch(/maximum of 5/);
    expect((screen.getByTestId('pod-input') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId('pod-count').textContent).toBe('(5 of 5)');
  });

  it('client admin: read-only — files open in a new tab, no upload control, no remove', async () => {
    mockFetch([listOf({ files: [fileRow('a', 'proof.png')], canUpload: false, canRemove: false, noPod: false })]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    const link = (await screen.findByText('proof.png')).closest('a')!;
    expect(link.getAttribute('href')).toBe('/api/rewards/pod/a/file');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(screen.queryByTestId('pod-input')).toBeNull();
    expect(screen.queryByTestId('pod-remove')).toBeNull();
    expect(screen.getByText(/View only — Gifsy or the fulfilment partner adds proof of delivery/)).toBeTruthy();
  });

  it('remove asks first (with an optional reason), then DELETEs and refreshes the list', async () => {
    const calls = mockFetch([listOf({ files: [fileRow('a')], noPod: false })]);
    const onChanged = vi.fn();
    render(<OrderPodPanel orderId="o1" audience="portal" onChanged={onChanged} />);
    await screen.findByText('a.pdf');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.pdf' }));
    expect(await screen.findByText('Remove this proof of delivery?')).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false); // nothing until confirmed
    fireEvent.change(screen.getByLabelText('Reason (optional)'), { target: { value: 'wrong photo' } });
    fireEvent.click(screen.getByTestId('pod-remove-confirm'));
    await waitFor(() => expect(calls.find((c) => c.method === 'DELETE')).toBeTruthy());
    const del = calls.find((c) => c.method === 'DELETE')!;
    expect(del.url).toBe('/api/rewards/orders/o1/pod/a');
    expect(JSON.parse(del.body ?? '{}')).toEqual({ reason: 'wrong photo' });
    expect(await screen.findByTestId('pod-empty')).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
  });

  it('shows an older typed proof link read-only', async () => {
    mockFetch([listOf({ legacyPodUrl: 'https://old.example/pod.jpg', noPod: false })]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    const legacy = await screen.findByTestId('pod-legacy');
    expect(within(legacy).getByRole('link').getAttribute('href')).toBe('https://old.example/pod.jpg');
  });

  it('vendor: uses the vendor routes; once the privacy window closes it says so and offers no upload', async () => {
    const calls = mockFetch([listOf({ canRemove: false, piiWithheld: true, canUpload: false, uploadBlockedReason: 'The privacy window for this order has passed …' })]);
    render(<OrderPodPanel orderId="o1" audience="vendor" />);
    expect((await screen.findByTestId('pod-withheld')).textContent).toMatch(/privacy window/);
    expect(screen.queryByTestId('pod-input')).toBeNull();
    expect(calls[0].url).toBe('/api/vendor/orders/o1/pod');
  });

  it('vendor: can upload on its own order (no remove control)', async () => {
    mockFetch([listOf({ canRemove: false, files: [fileRow('a')] })]);
    render(<OrderPodPanel orderId="o1" audience="vendor" />);
    const link = (await screen.findByText('a.pdf')).closest('a')!;
    expect(link.getAttribute('href')).toBe('/api/vendor/pod/a/file');
    expect((screen.getByTestId('pod-input') as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByTestId('pod-remove')).toBeNull();
  });

  it('a 401 mid-run (session lapsed) renews via a normal fetch and retries that file once', async () => {
    const calls = mockFetch([listOf(), listOf(), listOf({ files: [fileRow('a')], noPod: false })]);
    let n = 0;
    const uploader: PodUploader = vi.fn(async () => (++n === 1 ? { ok: false, status: 401, json: { error: 'Unauthorized' } } : { ok: true, status: 201, json: {} }));
    render(<OrderPodPanel orderId="o1" audience="portal" uploader={uploader} />);
    await screen.findByTestId('pod-empty');
    pick([pdf('a.pdf')]);
    expect((await screen.findByTestId('pod-summary')).textContent).toBe('Uploaded 1 of 1 file.');
    expect(uploader).toHaveBeenCalledTimes(2);
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('the progress live region exists before any upload (so it is announced)', async () => {
    mockFetch([listOf()]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    await screen.findByTestId('pod-empty');
    expect(screen.getByTestId('pod-announce').getAttribute('aria-live')).toBe('polite');
  });

  it('the live region announces each file START and FINISH only — never the percentage steps', async () => {
    mockFetch([listOf(), listOf({ files: [fileRow('a')], noPod: false })]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const uploader: PodUploader = vi.fn(async (_u, _f, onProgress) => {
      onProgress(10);
      onProgress(55);
      await gate;
      return { ok: true, status: 201, json: {} };
    });
    render(<OrderPodPanel orderId="o1" audience="portal" uploader={uploader} />);
    await screen.findByTestId('pod-empty');
    pick([pdf('a.pdf')]);
    const live = screen.getByTestId('pod-announce');
    await waitFor(() => expect(live.textContent).toBe('Uploading 1 of 1: a.pdf'));
    expect(live.textContent).not.toMatch(/%/);
    release();
    await waitFor(() => expect(live.textContent).toBe('a.pdf uploaded (1 of 1).'));
  });

  it('after a confirmed Remove, focus moves to the panel heading', async () => {
    mockFetch([listOf({ files: [fileRow('a')], noPod: false })]);
    render(<OrderPodPanel orderId="o1" audience="portal" />);
    await screen.findByText('a.pdf');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.pdf' }));
    fireEvent.click(await screen.findByTestId('pod-remove-confirm'));
    const heading = await screen.findByRole('heading', { name: /Proof of delivery/ });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('vendor: tells the vendor to contact Gifsy to remove a wrong file', async () => {
    mockFetch([listOf({ canRemove: false, files: [fileRow('a')] })]);
    render(<OrderPodPanel orderId="o1" audience="vendor" />);
    await screen.findByText('a.pdf');
    expect(screen.getByText(/Contact Gifsy to remove a wrong file/)).toBeTruthy();
  });

  it('a new refreshKey (e.g. the order status changed) re-reads the list', async () => {
    const calls = mockFetch([listOf({ canUpload: false, uploadBlockedReason: 'Proof of delivery can be added once the order is Dispatched (it is Processing).' }), listOf()]);
    const { rerender } = render(<OrderPodPanel orderId="o1" audience="portal" refreshKey="PROCESSING" />);
    expect((await screen.findByTestId('pod-blocked')).textContent).toMatch(/once the order is Dispatched/);
    rerender(<OrderPodPanel orderId="o1" audience="portal" refreshKey="DISPATCHED" />);
    await waitFor(() => expect(screen.queryByTestId('pod-blocked')).toBeNull());
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('closing the panel mid-upload does NOT drop files: the rest still upload and any failure is shown in a dialog', async () => {
    mockFetch([listOf()]);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sent: string[] = [];
    const uploader: PodUploader = vi.fn(async (_u, f, _p, signal) => {
      sent.push(f.name);
      if (f.name === 'a.pdf') await gate;
      expect(signal.aborted).toBe(false);
      return f.name === 'b.pdf'
        ? { ok: false, status: 400, json: { success: false, error: 'Not a real PDF' } }
        : { ok: true, status: 201, json: {} };
    });
    const onUploadingChange = vi.fn();
    const { unmount } = render(<OrderPodPanel orderId="o1" audience="portal" uploader={uploader} onUploadingChange={onUploadingChange} />);
    await screen.findByTestId('pod-empty');
    pick([pdf('a.pdf'), pdf('b.pdf')]);
    await waitFor(() => expect(onUploadingChange).toHaveBeenCalledWith(true));
    unmount();
    release();
    await waitFor(() => expect(alertSpy).toHaveBeenCalled());
    expect(sent).toEqual(['a.pdf', 'b.pdf']);
    expect(String(alertSpy.mock.calls[0][0])).toMatch(/1 of 2 file\(s\) uploaded[\s\S]*b\.pdf: Not a real PDF/);
    expect(onUploadingChange).toHaveBeenLastCalledWith(false);
    alertSpy.mockRestore();
  });


  it('NoPodBadge reads "No POD"', () => {
    render(<NoPodBadge />);
    expect(screen.getByTestId('no-pod-badge').textContent).toBe('No POD');
  });
});
