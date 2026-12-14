/**
 * Expected-identity check (⚠️ PLATFORM-WIDE, owner-approved 2026-12-12) — front-end half:
 *  - the identity is the one the SERVER rendered into the document (<meta session-*>), read once, never re-read and
 *    never learnt from responses or live storage;
 *  - mutating same-origin /api calls carry x-expected-user / -tenant / -partner; reads, /api/auth/* and other hosts never;
 *  - a partner's in-tab outlet switch moves the expected outlet; other tabs keep theirs;
 *  - the identity 409: foreground → event; background (X-Background: 1) → no event; api-client maps it to a distinct
 *    result; isIdentityChanged() recognises it in any wrapper that kept the status.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  __resetPageIdentityForTests,
  getPageIdentity,
  isIdentityChanged,
  notePageOutletSwitched,
  pageIdentityChanged,
  registerPageIdentity,
  SESSION_IDENTITY_CHANGED_EVENT,
} from '@/lib/page-identity';
import { __resetPageIdentityFetchForTests, installPageIdentityFetch } from '@/lib/page-identity-fetch';
import { pageIdentityMeta } from '@/lib/page-identity-meta';
import { api } from '@/lib/api-client';

type Call = { url: string; headers: Headers; method: string };

function resp(status: number, headers: Record<string, string> = {}, body = '{}'): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });
}
const IDENTITY_409 = () =>
  resp(409, { 'x-session-identity': 'changed' }, JSON.stringify({
    success: false,
    error: 'This page belongs to a different sign-in. Reload the page to continue.',
    details: { code: 'SESSION_IDENTITY_CHANGED', mismatch: 'user' },
  }));

let calls: Call[];
let nextResponse: () => Response;
const origFetch = window.fetch;

function setMeta(tags: Record<string, string>) {
  document.head.querySelectorAll('meta[name^="session-"]').forEach((m) => m.remove());
  for (const [name, content] of Object.entries(tags)) {
    const m = document.createElement('meta');
    m.setAttribute('name', name);
    m.setAttribute('content', content);
    document.head.appendChild(m);
  }
}

beforeEach(() => {
  __resetPageIdentityForTests();
  __resetPageIdentityFetchForTests();
  setMeta({});
  localStorage.clear();
  calls = [];
  nextResponse = () => resp(200);
  window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    calls.push({ url, headers, method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() });
    return nextResponse();
  }) as typeof window.fetch;
});

afterEach(() => {
  window.fetch = origFetch;
  setMeta({});
});

/** The document was rendered for this identity (root layout meta), then the patch installed. */
function loadPage(tags: Record<string, string>) {
  setMeta(tags);
  installPageIdentityFetch();
}
const last = () => calls[calls.length - 1];

