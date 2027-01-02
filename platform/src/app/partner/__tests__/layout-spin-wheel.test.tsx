/// <reference types="vitest/globals" />
/**
 * Partner layout — the "Spin the Wheel" item appears only when the client's `spinWheel` switch is on.
 * Run: npx vitest run src/app/partner/__tests__/layout-spin-wheel.test.tsx
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

type Items = { items: { label: string; href: string }[] };
const text = (items: Items['items']) => items.map((i) => `${i.label}=${i.href}`).join('|');
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/active-partner-actions', () => ({ setActivePartner: vi.fn() }));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/components/auth/require-auth', () => ({ RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/auth/session-changed-notice', () => ({ SessionChangeGate: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/layout/nav-bottom', () => ({ NavBottom: ({ items }: Items) => <p data-testid="bar">{text(items)}</p> }));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: ({ sections }: { sections: Items[] }) => <p data-testid="side">{text(sections[0].items)}</p> }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/lib/platform/client-config-context', () => ({ useClientConfig: () => ({ branding: { displayName: 'Brand' } }) }));
const featuresRef: { current: unknown } = { current: {} };
vi.mock('@/lib/partner-identity', async () => {
  const { normalizeFeatures } = await import('@/lib/tenant-features');
  return {
    usePartnerIdentity: () => ({ features: normalizeFeatures(featuresRef.current), loyaltyEnabled: true, operableOutlets: [] }),
    announceActivePartnerChanged: vi.fn(), rememberActiveOutletDisplay: vi.fn(), switchActivePartner: vi.fn(),
  };
});

import PartnerLayout from '../layout';

const WHEEL = 'Spin the Wheel=/partner/spin';
function menus(features: unknown) {
  featuresRef.current = features;
  const r = render(<PartnerLayout><div /></PartnerLayout>);
  const out = { bar: screen.getByTestId('bar').textContent!.split('|'), side: screen.getByTestId('side').textContent!.split('|') };
  r.unmount();
  return out;
}

describe('Partner layout — Spin the Wheel item', () => {
  it('switch on: one item in each menu, everything else in the same order; off / missing / junk: no item', () => {
    const off = menus({ walletModule: true });
    expect(off.bar).not.toContain(WHEEL);
    expect(off.side).not.toContain(WHEEL);
    expect(menus({ walletModule: true, spinWheel: 'true' })).toEqual(off);
    const on = menus({ walletModule: true, spinWheel: true });
    expect(on.bar).toContain(WHEEL);
    expect(on.side).toContain(WHEEL);
    expect(on.bar.filter((i) => i !== WHEEL)).toEqual(off.bar);
    expect(on.side.filter((i) => i !== WHEEL)).toEqual(off.side);
  });
});
