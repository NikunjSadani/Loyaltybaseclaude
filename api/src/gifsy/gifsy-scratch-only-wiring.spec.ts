import 'reflect-metadata';

// ConfigModule.forRoot() reads .env files when app.module.ts is imported (for the AppModule assertion below) — stub it.
jest.mock('@nestjs/config', () => {
  const actual = jest.requireActual('@nestjs/config');
  class StubConfigModule {}
  return { ...actual, ConfigModule: { ...actual.ConfigModule, forRoot: () => ({ module: StubConfigModule, global: true }) } };
});

import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { AdminCoreService } from '../admin-core/admin-core.service';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import { PrismaService } from '../prisma/prisma.service';
import { ScratchOnlyClientsService } from '../scratch/scratch-only/scratch-only-clients.service';
import { ScratchOnlyModule } from '../scratch/scratch-only/scratch-only.module';
import { StorageService } from '../storage/storage.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { GifsyModule } from './gifsy.module';
import { GifsyService } from './gifsy.service';

/**
 * Security audit M4 (2026-12-09): GifsyService REQUIRES ScratchOnlyClientsService (no @Optional — a missing provider
 * must fail the boot instead of silently skipping the scratch-only invalidation). This proves the DI path the real
 * app uses: GifsyModule declares GifsyService without providing ScratchOnlyClientsService, which must therefore come
 * from the @Global ScratchOnlyModule imported by AppModule.
 *
 * The REAL GifsyModule pulls AdminCoreModule's whole provider graph (DB, storage, messaging…), so — like
 * gifsy-module-wiring.spec.ts — this compiles a stand-in that declares GifsyService exactly as GifsyModule does, with
 * GifsyService's OTHER dependencies as globals and a mocked Prisma, plus the REAL ScratchOnlyModule.
 */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: { client: { findMany: jest.fn(async () => []) } } },
    { provide: StorageService, useValue: {} },
    { provide: AdminCoreService, useValue: {} },
    { provide: TenantSettingsService, useValue: {} },
    { provide: TenantService, useValue: { invalidateCache: jest.fn() } },
    { provide: GifsyTenantGrantService, useValue: {} },
  ],
  exports: [PrismaService, StorageService, AdminCoreService, TenantSettingsService, TenantService, GifsyTenantGrantService],
})
class FakeGlobalsModule {}

@Module({ providers: [GifsyService] })
class StandInGifsyModule {}

describe('GifsyService × ScratchOnlyClientsService wiring (M4)', () => {
  it('the real GifsyModule declares GifsyService and does NOT provide ScratchOnlyClientsService itself', () => {
    const providers = (Reflect.getMetadata('providers', GifsyModule) ?? []) as unknown[];
    expect(providers).toContain(GifsyService);
    expect(providers).not.toContain(ScratchOnlyClientsService);
  });

  it('AppModule imports the @Global ScratchOnlyModule, which exports ScratchOnlyClientsService', () => {
    expect((Reflect.getMetadata('imports', AppModule) ?? []) as unknown[]).toContain(ScratchOnlyModule);
    expect((Reflect.getMetadata('exports', ScratchOnlyModule) ?? []) as unknown[]).toContain(ScratchOnlyClientsService);
  });

  it('GifsyService resolves the REAL (shared) ScratchOnlyClientsService from the global module', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [FakeGlobalsModule, ScratchOnlyModule, StandInGifsyModule],
    }).compile();
    const gifsy = moduleRef.get(GifsyService);
    const clients = moduleRef.get(ScratchOnlyClientsService);
    expect(clients).toBeInstanceOf(ScratchOnlyClientsService);
    expect((gifsy as unknown as { scratchOnly: unknown }).scratchOnly).toBe(clients);
  });

  it('WITHOUT ScratchOnlyModule the graph fails to compile (the dependency is required, never silently skipped)', async () => {
    await expect(
      Test.createTestingModule({ imports: [FakeGlobalsModule, StandInGifsyModule] }).compile(),
    ).rejects.toThrow(/ScratchOnlyClientsService/);
  });
});