describe('server-rendered identity (root layout meta)', () => {
  it('pageIdentityMeta: user + tenant from the proxy headers; partner only for partner roles (own when no selection)', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(pageIdentityMeta(h({ 'x-user-id': 'u1', 'x-user-client-id': 'deoleo', 'x-user-role': 'CLIENT_ADMIN' })))
      .toEqual({ user: 'u1', tenant: 'deoleo', partner: null });
    expect(pageIdentityMeta(h({ 'x-user-id': 'p1', 'x-user-client-id': 'bajaj', 'x-user-role': 'SSS' })))
      .toEqual({ user: 'p1', tenant: 'bajaj', partner: 'own' });
    expect(pageIdentityMeta(h({ 'x-user-id': 'p1', 'x-user-client-id': 'bajaj', 'x-user-role': 'WHOLESALER', 'x-active-partner-id': 'cp-2' })))
      .toEqual({ user: 'p1', tenant: 'bajaj', partner: 'cp-2' });
    expect(pageIdentityMeta(h({}))).toBeNull(); // public page
    expect(pageIdentityMeta(h({ 'x-user-id': 'demo-admin-id', 'x-user-role': 'GIFSY_ADMIN' }))).toBeNull(); // DEMO_MODE: no tenant
  });

  it('reads the tags once; a later re-render of the tags (router.refresh with a new session) does not move it', () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    expect(getPageIdentity()).toEqual({ userId: 'user-A', tenant: 'deoleo', partner: null });
    setMeta({ 'session-user': 'user-B', 'session-tenant': 'bajaj' });
    expect(getPageIdentity()).toEqual({ userId: 'user-A', tenant: 'deoleo', partner: null });
  });

  it('never learns from responses or live storage (the late-first-response fail-open is gone)', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    localStorage.setItem('user', JSON.stringify({ id: 'user-B' }));
    nextResponse = () => resp(200, { 'x-session-user': 'user-B', 'x-session-tenant': 'bajaj' });
    await window.fetch('/api/admin/dashboard');
    await window.fetch('/api/admin/things', { method: 'POST', body: '{}' });
    expect(last().headers.get('x-expected-user')).toBe('user-A');
    expect(last().headers.get('x-expected-tenant')).toBe('deoleo');
  });

  it('signed-out document (no tags) → nothing sent, even after a response names a user', async () => {
    loadPage({});
    nextResponse = () => resp(200, { 'x-session-user': 'user-B', 'x-session-tenant': 'bajaj' });
    await window.fetch('/api/x');
    await window.fetch('/api/admin/things', { method: 'POST', body: '{}' });
    expect(last().headers.get('x-expected-user')).toBeNull();
    expect(last().headers.get('x-expected-tenant')).toBeNull();
  });
});

describe('headers on writes only', () => {
  it('POST / PUT / PATCH / DELETE to /api carry the expected identity', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await window.fetch('/api/admin/things', { method, body: method === 'DELETE' ? undefined : '{}' });
      expect(last().headers.get('x-expected-user')).toBe('user-A');
      expect(last().headers.get('x-expected-tenant')).toBe('deoleo');
      expect(last().headers.get('x-expected-partner')).toBeNull();
    }
  });

  it('GET, /api/auth/*, other hosts and non-/api paths are never stamped', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    await window.fetch('/api/admin/things');
    expect(last().headers.get('x-expected-user')).toBeNull();
    await window.fetch('/api/auth/logout-all', { method: 'POST' });
    expect(last().headers.get('x-expected-user')).toBeNull();
    await window.fetch('https://example.com/api/things', { method: 'POST' });
    expect(last().headers.get('x-expected-user')).toBeNull();
    await window.fetch('/auth/session-refresh', { method: 'POST' });
    expect(last().headers.get('x-expected-user')).toBeNull();
  });

  it('keeps the caller’s own headers and body (multipart through fetch; a Request object)', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    const fd = new FormData();
    fd.append('file', new Blob(['x']), 'a.csv');
    await window.fetch('/api/admin/upload', { method: 'POST', body: fd, headers: { 'x-custom': '1' } });
    expect(last().headers.get('x-custom')).toBe('1');
    expect(last().headers.get('x-expected-user')).toBe('user-A');
    await window.fetch(new Request(`${window.location.origin}/api/admin/things`, { method: 'POST', headers: { 'x-own': 'y' }, body: '{}' }));
    expect(last().headers.get('x-own')).toBe('y');
    expect(last().headers.get('x-expected-user')).toBe('user-A');
  });
});

describe('partner active outlet', () => {
  it('partner page sends its outlet; an in-tab switch moves it; a non-partner page never sends one', async () => {
    loadPage({ 'session-user': 'p-1', 'session-tenant': 'bajaj', 'session-partner': 'own' });
    await window.fetch('/api/rewards/redeem', { method: 'POST', body: '{}' });
    expect(last().headers.get('x-expected-partner')).toBe('own');
    notePageOutletSwitched('cp-2');
    await window.fetch('/api/rewards/redeem', { method: 'POST', body: '{}' });
    expect(last().headers.get('x-expected-partner')).toBe('cp-2');
    notePageOutletSwitched(null);
    expect(getPageIdentity().partner).toBe('own');

    __resetPageIdentityForTests();
    setMeta({ 'session-user': 'u-1', 'session-tenant': 'deoleo' });
    notePageOutletSwitched('cp-9'); // no-op: not a partner page
    expect(getPageIdentity().partner).toBeNull();
  });
});

