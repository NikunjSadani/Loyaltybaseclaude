// "Download again" for a past payout bank file (owner 2026-12-22) — tenant isolation, permissions, acknowledgements,
// marking, the rebuilt-copy path for downloads made before rows were stored, change counts, the UTR upload refusing a
// marked copy, and the response headers. The "same rows and amounts as the original" check against the real
// createPayoutDownload lives in credits.service.spec.ts (DL-AGAIN).

import { BadRequestException, ConflictException, NotFoundException, StreamableFile } from '@nestjs/common';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { CreditsController } from './credits.controller';
import { parseUtrUpload } from './credits.helpers';
import {
  PAYOUT_FILE_COPY_ENTITY,
  PAYOUT_FILE_SNAPSHOT_ENTITY,
  fileSnapshotMetadata,
  payoutDownloadCopyFile,
  payoutDownloadCopyPreview,
} from './payout-download-copy';

const gifsyA: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'tenantA', phone: '', name: '' };
const gifsyB: JwtPayload = { sub: 'g2', role: 'GIFSY_ADMIN', clientId: 'tenantB', phone: '', name: '' };

const DL = {
  id: 'dA', clientId: 'tenantA', downloadCode: 'PD-2026-10-002', period: '2026-10', groupType: 'SEPARATE',
  fieldId: 'f-vis', fieldName: 'Visibility', downloadedAt: new Date('2026-11-03T06:00:00Z'), totalAmountPaise: BigInt(17500),
  bankSnapshots: [
    { outletId: 'O1', bankName: 'HDFC', accountNumber: '111', ifscCode: 'HDFC0001', upiId: '', phone: '9900000001', isDeactivated: false },
    { outletId: 'O2', bankName: 'SBI', accountNumber: '222', ifscCode: 'SBIN0002', upiId: '', phone: '9900000002', isDeactivated: true },
  ],
};

/** v2 snapshot: entry ids + amounts only. */
const SNAP = {
  v: 2, clientId: 'tenantA',
  rows: [
    { outletId: 'O1', amountPaise: 10000, entryIds: ['e1'] },
    { outletId: 'O2', amountPaise: 7500, entryIds: ['e2', 'e3'] },
  ],
};
const NAMES: Record<string, string> = { e1: 'Alpha', e2: 'Beta', e3: 'Beta' };

