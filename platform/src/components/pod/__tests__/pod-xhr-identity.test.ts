/**
 * POD uploads go through XMLHttpRequest (for progress), which the page-identity fetch patch does not see — the uploader
 * must add the page's expected-identity headers itself, after open() and before send().
 * Run: npx vitest run src/components/pod/__tests__/pod-xhr-identity.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { xhrUploader } from '../OrderPodPanel';
import { registerPageIdentity, __resetPageIdentityForTests, SESSION_IDENTITY_CHANGED_EVENT } from '@/lib/page-identity';

type Call = [string, ...unknown[]];
let calls: Call[] = [];

class FakeXhr {
  upload: { onprogress: unknown } = { onprogress: null };
  withCredentials = false;
  status = 200;
  responseText = '{}';
  onload: (() => void) | null = null;
  respHeaders: Record<string, string> = {};
  getResponseHeader(n: string) { return this.respHeaders[n.toLowerCase()] ?? null; }
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) { calls.push(['open', method, url]); }
  setRequestHeader(k: string, v: string) { calls.push(['header', k, v]); }
  send() { calls.push(['send']); this.onload?.(); }
  abort() { calls.push(['abort']); }
}

beforeEach(() => {
  calls = [];
  __resetPageIdentityForTests();
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});
afterEach(() => {
  vi.unstubAllGlobals();
  __resetPageIdentityForTests();
});

describe('POD xhrUploader — expected identity headers (R5 #9)', () => {
  it('sends x-expected-user / x-expected-tenant, set after open() and before send()', async () => {
    registerPageIdentity({ userId: 'u-1', tenant: 'bajaj' });
    const res = await xhrUploader('/api/pod/o1', new File(['x'], 'a.pdf'), () => {}, new AbortController().signal);
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      ['open', 'POST', '/api/pod/o1'],
      ['header', 'x-expected-user', 'u-1'],
      ['header', 'x-expected-tenant', 'bajaj'],
      ['send'],
    ]);
  });

  it('nothing latched → no identity headers (the API does not check — today\'s behaviour)', async () => {
    await xhrUploader('/api/pod/o1', new File(['x'], 'a.pdf'), () => {}, new AbortController().signal);
    expect(calls.filter((c) => c[0] === 'header')).toEqual([]);
  });

  it('an identity 409 on the upload raises the full-screen notice event (as the fetch patch does)', async () => {
    registerPageIdentity({ userId: 'u-1', tenant: 'bajaj' });
    class Refused extends FakeXhr {
      status = 409;
      respHeaders = { 'x-session-identity': 'changed' };
    }
    vi.stubGlobal('XMLHttpRequest', Refused);
    const seen = vi.fn();
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    const res = await xhrUploader('/api/pod/o1', new File(['x'], 'a.pdf'), () => {}, new AbortController().signal);
    window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    expect(res.ok).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('a business 409 (no identity marker) does NOT raise the notice', async () => {
    class Business extends FakeXhr {
      status = 409;
    }
    vi.stubGlobal('XMLHttpRequest', Business);
    const seen = vi.fn();
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    await xhrUploader('/api/pod/o1', new File(['x'], 'a.pdf'), () => {}, new AbortController().signal);
    window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
