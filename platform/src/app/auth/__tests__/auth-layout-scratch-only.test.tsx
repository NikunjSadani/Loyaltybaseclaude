// @vitest-environment node
/**
 * Sign-in brand panel wording (plan §2 "F-a", owner-approved PLATFORM-WIDE 2026-11-30).
 *
 * A scratch-only tenant (clients.features.scratchOnly === true, surfaced pre-login as the single
 * `scratchOnly` boolean on the public tenant-routing payload) sees scratch-card wording and NO
 * loyalty stats. EVERY other tenant (Deoleo, Bajaj, a flagless DB-only tenant, the no-slug default)
 * must render byte-identical to before — pinned by snapshots recorded against the UNCHANGED layout.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '@/lib/platform/client-config';
import { DEOLEO_CONFIG } from '@/lib/platform/client-registry';
import { DEFAULT_CLIENT_CONFIG } from '@/lib/platform/default-client-config';

let tenantConfig: ClientConfig = DEOLEO_CONFIG;
let scratchOnly = false;
let spinOnly = false;
vi.mock('@/lib/platform/server', () => ({
  getTenantConfig: async () => tenantConfig,
  isScratchOnlyTenant: async () => scratchOnly,
  isSpinOnlyTenant: async () => spinOnly,
  getBrandStyle: () => '',
}));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));

const BAJAJ: ClientConfig = {
  ...DEFAULT_CLIENT_CONFIG,
  slug: 'bajaj',
  branding: {
    ...DEFAULT_CLIENT_CONFIG.branding,
    displayName: 'Bajaj Consumer Care Ltd',
    appName: 'Bajaj Loyalty Club',
    wordmarkWhiteUrl: '/api/public/branding-assets?key=branding%2Fbajaj%2Fwm.png',
  },
};
const FLAGLESS: ClientConfig = {
  ...DEFAULT_CLIENT_CONFIG,
  slug: 'acme',
  branding: { ...DEFAULT_CLIENT_CONFIG.branding, displayName: 'Acme Foods' },
};

async function markup(): Promise<string> {
  const { default: AuthLayout } = await import('@/app/auth/layout');
  return renderToStaticMarkup(await AuthLayout({ children: <div data-testid="form" /> }));
}

beforeEach(() => {
  tenantConfig = DEOLEO_CONFIG;
  scratchOnly = false;
  spinOnly = false;
});

describe('sign-in layout — wheel-only tenant', () => {
  it('shows Spin the Wheel wording, and no loyalty or scratch copy', async () => {
    tenantConfig = FLAGLESS;
    spinOnly = true;
    const html = await markup();
    expect(html).toContain('Spin the Wheel');
    expect(html).toContain('Spin &amp; win gifts');
    expect(html).toContain('Staff sign-in · outlets open the link sent to them');
    for (const other of ['Scratch', 'Trade Loyalty', 'Earn rewards every', '₹2Cr+', 'Sign in to continue']) {
      expect(html).not.toContain(other);
    }
    expect(html).toContain('Acme Foods');
    expect(html).toContain('data-testid="form"');
  });
});

describe('sign-in layout — non-scratch tenants are byte-identical to before', () => {
  it('Deoleo', async () => {
    tenantConfig = DEOLEO_CONFIG;
    expect(await markup()).toMatchSnapshot();
  });

  it('Bajaj (app name + uploaded wordmark)', async () => {
    tenantConfig = BAJAJ;
    expect(await markup()).toMatchSnapshot();
  });

  it('a flagless DB-only tenant (no wordmark)', async () => {
    tenantConfig = FLAGLESS;
    expect(await markup()).toMatchSnapshot();
  });

  it('no slug (DEFAULT config)', async () => {
    tenantConfig = DEFAULT_CLIENT_CONFIG;
    expect(await markup()).toMatchSnapshot();
  });

  it('keeps the loyalty copy + stats when NOT scratch-only', async () => {
    tenantConfig = FLAGLESS;
    const html = await markup();
    expect(html).toContain('Earn rewards every<br/>time you sell');
    expect(html).toContain('Track targets, collect points');
    expect(html).toContain('₹2Cr+');
    expect(html).toContain('Trade Loyalty');
    expect(html).toContain('Sign in to continue');
    expect(html).not.toContain('Staff sign-in');
  });
});

describe('sign-in layout — scratch-only tenant', () => {
  it('shows scratch-card wording and NO loyalty copy or stats', async () => {
    tenantConfig = FLAGLESS;
    scratchOnly = true;
    const html = await markup();
    expect(html).toContain('Scratch &amp; win cash rewards');
    expect(html).toContain('Scratch Cards');
    // UI/UX audit: clearly STAFF sign-in; outlets are pointed at their link (both the desktop panel and the phone strip)
    expect(html).toContain('Staff sign-in');
    expect(html).toContain('Outlets don&#x27;t sign in here — they open the link sent to them.');
    expect(html).toContain('Staff sign-in · outlets open the link sent to them');
    expect(html).not.toContain('Sign in to continue');
    for (const loyalty of [
      'Earn rewards every',
      'time you sell',
      'Track targets',
      'collect points',
      'Trade Loyalty',
      '50K+',
      '₹2Cr+',
      '120+',
      'Partners',
      'Points Redeemed',
      'Schemes',
    ]) {
      expect(html).not.toContain(loyalty);
    }
    // Branding (name / wordmark) and the form slot are unaffected.
    expect(html).toContain('Acme Foods');
    expect(html).toContain('data-testid="form"');
  });

  it('keeps the tenant wordmark when one is uploaded', async () => {
    tenantConfig = BAJAJ;
    scratchOnly = true;
    const html = await markup();
    expect(html).toContain('branding%2Fbajaj%2Fwm.png');
    expect(html).not.toContain('₹2Cr+');
  });
});
