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
import { PAYOUT_FILE_HEADERS, PAYOUT_RECORD_COPY_LABEL, parseUtrUpload } from './credits.helpers';
import {
  PAYOUT_FILE_COPY_ENTITY,
  PAYOUT_FILE_SNAPSHOT_ENTITY,
  fileSnapshotMetadata,
  isUnmarkedRebuiltCopy,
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
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true, acknowledgeChanged: true })).rejects.toThrow(/does not apply to this copy/);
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

  // ── Owner 2027-01-01, Option B: an unchanged REBUILT copy whose total matches is NOT marked ─────────────────────────
  // Linked in a DIFFERENT order from the original file (O2 first) — a rebuilt copy's row order may differ.
  const rebuiltLinked = () => [
    { id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(7500), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
    { id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(10000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
  ];
  const rebuiltLive = [{ id: 'e1', status: 'PROCESSING', downloadId: 'dA' }, { id: 'e2', status: 'PROCESSING', downloadId: 'dA' }];

  it('REBUILT, every row awaiting + exact total: NOT marked, normal title/headers, needs acknowledgeRecordOnly, plain case note + audit', async () => {
    const { prisma, writes, auditCreate } = fakePrisma({ snapshot: null, linkedEntries: rebuiltLinked(), liveEntries: rebuiltLive });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({
      source: 'REBUILT', incomplete: false, blocked: false, changed: { total: 0 }, totalPaise: 17500, originalTotalPaise: 17500,
      rowCount: 2, originalRowCount: null, marked: false, rebuiltUnmarked: true, requiredAck: 'acknowledgeRecordOnly',
    });
    expect(p.caseNote).toMatch(/^Rebuilt copy — every row is still awaiting the bank result and the total matches the original exactly \(2 rows, ₹175\.00\), so it is not marked and can be used to upload UTRs\./);
    expect(p.caseNote).toMatch(/original row count was not recorded/);
    // The rebuild notes (row order / today's Phone + Deactivated) are kept.
    expect(p.rebuildNotes.join(' ')).toMatch(/Phone and Deactivated columns show TODAY's values.*row order may differ/);

    // Ack enforcement: nothing, the marked ack, or the exact-copy ack are all refused — only acknowledgeRecordOnly works.
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA')).rejects.toBeInstanceOf(ConflictException);
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true })).rejects.toBeInstanceOf(ConflictException);
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true })).rejects.toThrow(/only to record bank results \(UTRs\).*NOT send it to the bank/);
    // The right flag PLUS another one → ACK_MISMATCH (never "tick everything").
    const mismatch = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeRecordOnly: true, acknowledgeSent: true }).catch((e) => e);
    expect(mismatch).toBeInstanceOf(ConflictException);
    expect(mismatch.getResponse()).toMatchObject({ details: { code: 'ACK_MISMATCH' } });
    expect(mismatch.message).toMatch(/does not apply to this copy.*Reload the page/);
    // Only a DIFFERENT flag → ACK_MISMATCH with the needed wording; no flag at all → ACK_REQUIRED.
    const wrong = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeSent: true }).catch((e) => e);
    expect(wrong.getResponse()).toMatchObject({ details: { code: 'ACK_MISMATCH', preview: { requiredAck: 'acknowledgeRecordOnly' } } });
    const none = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', {}).catch((e) => e);
    expect(none.getResponse()).toMatchObject({ details: { code: 'ACK_REQUIRED' } });
    expect(auditCreate).not.toHaveBeenCalled();

    const { buffer, preview } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeRecordOnly: true });
    expect(preview.marked).toBe(false);
    const aoa = sheet(buffer);
    // Human RECORD COPY label — NOT the machine "COPY of " prefix, and no "Status now" column.
    expect(String(aoa[0][0])).toBe(
      'Payout File — October 2026 (Visibility) — PD-2026-10-002 — RECORD COPY: for entering UTR results only — do NOT send to the bank',
    );
    expect(String(aoa[0][0]).startsWith('COPY of ')).toBe(false);
    expect(aoa[1]).toHaveLength(15);
    expect(aoa[1]).not.toContain('Status now');
    expect(aoa.slice(2).map((r) => [r[1], r[10]])).toEqual([['O2', 75], ['O1', 100]]);
    // Bank details are KEPT (owner 2027-01-01) — the frozen ones.
    expect(aoa.slice(2).map((r) => [r[1], r[4], r[5], r[6]])).toEqual([['O2', 'SBI', '222', 'SBIN0002'], ['O1', 'HDFC', '111', 'HDFC0001']]);
    expect(writes).toEqual([]);
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect((auditCreate.mock.calls[0] as any)[0].data).toMatchObject({
      action: 'EXPORT', entityType: PAYOUT_FILE_COPY_ENTITY, entityId: 'dA', actorId: 'g1',
      metadata: {
        source: 'REBUILT', marked: false, copyKind: 'REBUILT_UNMARKED', rebuiltUnmarked: true, acknowledged: 'acknowledgeRecordOnly',
        rowCount: 2, totalPaise: 17500, originalTotalPaise: 17500, originalRowCount: null,
        // The rows handed out — ids + amounts only, same shape as the file snapshot.
        rows: [
          { outletId: 'O2', entryIds: ['e2'], amountPaise: 7500 },
          { outletId: 'O1', entryIds: ['e1'], amountPaise: 10000 },
        ],
      },
    });
    expect(JSON.stringify((auditCreate.mock.calls[0] as any)[0].data.metadata)).not.toMatch(/9900000001|HDFC|111|SBIN/);
  });

  it('REBUILT unmarked: an outlet with SEVERAL entries is one summed row; a HELD outlet in bankSnapshots is neither a row nor blocking', async () => {
    const { prisma, auditCreate } = fakePrisma({
      downloads: [{
        ...DL, totalAmountPaise: BigInt(188208100),
        // O3 was HELD at download (e.g. KYC) — recorded in bankSnapshots, never linked, never in the bank file.
        bankSnapshots: [...DL.bankSnapshots, { outletId: 'O3', bankName: '', accountNumber: '', ifscCode: '', upiId: '', phone: '', isDeactivated: false }],
      }],
      snapshot: null,
      linkedEntries: [
        { id: 'e1', outletId: 'O1', outletName: 'Alpha', amountPaise: BigInt(100000000), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
        { id: 'e2', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(60000000), tdsDeductedPaise: BigInt(1000000), status: 'PROCESSING', utr: null },
        { id: 'e3', outletId: 'O2', outletName: 'Beta', amountPaise: BigInt(29208100), tdsDeductedPaise: BigInt(0), status: 'PROCESSING', utr: null },
      ],
      movedEntries: [], // O3: nothing of it in a later file
      liveEntries: [
        { id: 'e1', status: 'PROCESSING', downloadId: 'dA' }, { id: 'e2', status: 'PROCESSING', downloadId: 'dA' }, { id: 'e3', status: 'PROCESSING', downloadId: 'dA' },
      ],
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ rowCount: 2, totalPaise: 188208100, marked: false, rebuiltUnmarked: true, requiredAck: 'acknowledgeRecordOnly' });
    // Indian grouping in the case note.
    expect(p.caseNote).toContain('(2 rows, ₹18,82,081.00)');
    const { buffer } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeRecordOnly: true });
    const rows = sheet(buffer).slice(2);
    expect(rows.map((r) => [r[1], r[10]])).toEqual([['O1', 1000000], ['O2', 882081]]);
    expect((auditCreate.mock.calls[0] as any)[0].data.metadata.rows).toEqual([
      { outletId: 'O1', entryIds: ['e1'], amountPaise: 100000000 },
      { outletId: 'O2', entryIds: ['e2', 'e3'], amountPaise: 88208100 },
    ]);
  });

  it('parseUtrUpload: accepts the RECORD COPY title; still refuses a "COPY of …" title or a "Status now" column', () => {
    const file = (title: string, extraHeader?: string) => {
      const headers = extraHeader ? [...PAYOUT_FILE_HEADERS, extraHeader] : PAYOUT_FILE_HEADERS;
      const row = ['PD-2026-10-002', 'O1', 'Alpha', '', '', '', '', '', 'APPROVED', 'NO', 100, 'UTRALPHA0001', '', 'Success', ''];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[title], headers, extraHeader ? [...row, 'x'] : row]), 'Payout');
      return new Uint8Array(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })).buffer;
    };
    const opts = { downloadCode: 'PD-2026-10-002', batchRows: [{ outletId: 'O1', utrStatus: 'PENDING' as const, settled: null }], knownUtrs: new Map() };
    const record = `Payout File — October 2026 — PD-2026-10-002 — ${PAYOUT_RECORD_COPY_LABEL}`;
    expect(parseUtrUpload(file(record), opts)).toMatchObject({ headerError: null, canProceed: true, summary: { paidCount: 1 } });
    expect(parseUtrUpload(file('COPY of PD-2026-10-002 — rebuilt copy, not the original file, do NOT upload to the bank as-is'), opts).headerError)
      .toMatch(/could not be rebuilt exactly.*If the original file is lost, contact Gifsy tech — the 'Download again' panel shows why this copy is marked\./);
    expect(parseUtrUpload(file(record, 'Status now'), opts).canProceed).toBe(false);
  });

  it('UTR upload ACCEPTS the unmarked rebuilt copy and matches each UTR to the right outlet though the row order differs', async () => {
    const { prisma } = fakePrisma({ snapshot: null, linkedEntries: rebuiltLinked(), liveEntries: rebuiltLive });
    const { buffer } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeRecordOnly: true });
    // The operator fills in the bank results on the copy (rows are O2, O1 — original order was O1, O2).
    const aoa = sheet(buffer);
    for (const r of aoa.slice(2)) {
      r[11] = r[1] === 'O1' ? 'UTRALPHA0001' : 'UTRBETA00002';
      r[13] = 'Success';
    }
    const filled: Buffer = XLSX.write(
      (() => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Payout'); return wb; })(),
      { type: 'buffer', bookType: 'xlsx' },
    );
    const res = parseUtrUpload(new Uint8Array(filled).buffer, {
      downloadCode: 'PD-2026-10-002',
      batchRows: [{ outletId: 'O1', utrStatus: 'PENDING', settled: null }, { outletId: 'O2', utrStatus: 'PENDING', settled: null }],
      knownUtrs: new Map(),
    });
    expect(res.headerError).toBeNull();
    expect(res.canProceed).toBe(true);
    expect(res.rows.map((r) => [r.outletId, r.utr, r.status, r.success])).toEqual([
      ['O2', 'UTRBETA00002', 'OK', true],
      ['O1', 'UTRALPHA0001', 'OK', true],
    ]);
  });

  it.each([
    ['a row changed since (PAID)', { liveEntries: [{ id: 'e1', status: 'PAID', downloadId: 'dA' }, { id: 'e2', status: 'PROCESSING', downloadId: 'dA' }] }, /1 row has changed since/],
    ['the total differs (lower → incomplete)', { totalAmountPaise: BigInt(18000) }, /its total \(₹175\.00\) differs from the original \(₹180\.00\)/],
    ['a row has no frozen bank details', { bankSnapshots: [DL.bankSnapshots[0]] }, /1 row has no bank details frozen with the original/],
  ])('REBUILT stays MARKED when %s — rebuilt/changed COPY title, acknowledgeChanged, the UTR upload refuses it', async (_l, o: any, why) => {
    const download = { ...DL, ...(o.totalAmountPaise ? { totalAmountPaise: o.totalAmountPaise } : {}), ...(o.bankSnapshots ? { bankSnapshots: o.bankSnapshots } : {}) };
    const { prisma } = fakePrisma({ downloads: [download], snapshot: null, linkedEntries: rebuiltLinked(), liveEntries: o.liveEntries ?? rebuiltLive });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ source: 'REBUILT', marked: true, rebuiltUnmarked: false, requiredAck: 'acknowledgeChanged' });
    expect(p.caseNote).toMatch(why);
    expect(p.caseNote).toMatch(/It cannot be used to upload UTRs\.$/);
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeRecordOnly: true })).rejects.toBeInstanceOf(ConflictException);
    const { buffer } = await payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true });
    const aoa = sheet(buffer);
    expect(String(aoa[0][0])).toMatch(/^COPY of PD-2026-10-002 — /);
    expect(aoa[1][15]).toBe('Status now');
    const utr = parseUtrUpload(new Uint8Array(buffer).buffer, {
      downloadCode: 'PD-2026-10-002',
      batchRows: [{ outletId: 'O1', utrStatus: 'PENDING', settled: null }, { outletId: 'O2', utrStatus: 'PENDING', settled: null }],
      knownUtrs: new Map(),
    });
    expect(utr.canProceed).toBe(false);
    expect(utr.headerError).toMatch(/This is a COPY of a payout file/);
  });

  it('isUnmarkedRebuiltCopy: every condition is required (row count checked when recorded)', () => {
    const ok = {
      source: 'REBUILT' as const, rowCount: 2887, changedTotal: 0, incomplete: false, blocked: false,
      totalPaise: 188208100, originalTotalPaise: 188208100, originalRowCount: null, missingSnapshot: 0,
    };
    expect(isUnmarkedRebuiltCopy(ok)).toBe(true);
    expect(isUnmarkedRebuiltCopy({ ...ok, originalRowCount: 2887 })).toBe(true);
    expect(isUnmarkedRebuiltCopy({ ...ok, originalRowCount: 2886 })).toBe(false); // count differs
    expect(isUnmarkedRebuiltCopy({ ...ok, changedTotal: 1 })).toBe(false);
    expect(isUnmarkedRebuiltCopy({ ...ok, incomplete: true })).toBe(false);
    expect(isUnmarkedRebuiltCopy({ ...ok, blocked: true })).toBe(false);
    expect(isUnmarkedRebuiltCopy({ ...ok, totalPaise: 188208099 })).toBe(false); // 1 paisa off
    expect(isUnmarkedRebuiltCopy({ ...ok, missingSnapshot: 1 })).toBe(false);
    expect(isUnmarkedRebuiltCopy({ ...ok, rowCount: 0 })).toBe(false);
    expect(isUnmarkedRebuiltCopy({ ...ok, source: 'EXACT' })).toBe(false); // EXACT keeps its own rule
  });

  it('REBUILT with a HIGHER total stays blocked (never unmarked)', async () => {
    const { prisma } = fakePrisma({
      downloads: [{ ...DL, totalAmountPaise: BigInt(17000) }], snapshot: null, linkedEntries: rebuiltLinked(), liveEntries: rebuiltLive,
    });
    const p = await payoutDownloadCopyPreview(prisma, gifsyA, 'dA');
    expect(p).toMatchObject({ blocked: true, incomplete: true, marked: true, rebuiltUnmarked: false });
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true })).rejects.toThrow(/totals MORE/);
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
    expect(p).toMatchObject({
      rowCount: 2, totalPaise: 17500, incomplete: false, marked: true, rebuiltUnmarked: false, requiredAck: 'acknowledgeChanged',
      changed: { total: 1, byState: { MOVED: 1 } },
    });
    expect(p.caseNote).toBe('Rebuilt copy — marked as a COPY because 1 row has changed since. It cannot be used to upload UTRs.');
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
    await expect(payoutDownloadCopyFile(prisma, gifsyA, 'dA', { acknowledgeChanged: true }))
      .rejects.toThrow(/totals MORE than the original file \(₹200\.00 vs ₹175\.00\)/);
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
    expect(credits.payoutDownloadCopyFile).toHaveBeenCalledWith(gifsyA, 'dA', { acknowledgeChanged: true, acknowledgeSent: false, acknowledgeRecordOnly: false });
    await ctrl.payoutDownloadCopyFile(gifsyA, 'dA', res, undefined, undefined, 'true');
    expect(credits.payoutDownloadCopyFile).toHaveBeenLastCalledWith(gifsyA, 'dA', { acknowledgeChanged: false, acknowledgeSent: false, acknowledgeRecordOnly: true });
    expect(out).toBeInstanceOf(StreamableFile);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-copy-changed-rows']).toBe('3');
    expect(headers['x-copy-marked']).toBe('true');
    const h = out.getHeaders();
    expect(h.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(h.disposition).toContain('attachment; filename="payout-PD-2026-10-002 (copy).xlsx"');
  });
});
