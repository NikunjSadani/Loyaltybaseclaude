/**
 * "Outlet name is free text" (owner 2026-12-16, Pladis): a free outlet name may start with = + - @ — the spreadsheet
 * formula-injection characters. Every scratch Excel download goes through the ONE shared guard in common/xlsx.ts
 * (`cellSafe` — via `buildXlsx`, `aoaToSheetSafe`, `jsonToSheetSafe` and the streaming writer in common/xlsx-stream.ts),
 * so such a name is always written as TEXT, never a live formula. The approvals import still matches its rows by card
 * number + redemption ref only, whatever the name holds.
 */
import { PassThrough } from 'node:stream';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe, buildXlsx, jsonToSheetSafe } from '../../common/xlsx';
import { createXlsxStreamWriter } from '../../common/xlsx-stream';
import { approvalExportCells, approvalExportHeaders, parseApprovalSheet, type ApprovalExportSource } from '../approvals/approvals.rules';
import { checkOutletName } from './redeem.rules';

const free = (s: string) => (checkOutletName(s, { free: true }) as { name: string }).name;
/** Free names a rep / upload could store — each starts with a formula character (tab / CR are cleaned away first). */
const RISKY = ['=HYPERLINK("http://x.example","Claim")', '+91 Stores', '-Sale- Traders', '@Gate Stores', '\t=1+1 Shop', '\r\n=cmd|" /C calc"!A0'].map(free);

async function streamed(build: (w: ReturnType<typeof createXlsxStreamWriter>) => Promise<void>): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => sink.on('end', () => r()));
  await build(createXlsxStreamWriter(sink));
  await done;
  return Buffer.concat(chunks);
}

/** Every cell of the first sheet: no formula anywhere, and the risky names come back as apostrophe-prefixed text. */
function expectNoFormulas(buf: Buffer) {
  const ws = XLSX.read(buf, { type: 'buffer', cellFormula: true }).Sheets[XLSX.read(buf, { type: 'buffer' }).SheetNames[0]];
  for (const [addr, cell] of Object.entries(ws)) {
    if (addr.startsWith('!')) continue;
    expect((cell as XLSX.CellObject).f).toBeUndefined();
  }
  return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
}

describe('free outlet names in Excel downloads — never a live formula', () => {
  it('the cleaned free names really do start with a formula character (so the guard is what protects them)', () => {
    expect(RISKY.map((n) => n[0])).toEqual(['=', '+', '-', '@', '=', '=']);
  });

  it('buildXlsx (payouts / redemption history / unclaimed / login history): every risky name is written as text', () => {
    const buf = buildXlsx([{ name: 'Rows', rows: RISKY.map((n) => ({ 'Outlet name': n })) }]);
    const rows = expectNoFormulas(buf);
    expect(rows.slice(1).map((r) => r[0])).toEqual(RISKY.map((n) => `'${n}`));
  });

  it('aoaToSheetSafe / jsonToSheetSafe (outlet template, bulk allocation, cards): the same', () => {
    for (const ws of [aoaToSheetSafe([['Outlet name'], ...RISKY.map((n) => [n])]), jsonToSheetSafe(RISKY.map((n) => ({ 'Outlet name': n })))]) {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'S');
      const rows = expectNoFormulas(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
      expect(rows.slice(1).map((r) => r[0])).toEqual(RISKY.map((n) => `'${n}`));
    }
  });

  it('approvals export (streamed) → text cells; re-importing that file still matches every row by card number + ref', async () => {
    const src = (outletName: string, i: number): ApprovalExportSource => ({
      cardNumber: `PL25-00000${i}`,
      ref: `SC-PL25-00000${i}`,
      redeemedAt: new Date('2026-12-10T05:00:00Z'),
      outletCode: '',
      outletName,
      inList: false,
      repName: 'Ravi',
      repCode: 'E1',
      club: 'Silver',
      amountPaise: 5000n,
      revealed: true,
      upiCaptured: false,
      approvalStatus: 'PENDING',
      approvalRemark: null,
      decidedBy: null,
      decidedAt: null,
    });
    const buf = await streamed(async (w) => {
      const s = await w.addSheet('Approvals', approvalExportHeaders(true));
      for (const [i, n] of RISKY.entries()) await s.addRow(approvalExportCells({ ...src(n, i), beatName: n, mappedIsr: null }, true));
      await w.finish();
    });
    const rows = expectNoFormulas(buf);
    const nameCol = (rows[0] as string[]).indexOf('Outlet name');
    expect(rows.slice(1).map((r) => r[nameCol])).toEqual(RISKY.map((n) => `'${n}`));

    // Head office fills the Decision column and uploads the same file: rows are matched on card number + ref only.
    const ws = XLSX.read(buf, { type: 'buffer' });
    const sheet = ws.Sheets[ws.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
    const decisionCol = (aoa[0] as string[]).indexOf('Decision');
    for (let r = 1; r < aoa.length; r++) aoa[r][decisionCol] = 'APPROVED';
    const back = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(back, XLSX.utils.aoa_to_sheet(aoa), 'Approvals');
    const parsed = parseApprovalSheet(XLSX.write(back, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(parsed.fileError).toBeNull();
    expect(parsed.rows.map((r) => [r.cardNumber, r.ref, r.decisionRaw])).toEqual(RISKY.map((_, i) => [`PL25-00000${i}`, `SC-PL25-00000${i}`, 'APPROVED']));
  });
});
