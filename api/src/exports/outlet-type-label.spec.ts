/**
 * Downloads-page summaries show the tenant's outlet-type LABEL (Bajaj SSS → "RLP"), resolved when the request is made
 * and stored as the server-set `outletTypeLabel` param. Deoleo (no labels) must store/parse/describe exactly as before.
 */
import type { ModuleRef } from '@nestjs/core';
import type { ExportRequest } from '@prisma/client';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import type { TenantService } from '../tenant/tenant.service';
import { ExportAccessChecker } from './export-access';
import { sanitizeOutletTypeLabel, type AnyExportKind } from './export-kinds';
import type { ExportsProcessorService } from './exports-processor.service';
import type { ExportsRunnerService } from './exports-runner.service';
import { ExportsService, exportDedupeKey, storedParams } from './exports.service';
import { BILLING_COMPARISON_SLOWER_KIND } from './kinds/batch2/billing-comparison.kind';
import { BILLING_PROGRESS_OUTLETS_KIND } from './kinds/batch2/billing-progress.kind';
import { SAME_STORE_GROWTH_KIND } from './kinds/batch2/same-store-growth.kind';
import { TARGET_VS_SALES_KIND, parseTargetVsSalesParams } from './kinds/batch2/target-vs-sales.kind';

const admin: JwtPayload = { sub: 'u-admin', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'Admin' };
const REQ = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'api.gifsy.in' } };

const KINDS: Array<{ def: AnyExportKind; raw: Record<string, unknown> }> = [
  { def: TARGET_VS_SALES_KIND, raw: { fromMonth: '2026-10', toMonth: '2026-10', outletType: 'SSS' } },
  { def: BILLING_PROGRESS_OUTLETS_KIND, raw: { bucket: 'P0_20', month: '2026-10', outletType: 'SSS' } },
  { def: SAME_STORE_GROWTH_KIND, raw: { compare: 'MOM', month: '2026-10', outletType: 'SSS' } },
  { def: BILLING_COMPARISON_SLOWER_KIND, raw: { month: '2026-10', outletType: 'SSS' } },
];

