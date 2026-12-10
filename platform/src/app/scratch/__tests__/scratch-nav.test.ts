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
import { scratchAccessNote, scratchRoleLabel, zonalZoneText, zoneIsSet, type ScratchMe, type ScratchNavKey } from '@/lib/scratch/me';

const ALL: Record<ScratchNavKey, boolean> = { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: true, approvals: true, cardHistory: true };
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
      // (Payments / Outlet list / Employee hierarchy / Approver access / Downloads have exact role gates and no navKey, so they stay for
      // HO / Gifsy — as before. Approvals and Card history have /me keys, so a /me that denies them removes them.)
      const hrefs = scratchNavFor(role, denyAll).map((i) => i.href);
      expect(hrefs[0]).toBe(SCRATCH_HOME_PATH);
      expect(hrefs).not.toContain('/scratch/approvals');
      expect(hrefs).not.toContain('/scratch/card-history');
      expect(hrefs.filter((h) => !['/scratch/payments', '/scratch/outlets', '/admin/hierarchy?from=scratch', '/scratch/approvers', '/scratch/login-history', '/admin/downloads?from=scratch'].includes(h))).toEqual([SCRATCH_HOME_PATH]);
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

  it('HO: Approvals, Summary, Transactions, Unclaimed, Allocate, Reports, then Approvers + Outlet list + Employee hierarchy + Downloads', () => {
    expect(labels(scratchHomeTiles('CLIENT_ADMIN', meOf('CLIENT_ADMIN', 'HO', { redeem: false, setup: false })))).toBe(
      'Approvals,Summary,Transactions,Unclaimed,Allocate,Reports,Card history,Approver access,Outlet list,Employee hierarchy,Login history,Downloads',
    );
  });

  it('Gifsy: Summary, Transactions, Approvals, Payments, Setup, Unclaimed, then the rest', () => {
    expect(labels(scratchHomeTiles('GIFSY_ADMIN', meOf('GIFSY_ADMIN', 'GIFSY', { redeem: false })))).toBe(
      'Summary,Transactions,Approvals,Payments,Setup,Unclaimed,Allocate,Reports,Card history,Approver access,Employee hierarchy,Login history,Downloads',
    );
  });

  it('MIS (view only): Summary, Transactions, Unclaimed, Reports — no action-only tile even if /me wrongly allows it', () => {
    expect(labels(scratchHomeTiles('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: false })))).toBe('Summary,Transactions,Unclaimed,Reports,Card history');
  });

  it('MIS allowed to approve (/me approvals:true — owner 2026-12-07): Approvals first, then the view-only tiles; never Approvers', () => {
    expect(labels(scratchHomeTiles('MIS_USER', meOf('MIS_USER', 'MIS')))).toBe('Approvals,Summary,Transactions,Unclaimed,Reports,Card history');
  });

  it('/me failed (null) → the role menu, ordered by the role — but never a grant-only item (MIS gets no Approvals)', () => {
    expect(labels(scratchHomeTiles('CLIENT_ADMIN', null))).toBe('Approvals,Summary,Transactions,Unclaimed,Allocate,Reports,Card history,Approver access,Outlet list,Employee hierarchy,Login history,Downloads');
    expect(labels(scratchHomeTiles('MIS_USER', null))).toBe('Summary,Transactions,Unclaimed,Reports,Card history');
  });
});

describe('scratch-nav — Outlet list + Employee hierarchy (owner 2026-12-07)', () => {
  const hrefsFor = (role: string, kind: ScratchMe['kind']) => scratchNavFor(role, meOf(role, kind)).map((i) => i.href);

  it('Outlet list (/scratch/outlets): CLIENT_ADMIN only — not Gifsy (has Setup → Outlets), MIS or sales', () => {
    expect(SCRATCH_NAV.find((n) => n.href === '/scratch/outlets')).toMatchObject({ label: 'Outlet list', roles: ['CLIENT_ADMIN'] });
    expect(hrefsFor('CLIENT_ADMIN', 'HO')).toContain('/scratch/outlets');
    for (const [role, kind] of [['GIFSY_ADMIN', 'GIFSY'], ['MIS_USER', 'MIS'], ['SALES_HO', 'SALES'], ['SALES_ISR', 'SALES']] as const) {
      expect(hrefsFor(role, kind)).not.toContain('/scratch/outlets');
    }
  });

  it('Employee hierarchy (/admin/hierarchy?from=scratch — the admin layout offers the way back): CLIENT_ADMIN + GIFSY_ADMIN — not MIS or sales', () => {
    expect(SCRATCH_NAV.find((n) => n.href === '/admin/hierarchy?from=scratch')).toMatchObject({ label: 'Employee hierarchy', roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] });
    expect(hrefsFor('CLIENT_ADMIN', 'HO')).toContain('/admin/hierarchy?from=scratch');
    expect(hrefsFor('GIFSY_ADMIN', 'GIFSY')).toContain('/admin/hierarchy?from=scratch');
    for (const [role, kind] of [['MIS_USER', 'MIS'], ['SALES_HO', 'SALES'], ['SALES_ISR', 'SALES']] as const) {
      expect(hrefsFor(role, kind)).not.toContain('/admin/hierarchy?from=scratch');
    }
  });

  it('neither sits under /scratch/setup (Setup would light up with it) and Setup stays Gifsy-only', () => {
    expect('/scratch/outlets'.startsWith('/scratch/setup/')).toBe(false);
    expect(SCRATCH_NAV.find((n) => n.href === '/scratch/setup')?.roles).toEqual(['GIFSY_ADMIN']);
    expect(hrefsFor('CLIENT_ADMIN', 'HO')).not.toContain('/scratch/setup');
  });

  it('the phone bar for HO / Gifsy is unchanged: the new entries rank after the most-used and go under More', () => {
    const ho = mobileNavSplit(scratchNavFor('CLIENT_ADMIN', meOf('CLIENT_ADMIN', 'HO', { redeem: false, setup: false })), 'CLIENT_ADMIN');
    expect(labels(ho.bar)).toBe('Home,Summary,Transactions,Approvals,More');
    expect(ho.more.map((m) => m.label)).toEqual(expect.arrayContaining(['Outlet list', 'Employee hierarchy']));
  });
});