/** A tiny tenant-aware fake: every read honours the where.clientId it is given. */
function fakePrisma(opts: {
  downloads?: Array<typeof DL>;
  snapshot?: { metadata: unknown } | null;
  linkedEntries?: Array<Record<string, unknown>>;
  movedEntries?: Array<Record<string, unknown>>;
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
        if (where.clientId !== 'tenantA') return [];
        if (typeof where.downloadId === 'string') return opts.linkedEntries ?? [];
        if (where.outletId) return (opts.movedEntries ?? []).filter((e) => where.outletId.in.includes(e.outletId));
        return (opts.liveEntries ?? []).filter((e) => where.id.in.includes(e.id)).map((e) => ({ outletName: NAMES[e.id as string], ...e }));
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
const awaiting = [
  { id: 'e1', status: 'PROCESSING', downloadId: 'dA' },
  { id: 'e2', status: 'PROCESSING', downloadId: 'dA' },
  { id: 'e3', status: 'PROCESSING', downloadId: 'dA' },
];

describe('payout file "Download again"', () => {
  it('the stored snapshot holds entry ids + amounts only (no phone / bank details)', () => {
    const meta = fileSnapshotMetadata({
      clientId: 'tenantA', downloadCode: 'X', period: '2026-10', groupType: 'STANDARD', fieldId: null, fieldName: null,
      rows: [{ outletId: 'O1', outletName: 'Alpha', phone: '9900000001', bankName: 'HDFC', accountNumber: '111', ifscCode: 'I', upiId: 'u@x', kycStatus: 'APPROVED', amount: 100.5, isDeactivated: false, utrStatus: 'PENDING', entryIds: ['e1'] }],
    }) as any;
    expect(meta.rows).toEqual([{ outletId: 'O1', amountPaise: 10050, entryIds: ['e1'] }]);
    expect(JSON.stringify(meta)).not.toMatch(/9900000001|HDFC|111|u@x/);
  });

  it('EXACT copy, nothing changed: original content (frozen cells), needs acknowledgeSent; only the audit row is written', async () => {
    const { prisma, writes, auditCreate } = fakePrisma({ snapshot: { metadata: SNAP }, liveEntries: awaiting });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ source: 'EXACT', marked: false, requiredAck: 'acknowledgeSent', rowCount: 2, totalPaise: 17500, blocked: false });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA')).rejects.toBeInstanceOf(ConflictException);
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true })).rejects.toBeInstanceOf(ConflictException);
    expect(auditCreate).not.toHaveBeenCalled();
    const { buffer, fileName } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true });
    const aoa = sheet(buffer);
    expect(String(aoa[0][0])).toBe('Payout File — October 2026 (Visibility) — PD-2026-10-002');
    expect(aoa[1]).toHaveLength(15);
    expect(aoa.slice(2).map((r) => [r[0], r[1], r[2], r[3], r[4], r[9], r[10]])).toEqual([
      ['PD-2026-10-002', 'O1', 'Alpha', '9900000001', 'HDFC', 'NO', 100],
      ['PD-2026-10-002', 'O2', 'Beta', '9900000002', 'SBI', 'YES', 75],
    ]);
    expect(fileName).toBe('payout-PD-2026-10-002 (copy).xlsx');
    expect(writes).toEqual([]);
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect((auditCreate.mock.calls[0] as any)[0].data).toMatchObject({ entityType: PAYOUT_FILE_COPY_ENTITY, entityId: 'dA', actorId: 'g1', metadata: { marked: false } });
  });

  it('EXACT copy, rows changed: MARKED (COPY title + Status now), needs acknowledgeChanged; the UTR upload refuses it', async () => {
    const { prisma } = fakePrisma({
      snapshot: { metadata: SNAP },
      liveEntries: [
        { id: 'e1', status: 'PROCESSING', downloadId: 'dA' },
        { id: 'e2', status: 'PAID', downloadId: 'dA' },
        { id: 'e3', status: 'FAILED', downloadId: 'dA' },
      ],
    });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true })).rejects.toBeInstanceOf(ConflictException);
    const { buffer, preview } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true });
    expect(preview).toMatchObject({ marked: true, requiredAck: 'acknowledgeChanged', changed: { total: 1, byState: { MIXED: 1 } } });
    const aoa = sheet(buffer);
    expect(aoa[0][0]).toBe('COPY of PD-2026-10-002 — some rows already paid/changed, do NOT upload to the bank as-is');
    expect(aoa[1][15]).toBe('Status now');
    expect(aoa.slice(2).map((r) => r[15])).toEqual(['Awaiting bank result', 'Mixed — partly settled']);

    const utr = parseUtrUpload(new Uint8Array(buffer).buffer, {
      downloadCode: 'PD-2026-10-002',
      batchRows: [{ outletId: 'O1', entryIds: ['e1'] }] as any,
      knownUtrs: new Map(),
    } as any);
    expect(utr.canProceed).toBe(false);
    expect(utr.headerError).toMatch(/This is a COPY of a payout file.*upload the ORIGINAL file/);

    // Re-audit I1: a marked copy whose title row was overwritten is still refused (its "Status now" column gives it away).
    const XLSX = require('xlsx');
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    ws['A1'] = { t: 's', v: 'Payout File — October 2026 (Visibility) — PD-2026-10-002' };
    const edited: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const utr2 = parseUtrUpload(new Uint8Array(edited).buffer, {
      downloadCode: 'PD-2026-10-002',
      batchRows: [{ outletId: 'O1', entryIds: ['e1'] }] as any,
      knownUtrs: new Map(),
    } as any);
    expect(utr2.canProceed).toBe(false);
    expect(utr2.headerError).toMatch(/This is a COPY of a payout file/);
  });

  it('tenant isolation: another tenant\'s download id is "not found" — no file, no audit', async () => {
    const { prisma, auditCreate } = fakePrisma({ snapshot: { metadata: SNAP } });
    await expect(payoutDownloadCopyFile(prisma, gifsyB, 'dA', { acknowledgeSent: true })).rejects.toBeInstanceOf(NotFoundException);
    await expect(payoutDownloadCopyPreview(prisma, gifsyB, 'dA')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.creditPayoutDownload.findFirst.mock.calls[0][0].where).toEqual({ id: 'dA', clientId: 'tenantB' });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('a stored snapshot naming ANOTHER tenant is never used (rebuilt from this tenant\'s records instead)', async () => {
    const { prisma } = fakePrisma({
      snapshot: { metadata: { ...SNAP, clientId: 'tenantB' } },
      linkedEntries: [{ id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
    });
    expect((await payoutDownloadCopyPreview(prisma, gifsyA, 'dA')).source).toBe('REBUILT');
  });

  it('REBUILT with nothing changed is still MARKED (not the identical original): rebuilt-copy title, acknowledgeChanged', async () => {
    const { prisma } = fakePrisma({
      snapshot: null,
      linkedEntries: [
        { id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
        { id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(7500), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
      ],
      liveEntries: [{ id: 'e1', status: 'PROCESSING', downloadId: 'dA' }, { id: 'e2', status: 'PROCESSING', downloadId: 'dA' }],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ source: 'REBUILT', incomplete: false, changed: { total: 0 }, marked: true, requiredAck: 'acknowledgeChanged' });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true })).rejects.toBeInstanceOf(ConflictException);
    const { buffer } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true });
    expect(sheet(buffer)[0][0]).toBe('COPY of PD-2026-10-002 — rebuilt copy, not the original file, do NOT upload to the bank as-is');
  });

  it('REBUILT: net of TDS, frozen cells, withheld lines left out, ₹0-TDS settled rows noted, INCOMPLETE when lower (allowed with ack)', async () => {
    const { prisma, writes } = fakePrisma({
      snapshot: null,
      linkedEntries: [
        { id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(11000), tdsDeductedPaise: BigInt(1000), status: 'PAID', utr: 'UTR12345678' },
        { id: 'e9', outletId: 'O9', outletName: 'Gamma', amountPaise: BigInt(500), tdsDeductedPaise: BigInt(500), status: 'PAID', utr: 'TDS-WITHHELD-PD-2026-10-002' },
        // PAID with ₹0 TDS now (not only FAILED) → the original net line cannot be known.
        { id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(7000), tdsDeductedPaise: BigInt(0), status: 'PAID', utr: 'UTR87654321' },
      ],
      liveEntries: [{ id: 'e1', status: 'PAID', downloadId: 'dA' }, { id: 'e2', status: 'PAID', downloadId: 'dA' }],
    });
    const { buffer, preview } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true });
    const rows = sheet(buffer).slice(2);
    expect(rows.map((r) => [r[1], r[3], r[4], r[9], r[10]])).toEqual([
      ['O1', '9900000001', 'HDFC', 'NO', 100],
      ['O2', '9900000002', 'SBI', 'YES', 70],
    ]);
    expect(preview).toMatchObject({ source: 'REBUILT', totalPaise: 17000, originalTotalPaise: 17500, incomplete: true, blocked: false, marked: true });
    expect(preview.rebuildNotes.join(' ')).toMatch(/rebuilt from the payout records/);
    expect(preview.rebuildNotes.join(' ')).toMatch(/1 row includes a payout settled or changed since that now shows ₹0 TDS/);
    expect(writes).toEqual([]);
  });

  it('REBUILT: an outlet whose payout was re-sent in a LATER file is added back as MOVED with a note', async () => {
    const { prisma } = fakePrisma({
      snapshot: null,
      linkedEntries: [{ id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
      movedEntries: [{ id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(7500), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
      liveEntries: [{ id: 'e1', status: 'PROCESSING', downloadId: 'dA' }, { id: 'e2', status: 'PROCESSING', downloadId: 'dLATER' }],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ rowCount: 2, totalPaise: 17500, incomplete: false, marked: true, changed: { total: 1, byState: { MOVED: 1 } } });
    expect(p.rebuildNotes.join(' ')).toMatch(/1 row was added back from a LATER payout file/);
    // The re-sent query is scoped: same tenant, period, scope, later file, not reversed/cancelled.
    const movedWhere = prisma.creditPayoutEntry.findMany.mock.calls.find((c: any[]) => c[0].where.outletId)[0].where;
    expect(movedWhere).toMatchObject({
      clientId: 'tenantA', period: '2026-10', outletId: { in: ['O2'] }, status: { notIn: ['REVERSED', 'CANCELLED'] },
      download: { is: { groupType: 'SEPARATE', fieldId: 'f-vis', downloadedAt: { gt: DL.downloadedAt } } },
    });
  });

  it('REBUILT total HIGHER than the original → blocked: 409 even with every acknowledgement, no audit', async () => {
    const { prisma, auditCreate } = fakePrisma({
      snapshot: null,
      linkedEntries: [{ id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(20000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null }],
      liveEntries: [{ id: 'e1', status: 'PROCESSING', downloadId: 'dA' }],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ blocked: true, incomplete: true });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true, acknowledgeSent: true }))
      .rejects.toThrow(/totals MORE than the original/);
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('a download with no bank file (every payout fully withheld) → clear 400, no audit', async () => {
    const { prisma, auditCreate } = fakePrisma({
      snapshot: null,
      linkedEntries: [{ id: 'e9', outletId: 'O9', outletName: 'Gamma', amountPaise: BigInt(500), tdsDeductedPaise: BigInt(500), status: 'PAID', utr: 'TDS-WITHHELD-PD-2026-10-002' }],
    });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true })).rejects.toBeInstanceOf(BadRequestException);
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

  it('passes the acknowledgement flags; streams the xlsx with private, no-store + a "(copy)" filename', async () => {
    const credits = {
      payoutDownloadCopyFile: jest.fn(async () => ({
        buffer: Buffer.from('x'),
        fileName: 'payout-PD-2026-10-002 (copy).xlsx',
        preview: { downloadCode: 'PD-2026-10-002', source: 'EXACT', marked: true, changed: { total: 3, byState: {} } },
      })),
    };
    const ctrl = new CreditsController(credits as any, {} as any, {} as any, {} as any, {} as any);
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; } } as any;
    const out = await ctrl.payoutDownloadCopyFile(gifsyA, 'dA', res, 'true', undefined);
    expect(credits.payoutDownloadCopyFile).toHaveBeenCalledWith(gifsyA, 'dA', { acknowledgeChanged: true, acknowledgeSent: false });
    expect(out).toBeInstanceOf(StreamableFile);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-copy-changed-rows']).toBe('3');
    expect(headers['x-copy-marked']).toBe('true');
    const h = out.getHeaders();
    expect(h.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(h.disposition).toContain('attachment; filename="payout-PD-2026-10-002 (copy).xlsx"');
  });
});
