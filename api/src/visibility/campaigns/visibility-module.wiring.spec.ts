/**
 * Visibility campaigns — boot check without a DB (integration lane).
 *
 * 1. Import-cycle guard: each module of the old cycle (contract → guide.service → scope.helper → contract), loaded
 *    FIRST in a fresh module registry, exposes every function the others use (an undefined-at-load export is the
 *    classic circular-import bug).
 * 2. DI graph: VisibilityModule (with every campaign controller / service) and SalesModule (the other module that
 *    imports it) compile with Nest's real resolver; every constructor param type is defined (a cycle would leave
 *    `design:paramtypes` holding `undefined`, which Nest reports as "can't resolve dependencies").
 * 3. AppModule lists both modules (the whole app import graph evaluates — app.module.guards.spec loads it too).
 *
 * Run: npx jest src/visibility/campaigns/visibility-module.wiring.spec.ts
 */
import 'reflect-metadata';
import { Global, Module, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { StorageService } from '../../storage/storage.service';
import { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ExportsService } from '../../exports/exports.service';

/** Stand-ins for the @Global modules the real app provides. */
@Global()
@Module({
  providers: [
    { provide: TenantService, useValue: {} },
    { provide: TenantSettingsService, useValue: {} },
    { provide: StorageService, useValue: {} },
    { provide: GifsyRoleService, useValue: {} },
    { provide: NotificationsService, useValue: {} },
    { provide: ExportsService, useValue: {} }, // @Global ExportsModule in the real app
  ],
  exports: [TenantService, TenantSettingsService, StorageService, GifsyRoleService, NotificationsService, ExportsService],
})
class FakeGlobalsModule {}

describe('VisibilityModule wiring (no DB)', () => {
  describe('import cycle guard — each former cycle member loaded first', () => {
    const load = (path: string): Record<string, unknown> => {
      let mod: Record<string, unknown> = {};
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require(path) as Record<string, unknown>;
      });
      return mod;
    };

    it('campaigns.contract first → its month helpers work (no undefined import)', () => {
      const c = load('./campaigns.contract');
      expect(typeof c.shiftCampaignMonth).toBe('function');
      expect((c.shiftCampaignMonth as (m: string, n: number) => string)('2026-12', 1)).toBe('2027-01');
      expect((c.isCampaignMonth as (v: unknown) => boolean)('2027-01')).toBe(true);
      expect(typeof c.isCampaignsOn).toBe('function');
    });

    it('visibility-scope.helper first → the contract functions it calls are defined', () => {
      const s = load('../visibility-scope.helper');
      expect(typeof s.visibilityUniverseWhere).toBe('function');
    });

    it('visibility-guide.service first → shiftGuideMonth still exported (re-export from the pure leaf)', () => {
      const g = load('../visibility-guide.service');
      expect(typeof g.shiftGuideMonth).toBe('function');
      expect((g.shiftGuideMonth as (m: string, n: number) => string)('2027-01', -1)).toBe('2026-12');
      expect(typeof g.VisibilityGuideService).toBe('function');
    });

    it('the contract no longer imports the guide service (the cycle is broken at the source)', () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('fs') as typeof import('fs');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path = require('path') as typeof import('path');
      const src = fs.readFileSync(path.join(__dirname, 'campaigns.contract.ts'), 'utf8');
      expect(src).not.toMatch(/from '\.\.\/visibility-guide\.service'/);
    });
  });

  describe('DI graph', () => {
    const assertParamTypesDefined = (classes: Array<Type<unknown>>) => {
      for (const c of classes) {
        const params = (Reflect.getMetadata('design:paramtypes', c) ?? []) as unknown[];
        params.forEach((p, i) => {
          if (p === undefined) throw new Error(`${c.name} constructor param #${i} is undefined (circular import?)`);
        });
      }
    };

    it('VisibilityModule compiles: every controller + provider resolves', async () => {
      const { VisibilityModule } = await import('../visibility.module');
      const controllers = (Reflect.getMetadata('controllers', VisibilityModule) ?? []) as Array<Type<unknown>>;
      const providers = (Reflect.getMetadata('providers', VisibilityModule) ?? []) as Array<Type<unknown>>;
      expect(controllers.length).toBeGreaterThanOrEqual(9);
      expect(providers.length).toBeGreaterThanOrEqual(11);
      for (const x of [...controllers, ...providers]) expect(typeof x).toBe('function');
      assertParamTypesDefined([...controllers, ...providers]);

      const mod = await Test.createTestingModule({ imports: [FakeGlobalsModule, VisibilityModule] })
        .overrideProvider(PrismaService)
        .useValue({})
        .compile();
      for (const c of [...controllers, ...providers]) expect(mod.get(c)).toBeInstanceOf(c);
      await mod.close();
    });

    it('SalesModule (imports VisibilityModule) compiles', async () => {
      const { SalesModule } = await import('../../sales/sales.module');
      const controllers = (Reflect.getMetadata('controllers', SalesModule) ?? []) as Array<Type<unknown>>;
      const providers = (Reflect.getMetadata('providers', SalesModule) ?? []) as Array<Type<unknown>>;
      assertParamTypesDefined([...controllers, ...providers]);
      const mod = await Test.createTestingModule({ imports: [FakeGlobalsModule, SalesModule] })
        .overrideProvider(PrismaService)
        .useValue({})
        .compile();
      for (const c of [...controllers, ...providers]) expect(mod.get(c)).toBeInstanceOf(c);
      await mod.close();
    });
  });
});