function harness(labels: Array<{ code: string; displayName: string | null }>, opts: { failLookup?: boolean } = {}) {
  const rows: ExportRequest[] = [];
  const prisma = {
    $queryRaw: jest.fn(async () => [{ '?column?': 1 }]),
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma)),
    outletTypeClientConfig: {
      findMany: jest.fn(async () => {
        if (opts.failLookup) throw new Error('db down');
        return labels.map((l) => ({ displayName: l.displayName, outletType: { code: l.code } }));
      }),
    },
    exportRequest: {
      findMany: jest.fn(async () => rows),
      create: jest.fn(async ({ data }: { data: Partial<ExportRequest> }) => {
        const now = new Date();
        rows.push({
          id: `r${rows.length}`,
          clientId: data.clientId!,
          requestedById: data.requestedById!,
          kind: data.kind!,
          params: data.params!,
          actor: data.actor!,
          status: 'QUEUED',
          fileName: null,
          storagePath: null,
          sizeBytes: null,
          rowCount: null,
          error: null,
          attempts: 0,
          claimToken: null,
          heartbeatAt: null,
          createdAt: now,
          startedAt: null,
          finishedAt: null,
          expiresAt: null,
          updatedAt: now,
        } as ExportRequest);
        return { id: rows[rows.length - 1].id };
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  const access = new ExportAccessChecker(
    { getPermissions: async () => new Set() } as unknown as GifsyRoleService,
    { isFeatureEnabled: async () => false } as unknown as TenantService,
  );
  const registry = new Map(KINDS.map((k) => [k.def.kind, k.def]));
  const svc = new ExportsService(
    prisma as unknown as PrismaService,
    {} as StorageService,
    {} as ModuleRef,
    access,
    { isConfigured: () => true, kick: async () => 'job' } as unknown as ExportsRunnerService,
    registry,
    { sweep: jest.fn(async () => ({ expired: 0, gaveUp: 0, purged: 0 })) } as unknown as ExportsProcessorService,
  );
  return { svc, rows, prisma };
}

describe('Downloads summary — tenant outlet-type label', () => {
  beforeAll(() => {
    delete process.env.RBAC_ENFORCEMENT;
  });

  for (const { def, raw } of KINDS) {
    describe(def.kind, () => {
      it('Bajaj (SSS → RLP): the label is stored at request time and the Downloads summary shows it, not the code', async () => {
        const h = harness([{ code: 'SSS', displayName: 'RLP' }, { code: 'WHOLESALER', displayName: 'BSC' }]);
        await h.svc.request(admin, def.kind, raw, REQ);
        expect(h.rows[0].params).toEqual({ ...storedParams(raw, REQ), outletTypeLabel: 'RLP' });
        const list = await h.svc.list(admin);
        expect(list.items[0].paramsSummary).toContain('Outlet type: RLP');
        expect(list.items[0].paramsSummary).not.toContain('SSS');
      });

      it('Deoleo (no labels): stored params are byte-identical to before and the summary shows the code', async () => {
        const h = harness([]);
        await h.svc.request(admin, def.kind, raw, REQ);
        expect(h.rows[0].params).toEqual(storedParams(raw, REQ));
        expect(h.rows[0].params).not.toHaveProperty('outletTypeLabel');
        const parsed = def.parseParams(h.rows[0].params, admin);
        expect(parsed).not.toHaveProperty('outletTypeLabel');
        expect((await h.svc.list(admin)).items[0].paramsSummary).toContain('Outlet type: SSS');
      });

      it('a label equal to the code is not stored (no needless change)', async () => {
        const h = harness([{ code: 'SSS', displayName: 'SSS' }]);
        await h.svc.request(admin, def.kind, raw, REQ);
        expect(h.rows[0].params).not.toHaveProperty('outletTypeLabel');
      });

      it('a caller-supplied outletTypeLabel is dropped (server-set only) — never stored or shown', async () => {
        const h = harness([]);
        await h.svc.request(admin, def.kind, { ...raw, outletTypeLabel: 'Spoofed' }, REQ);
        expect(h.rows[0].params).not.toHaveProperty('outletTypeLabel');
        expect((await h.svc.list(admin)).items[0].paramsSummary).not.toContain('Spoofed');
      });

      it('an OLD stored request (before labels) still parses and shows the code', () => {
        const parsed = def.parseParams(storedParams(raw, REQ), admin);
        expect(def.describeParams(parsed)).toContain('Outlet type: SSS');
      });

      it('no outlet-type filter → no lookup, nothing stored', async () => {
        const h = harness([{ code: 'SSS', displayName: 'RLP' }]);
        const { outletType: _o, ...noType } = raw;
        await h.svc.request(admin, def.kind, noType, REQ);
        expect(h.prisma.outletTypeClientConfig.findMany).not.toHaveBeenCalled();
        expect(h.rows[0].params).not.toHaveProperty('outletTypeLabel');
      });

      it('label lookup failure → the request still succeeds (summary falls back to the code)', async () => {
        const h = harness([], { failLookup: true });
        await expect(h.svc.request(admin, def.kind, raw, REQ)).resolves.toMatchObject({ exportRequestId: 'r0' });
        expect(h.rows[0].params).not.toHaveProperty('outletTypeLabel');
      });

      it('the label does not change the de-dupe key (same file with or without it)', () => {
        const a = def.parseParams(storedParams(raw, REQ), admin);
        const b = def.parseParams({ ...storedParams(raw, REQ), outletTypeLabel: 'RLP' }, admin);
        expect(exportDedupeKey(b)).toBe(exportDedupeKey(a));
      });
    });
  }

  it('Target vs Sales JSON preview parser stays strict: an outletTypeLabel query param is still refused', () => {
    expect(() => parseTargetVsSalesParams({ fromMonth: '2026-10', toMonth: '2026-10', outletTypeLabel: 'X' })).toThrow();
  });

  it('sanitizeOutletTypeLabel: strings only, control/bidi chars removed, whitespace collapsed, capped at 60', () => {
    expect(sanitizeOutletTypeLabel(42)).toBeUndefined();
    expect(sanitizeOutletTypeLabel('   ')).toBeUndefined();
    expect(sanitizeOutletTypeLabel(' R\u0000L\u202EP\n ')).toBe('R L P');
    expect(sanitizeOutletTypeLabel('x'.repeat(200))).toHaveLength(60);
  });
});
