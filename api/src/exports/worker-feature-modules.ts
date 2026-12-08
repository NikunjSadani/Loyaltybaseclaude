/**
 * Feature modules the gifsy-exports WORKER job must load so a kind's `run` can resolve the services it needs through
 * `ctx.moduleRef.get(X, { strict: false })` (e.g. KycModule for signed document links). The API loads every module
 * anyway (AppModule); the worker loads only these, plus the @Global basics (Config, Prisma, Storage, Tenant, Rbac).
 *
 * Report lanes: append the module of any service your kind resolves. worker-module.spec.ts compiles the worker module,
 * so a missing dependency fails a test instead of a job run.
 */
import type { Type } from '@nestjs/common';
import { KycExportWorkerModule } from './kinds/batch1/kyc-export-worker.module';
import { PointsExportWorkerModule } from './kinds/batch2/points-export-worker.module';
import { ScratchPayoutsWorkerModule } from '../scratch/payouts/scratch-payouts-worker.module';
import { ScratchBulkAllocationWorkerModule } from '../scratch/allocation/bulk-allocation-worker.module';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const EXPORT_WORKER_FEATURE_MODULES: Array<Type<any>> = [
  // Lane B — the KYC review dump / rejected kinds resolve KycService (worker-only module: no HTTP controllers).
  KycExportWorkerModule,
  // Lane C — the points-* kinds resolve PointsComputeService (the compute runs in the worker; worker-only module: no
  // HTTP controllers). TenantSettingsService comes from the @Global TenantModule; every other lane-C kind reads Prisma.
  PointsExportWorkerModule,
  // Scratch cards — `scratch-payout-apply` (background apply of a payout result file) resolves ScratchPayoutsService
  // (worker-only module: no controllers, no messenger — CREDITED is only queued; the API's drain sends it).
  ScratchPayoutsWorkerModule,
  // Scratch cards — `scratch-bulk-allocation` (background bulk allocation from the pool) resolves
  // ScratchBulkAllocationService + ScratchAllocationService (worker-only module: no controllers).
  ScratchBulkAllocationWorkerModule,
];
