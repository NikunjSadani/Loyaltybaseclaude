// "Download again" for a past payout bank file (owner 2026-12-22) — tenant isolation, permissions, the
// rebuilt-copy path for downloads made before exact rows were stored, change counts, and the response headers.
// The "same file as the original" check against the real createPayoutDownload lives in credits.service.spec.ts
// (DL-AGAIN).

import { BadRequestException, NotFoundException, StreamableFile } from '@nestjs/common';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { CreditsController } from './credits.controller';
import {
  PAYOUT_FILE_COPY_ENTITY,
  PAYOUT_FILE_SNAPSHOT_ENTITY,
  payoutDownloadCopyFile,
  payoutDownloadCopyPreview,
} from './payout-download-copy';

const gifsyA: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'tenantA', phone: '', name: '' };
const gifsyB: JwtPayload = { sub: 'g2', role: 'GIFSY_ADMIN', clientId: 'tenantB', phone: '', name: '' };

const DL = {
  id: 'dA', clientId: 'tenantA', downloadCode: 'PD-2026-10-002', period: '2026-10', groupType: 'SEPARATE',
  fieldId: 'f-vis', fieldName: 'Visibility', downloadedAt: new Date('2026-11-03T06:00:00Z'), totalAmountPaise: BigInt(17500),
  bankSnapshots: [
    { outletId: 'O1', bankName: 'HDFC', accountNumber: '111', ifscCode: 'HDFC0001', upiId: '' },
    { outletId: 'O2', bankName: 'SBI', accountNumber: '222', ifscCode: 'SBIN0002', upiId: '' },
  ],
};

const ROWS = [
  { outletId: 'O1', outletName: 'Alpha', phone: '9900000001', bankName: 'HDFC', accountNumber: '111', ifscCode: 'HDFC0001', upiId: '', kycStatus: 'APPROVED', amount: 100, isDeactivated: false, utrStatus: 'PENDING', entryIds: ['e1'] },
  { outletId: 'O2', outletName: 'Beta', phone: '9900000002', bankName: 'SBI', accountNumber: '222', ifscCode: 'SBIN0002', upiId: '', kycStatus: 'APPROVED', amount: 75, isDeactivated: false, utrStatus: 'PENDING', entryIds: ['e2', 'e3'] },
];

/** A tiny tenant-aware fake: every read honours the where.clientId it is given. */
function fakePrisma(opts: {
  downloads?: Array<typeof DL>;
  snapshot?: { metadata: unknown } | null;
  linkedEntries?: Array<Record<string, unknown>>;
  liveEntries?: Array<Record<string, unknown>>;
  outlets?: Array<Record<string, unknown>>;
}) {
  const writes: string[] = [];
  const auditCreate = jest.fn(async () => ({}));
  const prisma = {
    creditPayoutDownload: {
      findFirst: jest.fn(async ({ where }: any) =>
        (opts.downloads ?? [DL]).find((d) => d.id === where.id && d.clientId === where.clientId) ?? null),
      update: jest.fn(() => { writes.push('download.update'); }),
      create: jest.fn(() => { writes.push('download.create'); }),
    },
    auditLog: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.entityType === PAYOUT_FILE_SNAPSHOT_ENTITY ? (opts.snapshot ?? null) : null),
      create: auditCreate,
    },
    creditPayoutEntry: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where.downloadId) return (opts.linkedEntries ?? []).filter(() => where.clientId === 'tenantA');
        return (opts.liveEntries ?? []).filter((e) => where.id.in.includes(e.id));
      }),
      updateMany: jest.fn(() => { writes.push('entry.updateMany'); }),
      update: jest.fn(() => { writes.push('entry.update'); }),
    },
    outlet: { findMany: jest.fn(async () => opts.outlets ?? []) },
    $transaction: jest.fn(() => { writes.push('$transaction'); }),
  };
  return { prisma: prisma as any, writes, auditCreate };
}

const sheet = (buf: Buffer) => {
  const wb = XLSX.read(buf, { type: 'buffer' });
  return XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
};

