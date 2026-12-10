/**
 * ZTMSE phase 1 (owner 2026-12-10, ⚠️ platform-wide) — the zonal admin login (role ZONAL_ADMIN) is admitted to EXACTLY
 * these scratch routes: me / landing / Summary / Transactions (+ Excel) / Unclaimed (view + Excel) / Reports (history
 * Excel) / Card history / allocation (team, removed holders, allocate, retrieve, campaigns). NEVER redeem (OTP / quote /
 * submit / my redemptions / resend), approvals, approvers, payments, setup, cards, outlets, bulk allocation, login
 * history or the zone list.
 *
 * Enumerates EVERY handler of EVERY controller under src/scratch (found on disk, so a new controller is never missed)
 * and pins which accept ZONAL_ADMIN. Adding ZONAL_ADMIN anywhere else — or dropping it from one of these — fails here.
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

const ZONAL = 'ZONAL_ADMIN';

/** "<file relative to src/scratch>#<Class>.<method>" for every handler that admits ZONAL_ADMIN. */
const ZONAL_ALLOWED = [
  'allocation/scratch-allocation.controller.ts#ScratchAllocationController.team',
  'allocation/scratch-allocation.controller.ts#ScratchAllocationController.removedHolders',
  'allocation/scratch-allocation.controller.ts#ScratchAllocationController.allocate',
  'allocation/scratch-allocation.controller.ts#ScratchAllocationController.previewRetrieval',
  'allocation/scratch-allocation.controller.ts#ScratchAllocationController.retrieve',
  'allocation/scratch-allocation.controller.ts#ScratchAllocationCampaignsController.campaigns',
  'history/card-history.controller.ts#ScratchCardHistoryController.list',
  'history/card-history.controller.ts#ScratchCardHistoryController.actions',
  'history/card-history.controller.ts#ScratchCardHistoryController.detail',
  'landing.controller.ts#ScratchLandingController.landing',
  'reports/scratch-reports.controller.ts#ScratchMeController.me',
  'reports/scratch-reports.controller.ts#ScratchReportsController.dashboard',
  'reports/scratch-reports.controller.ts#ScratchReportsController.redemptions',
  'reports/scratch-reports.controller.ts#ScratchReportsController.exportRedemptions',
  'reports/scratch-reports.controller.ts#ScratchReportsController.redemptionHistory',
  'reports/scratch-reports.controller.ts#ScratchReportsController.unclaimed',
  'reports/scratch-reports.controller.ts#ScratchReportsController.unclaimedXlsx',
].sort();

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...controllerFiles(p));
    else if (name.endsWith('.controller.ts')) out.push(p);
  }
  return out;
}

type Handler = { key: string; roles: string[] | undefined };

function handlers(): Handler[] {
  const out: Handler[] = [];
  for (const file of controllerFiles(__dirname)) {
    const rel = relative(__dirname, file).split('\\').join('/');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file) as Record<string, unknown>;
    for (const exp of Object.values(mod)) {
      if (typeof exp !== 'function' || Reflect.getMetadata(PATH_METADATA, exp) === undefined) continue;
      const cls = exp as { name: string; prototype: Record<string, unknown> };
      for (const m of Object.getOwnPropertyNames(cls.prototype)) {
        const fn = cls.prototype[m];
        if (m === 'constructor' || typeof fn !== 'function' || Reflect.getMetadata(METHOD_METADATA, fn) === undefined) continue;
        const roles = (Reflect.getMetadata(ROLES_KEY, fn) ?? Reflect.getMetadata(ROLES_KEY, exp)) as string[] | undefined;
        out.push({ key: `${rel}#${cls.name}.${m}`, roles });
      }
    }
  }
  return out;
}

describe('scratch @Roles — ZONAL_ADMIN pin (ZTMSE phase 1)', () => {
  const all = handlers();

  it('finds every scratch controller handler (sanity: the walk is not empty)', () => {
    expect(all.length).toBeGreaterThan(60);
    // Every pinned handler exists (a rename must update the pin, never silently drop it).
    const keys = new Set(all.map((h) => h.key));
    for (const k of ZONAL_ALLOWED) expect(keys).toContain(k);
  });

  it('ZONAL_ADMIN is admitted to EXACTLY the pinned handlers', () => {
    const admitted = all.filter((h) => h.roles?.includes(ZONAL)).map((h) => h.key).sort();
    expect(admitted).toEqual(ZONAL_ALLOWED);
  });

  it('never: redeem (OTP / quote / submit / mine / resend / campaigns), approvals, approvers, payouts, setup, outlets, bulk, logins, zones', () => {
    const refused = all.filter((h) =>
      /redeem\/|approvals\/|payouts\/|setup\/|outlets\/|draw\/|bulk-allocation|logins\/|#ScratchReportsController\.zones$/.test(h.key),
    );
    expect(refused.length).toBeGreaterThan(30);
    for (const h of refused) expect({ key: h.key, zonal: h.roles?.includes(ZONAL) ?? false }).toEqual({ key: h.key, zonal: false });
  });

  it('every handler that is not public carries an explicit role list (no route open to any login by omission)', () => {
    const open = all.filter((h) => !h.roles && !h.key.startsWith('public/')).map((h) => h.key);
    expect(open).toEqual([]);
  });
});
