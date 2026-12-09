import 'reflect-metadata';

// ConfigModule.forRoot() reads .env files the moment app.module.ts is imported. This spec only reads the module's
// static metadata, so stub forRoot to an inert dynamic module (no env/file access, nothing is booted).
jest.mock('@nestjs/config', () => {
  const actual = jest.requireActual('@nestjs/config');
  class StubConfigModule {}
  return { ...actual, ConfigModule: { ...actual.ConfigModule, forRoot: () => ({ module: StubConfigModule, global: true }) } };
});

import { APP_GUARD } from '@nestjs/core';
import { AppModule } from './app.module';
import { IdentityThrottlerGuard } from './common/guards/identity-throttler.guard';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TenantGuard } from './common/guards/tenant.guard';
import { PermissionGuard } from './common/guards/permission.guard';
import { ScratchOnlyGuard } from './scratch/scratch-only/scratch-only.guard';
import { ScratchOnlyModule } from './scratch/scratch-only/scratch-only.module';

/**
 * Wiring proof for the ⚠️ PLATFORM-WIDE scratch-only API block (2026-12-09): the REAL AppModule registers
 * ScratchOnlyGuard as a global guard AFTER JwtAuthGuard / RolesGuard / TenantGuard (Nest runs APP_GUARDs in
 * registration order, so `req.user` is set when it runs), and imports the @Global ScratchOnlyModule it injects from.
 * Reads @Module metadata only — no DB, no env, no app boot.
 */
describe('AppModule global guard wiring', () => {
  const providers = (Reflect.getMetadata('providers', AppModule) ?? []) as Array<{ provide?: unknown; useClass?: unknown }>;
  const guards = providers.filter((p) => p && typeof p === 'object' && p.provide === APP_GUARD).map((p) => p.useClass);

  it('APP_GUARD order is Throttler → Jwt → Roles → Tenant → ScratchOnly → Permission', () => {
    expect(guards).toEqual([IdentityThrottlerGuard, JwtAuthGuard, RolesGuard, TenantGuard, ScratchOnlyGuard, PermissionGuard]);
  });

  it('ScratchOnlyGuard runs after TenantGuard (and after JwtAuthGuard)', () => {
    expect(guards.indexOf(ScratchOnlyGuard)).toBeGreaterThan(guards.indexOf(TenantGuard));
    expect(guards.indexOf(ScratchOnlyGuard)).toBeGreaterThan(guards.indexOf(JwtAuthGuard));
    expect(guards.filter((g) => g === ScratchOnlyGuard)).toHaveLength(1);
  });

  it('imports the @Global ScratchOnlyModule (provider of ScratchOnlyClientsService)', () => {
    expect((Reflect.getMetadata('imports', AppModule) ?? []) as unknown[]).toContain(ScratchOnlyModule);
  });
});