describe('scratch-nav — Downloads (/admin/downloads?from=scratch, 2026-12-08)', () => {
  const DL = '/admin/downloads?from=scratch';
  const hrefsFor = (role: string, me: ScratchMe | null) => scratchNavFor(role, me).map((i) => i.href);

  it('the item: exact role gate CLIENT_ADMIN + GIFSY_ADMIN, no navKey, ?from=scratch for the way back', () => {
    expect(SCRATCH_NAV.find((n) => n.href === DL)).toMatchObject({ label: 'Downloads', roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] });
    expect(SCRATCH_NAV.find((n) => n.href === DL)?.navKey).toBeUndefined();
  });

  it.each([
    ['CLIENT_ADMIN', 'HO'],
    ['GIFSY_ADMIN', 'GIFSY'],
  ] as const)('shown to %s — with /me and on the failed-/me fallback; as a Home tile too', (role, kind) => {
    expect(hrefsFor(role, meOf(role, kind))).toContain(DL);
    expect(hrefsFor(role, null)).toContain(DL);
    expect(scratchHomeTiles(role, meOf(role, kind)).map((i) => i.href)).toContain(DL);
  });

  it.each([
    ['MIS_USER', 'MIS'],
    ['SALES_HO', 'SALES'],
    ['SALES_STATE_HEAD', 'SALES'],
    ['SALES_ASM', 'SALES'],
    ['SALES_SO', 'SALES'],
    ['SALES_ISR', 'SALES'],
  ] as const)('hidden from %s (would be refused / bounced) — whatever /me says, and on the fallback', (role, kind) => {
    expect(hrefsFor(role, meOf(role, kind))).not.toContain(DL);
    expect(hrefsFor(role, null)).not.toContain(DL);
    expect(scratchHomeTiles(role, meOf(role, kind)).map((i) => i.href)).not.toContain(DL);
  });

  it('it ranks after the most-used: the HO / Gifsy phone bars are unchanged and it sits under More', () => {
    const ho = mobileNavSplit(scratchNavFor('CLIENT_ADMIN', meOf('CLIENT_ADMIN', 'HO')), 'CLIENT_ADMIN');
    expect(labels(ho.bar)).toBe('Home,Summary,Transactions,Approvals,More');
    expect(ho.more.map((m) => m.href)).toContain(DL);
    const gifsy = mobileNavSplit(scratchNavFor('GIFSY_ADMIN', meOf('GIFSY_ADMIN', 'GIFSY')), 'GIFSY_ADMIN');
    expect(labels(gifsy.bar)).toBe('Home,Summary,Transactions,Approvals,More');
    expect(gifsy.more.map((m) => m.href)).toContain(DL);
  });
});