describe('the identity 409', () => {
  it('foreground → one event; marks the page; the response is handed back unchanged', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    const seen = vi.fn();
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    nextResponse = IDENTITY_409;
    const res = await window.fetch('/api/admin/things', { method: 'POST', body: '{}' });
    window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    expect(res.status).toBe(409);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(pageIdentityChanged()).toBe(true);
  });

  it('background (X-Background: 1) → still stamped, but NO event and NO mark (no notice loop)', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    const seen = vi.fn();
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    nextResponse = IDENTITY_409;
    await window.fetch('/api/vd/campaigns/c1/process', { method: 'POST', headers: { 'X-Background': '1' } });
    window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    expect(last().headers.get('x-expected-user')).toBe('user-A');
    expect(seen).not.toHaveBeenCalled();
    expect(pageIdentityChanged()).toBe(false);
  });

  it('after a BACKGROUND identity 409, a business 409 is still treated as business (any wrapper shape)', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    nextResponse = IDENTITY_409;
    await window.fetch('/api/vd/campaigns/c1/process', { method: 'POST', headers: { 'X-Background': '1' } });
    nextResponse = () => resp(409, {}, JSON.stringify({ success: false, error: 'Already decided' }));
    const r = await api.post('/api/admin/things', {});
    expect(isIdentityChanged(r)).toBe(false);
    expect(isIdentityChanged({ ok: false, status: 409, message: 'Already decided' })).toBe(false);
  });

  it('a wrapper that kept only the API’s fixed message is recognised (status 409 + exact sentence)', () => {
    const msg = 'This page belongs to a different sign-in. Reload the page to continue.';
    expect(isIdentityChanged({ ok: false, status: 409, error: msg })).toBe(true);
    expect(isIdentityChanged({ ok: false, status: 409, message: msg })).toBe(true);
    expect(isIdentityChanged({ ok: false, status: 400, error: msg })).toBe(false);
  });

  it('a business 409 without the marker raises nothing and is not an identity refusal', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    const seen = vi.fn();
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    nextResponse = () => resp(409, {}, JSON.stringify({ success: false, error: 'Already decided' }));
    const r = await api.post('/api/admin/things', {});
    window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, seen);
    expect(seen).not.toHaveBeenCalled();
    expect(r).toEqual({ success: false, error: 'Already decided', status: 409 });
    expect(isIdentityChanged(r)).toBe(false);
  });

  it('api-client maps it to a distinct result (identityChanged + code)', async () => {
    loadPage({ 'session-user': 'user-A', 'session-tenant': 'deoleo' });
    nextResponse = IDENTITY_409;
    const r = await api.post('/api/admin/things', {});
    expect(r).toMatchObject({ success: false, status: 409, identityChanged: true, code: 'SESSION_IDENTITY_CHANGED' });
    expect(isIdentityChanged(r)).toBe(true);
  });

  it('isIdentityChanged: any wrapper that kept the 409 status, once the page was refused; details.code; never a plain 409 before', () => {
    expect(isIdentityChanged({ ok: false, status: 409, message: 'x' })).toBe(false);
    expect(isIdentityChanged({ ok: false, status: 409, details: { code: 'SESSION_IDENTITY_CHANGED' } })).toBe(true);
    registerPageIdentity({ userId: 'u' });
    // simulate the patch having seen the identity 409
    return (async () => {
      loadPage({});
      nextResponse = IDENTITY_409;
      await window.fetch('/api/x', { method: 'POST' });
      expect(isIdentityChanged({ ok: false, status: 409, message: 'x' })).toBe(true);
      expect(isIdentityChanged({ ok: false, status: 400 })).toBe(false);
      expect(isIdentityChanged(null)).toBe(false);
    })();
  });
});