describe('payout file "Download again"', () => {
  it('EXACT copy: built from the stored rows; nothing written but the audit row', async () => {
    const { prisma, writes, auditCreate } = fakePrisma({
      snapshot: { metadata: { v: 1, clientId: 'tenantA', rows: ROWS } },
      liveEntries: [
        { id: 'e1', status: 'PROCESSING', downloadId: 'dA' },
        { id: 'e2', status: 'PAID', downloadId: 'dA' },
        { id: 'e3', status: 'FAILED', downloadId: 'dA' },
      ],
    });
    const { buffer, fileName, preview } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA');
    const aoa = sheet(buffer);
    expect(String(aoa[0][0])).toContain('(Visibility) — PD-2026-10-002');
    expect(aoa.slice(2).map((r) => [r[0], r[1], r[3], r[10]])).toEqual([
      ['PD-2026-10-002', 'O1', '9900000001', 100],
      ['PD-2026-10-002', 'O2', '9900000002', 75],
    ]);
    expect(fileName).toBe('payout-PD-2026-10-002 (copy).xlsx');
    // O2 has one PAID + one FAILED payout → MIXED; O1 still awaiting the bank → not counted.
    expect(preview.changed).toEqual({ total: 1, byState: { MIXED: 1 } });
    expect(preview).toMatchObject({ source: 'EXACT', rowCount: 2, totalPaise: 17500, originalTotalPaise: 17500, incomplete: false, rebuildNotes: [] });
    expect(writes).toEqual([]);
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect((auditCreate.mock.calls[0] as any)[0].data).toMatchObject({ entityType: PAYOUT_FILE_COPY_ENTITY, entityId: 'dA', actorId: 'g1' });
  });

  it('tenant isolation: another tenant\'s download id is "not found" — no file, no audit', async () => {
    const { prisma, auditCreate } = fakePrisma({ snapshot: { metadata: { clientId: 'tenantA', rows: ROWS } } });
    await expect(payoutDownloadCopyFile(prisma, gifsyB, 'dA')).rejects.toBeInstanceOf(NotFoundException);
    await expect(payoutDownloadCopyPreview(prisma, gifsyB, 'dA')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.creditPayoutDownload.findFirst.mock.calls[0][0].where).toEqual({ id: 'dA', clientId: 'tenantB' });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('a stored snapshot naming ANOTHER tenant is never used (rebuilt from this tenant\'s records instead)', async () => {
    const { prisma } = fakePrisma({
      snapshot: { metadata: { clientId: 'tenantB', rows: [{ ...ROWS[0], outletName: 'LEAK' }] } },
      linkedEntries: [{ id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p.source).toBe('REBUILT');
  });

  it('REBUILT copy (older download): net of TDS, frozen bank details, withheld lines left out, honest notes + INCOMPLETE flag', async () => {
    const { prisma, writes } = fakePrisma({
      snapshot: null,
      linkedEntries: [
        { id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(11000), tdsDeductedPaise: BigInt(1000), status: 'PAID', utr: 'UTR12345678' },
        // Fully withheld as TDS by that download — never a bank line.
        { id: 'e9', outletId: 'O9', outletName: 'Gamma', amountPaise: BigInt(500), tdsDeductedPaise: BigInt(500), status: 'PAID', utr: 'TDS-WITHHELD-PD-2026-10-002' },
        // FAILED → its TDS was handed back, so the original net is unknowable.
        { id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(7500), tdsDeductedPaise: BigInt(0), status: 'FAILED', utr: null },
      ],
      liveEntries: [
        { id: 'e1', status: 'PAID', downloadId: 'dA' },
        { id: 'e2', status: 'FAILED', downloadId: 'dA' },
      ],
      outlets: [{ outletCode: 'O1', phone: null, isActive: true, partner: { phone: '9800000001' } }],
    });
    const { buffer, preview } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA');
    const rows = sheet(buffer).slice(2);
    expect(rows.map((r) => [r[1], r[4], r[5], r[3], r[10]])).toEqual([
      ['O1', 'HDFC', '111', '9800000001', 100],
      ['O2', 'SBI', '222', '', 75],
    ]);
    expect(preview.source).toBe('REBUILT');
    expect(preview.totalPaise).toBe(17500);
    expect(preview.incomplete).toBe(false);
    expect(preview.rebuildNotes.join(' ')).toMatch(/rebuilt from the payout records/);
    expect(preview.rebuildNotes.join(' ')).toMatch(/1 row includes a payout the bank marked FAILED/);
    expect(preview.changed).toEqual({ total: 2, byState: { PAID: 1, FAILED: 1 } });
    expect(writes).toEqual([]);
  });

  it('REBUILT copy whose payouts were re-sent in a later file → MOVED + INCOMPLETE (total no longer matches)', async () => {
    const { prisma } = fakePrisma({
      snapshot: null,
      linkedEntries: [{ id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
      liveEntries: [{ id: 'e1', status: 'PROCESSING', downloadId: 'dA' }],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p.totalPaise).toBe(10000);
    expect(p.originalTotalPaise).toBe(17500);
    expect(p.incomplete).toBe(true);
  });

  it('EXACT copy: a payout re-sent in a later bank file counts as MOVED', async () => {
    const { prisma } = fakePrisma({
      snapshot: { metadata: { clientId: 'tenantA', rows: ROWS } },
      liveEntries: [
        { id: 'e1', status: 'PROCESSING', downloadId: 'dLATER' },
        { id: 'e2', status: 'PROCESSING', downloadId: 'dA' },
        { id: 'e3', status: 'PROCESSING', downloadId: 'dA' },
      ],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p.changed).toEqual({ total: 1, byState: { MOVED: 1 } });
  });

  it('a download with no bank file (every payout fully withheld) → clear 400, no audit', async () => {
    const { prisma, auditCreate } = fakePrisma({
      snapshot: null,
      linkedEntries: [{ id: 'e9', outletId: 'O9', outletName: 'Gamma', amountPaise: BigInt(500), tdsDeductedPaise: BigInt(500), status: 'PAID', utr: 'TDS-WITHHELD-PD-2026-10-002' }],
    });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA')).rejects.toBeInstanceOf(BadRequestException);
    expect(auditCreate).not.toHaveBeenCalled();
  });
});

describe('CreditsController — "Download again" routes', () => {
  const proto = CreditsController.prototype as any;

  it('same roles + permission as the other payout-download routes (GIFSY_ADMIN + credits:download_bank_file)', () => {
    for (const m of ['payoutDownloadCopyFile', 'payoutDownloadCopyPreview', 'payoutDownloadSummary']) {
      expect(Reflect.getMetadata(ROLES_KEY, proto[m])).toEqual(['GIFSY_ADMIN']);
      expect(Reflect.getMetadata(PERMISSION_KEY, proto[m])).toBe('credits:download_bank_file');
    }
  });

  it('streams the xlsx with private, no-store + a "(copy)" attachment filename', async () => {
    const credits = {
      payoutDownloadCopyFile: jest.fn(async () => ({
        buffer: Buffer.from('x'),
        fileName: 'payout-PD-2026-10-002 (copy).xlsx',
        preview: { downloadCode: 'PD-2026-10-002', source: 'EXACT', changed: { total: 3, byState: {} } },
      })),
    };
    const ctrl = new CreditsController(credits as any, {} as any, {} as any, {} as any, {} as any);
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; } } as any;
    const out = await ctrl.payoutDownloadCopyFile(gifsyA, 'dA', res);
    expect(credits.payoutDownloadCopyFile).toHaveBeenCalledWith(gifsyA, 'dA');
    expect(out).toBeInstanceOf(StreamableFile);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-copy-changed-rows']).toBe('3');
    const h = out.getHeaders();
    expect(h.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(h.disposition).toContain('attachment; filename="payout-PD-2026-10-002 (copy).xlsx"');
  });
});
