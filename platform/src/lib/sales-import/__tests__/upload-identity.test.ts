/**
 * Expected-identity check (⚠️ PLATFORM-WIDE, owner-approved 2026-12-12) × Sales Import chunked upload:
 * an identity 409 on a part / the create / the complete is a STOP (never retried, the import is never looked up with
 * the other session — that read used to say "cancelled or deleted"); the store stops for good with an honest message.
 * Run: npx vitest run src/lib/sales-import/__tests__/upload-identity.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { continueUpload, uploadInParts, UploadIdentityChangedError, UploadStoppedError, type UploadSession } from '../upload';
import { __resetUploadStoreForTests, getUploadState, startUpload, IDENTITY_STOPPED_MESSAGE } from '../upload-store';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const identity409 = () =>
  json(409, { success: false, error: 'This page belongs to a different sign-in. Reload the page to continue.', details: { code: 'SESSION_IDENTITY_CHANGED' } }, { 'x-session-identity': 'changed' });

const origFetch = globalThis.fetch;
let calls: Array<{ url: string; method: string }>;

function route(handler: (url: string, method: string) => Response) {
  calls = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    return handler(url, method);
  }) as typeof fetch;
}

beforeEach(() => __resetUploadStoreForTests());
afterEach(() => {
  globalThis.fetch = origFetch;
  __resetUploadStoreForTests();
});

describe('sales-import upload — identity 409', () => {
  it('a part refused for identity → UploadIdentityChangedError (a stop), sent ONCE (not retried)', async () => {
    route(() => identity409());
    const session: UploadSession = { importId: 'imp-1', partSize: 5, partCount: 2, confirmed: new Set() };
    const err = await continueUpload(new File(['0123456789'], 'a.csv'), session, { onProgress: () => {}, sleep: () => Promise.resolve() })
      .catch((e) => e);
    expect(err).toBeInstanceOf(UploadIdentityChangedError);
    expect(err).toBeInstanceOf(UploadStoppedError);
    expect(calls.filter((c) => c.url.includes('/parts/'))).toHaveLength(1);
  });

  it('create refused for identity → UploadIdentityChangedError', async () => {
    route(() => identity409());
    const err = await uploadInParts(new File(['x'], 'a.csv'), { onProgress: () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadIdentityChangedError);
  });

  it('complete refused for identity → stop WITHOUT reading the import status with the other session', async () => {
    route((url, method) => (url.endsWith('/complete') ? identity409() : method === 'POST' ? json(200, { success: true, data: { partNumber: 0 } }) : json(404, { success: false, error: 'Not found' })));
    const session: UploadSession = { importId: 'imp-1', partSize: 5, partCount: 1, confirmed: new Set() };
    const err = await continueUpload(new File(['01234'], 'a.csv'), session, { onProgress: () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadIdentityChangedError);
    expect(calls.some((c) => c.method === 'GET')).toBe(false);
  });

  it('store: stops for good with the honest message — no unusable Resume, never "cancelled or deleted"', async () => {
    route((url, method) => {
      if (url.endsWith('/uploads')) return json(200, { success: true, data: { importId: 'imp-1', partSize: 5, partCount: 2 } });
      if (url.includes('/parts/0')) return json(200, { success: true, data: { partNumber: 0 } });
      if (url.includes('/parts/1')) return identity409();
      return json(404, { success: false, error: 'Not found' }); // a status read with the other session would 404
    });
    startUpload(new File(['0123456789'], 'a.csv'));
    await vi.waitFor(() => expect(getUploadState().phase).toBe('idle'));
    const s = getUploadState();
    expect(s.canResume).toBe(false);
    expect(s.error).toBe(IDENTITY_STOPPED_MESSAGE);
    expect(s.error).toMatch(/sign-in changed, so the upload stopped\. Reload the page, then upload the file again/);
    expect(s.error).toMatch(/cleaned up automatically within 24 hours/);
    expect(s.error).not.toMatch(/cancelled|deleted|Resume/i);
    expect(calls.some((c) => c.method === 'GET' || c.method === 'DELETE')).toBe(false);
  });
});
