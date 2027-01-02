import { NotFoundException, StreamableFile } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import type { ExportRequest } from '@prisma/client';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import type { TenantService } from '../tenant/tenant.service';
import { ScratchOnlyClientsService } from '../scratch/scratch-only/scratch-only-clients.service';
import { SCRATCH_ONLY_EXPORT_KINDS } from '../scratch/scratch-only/scratch-only-exports';
import { SPIN_EXPORT_KINDS } from '../spin/access/spin-access.constants';
import { ExportAccessChecker } from './export-access';
import type { AnyExportKind } from './export-kinds';
import type { ExportsProcessorService } from './exports-processor.service';
import type { ExportsRunnerService } from './exports-runner.service';
import { ExportsController } from './exports.controller';
import { ExportsService } from './exports.service';

/**
 * Downloads page × scratch-only brand (security audit M3, 2026-12-09): a scratch-only brand's own (non-Gifsy) staff
 * see ONLY scratch export kinds — a loyalty export the same user requested earlier is omitted from the list and 404s
 * on get / download. Every other brand and Gifsy are unchanged.
 */
const fakeKind = (kind: string): AnyExportKind => ({
  kind,
  label: kind,
  access: { roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  parseParams: () => ({}),
  isHeavy: () => true,
  describeParams: () => '',
  fileName: () => `${kind}.xlsx`,
  run: async () => ({ rowCount: 0 }),
});
const [BULK, PAYOUT] = SCRATCH_ONLY_EXPORT_KINDS;
const LOYALTY = 'outlet-master';
const registry = new Map<string, AnyExportKind>([BULK, PAYOUT, LOYALTY].map((k) => [k, fakeKind(k)] as const));

const u = (clientId: string, role = 'CLIENT_ADMIN', extra: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'u1', role, clientId, phone: '', name: 'U', ...extra,
});

function exportRow(id: string, clientId: string, kind: string, ageMs: number): ExportRequest {
  const at = new Date(Date.now() - ageMs);
  return {
    id, clientId, requestedById: 'u1', kind, params: {}, actor: {}, status: 'READY', fileName: `${kind}.xlsx`,
    storagePath: `exports/${clientId}/${id}.xlsx`, sizeBytes: BigInt(10), rowCount: 1, error: null, attempts: 1,
    claimToken: null, heartbeatAt: null, createdAt: at, startedAt: at, finishedAt: at,
    expiresAt: new Date(Date.now() + 86_400_000), updatedAt: at,
  } as ExportRequest;
}

/** The set loader runs `SET LOCAL statement_timeout` + its id query inside one interactive transaction. */
const txPrisma = (findMany: (...a: never[]) => unknown) => ({
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0, client: { findMany } }),
});

