import { BadRequestException, Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassThrough } from 'node:stream';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { createXlsxStreamWriter } from '../../common/xlsx-stream';
import { ExportRefusedException } from '../../exports/export-kinds';
import { EXPORT_KINDS } from '../../exports/kinds';
import { EXPORT_WORKER_FEATURE_MODULES } from '../../exports/worker-feature-modules';
import { ExportsService } from '../../exports/exports.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { ScratchOffPortalRecorder } from '../tds/off-portal-recorder.service';
import { NoopScratchPayoutHook, ScratchPayoutHook } from './scratch-payout-hook';
import { PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE, SCRATCH_PAYOUT_APPLY_KIND, parsePayoutApplyParams } from './scratch-payout-apply.contract';
import { SCRATCH_PAYOUT_APPLY_EXPORT_KIND, writePayoutApplyWorkbook } from './scratch-payout-apply.kind';
import { ScratchPayoutsWorkerModule } from './scratch-payouts-worker.module';
import { PAYOUTS_ROLE_MESSAGE, ScratchPayoutsService, type PayoutApplyRunResult } from './scratch-payouts.service';

const ADMIN: JwtPayload = { sub: 'u1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '', name: 'G', assumed: true } as JwtPayload;
const GOOD = { campaignId: 'k1', importId: 'i1', fileSha256: 'a'.repeat(64), ticketId: 'tk1', campaignCode: 'DIW', fileName: 'result.xlsx' };

describe('scratch-payout-apply kind — params (ticket required)', () => {
  it('is registered once, always heavy, GIFSY_ADMIN only', () => {
    expect(EXPORT_KINDS.get(SCRATCH_PAYOUT_APPLY_KIND)).toBe(SCRATCH_PAYOUT_APPLY_EXPORT_KIND);
    expect(SCRATCH_PAYOUT_APPLY_EXPORT_KIND.isHeavy(parsePayoutApplyParams(GOOD, ADMIN))).toBe(true);
    expect(SCRATCH_PAYOUT_APPLY_EXPORT_KIND.access).toEqual({ roles: ['GIFSY_ADMIN'] });
  });

  it('accepts the confirm endpoint params (plus the server origin) and describes them for Downloads', () => {
    const p = parsePayoutApplyParams({ ...GOOD, requestOrigin: 'https://x.gifsy.in' }, ADMIN);
    expect(p).toEqual(GOOD);
    expect(SCRATCH_PAYOUT_APPLY_EXPORT_KIND.describeParams(p)).toBe('DIW · result.xlsx');
    expect(SCRATCH_PAYOUT_APPLY_EXPORT_KIND.fileName(p, new Date('2026-12-03T06:00:00Z'))).toBe('scratch-payout-result-DIW-2026-12-03.xlsx');
  });

  it.each([
    ['no ticket', { ...GOOD, ticketId: undefined }],
    ['forged ticket id', { ...GOOD, ticketId: "x' OR 1=1" }],
    ['no import', { ...GOOD, importId: '' }],
    ['bad sha', { ...GOOD, fileSha256: 'abc' }],
    ['not an object', 'nope'],
  ])('refuses %s', (_n, raw) => {
    expect(() => parsePayoutApplyParams(raw, ADMIN)).toThrow(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
  });

  it('refuses an un-assumed Gifsy admin and every other role', () => {
    for (const u of [{ ...ADMIN, assumed: undefined }, { ...ADMIN, role: 'GIFSY_STAFF' }, { ...ADMIN, role: 'CLIENT_ADMIN' }]) {
      expect(() => parsePayoutApplyParams(GOOD, u as JwtPayload)).toThrow(BadRequestException);
    }
  });
});

describe('ScratchPayoutsService.runBackgroundApply — refusals before any write', () => {
  const prisma = {
    client: { findUnique: jest.fn(async (): Promise<{ features: unknown; status: string }> => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    scratchCampaign: { findFirst: jest.fn(async () => null) },
    $transaction: jest.fn(),
  };
  const svc = new ScratchPayoutsService(prisma as unknown as PrismaService, {} as never, new NoopScratchPayoutHook());
  const params = parsePayoutApplyParams(GOOD, ADMIN);

  it('no export request (instant path) / another tenant / a non-admin / module off are refused as written', async () => {
    await expect(svc.runBackgroundApply(ADMIN, 't1', params, undefined)).rejects.toThrow(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
    await expect(svc.runBackgroundApply(ADMIN, 't2', params, 'r1')).rejects.toThrow(PAYOUTS_ROLE_MESSAGE);
    await expect(svc.runBackgroundApply({ ...ADMIN, role: 'CLIENT_ADMIN' } as JwtPayload, 't1', params, 'r1')).rejects.toBeInstanceOf(ExportRefusedException);
    prisma.client.findUnique.mockResolvedValueOnce({ features: {}, status: 'ACTIVE' });
    await expect(svc.runBackgroundApply(ADMIN, 't1', params, 'r1')).rejects.toThrow(/not switched on/);
    await expect(svc.runBackgroundApply(ADMIN, 't1', params, 'r1')).rejects.toThrow(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE); // campaign not in tenant
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('confirm without the exports service (e.g. a misconfigured module) is a plain 503, never an in-request apply', async () => {
    const XLSXbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(XLSXbook, XLSX.utils.aoa_to_sheet([['Card number', 'Redemption ref', 'Amount', 'Status'], ['PL-1', 'SC-1', 1, 'PAID']]), 'P');
    const buf = Buffer.from(XLSX.write(XLSXbook, { type: 'buffer', bookType: 'xlsx' }));
    const { parsePayoutSheet } = await import('./payouts.rules');
    await expect(svc.importConfirm(ADMIN, 'k1', { buffer: buf, originalname: 'r.xlsx' } as Express.Multer.File, parsePayoutSheet(buf).sha256)).rejects.toThrow(/Background apply isn't available/);
  });
});

describe('result workbook', () => {
  it('Summary / Applied / Not applied with every row, formula-safe', async () => {
    const r = {
      importId: 'i1',
      fileName: 'result.xlsx',
      campaign: { id: 'k1', code: 'DIW', name: 'Diwali' },
      stopped: false,
      dates: { byDay: [{ day: '2026-12-01', cards: 1, amountPaise: 5000 }], byFy: [{ fy: '2026-27', cards: 1, amountPaise: 5000 }], warnings: [] },
      applied: [
        { rowNumber: 2, action: 'PAY', cardId: 'c1', cardNumber: 'PL-1', redemptionId: 'r1', ref: 'SC-1', amountPaise: 5000n, exportId: 'e1', exportCode: 'PAY-DIW-1', utr: 'UTR123456', paidDay: '2026-12-01', reason: null, notes: [] },
      ],
      notApplied: [
        { rowNumber: 3, cardNumber: '=HYPERLINK("x")', ref: 'SC-2', status: 'PAID', kind: 'REFUSED', code: 'PART_FAILED', part: 1, problemCard: true, reason: 'Not applied — THIS card stopped part 1' },
        { rowNumber: 4, cardNumber: 'PL-3', kind: 'NO_STATUS', reason: 'No status entered' },
      ],
      body: {
        rowsInFile: 3, alreadyImported: false, parts: [{ part: 1, redemptions: 1, rows: 1, applied: 0, ok: false, error: 'x', rowNumbers: [3], problems: [{ rowNumber: 3, cardNumber: 'PL-2', reason: 'bad' }] }],
        partsFailed: 1, partsTotal: 2, paid: 1, paidPaise: 5000, corrected: 0, failed: 0, failedPaise: 0, returned: 0, returnedPaise: 0, alreadyDone: 0, refused: 0, notApplied: 1,
        noStatus: 1, creditedQueued: 1, reconciled: [], paidAfterCredited: [], voidedOutsideFlagged: 0, voidedOutsideError: null, partsNote: '1 part of 2 could not be saved.', tdsNotes: ['194R: 1 prize recorded'],
      },
    } as unknown as PayoutApplyRunResult;
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (c: Buffer) => chunks.push(c));
    const out = createXlsxStreamWriter(sink);
    const rows = await writePayoutApplyWorkbook(r, out, new Date());
    await out.finish();
    const wb = XLSX.read(Buffer.concat(chunks), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Summary', 'Applied', 'Not applied']);
    const sheet = (n: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[n], { defval: '' });
    expect(sheet('Applied')).toEqual([expect.objectContaining({ Row: 2, 'Card number': 'PL-1', Result: 'Paid', 'Amount (₹)': 50, UTR: 'UTR123456' })]);
    const na = sheet('Not applied');
    expect(na).toHaveLength(2);
    expect(na[0]).toMatchObject({ Row: 3, Result: 'Not applied — part not saved', Part: 1, 'This card stopped its part': 'Yes' });
    expect(String(na[0]['Card number']).startsWith('=')).toBe(false); // formula-safe
    expect(na[1]).toMatchObject({ Row: 4, Result: 'No status (left as it is)' });
    const summary = sheet('Summary').map((x) => `${x.Item}=${x.Value}`);
    expect(summary).toEqual(expect.arrayContaining(['Parts not saved=1', 'Cards paid (incl. corrections)=1', '194R=194R: 1 prize recorded']));
    expect(summary.some((x) => x.startsWith('Part 1 not saved=') && x.includes('PL-2 (row 3): bad'))).toBe(true);
    expect(rows).toBe(1 + 2); // card rows only (Applied 1 + Not applied 2) — never the Summary lines
  });
});

describe('result workbook — capped lists (J) and a rebuilt report (B)', () => {
  it('counts every card paid after the credited message from the total (the list is capped) and lists NOT_LISTED rows', async () => {
    const r = {
      importId: 'i1',
      fileName: 'result.xlsx',
      campaign: { id: 'k1', code: 'DIW', name: 'Diwali' },
      stopped: true,
      dates: { byDay: [], byFy: [], warnings: [] },
      applied: [],
      notApplied: [{ rowNumber: 7, cardNumber: 'PL-7', kind: 'NOT_LISTED', reason: 'Not applied — the background apply stopped part-way before this row.' }],
      body: {
        rowsInFile: 1, alreadyImported: false, parts: [], partsFailed: 0, partsTotal: 2, paid: 0, paidPaise: 0, corrected: 0, failed: 0, failedPaise: 0, returned: 0, returnedPaise: 0,
        alreadyDone: 0, refused: 0, notApplied: 1, noStatus: 0, creditedQueued: 0, reconciled: [], paidAfterCredited: ['PL-1'], paidAfterCreditedTotal: 950,
        voidedOutsideFlagged: 0, voidedOutsideError: null, partsNote: null, tdsNotes: [],
      },
    } as unknown as PayoutApplyRunResult;
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (c: Buffer) => chunks.push(c));
    const out = createXlsxStreamWriter(sink);
    await writePayoutApplyWorkbook(r, out, new Date());
    await out.finish();
    const wb = XLSX.read(Buffer.concat(chunks), { type: 'buffer' });
    const sheet = (n: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[n], { defval: '' });
    expect(sheet('Summary')).toEqual(expect.arrayContaining([expect.objectContaining({ Item: 'Paid after the "credited" message', Value: 950 })]));
    expect(sheet('Not applied')).toEqual([expect.objectContaining({ Row: 7, Result: 'Not applied', Reason: expect.stringMatching(/stopped part-way/) })]);
  });
});

// The stop flag (F) has its own spec: scratch-apply-stop.spec.ts.

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: StorageService, useValue: {} },
    { provide: ExportsService, useValue: {} },
  ],
  exports: [PrismaService, StorageService, ExportsService],
})
class FakeWorkerGlobals {}

describe('ScratchPayoutsWorkerModule (gifsy-exports job)', () => {
  it('is a worker feature module and resolves the service with the 194R recorder — no controllers, no messenger', async () => {
    expect(EXPORT_WORKER_FEATURE_MODULES).toContain(ScratchPayoutsWorkerModule);
    const mod = await Test.createTestingModule({ imports: [FakeWorkerGlobals, ScratchPayoutsWorkerModule] }).compile();
    expect(mod.get(ScratchPayoutsService, { strict: false })).toBeInstanceOf(ScratchPayoutsService);
    expect(mod.get(ScratchPayoutHook, { strict: false })).toBeInstanceOf(ScratchOffPortalRecorder);
    expect(Reflect.getMetadata('controllers', ScratchPayoutsWorkerModule) ?? []).toEqual([]);
    expect(Reflect.getMetadata('imports', ScratchPayoutsWorkerModule) ?? []).toEqual([]);
    await mod.close();
  });
});