describe('scratch-nav — Card history (old app CardHistory.tsx)', () => {
  const hrefsFor = (role: string, kind: ScratchMe['kind']) => scratchNavFor(role, meOf(role, kind)).map((i) => i.href);
  it('sales managers, HO, Gifsy and MIS — not the bottom sales rung (old app: not isr / vsr)', () => {
    const item = SCRATCH_NAV.find((n) => n.href === '/scratch/card-history');
    expect(item?.label).toBe('Card history');
    expect(item?.navKey).toBe('cardHistory'); // /me hides it from a manager rung with nobody below them
    for (const [role, kind] of [['SALES_HO', 'SALES'], ['SALES_STATE_HEAD', 'SALES'], ['SALES_ASM', 'SALES'], ['SALES_SO', 'SALES'], ['CLIENT_ADMIN', 'HO'], ['GIFSY_ADMIN', 'GIFSY'], ['MIS_USER', 'MIS']] as const) {
      expect(hrefsFor(role, kind)).toContain('/scratch/card-history');
    }
    expect(hrefsFor('SALES_ISR', 'SALES')).not.toContain('/scratch/card-history');
  });
  it('the HO / Gifsy / sales phone bars are unchanged (it ranks after the most-used)', () => {
    expect(labels(mobileNavSplit(scratchNavFor('SALES_SO', meOf('SALES_SO', 'SALES')), 'SALES_SO').bar)).toBe('Home,Redeem,Summary,Allocate,More');
    expect(labels(mobileNavSplit(scratchNavFor('GIFSY_ADMIN', meOf('GIFSY_ADMIN', 'GIFSY')), 'GIFSY_ADMIN').bar)).toBe('Home,Summary,Transactions,Approvals,More');
  });
});