function harness(scratchOnlyIds: string[]) {
  const rows: ExportRequest[] = [];
  for (const c of ['pladis', 'deoleo']) {
    rows.push(exportRow(`${c}-bulk`, c, BULK, 1000), exportRow(`${c}-payout`, c, PAYOUT, 2000), exportRow(`${c}-loyalty`, c, LOYALTY, 3000));
  }
  const findMany = jest.fn(async ({ where }: { where: { requestedById: string; clientId: string; kind?: { in: string[] } } }) =>
    rows
      .filter((r) => r.requestedById === where.requestedById && r.clientId === where.clientId && (!where.kind || where.kind.in.includes(r.kind)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
  );
  const prisma = {
    $queryRaw: jest.fn(async () => [{ '?column?': 1 }]),
    exportRequest: {
      findMany,
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  const storage = { openReadStream: jest.fn(() => new PassThrough()) };
  const access = new ExportAccessChecker(
    { getPermissions: async () => new Set() } as unknown as GifsyRoleService,
    { isFeatureEnabled: async () => false } as unknown as TenantService,
  );
  const svc = new ExportsService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
    {} as ModuleRef,
    access,
    { isConfigured: () => true, kick: async () => 'job' } as unknown as ExportsRunnerService,
    registry,
    { sweep: async () => ({ expired: 0, gaveUp: 0, purged: 0 }) } as unknown as ExportsProcessorService,
  );
  const setQuery = jest.fn(async () => scratchOnlyIds.map((id) => ({ id })));
  const clients = new ScratchOnlyClientsService(txPrisma(setQuery) as unknown as PrismaService);
  const ctl = new ExportsController(svc, clients);
  return { ctl, findMany, setQuery };
}

describe('Downloads page for a scratch-only brand (M3)', () => {
  it('pins the scratch export kinds (the two scratch background runs)', () => {
    expect([...SCRATCH_ONLY_EXPORT_KINDS].sort()).toEqual(['scratch-bulk-allocation', 'scratch-payout-apply']);
  });

  it('every export kind defined under src/scratch is in SCRATCH_ONLY_EXPORT_KINDS (a new scratch kind cannot be forgotten)', () => {
    const dir = path.resolve(__dirname, '..', 'scratch');
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.kind.ts') ? [path.join(d, e.name)] : [],
      );
    const found: string[] = [];
    for (const f of walk(dir)) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(f) as Record<string, unknown>;
      for (const v of Object.values(mod)) {
        const k = v as { kind?: unknown; run?: unknown };
        if (k && typeof k === 'object' && typeof k.kind === 'string' && typeof k.run === 'function') found.push(k.kind);
      }
    }
    expect(found.length).toBeGreaterThan(0);
    for (const k of found) expect(SCRATCH_ONLY_EXPORT_KINDS).toContain(k);
  });

  it('scratch-only CLIENT_ADMIN: list shows ONLY scratch kinds (filtered in the query) — the same user\'s loyalty export is hidden', async () => {
    const { ctl, findMany } = harness(['pladis']);
    const list = await ctl.list(u('pladis'));
    expect(list.items.map((i) => i.id)).toEqual(['pladis-bulk', 'pladis-payout']);
    expect(findMany.mock.calls[0][0].where.kind).toEqual({ in: [...SCRATCH_ONLY_EXPORT_KINDS] });
  });

  it('scratch-only CLIENT_ADMIN: get / download of the loyalty export → 404; scratch ones still work', async () => {
    const { ctl } = harness(['pladis']);
    await expect(ctl.get(u('pladis'), 'pladis-loyalty')).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctl.download(u('pladis'), 'pladis-loyalty')).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctl.get(u('pladis'), 'pladis-bulk')).resolves.toMatchObject({ id: 'pladis-bulk' });
    await expect(ctl.download(u('pladis'), 'pladis-payout')).resolves.toBeInstanceOf(StreamableFile);
  });

  it('scratch-only SALES / MIS staff get the same restriction', async () => {
    for (const role of ['SALES_ISR', 'MIS_USER']) {
      const { ctl, findMany } = harness(['pladis']);
      await ctl.list(u('pladis', role)).catch(() => undefined);
      expect(findMany.mock.calls[0][0].where.kind).toEqual({ in: [...SCRATCH_ONLY_EXPORT_KINDS] });
    }
  });

  it('NON-scratch-only brand: unchanged — every own export listed, no kind filter in the query, loyalty get/download work', async () => {
    const { ctl, findMany } = harness(['pladis']);
    const list = await ctl.list(u('deoleo'));
    expect(list.items.map((i) => i.id)).toEqual(['deoleo-bulk', 'deoleo-payout', 'deoleo-loyalty']);
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('kind');
    await expect(ctl.get(u('deoleo'), 'deoleo-loyalty')).resolves.toMatchObject({ id: 'deoleo-loyalty' });
    await expect(ctl.download(u('deoleo'), 'deoleo-loyalty')).resolves.toBeInstanceOf(StreamableFile);
  });

  it('Gifsy assumed into the scratch-only brand: unrestricted (no set lookup)', async () => {
    const { ctl, findMany, setQuery } = harness(['pladis']);
    const g = u('pladis', 'GIFSY_ADMIN', { assumed: true });
    await ctl.list(g);
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('kind');
    await expect(ctl.get(g, 'pladis-loyalty')).resolves.toMatchObject({ id: 'pladis-loyalty' });
    expect(setQuery).not.toHaveBeenCalled();
  });

  it('the scratch-only set is read from memory: many Downloads calls → ONE set query', async () => {
    const { ctl, setQuery } = harness(['pladis']);
    for (let i = 0; i < 20; i++) {
      await ctl.list(u(i % 2 ? 'pladis' : 'deoleo'));
      await ctl.get(u('pladis'), 'pladis-bulk');
    }
    expect(setQuery).toHaveBeenCalledTimes(1);
  });

  // Spin the Wheel (SPIN-WHEEL-MODULE-PLAN.md §14.6). No wheel report kind exists yet, so a wheel-only list is empty.
  it('wheel-only brand: staff see wheel kinds only — no loyalty or scratch export; scratch-only + wheel keeps the scratch kinds', async () => {
    const { ctl, findMany, setQuery } = harness([]);
    setQuery.mockResolvedValue([
      { id: 'deoleo', features: { spinWheel: true, spinOnly: true } },
      { id: 'pladis', features: { scratchCards: true, scratchOnly: true, spinWheel: true } },
    ] as never);
    expect((await ctl.list(u('deoleo'))).items).toEqual([]);
    expect(findMany.mock.calls[0][0].where.kind).toEqual({ in: [...SPIN_EXPORT_KINDS] });
    await expect(ctl.get(u('deoleo'), 'deoleo-loyalty')).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctl.download(u('deoleo'), 'deoleo-bulk')).rejects.toBeInstanceOf(NotFoundException);
    await ctl.list(u('pladis'));
    expect(findMany.mock.calls.at(-1)?.[0].where.kind).toEqual({ in: [...SCRATCH_ONLY_EXPORT_KINDS, ...SPIN_EXPORT_KINDS] });
    expect(setQuery).toHaveBeenCalledTimes(1);
  });

  it('service level: no opts → unchanged behaviour (existing callers)', async () => {
    const { ctl } = harness([]);
    const list = await ctl.list(u('pladis'));
    expect(list.items).toHaveLength(3);
  });
});
