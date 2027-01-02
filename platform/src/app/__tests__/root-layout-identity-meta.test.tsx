// @vitest-environment node
/**
 * Expected-identity check: the ROOT LAYOUT renders who the document was rendered for (<meta session-*>) from the
 * proxy's verified-token request headers — and nothing on a signed-out / public page.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

let reqHeaders = new Headers();
let scratchOnly = false;
let spinOnly = false;
vi.mock('next/headers', () => ({ headers: async () => reqHeaders }));
vi.mock('next/font/google', () => ({ Inter: () => ({ variable: 'font-inter' }) }));
vi.mock('@/lib/platform/server', () => ({
  getTenantConfig: async () => ({ slug: 'bajaj', branding: { displayName: 'Bajaj', primaryColor: '#123456', faviconUrl: null } }),
  getBrandStyle: () => ':root{}',
  isScratchOnlyTenant: async () => scratchOnly,
  isSpinOnlyTenant: async () => spinOnly,
}));
vi.mock('@/components/ui/toast', () => ({ ToastProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/platform/client-config-context', () => ({ ClientConfigProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/pwa/PwaHead', () => ({ default: () => null }));
vi.mock('@/components/pwa/ServiceWorkerRegister', () => ({ default: () => null }));
vi.mock('@/components/pwa/InstallPrompt', () => ({ default: () => null }));
vi.mock('@/components/pwa/PushSubscriptionManager', () => ({ default: () => null }));
vi.mock('@/components/pwa/InstallBeacon', () => ({ default: () => null }));
vi.mock('@/components/auth/SessionExpiryGuard', () => ({ default: () => null }));
vi.mock('@/components/pwa/ClientMediumHeader', () => ({ default: () => null }));
vi.mock('@/components/StaleDeploymentGuard', () => ({ default: () => null }));
vi.mock('@/components/rbac/permission-denied-toast', () => ({ default: () => null }));

import RootLayout from '@/app/layout';

async function html(h: Record<string, string>): Promise<string> {
  reqHeaders = new Headers(h);
  return renderToStaticMarkup(await RootLayout({ children: null }));
}

beforeEach(() => { reqHeaders = new Headers(); scratchOnly = false; spinOnly = false; });

describe('root layout — expected-identity meta', () => {
  it('staff page: session-user + session-tenant, no partner', async () => {
    const out = await html({ 'x-user-id': 'op-1', 'x-user-client-id': 'bajaj', 'x-user-role': 'GIFSY_ADMIN', 'x-pathname': '/admin/dashboard' });
    expect(out).toContain('<meta name="session-user" content="op-1"/>');
    expect(out).toContain('<meta name="session-tenant" content="bajaj"/>');
    expect(out).not.toContain('session-partner');
  });

  it('partner page: the outlet selection (own when none)', async () => {
    expect(await html({ 'x-user-id': 'p-1', 'x-user-client-id': 'bajaj', 'x-user-role': 'SSS' }))
      .toContain('<meta name="session-partner" content="own"/>');
    expect(await html({ 'x-user-id': 'p-1', 'x-user-client-id': 'bajaj', 'x-user-role': 'SSS', 'x-active-partner-id': 'cp-2' }))
      .toContain('<meta name="session-partner" content="cp-2"/>');
  });

  it('signed-out / public page: no identity tags', async () => {
    const out = await html({ 'x-pathname': '/sc/tok' });
    expect(out).not.toContain('session-user');
    expect(out).not.toContain('session-tenant');
  });
});

describe('root layout — iPhone home-screen icon', () => {
  const TAG = 'rel="apple-touch-icon"';
  it('a scratch-only client gets its own icon; every other client is unchanged', async () => {
    expect(await html({ 'x-pathname': '/scratch/home' })).not.toContain(TAG);
    scratchOnly = true;
    expect(await html({ 'x-pathname': '/scratch/home' })).toContain('/icons/bajaj/apple-touch-icon-180.png');
  });

  it('a wheel-only client gets its own icon too', async () => {
    spinOnly = true;
    expect(await html({ 'x-pathname': '/wheel/home' })).toContain('/icons/bajaj/apple-touch-icon-180.png');
    expect(await html({ 'x-pathname': '/sales/dashboard' })).not.toContain(TAG);
  });

  it('is not repeated where the sales / partner app head already adds it', async () => {
    scratchOnly = true;
    expect(await html({ 'x-pathname': '/sales/dashboard' })).not.toContain(TAG);
  });
});
