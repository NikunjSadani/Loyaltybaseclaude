// @vitest-environment node
/// <reference types="vitest/globals" />
import { describe, it, expect, vi } from 'vitest';
import { loadInitialView } from '../load-initial-view';

const resp = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe('loadInitialView (server first paint, §7.2)', () => {
  it('forwards the host tenant and returns the OK view when the slugs match', async () => {
    const f = vi.fn(async () => resp(200, { success: true, data: { state: 'OK', clientSlug: 'pladisindia' } }));
    const out = await loadInitialView('tok', 'PladisIndia', f as unknown as typeof fetch, 'http://api');
    expect(out).toEqual({ state: 'OK', clientSlug: 'pladisindia' });
    expect(f).toHaveBeenCalledWith('http://api/v1/public/scratch/tok', {
      headers: { 'x-tenant-slug': 'pladisindia' },
      cache: 'no-store',
    });
  });

  it('a clientSlug that differs from the host ⇒ NOT_FOUND (page 404s)', async () => {
    const f = vi.fn(async () => resp(200, { success: true, data: { state: 'OK', clientSlug: 'bajaj' } }));
    expect(await loadInitialView('tok', 'pladisindia', f as unknown as typeof fetch, 'http://api')).toBe('NOT_FOUND');
  });

  it('no host tenant ⇒ INVALID without calling the API', async () => {
    const f = vi.fn();
    expect(await loadInitialView('tok', '', f as unknown as typeof fetch, 'http://api')).toEqual({ state: 'INVALID' });
    expect(f).not.toHaveBeenCalled();
  });

  it('404 ⇒ INVALID; CLOSED / REPLACED pass through; 5xx / network ⇒ NETWORK', async () => {
    const at = (r: Response | Error) =>
      loadInitialView('tok', 'p', (async () => {
        if (r instanceof Error) throw r;
        return r;
      }) as unknown as typeof fetch, 'http://api');
    expect(await at(resp(404, { success: false }))).toEqual({ state: 'INVALID' });
    expect(await at(resp(200, { success: true, data: { state: 'CLOSED', reason: 'ENDED', message: 'x' } }))).toMatchObject({ state: 'CLOSED' });
    expect(await at(resp(200, { success: true, data: { state: 'REPLACED' } }))).toMatchObject({ state: 'REPLACED' });
    expect(await at(resp(200, { success: true, data: { state: 'NO_LONGER_VALID', message: 'This link is no longer valid.' } }))).toEqual({
      state: 'NO_LONGER_VALID',
      message: 'This link is no longer valid.',
    });
    expect(await at(resp(502, {}))).toEqual({ state: 'NETWORK' });
    expect(await at(new Error('down'))).toEqual({ state: 'NETWORK' });
  });
});
