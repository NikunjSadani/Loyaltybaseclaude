import 'reflect-metadata';

// ConfigModule.forRoot() reads .env files the moment app.module.ts is imported. This spec only reads @Module /
// decorator metadata, so stub forRoot to an inert dynamic module (no env/file access, nothing is booted).
jest.mock('@nestjs/config', () => {
  const actual = jest.requireActual('@nestjs/config');
  class StubConfigModule {}
  return { ...actual, ConfigModule: { ...actual.ConfigModule, forRoot: () => ({ module: StubConfigModule, global: true }) } };
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppModule } from '../../app.module';
import { AuthController } from '../../auth/auth.controller';
import { NotificationsController } from '../../notifications/notifications.controller';
import { PushController } from '../../push/push.controller';
import { AdminFeatureFlagsController } from '../../admin-core/feature-flags.controller';
import { TenantSettingsController } from '../../tenant/tenant-settings.controller';
import { OffPortalPaymentsController } from '../../off-portal-payments/off-portal-payments.controller';
import { AdminHierarchyConfigController } from '../../admin-core/hierarchy-config.controller';
import { AdminSalesUsersController } from '../../admin-core/sales-users.controller';
import { SalesController } from '../../sales/sales.controller';
import { ExportsController } from '../../exports/exports.controller';
import { SCRATCH_ONLY_ALLOWED_KEY } from './scratch-only-allowed.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { SPIN_ZONAL_ALLOWED } from '../../spin/access/spin-zonal-allowed';
import { SCRATCH_MODULE_CONTROLLERS, SPIN_MODULE_CONTROLLERS, collectModuleControllers } from './scratch-only.guard';

type Ctor = abstract new (...args: never[]) => unknown;

/**
 * THE SHARED ALLOW-LIST (⚠️ PLATFORM-WIDE, owner-approved 2026-12-09; per-handler only — security audit M1): every
 * non-scratch-module handler a scratch-only brand's own staff may call, with the platform call site that needs it
 * (paths under platform/src). Derived from the scratch portal (app/scratch/**, lib/scratch/**), the two /admin pages
 * a scratch-only CLIENT_ADMIN may open (Employee Hierarchy, Downloads), the layouts/components those render, and the
 * sales layout a scratch-only sales user passes through. The scratch module's own controllers are allowed separately.
 * @Public handlers (sign-in, OTP, refresh, outlet pages) need no entry — the guard never applies to them.
 */
const SHARED_ALLOW_LIST: Array<{ controller: Ctor; handler: string; file: string; route: string; calledBy: string }> = [
  { controller: AuthController, handler: 'me', file: 'auth/auth.controller.ts', route: 'GET /v1/auth/me', calledBy: 'lib/use-permissions.ts:128, lib/platform/use-auth-tenant.ts:22, components/pwa/PushSubscriptionManager.tsx:76' },
  { controller: AuthController, handler: 'logoutAll', file: 'auth/auth.controller.ts', route: 'POST /v1/auth/logout-all', calledBy: 'app/sales/profile/page.tsx:155 (self-service, own sessions)' },
  { controller: NotificationsController, handler: 'list', file: 'notifications/notifications.controller.ts', route: 'GET /v1/notifications', calledBy: 'admin/layout.tsx:570 bell → lib/notifications/use-notifications.ts:159' },
  { controller: NotificationsController, handler: 'unreadCount', file: 'notifications/notifications.controller.ts', route: 'GET /v1/notifications/unread-count', calledBy: 'lib/notifications/use-notifications.ts:121' },
  { controller: NotificationsController, handler: 'markRead', file: 'notifications/notifications.controller.ts', route: 'POST /v1/notifications/:id/read', calledBy: 'lib/notifications/use-notifications.ts:216' },
  { controller: NotificationsController, handler: 'markAllRead', file: 'notifications/notifications.controller.ts', route: 'POST /v1/notifications/read-all', calledBy: 'lib/notifications/use-notifications.ts:239' },
  { controller: PushController, handler: 'reportInstall', file: 'push/push.controller.ts', route: 'POST /v1/push/installed', calledBy: 'components/pwa/InstallBeacon.tsx:63 (root layout)' },
  { controller: PushController, handler: 'getVapidPublicKey', file: 'push/push.controller.ts', route: 'GET /v1/push/vapid-public-key', calledBy: 'lib/pwa/push.ts:46 (PushSubscriptionManager, root layout)' },
  { controller: PushController, handler: 'subscribe', file: 'push/push.controller.ts', route: 'POST /v1/push/subscribe', calledBy: 'lib/pwa/push.ts:105' },
  { controller: PushController, handler: 'unsubscribe', file: 'push/push.controller.ts', route: 'POST /v1/push/unsubscribe', calledBy: 'lib/pwa/push.ts:143 (sign-out, lib/auth-client.ts:174)' },
  { controller: AdminFeatureFlagsController, handler: 'getFeatures', file: 'admin-core/feature-flags.controller.ts', route: 'GET /v1/admin/settings/features', calledBy: 'admin/layout.tsx:264' },
  { controller: TenantSettingsController, handler: 'get', file: 'tenant/tenant-settings.controller.ts', route: 'GET /v1/settings', calledBy: 'admin/layout.tsx:271 → lib/gifsy-settings.ts:196' },
  { controller: OffPortalPaymentsController, handler: 'presence', file: 'off-portal-payments/off-portal-payments.controller.ts', route: 'GET /v1/admin/off-portal-payments/presence', calledBy: 'admin/layout.tsx:274 → lib/off-portal-payments.ts:273' },
  { controller: AdminHierarchyConfigController, handler: 'get', file: 'admin-core/hierarchy-config.controller.ts', route: 'GET /v1/admin/hierarchy-config', calledBy: 'admin/hierarchy/page.tsx:302' },
  { controller: AdminHierarchyConfigController, handler: 'save', file: 'admin-core/hierarchy-config.controller.ts', route: 'PUT /v1/admin/hierarchy-config', calledBy: 'admin/hierarchy/page.tsx:365' },
  { controller: AdminHierarchyConfigController, handler: 'enableZonalLevel', file: 'admin-core/hierarchy-config.controller.ts', route: 'POST /v1/admin/hierarchy-config/zonal-level', calledBy: 'admin/hierarchy/_components/zonal-panel.tsx (turn on / rename — ZTMSE 2026-12-10)' },
  { controller: AdminHierarchyConfigController, handler: 'disableZonalLevel', file: 'admin-core/hierarchy-config.controller.ts', route: 'DELETE /v1/admin/hierarchy-config/zonal-level', calledBy: 'admin/hierarchy/_components/zonal-panel.tsx (turn off)' },
  { controller: AdminHierarchyConfigController, handler: 'createZonalEmployee', file: 'admin-core/hierarchy-config.controller.ts', route: 'POST /v1/admin/hierarchy-config/zonal-employee', calledBy: 'admin/hierarchy/_components/zonal-panel.tsx (add a ZTMSE)' },
  { controller: AdminHierarchyConfigController, handler: 'setZonalZone', file: 'admin-core/hierarchy-config.controller.ts', route: 'PUT /v1/admin/hierarchy-config/zonal-zone', calledBy: 'admin/hierarchy/_components/zonal-panel.tsx (change zone)' },
  { controller: AdminSalesUsersController, handler: 'options', file: 'admin-core/sales-users.controller.ts', route: 'GET /v1/admin/sales-users/options', calledBy: 'admin/hierarchy/page.tsx:328' },
  { controller: AdminSalesUsersController, handler: 'byCode', file: 'admin-core/sales-users.controller.ts', route: 'GET /v1/admin/sales-users/by-code/:code', calledBy: 'admin/hierarchy/page.tsx:341' },
  { controller: AdminSalesUsersController, handler: 'update', file: 'admin-core/sales-users.controller.ts', route: 'PATCH /v1/admin/sales-users/:id', calledBy: 'components/admin/EditUserModal.tsx:232' },
  { controller: AdminSalesUsersController, handler: 'retrySignOut', file: 'admin-core/sales-users.controller.ts', route: 'POST /v1/admin/sales-users/:id/revoke-sessions', calledBy: 'components/admin/EditUserModal.tsx:297' },
  { controller: SalesController, handler: 'getMe', file: 'sales/sales.controller.ts', route: 'GET /v1/sales/me', calledBy: 'app/sales/layout.tsx:64 (getSalesMe)' },
  { controller: ExportsController, handler: 'list', file: 'exports/exports.controller.ts', route: 'GET /v1/admin/exports', calledBy: 'components/exports/downloads-panel.tsx:209,292 → lib/exports/download.ts:182 (scratch kinds only for scratch-only staff)' },
  { controller: ExportsController, handler: 'get', file: 'exports/exports.controller.ts', route: 'GET /v1/admin/exports/:id', calledBy: 'lib/exports/download.ts:241 (scratch kinds only)' },
  { controller: ExportsController, handler: 'download', file: 'exports/exports.controller.ts', route: 'GET /v1/admin/exports/:id/download', calledBy: 'lib/exports/download.ts:210 (scratch kinds only)' },
];
const pinned = SHARED_ALLOW_LIST.map((e) => `${e.controller.name}.${e.handler}`).sort();

const ROOT = path.resolve(__dirname, '..', '..'); // api/src
const SELF_DIR = path.join(ROOT, 'scratch', 'scratch-only');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/** Every method name on a controller's prototype chain (stops at Object.prototype). */
function handlerNames(c: Ctor): string[] {
  const names = new Set<string>();
  for (let p = (c as unknown as { prototype: object }).prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const n of Object.getOwnPropertyNames(p)) {
      if (n === 'constructor') continue;
      const d = Object.getOwnPropertyDescriptor(p, n);
      if (d && typeof d.value === 'function') names.add(n);
    }
  }
  return [...names];
}

