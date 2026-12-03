/**
 * Real-Postgres harness for the scratch payout BACKGROUND apply (owner 2026-12-03): the REAL Downloads engine —
 * ExportsService (request: validate, store RAW params, de-dupe, cap, kick) → EXPORTS_RUNNER=inline →
 * ExportsProcessorService (claim FOR UPDATE SKIP LOCKED, heartbeat, run the registered kind, stream the workbook into a
 * fake storage, READY / FAILED) — around a ScratchPayoutsService. Only storage, RBAC lookups and the kind's moduleRef
 * are faked. `confirmAndRun` = Apply on the Payments page + wait for the background run; it returns the run's result
 * body (what the in-request confirm used to return) or throws the run's refusal (ConflictException with its message).
 */
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ConflictException } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import type { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../../src/common/decorators/current-user.decorator';
import type { GifsyRoleService } from '../../src/common/rbac/gifsy-role.service';
import { ExportAccessChecker } from '../../src/exports/export-access';
import { ExportsProcessorService } from '../../src/exports/exports-processor.service';
import { ExportsRunnerService } from '../../src/exports/exports-runner.service';
import { ExportsService } from '../../src/exports/exports.service';
import { EXPORT_KINDS } from '../../src/exports/kinds';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { ScratchPayoutHook } from '../../src/scratch/payouts/scratch-payout-hook';
import { ScratchPayoutsService, type PayoutApplyRunResult } from '../../src/scratch/payouts/scratch-payouts.service';
import type { TenantService } from '../../src/tenant/tenant.service';

export function scratchApplyHarness(prisma: PrismaClient, hook: ScratchPayoutHook) {
  process.env.EXPORTS_RUNNER = 'inline';
  const files = new Map<string, Buffer>();
  const storage = {
    generateKey: (folder: string, name: string) => `${folder}/${randomBytes(4).toString('hex')}-${name}`,
    uploadFile: jest.fn(async (buf: Buffer, key: string) => {
      files.set(key, buf);
      return key;
    }),
    downloadObject: jest.fn(async (key: string) => files.get(key) ?? null),
    deleteFile: jest.fn(async (key: string) => void files.delete(key)),
    uploadStream: jest.fn(async (key: string, source: Readable) => {
      const parts: Buffer[] = [];
      for await (const c of source) parts.push(c as Buffer);
      files.set(key, Buffer.concat(parts));
      return key;
    }),
  };
  const ps = prisma as unknown as PrismaService;
  let svc!: ScratchPayoutsService;
  const moduleRef = { get: () => svc } as unknown as ModuleRef;
  const processor = new ExportsProcessorService(ps, storage as never, moduleRef, EXPORT_KINDS);
  const runner = new ExportsRunnerService(processor);
  const access = new ExportAccessChecker(
    { getPermissions: async () => new Set() } as unknown as GifsyRoleService,
    { isFeatureEnabled: async () => false } as unknown as TenantService,
  );
  const exportsSvc = new ExportsService(ps, storage as never, moduleRef, access, runner, EXPORT_KINDS, processor);
  // The service resolves the Downloads runner (its public kick) through ModuleRef for the self-heal (D).
  svc = new ScratchPayoutsService(ps, storage as never, hook, exportsSvc, { get: () => runner } as unknown as ModuleRef);
  // Tests drive the "takeover waits for the lock" path with a short wait.
  svc.lockWaitMs = 300;

  // Keep every run's full result (the kind writes the workbook from it; tests assert on the body).
  const runs = new Map<string, PayoutApplyRunResult>();
  const orig = svc.runBackgroundApply.bind(svc);
  svc.runBackgroundApply = async (...a: Parameters<ScratchPayoutsService['runBackgroundApply']>) => {
    const out = await orig(...a);
    runs.set(a[3]!, out);
    return out;
  };

  /** Wait until the inline worker has drained everything queued so far. */
  const idle = async () => {
    for (let i = 0; i < 100; i++) {
      await runner.inlineIdle;
      await new Promise((r) => setImmediate(r));
      const waiting = await prisma.exportRequest.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } });
      if (!waiting) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  /** The result workbook of a READY request, as rows per sheet. */
  const workbook = async (exportRequestId: string) => {
    const row = await prisma.exportRequest.findUniqueOrThrow({ where: { id: exportRequestId } });
    if (!row.storagePath) return null;
    const wb = XLSX.read(files.get(row.storagePath)!, { type: 'buffer' });
    return Object.fromEntries(wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[n], { defval: '' })]));
  };

  const confirmAndRun = async (u: JwtPayload, campaignId: string, file: Express.Multer.File, sha: string) => {
    const q = await svc.importConfirm(u, campaignId, file, sha);
    await idle();
    const row = await prisma.exportRequest.findUniqueOrThrow({ where: { id: q.exportRequestId } });
    if (row.status !== 'READY') throw new ConflictException(row.error ?? `background apply ended ${row.status}`);
    return Object.assign(runs.get(q.exportRequestId)!.body, { exportRequestId: q.exportRequestId });
  };

  return { svc, storage, files, processor, runner, exportsSvc, runs, idle, workbook, confirmAndRun };
}
