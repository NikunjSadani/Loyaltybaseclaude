/// <reference types="vitest/globals" />
/** /sc/[token] — which logo the outlet page is given: only the host's own client's, never a fallback config's. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

let config: { slug: string; branding: { displayName: string; wordmarkColorUrl?: string } };
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-tenant-slug': 'pladisindia' }) }));
vi.mock('@/lib/platform/server', () => ({ getTenantConfig: async () => config }));
vi.mock('../load-initial-view', () => ({ loadInitialView: async () => ({ state: 'INVALID' }) }));

import ScratchOutletPage from '../page';

const logo = async () => (await ScratchOutletPage({ params: Promise.resolve({ token: 't' }) })).props.logo;

beforeEach(() => {
  config = { slug: 'pladisindia', branding: { displayName: 'Pladis India', wordmarkColorUrl: '/w.png' } };
});

describe('outlet page logo', () => {
  it('the host client’s colour wordmark, named after the client', async () => {
    expect(await logo()).toEqual({ src: '/w.png', alt: 'Pladis India' });
  });
  it('no wordmark uploaded → no logo', async () => {
    config.branding.wordmarkColorUrl = undefined;
    expect(await logo()).toBeUndefined();
  });
  it('a config that is not this host’s client (fallback) → no logo', async () => {
    config.slug = 'default';
    expect(await logo()).toBeUndefined();
  });
});
