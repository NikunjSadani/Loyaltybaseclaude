/**
 * useOpenProgramTerms — the "Open the PDF" fallback link (shown when the browser gives no tab handle) must never point
 * at a stale document or a dead signed URL (Bajaj staging bug 2026-12-15).
 *   FB-1  the offered document id changes → the link is dropped (a stale tap would open the OLD version).
 *   FB-2  a link minted for the document the page is about to offer (re-read in flight) is kept once it is offered.
 *   FB-3  the link is dropped before the 15-min signed URL expires (~14 min), and on return to a tab past that age.
 *   FB-4  no offeredId passed → no document filtering (backward compatible).
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PROGRAM_TERMS_FALLBACK_MAX_AGE_MS, useOpenProgramTerms } from '../program-terms';

let mintId = 'ptd-2';
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, statusText: '', json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

beforeEach(() => {
  mintId = 'ptd-2';
  vi.stubGlobal('fetch', vi.fn(() => ok({ success: true, data: { url: `/api/help/media?token=${mintId}`, id: mintId } })));
  vi.spyOn(window, 'open').mockReturnValue(null); // the browser gives no tab handle → fallback link
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openWithFallback(offered: string | null | undefined) {
  const hook = renderHook(({ id }: { id: string | null | undefined }) => useOpenProgramTerms(undefined, id), { initialProps: { id: offered } });
  await act(async () => { await hook.result.current.open(); });
  return hook;
}

describe('useOpenProgramTerms fallback link', () => {
  it('FB-1: offered document changes (V2 → V3) → the V2 link is cleared and stays cleared', async () => {
    const hook = await openWithFallback('ptd-2');
    expect(hook.result.current.fallbackUrl).toBe('/api/help/media?token=ptd-2');
    hook.rerender({ id: 'ptd-3' });
    expect(hook.result.current.fallbackUrl).toBeNull(); // not even one render with the stale link
    hook.rerender({ id: 'ptd-2' }); // flipping back does not resurrect it
    expect(hook.result.current.fallbackUrl).toBeNull();
  });

  it('FB-1b: the document is withdrawn (offered → null) → link cleared', async () => {
    const hook = await openWithFallback('ptd-2');
    hook.rerender({ id: null });
    expect(hook.result.current.fallbackUrl).toBeNull();
  });

  it('FB-2: mint returned a NEWER document than offered → hidden until the page offers it, then shown', async () => {
    mintId = 'ptd-3';
    const hook = await openWithFallback('ptd-2');
    expect(hook.result.current.fallbackUrl).toBeNull();
    hook.rerender({ id: 'ptd-3' });
    expect(hook.result.current.fallbackUrl).toBe('/api/help/media?token=ptd-3');
  });

  it('FB-3: dropped at ~14 min (before the 15-min signed URL dies); a fresh tap mints a new one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hook = await openWithFallback('ptd-2');
    expect(hook.result.current.fallbackUrl).not.toBeNull();
    act(() => { vi.advanceTimersByTime(PROGRAM_TERMS_FALLBACK_MAX_AGE_MS - 1000); });
    expect(hook.result.current.fallbackUrl).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(hook.result.current.fallbackUrl).toBeNull();
    expect(PROGRAM_TERMS_FALLBACK_MAX_AGE_MS).toBeLessThan(15 * 60 * 1000);
    await act(async () => { await hook.result.current.open(); });
    expect(hook.result.current.fallbackUrl).toBe('/api/help/media?token=ptd-2');
  });

  it('FB-3b: returning to a tab whose link is past its age (timer throttled in the background) drops it', async () => {
    const hook = await openWithFallback('ptd-2');
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + PROGRAM_TERMS_FALLBACK_MAX_AGE_MS + 1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(hook.result.current.fallbackUrl).toBeNull());
  });

  it('FB-4: no offeredId → link shown regardless of the minted id', async () => {
    const hook = await openWithFallback(undefined);
    expect(hook.result.current.fallbackUrl).toBe('/api/help/media?token=ptd-2');
  });
});