describe('Scratch-only shared allow-list — runtime metadata over the REAL app module graph (M2)', () => {
  const appControllers = [...collectModuleControllers(AppModule)] as Ctor[];

  it('walks the real AppModule graph (sanity: many controllers, incl. every pinned one and every scratch one)', () => {
    expect(appControllers.length).toBeGreaterThan(80);
    for (const e of SHARED_ALLOW_LIST) expect(appControllers).toContain(e.controller);
    for (const c of SCRATCH_MODULE_CONTROLLERS) expect(appControllers).toContain(c);
  });

  // ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10): the zonal admin login is never an admin / sales role. Outside
  // the scratch module it appears in NO @Roles list (class or handler), so RolesGuard refuses it on every admin / sales
  // route; the ScratchOnlyGuard refuses it on every role-open non-allow-listed route (SCRATCH_PORTAL_ONLY_ROLES).
  // The one exception: the individually pinned Spin-the-Wheel reads (owner-approved 2026-12-25). Only those exact handlers of a
  // registered wheel controller are skipped; any other wheel handler, or a class-level ZONAL_ADMIN, still fails here.
  it('ZONAL_ADMIN is in no @Roles list outside the scratch module', () => {
    const wheelPinned = new Set(SPIN_ZONAL_ALLOWED.map((k) => k.split('#')[1]));
    const skipped: string[] = [];
    const hits: string[] = [];
    for (const c of appControllers) {
      if (SCRATCH_MODULE_CONTROLLERS.has(c)) continue;
      const cls = (Reflect.getMetadata(ROLES_KEY, c) as string[] | undefined) ?? [];
      if (cls.includes('ZONAL_ADMIN')) hits.push(c.name);
      const proto = (c as unknown as { prototype: Record<string, object> }).prototype;
      for (const h of handlerNames(c)) {
        const roles = (Reflect.getMetadata(ROLES_KEY, proto[h]) as string[] | undefined) ?? [];
        if (!roles.includes('ZONAL_ADMIN')) continue;
        const name = `${c.name}.${h}`;
        (SPIN_MODULE_CONTROLLERS.has(c) && wheelPinned.has(name) ? skipped : hits).push(name);
      }
    }
    expect(hits).toEqual([]);
    expect(skipped.sort()).toEqual([...wheelPinned].sort()); // no stale entry in the pinned list
  });

  it('the zonal-admin hierarchy endpoints are admin-only (GIFSY_ADMIN + CLIENT_ADMIN, class-level)', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminHierarchyConfigController)).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
  });

  it('NO controller carries a class-level (whole-controller) allowance', () => {
    const classLevel = appControllers.filter((c) => Reflect.getMetadata(SCRATCH_ONLY_ALLOWED_KEY, c) !== undefined).map((c) => c.name);
    expect(classLevel).toEqual([]);
  });

  it('the handlers carrying @ScratchOnlyAllowed() are EXACTLY the pinned list', () => {
    const found: string[] = [];
    for (const c of appControllers) {
      const proto = (c as unknown as { prototype: Record<string, object> }).prototype;
      for (const h of handlerNames(c)) {
        if (Reflect.getMetadata(SCRATCH_ONLY_ALLOWED_KEY, proto[h]) !== undefined) found.push(`${c.name}.${h}`);
      }
    }
    expect(found.sort()).toEqual(pinned);
  });

  it.each(SHARED_ALLOW_LIST.map((e) => [`${e.controller.name}.${e.handler}`, e] as const))('%s is a real handler marked true', (_n, e) => {
    const fn = (e.controller as unknown as { prototype: Record<string, unknown> }).prototype[e.handler];
    expect(typeof fn).toBe('function');
    expect(Reflect.getMetadata(SCRATCH_ONLY_ALLOWED_KEY, fn as object)).toBe(true);
  });

  it('second net — token grep: the marker / key appear outside scratch-only/ ONLY as @ScratchOnlyAllowed() on the pinned handlers', () => {
    const perFile = new Map<string, number>();
    const strayKeyUses: string[] = [];
    for (const f of walkTs(ROOT)) {
      if (f.startsWith(SELF_DIR + path.sep)) continue;
      const text = fs.readFileSync(f, 'utf8');
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      if (/SCRATCH_ONLY_ALLOWED_KEY|['"`]scratchOnlyAllowed['"`]/.test(text)) strayKeyUses.push(rel);
      if (!text.includes('ScratchOnlyAllowed')) continue;
      const decorators = (text.match(/@ScratchOnlyAllowed\(\)/g) ?? []).length;
      const mentions = (text.match(/ScratchOnlyAllowed/g) ?? []).length;
      // Every mention is either THE import line or a decorator use (a comment mentioning it would also fail here).
      const imports = (text.match(/^import \{ ScratchOnlyAllowed \} from '[./]+scratch\/scratch-only\/scratch-only-allowed\.decorator';\r?$/gm) ?? []).length;
      expect(`${rel}: imports=${imports} mentions=${mentions}`).toBe(`${rel}: imports=1 mentions=${decorators + 1}`);
      perFile.set(rel, decorators);
    }
    expect(strayKeyUses).toEqual([]);
    const expected = new Map<string, number>();
    for (const e of SHARED_ALLOW_LIST) expected.set(e.file, (expected.get(e.file) ?? 0) + 1);
    expect(Object.fromEntries([...perFile].sort())).toEqual(Object.fromEntries([...expected].sort()));
  });
});