describe('scratch-nav — Approvals for an MIS user + the Approvers screen (owner 2026-12-07)', () => {
  const hrefsFor = (role: string, me: ScratchMe | null) => scratchNavFor(role, me).map((i) => i.href);

  it('Approvals: HO / Gifsy always; MIS only when /me says approvals:true; SALES never', () => {
    expect(SCRATCH_NAV.find((n) => n.href === '/scratch/approvals')).toMatchObject({
      roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER'],
      navKey: 'approvals',
      grantRoles: ['MIS_USER'],
    });
    expect(hrefsFor('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: true }))).toContain('/scratch/approvals');
    expect(hrefsFor('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: false }))).not.toContain('/scratch/approvals');
    expect(hrefsFor('MIS_USER', null)).not.toContain('/scratch/approvals');
    expect(hrefsFor('SALES_HO', meOf('SALES_HO', 'SALES', { approvals: true }))).not.toContain('/scratch/approvals');
  });

  it('a granted MIS user gets ONLY Approvals extra — no Allocate / Redeem / Payments / Setup / Outlet list / Approvers', () => {
    const plain = hrefsFor('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: false }));
    const granted = hrefsFor('MIS_USER', meOf('MIS_USER', 'MIS'));
    expect(granted.filter((h) => !plain.includes(h))).toEqual(['/scratch/approvals']);
  });

  it('Approvers (/scratch/approvers): CLIENT_ADMIN + GIFSY_ADMIN only', () => {
    expect(SCRATCH_NAV.find((n) => n.href === '/scratch/approvers')).toMatchObject({ label: 'Approver access', roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] });
    expect(hrefsFor('CLIENT_ADMIN', meOf('CLIENT_ADMIN', 'HO'))).toContain('/scratch/approvers');
    expect(hrefsFor('GIFSY_ADMIN', meOf('GIFSY_ADMIN', 'GIFSY'))).toContain('/scratch/approvers');
    for (const [role, kind] of [['MIS_USER', 'MIS'], ['SALES_HO', 'SALES']] as const) expect(hrefsFor(role, meOf(role, kind))).not.toContain('/scratch/approvers');
  });

  it('a granted MIS user’s phone bar: Home + Approvals + their most-used views', () => {
    expect(labels(mobileNavSplit(scratchNavFor('MIS_USER', meOf('MIS_USER', 'MIS')), 'MIS_USER').bar)).toBe('Home,Summary,Transactions,Approvals,More');
  });
});

describe('scratch-nav — Card history follows /me (audit 2026-12-07 #10)', () => {
  it('a sales manager with nobody below (/me cardHistory:false) gets no Card history item or tile — no dead end', () => {
    const me = meOf('SALES_SO', 'SALES', { cardHistory: false });
    expect(scratchNavFor('SALES_SO', me).map((i) => i.href)).not.toContain('/scratch/card-history');
    expect(scratchHomeTiles('SALES_SO', me).map((i) => i.href)).not.toContain('/scratch/card-history');
    expect(scratchNavFor('SALES_SO', meOf('SALES_SO', 'SALES')).map((i) => i.href)).toContain('/scratch/card-history');
  });
});

describe('scratchRoleLabel / scratchAccessNote — one label everywhere (audit 2026-12-07 #8)', () => {
  it('MIS: "view + approvals" only when /me says so; others unchanged', () => {
    expect(scratchRoleLabel('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: true }))).toBe('MIS (view + approvals)');
    expect(scratchRoleLabel('MIS_USER', meOf('MIS_USER', 'MIS', { approvals: false }))).toBe('MIS (view only)');
    expect(scratchRoleLabel('MIS_USER', null)).toBe('MIS (view only)');
    expect(scratchRoleLabel('CLIENT_ADMIN', null)).toBe('Head office');
    expect(scratchRoleLabel('GIFSY_ADMIN', null)).toBe('Gifsy admin');
    expect(scratchRoleLabel('SALES_SO', null)).toBe('Sales');
    expect(scratchAccessNote(meOf('MIS_USER', 'MIS', { approvals: false }))).toBe('view only');
    expect(scratchAccessNote(meOf('MIS_USER', 'MIS', { approvals: true }))).toMatch(/you can approve cards under Approvals/);
    expect(scratchAccessNote(meOf('CLIENT_ADMIN', 'HO'))).toBe('');
  });
});

describe('scratch-nav — Login history (/scratch/login-history, owner 2026-12-09)', () => {
  const LH = '/scratch/login-history';
  const hrefsFor = (role: string, me: ScratchMe | null) => scratchNavFor(role, me).map((i) => i.href);

  it('the item: exact role gate CLIENT_ADMIN + GIFSY_ADMIN, no navKey', () => {
    expect(SCRATCH_NAV.find((n) => n.href === LH)).toMatchObject({ label: 'Login history', roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] });
    expect(SCRATCH_NAV.find((n) => n.href === LH)?.navKey).toBeUndefined();
  });

  it.each([
    ['CLIENT_ADMIN', 'HO'],
    ['GIFSY_ADMIN', 'GIFSY'],
  ] as const)('shown to %s — with /me, on the failed-/me fallback and as a Home tile', (role, kind) => {
    expect(hrefsFor(role, meOf(role, kind))).toContain(LH);
    expect(hrefsFor(role, null)).toContain(LH);
    expect(scratchHomeTiles(role, meOf(role, kind)).map((i) => i.href)).toContain(LH);
  });

  it.each([
    ['MIS_USER', 'MIS'],
    ['SALES_HO', 'SALES'],
    ['SALES_STATE_HEAD', 'SALES'],
    ['SALES_ASM', 'SALES'],
    ['SALES_SO', 'SALES'],
    ['SALES_ISR', 'SALES'],
    ['GIFSY_STAFF', 'GIFSY'],
  ] as const)('hidden from %s — whatever /me says, and on the fallback', (role, kind) => {
    expect(hrefsFor(role, meOf(role, kind))).not.toContain(LH);
    expect(hrefsFor(role, null)).not.toContain(LH);
    expect(scratchHomeTiles(role, meOf(role, kind)).map((i) => i.href)).not.toContain(LH);
  });

  it('the HO / Gifsy phone bars are unchanged — Login history sits under More', () => {
    for (const [role, kind] of [['CLIENT_ADMIN', 'HO'], ['GIFSY_ADMIN', 'GIFSY']] as const) {
      const split = mobileNavSplit(scratchNavFor(role, meOf(role, kind)), role);
      expect(labels(split.bar)).toBe('Home,Summary,Transactions,Approvals,More');
      expect(split.more.map((m) => m.href)).toContain(LH);
    }
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin login ─────────────────────────────────────────────────────────
describe('scratch-nav — the zonal admin (ZONAL_ADMIN)', () => {
  // /me for a zonal admin: kind SALES, nav from the server (redeem / approvals / setup false).
  const zonalNav = { redeem: false, approvals: false, setup: false };
  const zonal = (z: Partial<NonNullable<NonNullable<ScratchMe['sales']>['zonal']>> = {}): ScratchMe => ({
    ...meOf('ZONAL_ADMIN', 'SALES', zonalNav),
    sales: {
      salesUserId: 'su-t', name: 'Tara', employeeCode: 'T1', levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: true, teamSize: 3,
      zonal: { znmId: 'su-z', zoneStatus: 'OK', label: 'ZTMSE', znm: { id: 'su-z', name: 'Zeb', employeeCode: 'Z9', removed: false }, ...z },
    },
  });

  it('menu snapshot: Home, Summary, Allocate, Transactions, Unclaimed, Reports, Card history — never Redeem / Approvals / Payments / Setup / HO pages', () => {
    expect(labels(scratchNavFor('ZONAL_ADMIN', zonal()))).toBe('Home,Summary,Allocate,Transactions,Unclaimed,Reports,Card history');
    // Even if /me failed (role gate only): no Redeem, Approvals, Payments, Setup, Outlet list, hierarchy, logins, downloads.
    const roleOnly = scratchNavFor('ZONAL_ADMIN', null).map((i) => i.href);
    for (const href of ['/scratch/redeem', '/scratch/approvals', '/scratch/payments', '/scratch/setup', '/scratch/outlets', '/scratch/approvers', '/scratch/login-history', '/admin/hierarchy?from=scratch', '/admin/downloads?from=scratch']) {
      expect(roleOnly).not.toContain(href);
    }
  });
  it('Home tiles: Allocate first (no Redeem tile)', () => {
    expect(labels(scratchHomeTiles('ZONAL_ADMIN', zonal()))).toBe('Allocate,Summary,Transactions,Unclaimed,Reports,Card history');
  });
  it('role label = the client’s name for the level; "Zonal admin" before /me answers', () => {
    expect(scratchRoleLabel('ZONAL_ADMIN', zonal())).toBe('ZTMSE');
    expect(scratchRoleLabel('ZONAL_ADMIN', null)).toBe('Zonal admin');
    expect(scratchRoleLabel('SALES_ISR', null)).toBe('Sales');
  });
  it('zone line: "Your zone: …", or zone not set → ask head office', () => {
    expect(zonalZoneText(zonal().sales!.zonal!)).toBe('Your zone: Zeb (Z9)');
    expect(zonalZoneText(zonal({ znmId: null, zoneStatus: 'NO_ZONE', znm: null }).sales!.zonal!)).toMatch(/^Zone not set — ask head office/);
    expect(zoneIsSet(zonal({ znmId: null, zoneStatus: 'ZNM_INVALID', znm: null }).sales!.zonal!)).toBe(false);
    expect(zonalZoneText(zonal({ zoneStatus: 'ZNM_REMOVED' }).sales!.zonal!)).toMatch(/^Your zone: Zeb \(Z9\) — znm was removed/);
  });
});
