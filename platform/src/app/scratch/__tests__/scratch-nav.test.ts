/// <reference types="vitest/globals" />
/**
 * scratch-nav.ts (owner 2026-12-07 tile Home): Home first in the menu + always on the phone bar (≤ 5 with "More"),
 * the Home tiles per role (same role gate + /me filtering as the menu, most-used first), and the highlight rule
 * (no href is a prefix of another item's section).
 * Run: npx vitest run src/app/scratch/__tests__/scratch-nav.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  mobileNavSplit,
  SCRATCH_BOTTOM_BAR_MAX,
  SCRATCH_DASHBOARD_PATH,
  SCRATCH_HOME_PATH,
  SCRATCH_NAV,
  scratchHomeTiles,
  scratchNavFor,
} from '../scratch-nav';
import type { ScratchMe, ScratchNavKey } from '@/lib/scratch/me';

const ALL: Record<ScratchNavKey, boolean> = { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: true };
const meOf = (role: string, kind: ScratchMe['kind'], nav: Partial<Record<ScratchNavKey, boolean>> = {}): ScratchMe => ({
  role, kind, readOnly: kind === 'MIS', seesAmounts: kind !== 'SALES', canExport: true, sales: null, campaigns: [], nav: { ...ALL, ...nav },
});
const labels = (items: { label: string }[]) => items.map((i) => i.label).join(',');

describe('scratch-nav — Home', () => {
  it('Home is the first menu item, at /scratch/home, for every role; the old dashboard is "Summary"', () => {
    expect(SCRATCH_NAV[0]).toMatchObject({ href: SCRATCH_HOME_PATH, label: 'Home', roles: 'all' });
    expect(SCRATCH_HOME_PATH).toBe('/scratch/home');
    expect(SCRATCH_NAV.find((n) => n.href === SCRATCH_DASHBOARD_PATH)?.label).toBe('Summary');
    for (const role of ['SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN']) {
      // /me has no `home` key — Home must survive the /me filter even when /me denies everything it knows about
      const denyAll = meOf(role, 'SALES', Object.fromEntries(Object.keys(ALL).map((k) => [k, false])));
      // (Approvals / Payments have exact role gates and no navKey, so they stay for HO / Gifsy — as before.)
      const hrefs = scratchNavFor(role, denyAll).map((i) => i.href);
      expect(hrefs[0]).toBe(SCRATCH_HOME_PATH);
      expect(hrefs.filter((h) => !['/scratch/approvals', '/scratch/payments'].includes(h))).toEqual([SCRATCH_HOME_PATH]);
    }
  });

  it.each([
    ['SALES_SO', 'SALES'],
    ['CLIENT_ADMIN', 'HO'],
    ['MIS_USER', 'MIS'],
    ['GIFSY_ADMIN', 'GIFSY'],
  ] as const)('%s (%s): the phone bar holds at most 5 entries and always Home', (role, kind) => {
    const nav = scratchNavFor(role, meOf(role, kind));
    const { bar, more } = mobileNavSplit(nav, role);
    expect(bar.length).toBeLessThanOrEqual(SCRATCH_BOTTOM_BAR_MAX);
    expect(bar[0].href).toBe(SCRATCH_HOME_PATH);
    // nothing lost: every menu item is on the bar or under More
    expect([...bar.map((b) => b.href), ...more.map((m) => m.href)].filter((h) => h !== '/scratch/more').sort()).toEqual(nav.map((n) => n.href).sort());
  });

  it('a rep with the full menu keeps Home, Redeem, Allocate and Summary on the bar', () => {
    const nav = scratchNavFor('SALES_ISR', meOf('SALES_ISR', 'SALES'));
    expect(labels(mobileNavSplit(nav, 'SALES_ISR').bar)).toBe('Home,Redeem,Summary,Allocate,More');
  });

  it('highlight rule: no href is the parent section of another (exact match or href + "/")', () => {
    for (const a of SCRATCH_NAV) for (const b of SCRATCH_NAV) if (a !== b) expect(b.href.startsWith(a.href + '/')).toBe(false);
    expect(SCRATCH_NAV.some((n) => n.href === '/scratch')).toBe(false);
  });
});

describe('scratchHomeTiles — one tile per screen the user has, most-used first, never Home itself', () => {
  it('sales rep: Redeem first, then Allocate (has a team), My summary, Transactions, Unclaimed, Reports; no Approvals / Payments / Setup', () => {
    expect(labels(scratchHomeTiles('SALES_ISR', meOf('SALES_ISR', 'SALES')))).toBe('Redeem,Allocate,Summary,Transactions,Unclaimed,Reports');
  });

  it('a rep with nobody below and no Excel rung: no Allocate, no Reports tile (/me denies them)', () => {
    expect(labels(scratchHomeTiles('SALES_ISR', meOf('SALES_ISR', 'SALES', { allocate: false, reports: false, setup: false })))).toBe(
      'Redeem,Summary,Transactions,Unclaimed',
    );
  });

  it('HO: Approvals, Summary, Transactions, Unclaimed, Allocate, Reports', () => {
    expect(labels(scratchHomeTiles('CLIENT_ADMIN', meOf('CLIENT_ADMIN', 'HO', { redeem: false, setup: false })))).toBe(
      'Approvals,Summary,Transactions,Unclaimed,Allocate,Reports',
    );
  });

  it('Gifsy: Summary, Transactions, Approvals, Payments, Setup, Unclaimed, then the rest', () => {
    expect(labels(scratchHomeTiles('GIFSY_ADMIN', meOf('GIFSY_ADMIN', 'GIFSY', { redeem: false })))).toBe(
      'Summary,Transactions,Approvals,Payments,Setup,Unclaimed,Allocate,Reports',
    );
  });

  it('MIS (view only): Summary, Transactions, Unclaimed, Reports — no action-only tile even if /me wrongly allows it', () => {
    expect(labels(scratchHomeTiles('MIS_USER', meOf('MIS_USER', 'MIS')))).toBe('Summary,Transactions,Unclaimed,Reports');
  });

  it('/me failed (null) → the role menu, ordered by the role', () => {
    expect(labels(scratchHomeTiles('CLIENT_ADMIN', null))).toBe('Approvals,Summary,Transactions,Unclaimed,Allocate,Reports');
  });
});
