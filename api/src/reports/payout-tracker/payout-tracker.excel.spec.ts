import ExcelJS from 'exceljs';
import {
  ABOUT_NOTES,
  BSC_NOTE,
  bscHeaders,
  FMT,
  NEGATIVE_TEXT,
  NO_DATA_TEXT,
  formatIst,
  notBillingHeaders,
  colLetter,
  provisionalLine,
  ragFormula,
  rlpHeaders,
  SUMMARY_TITLES,
  writeTrackerWorkbook,
  zoneRlpHeaders,
  type TrackerWorkbookInput,
} from './payout-tracker.excel';
import {
  BAND_STYLE,
  ceilPct,
  COLOUR_KEY_INTRO,
  floorPct,
  HEADER_TEXT,
  outletSheetSection,
  pctRoundsUp,
  ragBand,
  SECTION_FILL,
  summarySection,
  VALUE_RULES,
  type RagRule,
  type Section,
} from './payout-tracker.format';
import {
  deductionClientNote,
  RETAIL_COLUMNS,
  wsColumns,
  type BscLine,
  type NotBillingLine,
  type RetailRow,
  type ZoneRlpLine,
  type Row,
  type TrackerRows,
  type TrackerSummary,
  type WsRow,
} from './payout-tracker.types';

const INPUT: TrackerWorkbookInput = {
  clientName: 'Bajaj Consumer Care',
  month: '2026-11',
  monthLabel: 'November 2026',
  salesAsOf: '27 Nov 2026',
  provisional: true,
  quarterLabel: 'Oct–Dec 2026',
};
// 2026-11-27 06:35 UTC = 12:05 IST
const GENERATED = new Date(Date.UTC(2026, 10, 27, 6, 35));

function retailRow(over: Row): RetailRow {
  const cells: Row = {};
  for (const h of RETAIL_COLUMNS) cells[h] = null;
  Object.assign(cells, {
    Zone: 'North', State: 'Delhi', 'SM HQ': 'Delhi', 'ASM HQ': 'Delhi East', 'SO HQ': 'Shahdara', 'SAP Code': '0012345',
    'DB Name': 'ABC Distributors', TOWN: 'Delhi', 'POP STRATA': 'Metro', 'Customer Code': '000987654321', 'Customer Name': 'Sharma Stores',
    Program: 'Unnati', 'Sub- Program': 'Unnati', 'Outlet Type': 'SSS', 'Total Target': 50000, 'Total Ach': 58500.5, 'Total Ach %': 1.17,
    'ADHO Ach %': 1.2, 'Line Target': 12, 'Line Ach': 14, 'Line Ach %': 1.1667, 'Total Payout': 125000, 'Visibility Payout': 'NA',
    Reason: null, 'Gifsy Approval': 1, WOA: 1,
  });
  Object.assign(cells, over);
  return { cells, meta: { approved: true, lastMonthTotal: 1000, smKey: 'sm1', smLabel: 'Delhi', asmHq: 'Delhi East', zone: 'North' } };
}

function wsRow(over: Row): WsRow {
  const cells: Row = {};
  for (const h of wsColumns(INPUT.quarterLabel)) cells[h] = null;
  Object.assign(cells, {
    Zone: 'West', CODE: '0045', 'SAP Code': '7788', 'Customer Name': 'Patel Traders', Target: 200000, Ach: 150000.25, 'Ach%': 0.75,
    'Ach WOA': 0, 'Total Cases': 12.5, 'Base Points': 1250000, 'Total Points': 1300, [`Consistency Bonus (${INPUT.quarterLabel})`]: '— (paid in December 2026)',
    'Final Points': 1300, 'Gifsy Approval': 1,
  });
  Object.assign(cells, over);
  return { cells, meta: { approved: true, lastMonthTotal: null, smKey: 'sm2', smLabel: 'Mumbai', zone: 'West', totalAch: 150000.25 } };
}

/** A ZoneRlpLine is also a valid RlpLine (SM / Bottom ASM tables ignore the retail ₹0 fields). */
function rlp(label: string, score: number | null, rank: number | null): ZoneRlpLine {
  return {
    label, outlets: 100, outletsOver100: 40, woa: 0.4, valueTarget: 1234567.5, valueAch: 1000000, achPct: 0.81, visEligible: 80,
    visAttempted: 60, visApproved: 45, visApprovedPct: 0.75, linesOver100: 30, linesPct: 0.3, score, rank,
    retailZero: 12, retailZeroPct: 0.12, lmZeroRetail: 7,
  };
}
function bsc(label: string, score: number | null, rank: number | null): BscLine {
  return {
    label, outlets: 20, outletsOver100: 6, woa: 0.3, valueTarget: 2500000, valueAch: 2250000.4, achPct: 0.9, score, rank,
    wsZero: 3, wsZeroPct: 0.15, lmZeroWs: 2,
  };
}
function nb(label: string): NotBillingLine {
  return { label, retailOutlets: 100, wsOutlets: 20, retailZero: 10, retailZeroPct: 0.1, wsZero: 5, wsZeroPct: 0.25, lmZeroRetail: 8, lmZeroWs: null as unknown as number };
}

const SUMMARY: TrackerSummary = {
  zoneRlp: [rlp('North', 0.6, 1), rlp('Total', 0.6, null)],
  zoneBsc: [bsc('North', 0.6, 1), bsc('South', 0.5, 2), bsc('Total', 0.55, null)],
  zoneNotBilling: [nb('North'), nb('South'), nb('Total')],
  smRlp: [rlp('Delhi', 0.55, 1), rlp('Total', 0.55, null)],
  smBsc: [bsc('Delhi', 0.6, 1), bsc('Orissa — Vacant', null, null), bsc('Total', 0.6, null)],
  smNotBilling: [nb('Delhi'), nb('Total')],
  bottomAsm: [rlp('Delhi East', 0.2, 12)],
  totals: { retailPayout: 125000, wsPoints: 1300, retailOutlets: 1, wsOutlets: 1 },
};

const ROWS: TrackerRows = {
  retail: [retailRow({}), retailRow({ 'Customer Code': '=HYPERLINK("x")', 'Total Ach %': null })],
  ws: [wsRow({})],
  exceptions: [{ code: '00777', name: 'Ghost Outlet', reason: 'No sales chain (unassigned ISR)' }],
};

async function load(buf: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  return wb;
}

function rowValues(ws: ExcelJS.Worksheet, r: number, n: number): unknown[] {
  const out: unknown[] = [];
  for (let c = 1; c <= n; c++) out.push(ws.getCell(r, c).value);
  return out;
}

/** Find the 1-based row whose column A equals `text`. */
function findRow(ws: ExcelJS.Worksheet, text: string): number {
  for (let r = 1; r <= ws.rowCount; r++) if (ws.getCell(r, 1).value === text) return r;
  throw new Error(`row not found: ${text}`);
}

describe('writeTrackerWorkbook', () => {
  let wb: ExcelJS.Workbook;
  beforeAll(async () => {
    wb = await load(await writeTrackerWorkbook(INPUT, ROWS, SUMMARY, GENERATED));
  });

  it('writes sheets in order, Exceptions included when there are exceptions', () => {
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'retail', 'Ws', 'Exceptions', 'About']);
  });

  it('omits Exceptions when there are none', async () => {
    const b = await load(await writeTrackerWorkbook(INPUT, { ...ROWS, exceptions: [] }, SUMMARY, GENERATED));
    expect(b.worksheets.map((w) => w.name)).toEqual(['Summary', 'retail', 'Ws', 'About']);
  });

  describe('Summary', () => {
    let ws: ExcelJS.Worksheet;
    beforeAll(() => {
      ws = wb.getWorksheet('Summary')!;
    });

    it('owner 2026-12-08: title "RLP and BSC MTD Tracker — <month>", NO provisional line (open month)', () => {
      expect(ws.getCell('A1').value).toBe('RLP and BSC MTD Tracker — November 2026');
      expect(ws.getCell('A2').value).toBeNull();
      expect(ws.getCell('A3').value).toBe('1. Zone Summary - RLP');
    });

    it('closed month: same title, same layout', async () => {
      const b = await load(await writeTrackerWorkbook({ ...INPUT, provisional: false }, ROWS, SUMMARY, GENERATED));
      const s = b.getWorksheet('Summary')!;
      expect(s.getCell('A1').value).toBe('RLP and BSC MTD Tracker — November 2026');
      expect(s.getCell('A2').value).toBeNull();
      expect(s.getCell('A3').value).toBe('1. Zone Summary - RLP');
    });

    it('lays out the seven titled tables (owner 2026-12-21 order) with exact headers, weights and a blank row between', () => {
      const titles: Array<[string, string[], 'rlp' | 'bsc' | null, number]> = [
        ['1. Zone Summary - RLP', zoneRlpHeaders(), 'rlp', SUMMARY.zoneRlp.length],
        ['2. Zone Summary - BSC', bscHeaders('Zone'), 'bsc', SUMMARY.zoneBsc.length],
        ['3. Zone Summary - Outlets Not yet Started Billing', notBillingHeaders('Zone'), null, SUMMARY.zoneNotBilling.length],
        ['4. SM Summary - RLP', rlpHeaders('SM HQ'), 'rlp', SUMMARY.smRlp.length],
        ['5. SM Summary - BSC', bscHeaders('SM HQ'), 'bsc', SUMMARY.smBsc.length],
        ['6. SM Summary - Outlets Not yet Started Billing', notBillingHeaders('SM HQ'), null, SUMMARY.smNotBilling.length],
        ['7. Bottom 10 ASM HQs (by score)', rlpHeaders('ASM HQ'), 'rlp', SUMMARY.bottomAsm.length],
      ];
      expect(titles.map((t) => t[0])).toEqual(Object.values(SUMMARY_TITLES));
      expect(findRow(ws, titles[0][0])).toBe(3); // title, blank
      let expectedNext = 3;
      for (const [title, headers, weights, n] of titles) {
        const weighted = weights !== null;
        const t = findRow(ws, title);
        expect(t).toBe(expectedNext);
        expect(ws.getCell(t, 1).font?.bold).toBe(true);
        const h = weighted ? t + 2 : t + 1;
        expect(rowValues(ws, h, headers.length)).toEqual([...headers]);
        expect(ws.getCell(h, 2).font?.bold).toBe(true);
        expect((ws.getCell(h, 2).fill as ExcelJS.FillPattern).fgColor?.argb).toBe(`FF${SECTION_FILL.outlet}`); // Outlet Count = outlet section
        expect((ws.getCell(h, 1).fill as ExcelJS.FillPattern).fgColor?.argb).toBe(`FF${SECTION_FILL.hierarchy}`);
        expect(ws.getCell(h, 2).border?.top?.style).toBe('thin');
        expect(ws.getCell(h, headers.length + 1).value).toBeNull(); // nothing past the last header
        if (weights === 'bsc') {
          const w = t + 1;
          // 50% over WoA (D) and Ach % (G) only
          expect(rowValues(ws, w, headers.length + 1)).toEqual([null, null, null, 0.5, null, null, 0.5, null, null, null, null, null, null]);
          expect(ws.getCell(w, 4).numFmt).toBe('0%');
          expect([ws.getCell(h, 4).value, ws.getCell(h, 7).value]).toEqual(['WoA', 'Ach %']);
        }
        if (weights === 'rlp') {
          const w = t + 1;
          expect(rowValues(ws, w, 15)).toEqual([null, null, null, 0.3, null, null, 0.3, null, null, null, 0.2, null, 0.2, null, null]);
          expect(ws.getCell(w, 4).numFmt).toBe('0%');
          // weights sit exactly above WoA / Ach % / Approved % / % Outlets
          expect([ws.getCell(h, 4).value, ws.getCell(h, 7).value, ws.getCell(h, 11).value, ws.getCell(h, 13).value]).toEqual([
            'WoA', 'Ach %', 'Approved %', '% Outlets',
          ]);
        }
        const last = h + n;
        expect(ws.getCell(last + 1, 1).value).toBeNull(); // blank separator
        expectedNext = last + 2;
      }
    });

    it('freezes the title row + label column; prints landscape, 1 page wide, A4 (audit 2026-12-21)', () => {
      expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 1, ySplit: 1 });
      expect(ws.pageSetup).toMatchObject({ orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 });
    });

    it('exact Zone RLP (+ retail ₹0) and BSC header text (Bajaj mock 2026-12-21)', () => {
      expect(zoneRlpHeaders()).toEqual([...rlpHeaders('Zone'), 'Retail on ₹0 (this month)', 'Retail %', 'Last month ₹0 - Retail']);
      expect(bscHeaders('SM HQ')).toEqual([
        'SM HQ', 'Outlet Count - As approved by Gifsy', 'Outlets > 100%', 'WoA', 'Value Target', 'Value Ach', 'Ach %',
        'Score', 'Rank', 'WS on ₹0 (this month)', 'WS %', 'Last month ₹0 - WS',
      ]);
    });

    it('Zone RLP retail ₹0 cells (count · Retail % rounded UP 0.0% · count) and BSC cells with formats', () => {
      const z = findRow(ws, '1. Zone Summary - RLP') + 3; // North
      expect(rowValues(ws, z, 18).slice(15)).toEqual([12, 0.12, 7]);
      expect([ws.getCell(z, 16).numFmt, ws.getCell(z, 17).numFmt, ws.getCell(z, 18).numFmt]).toEqual(['0', FMT.PCT1, '0']);
      const b = findRow(ws, '2. Zone Summary - BSC') + 3; // title, weights, header, North
      expect(rowValues(ws, b, 12)).toEqual(['North', 20, 6, 0.3, 2500000, 2250000.4, 0.9, 0.6, 1, 3, 0.15, 2]);
      expect(Array.from({ length: 11 }, (_, i) => ws.getCell(b, i + 2).numFmt)).toEqual([
        '0', '0', FMT.PCT1, FMT.MONEY, FMT.MONEY, FMT.PCT1, FMT.SCORE, '0', '0', FMT.PCT1, '0',
      ]);
      expect(ws.getCell(b + 2, 1).value).toBe('Total');
      expect(ws.getCell(b + 2, 1).font?.bold).toBe(true);
      expect(ws.getCell(b + 2, 9).value).toBeNull(); // Total rank blank
      // SM BSC: vacant SM row with null score / rank → empty cells
      const v = findRow(ws, 'Orissa — Vacant');
      expect(v).toBeGreaterThan(findRow(ws, '5. SM Summary - BSC'));
      expect([ws.getCell(v, 8).value, ws.getCell(v, 9).value]).toEqual([null, null]);
    });

    it('exact RLP and not-billing header text', () => {
      expect(rlpHeaders('Zone')).toEqual([
        'Zone', 'Outlet Count - As approved by Gifsy', 'Outlets > 100%', 'WoA', 'Value Target', 'Value Ach', 'Ach %',
        'Outlets eligible for Visibility payout', 'Visibility attempted (Outlets)', 'Approved', 'Approved %',
        'Outlets With >100% Ach of Line', '% Outlets', 'Score', 'Rank',
      ]);
      expect(notBillingHeaders('SM HQ')).toEqual([
        'SM HQ', 'Outlet Count - As approved by Gifsy - Retail', 'Outlet Count - As approved by Gifsy - WS', 'Retail on ₹0 (this month)',
        'Retail %', 'WS on ₹0 (this month)', 'WS %', 'Last month ₹0 - Retail', 'Last month ₹0 - WS',
      ]);
    });

    it('writes values with formats and bolds the Total line only', () => {
      const t = findRow(ws, '1. Zone Summary - RLP');
      const north = t + 3;
      const total = t + 4;
      expect(ws.getCell(north, 1).value).toBe('North');
      expect(ws.getCell(north, 2).value).toBe(100);
      expect(ws.getCell(north, 2).numFmt).toBe('0');
      expect(ws.getCell(north, 4).value).toBe(0.4);
      expect(ws.getCell(north, 4).numFmt).toBe(FMT.PCT1); // value-coloured % → 1 decimal (owner 2026-11-27)
      for (const c of [7, 11, 13]) expect([c, ws.getCell(north, c).numFmt]).toEqual([c, FMT.PCT1]); // Ach %, Approved %, % Outlets
      expect(ws.getCell(total, 7).numFmt).toBe(FMT.PCT1); // Total row too (same column format, just not coloured)
      expect(ws.getCell(north, 5).value).toBe(1234567.5);
      expect(ws.getCell(north, 5).numFmt).toBe(FMT.MONEY); // summary ₹ = whole rupees, same as the email
      expect(ws.getCell(north, 14).numFmt).toBe(FMT.SCORE); // score 0–1, 2 decimals (not a %)
      expect(ws.getCell(north, 15).value).toBe(1);
      expect(ws.getCell(north, 1).font?.bold).toBeFalsy();
      expect(ws.getCell(total, 1).value).toBe('Total');
      expect(ws.getCell(total, 1).font?.bold).toBe(true);
      expect(ws.getCell(total, 5).font?.bold).toBe(true);
      expect(ws.getCell(total, 15).value).toBeNull(); // rank null → empty

      const nbT = findRow(ws, '3. Zone Summary - Outlets Not yet Started Billing');
      expect(ws.getCell(nbT + 2, 5).value).toBe(0.1);
      expect(ws.getCell(nbT + 2, 5).numFmt).toBe(FMT.PCT1); // Retail %
      expect(ws.getCell(nbT + 2, 7).numFmt).toBe(FMT.PCT1); // WS %
      expect(ws.getCell(nbT + 2, 4).numFmt).toBe('0'); // counts unchanged
      expect(ws.getCell(nbT + 2, 9).value).toBeNull();
      expect(ws.getCell(nbT + 4, 1).value).toBe('Total');
      expect(ws.getCell(nbT + 4, 1).font?.bold).toBe(true);
    });
  });

  describe('retail', () => {
    let ws: ExcelJS.Worksheet;
    beforeAll(() => {
      ws = wb.getWorksheet('retail')!;
    });

    it('header = RETAIL_COLUMNS exactly, bold + filled, frozen, auto-filtered', () => {
      expect(rowValues(ws, 1, RETAIL_COLUMNS.length)).toEqual([...RETAIL_COLUMNS]);
      expect(ws.getCell(1, RETAIL_COLUMNS.length + 1).value).toBeNull();
      expect(ws.getCell(1, 1).font?.bold).toBe(true);
      expect((ws.getCell(1, 1).fill as ExcelJS.FillPattern).fgColor?.argb).toBe(`FF${SECTION_FILL.outlet}`); // Zone
      expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1, xSplit: 0 });
      expect(ws.autoFilter).toBeTruthy();
      const widths = Array.from({ length: RETAIL_COLUMNS.length }, (_, i) => ws.getColumn(i + 1).width);
      // exceljs' reader collapses equal-width adjacent <col> ranges, so a few read back undefined — check the rest.
      const defined = widths.filter((w): w is number => typeof w === 'number');
      expect(defined.length).toBeGreaterThan(RETAIL_COLUMNS.length / 2);
      for (const w of defined) expect(w).toBeLessThanOrEqual(40);
      expect(ws.getColumn((RETAIL_COLUMNS as readonly string[]).indexOf('Customer Name') + 1).width).toBeGreaterThanOrEqual(15);
    });

    const col = (h: string) => (RETAIL_COLUMNS as readonly string[]).indexOf(h) + 1;

    it('stores codes as text (leading zeros kept)', () => {
      const cc = ws.getCell(2, col('Customer Code'));
      expect(cc.value).toBe('000987654321');
      expect(cc.type).toBe(ExcelJS.ValueType.String);
      expect(cc.numFmt).toBe('@');
      expect(ws.getCell(2, col('SAP Code')).value).toBe('0012345');
      expect(ws.getCell(2, col('SAP Code')).type).toBe(ExcelJS.ValueType.String);
    });

    it('applies number formats by column, keeps strings as text, null → empty', () => {
      expect(ws.getCell(2, col('Total Target')).value).toBe(50000);
      expect(ws.getCell(2, col('Total Target')).numFmt).toBe(FMT.VALUE);
      expect(ws.getCell(2, col('Total Ach')).value).toBe(58500.5);
      expect(ws.getCell(2, col('Total Ach %')).value).toBe(1.17);
      expect(ws.getCell(2, col('Total Ach %')).numFmt).toBe(FMT.PCT1); // 99.6% must not show as 100%
      expect(ws.getCell(2, col('Line Ach %')).numFmt).toBe(FMT.PCT1);
      expect(ws.getCell(2, col('Line Target')).numFmt).toBe('0');
      expect(ws.getCell(2, col('Total Payout')).value).toBe(125000);
      expect(ws.getCell(2, col('Total Payout')).numFmt).toBe(FMT.MONEY);
      expect(ws.getCell(2, col('Gifsy Approval')).value).toBe(1);
      expect(ws.getCell(2, col('Gifsy Approval')).numFmt).toBe('0');
      expect(ws.getCell(2, col('Visibility Payout')).value).toBe('NA');
      expect(ws.getCell(2, col('Visibility Payout')).type).toBe(ExcelJS.ValueType.String);
      expect(ws.getCell(2, col('Reason')).value).toBeNull();
      expect(ws.getCell(3, col('Total Ach %')).value).toBeNull();
    });

    it('neutralises formula-looking strings', () => {
      const c = ws.getCell(3, col('Customer Code'));
      expect(c.type).toBe(ExcelJS.ValueType.String);
      expect(c.value).toBe(`'=HYPERLINK("x")`);
      expect(c.formula).toBeUndefined();
    });
  });

  describe('Ws', () => {
    let ws: ExcelJS.Worksheet;
    const headers = wsColumns(INPUT.quarterLabel);
    const col = (h: string) => headers.indexOf(h) + 1;
    beforeAll(() => {
      ws = wb.getWorksheet('Ws')!;
    });

    it('header = wsColumns(quarterLabel) exactly, frozen + filtered', () => {
      expect(rowValues(ws, 1, headers.length)).toEqual(headers);
      expect(headers).toContain('Consistency Bonus (Oct–Dec 2026)');
      expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1, xSplit: 0 });
      expect(ws.autoFilter).toBeTruthy();
    });

    it('writes cells with the right types and formats', () => {
      expect(ws.getCell(2, col('CODE')).value).toBe('0045');
      expect(ws.getCell(2, col('CODE')).type).toBe(ExcelJS.ValueType.String);
      expect(ws.getCell(2, col('SAP Code')).value).toBe('7788');
      expect(ws.getCell(2, col('SAP Code')).type).toBe(ExcelJS.ValueType.String);
      expect(ws.getCell(2, col('Ach%')).numFmt).toBe(FMT.PCT1);
      expect(ws.getCell(2, col('Target')).numFmt).toBe(FMT.VALUE);
      expect(ws.getCell(2, col('Total Cases')).value).toBe(12.5);
      expect(ws.getCell(2, col('Total Cases')).numFmt).toBe(FMT.CASES); // cases to 2 decimals
      expect(ws.getCell(2, col('Base Points')).numFmt).toBe(FMT.MONEY);
      expect(ws.getCell(2, col('Final Points')).numFmt).toBe(FMT.MONEY);
      expect(ws.getCell(2, col('Ach WOA')).value).toBe(0);
      expect(ws.getCell(2, col('Ach WOA')).numFmt).toBe('0');
      expect(ws.getCell(2, col('Consistency Bonus (Oct–Dec 2026)')).value).toBe('— (paid in December 2026)');
      expect(ws.getCell(2, col('FB1 Points')).value).toBeNull();
    });

    it('negative points (engine deduction): signed NUMBERS, Indian-grouped negative format, RED text; positive cells unchanged; note on About', async () => {
      const note = deductionClientNote(1, 123456, 1);
      const b = await load(
        await writeTrackerWorkbook(
          { ...INPUT, notes: [{ audience: 'client', text: note }] },
          {
            ...ROWS,
            ws: [wsRow({ 'Base Points': -123456, 'FB1 Points': 0, 'FB2 Points': 25, 'Total Points': -123431, 'Final Points': -123431, 'Gifsy Approval': 0, Reason: 'Deduction — returns exceeded sales' })],
          },
          SUMMARY,
          GENERATED,
        ),
      );
      const s = b.getWorksheet('Ws')!;
      for (const [h, v] of [['Base Points', -123456], ['Total Points', -123431], ['Final Points', -123431]] as const) {
        const c = s.getCell(2, col(h));
        expect(c.value).toBe(v);
        expect(c.type).toBe(ExcelJS.ValueType.Number);
        expect(c.numFmt).toBe(FMT.MONEY_NEG);
        expect(c.font?.color?.argb).toBe(`FF${NEGATIVE_TEXT}`);
      }
      // Positive / zero points keep today's format and no font (byte-identical for non-deduction cells).
      for (const h of ['FB1 Points', 'FB2 Points']) {
        expect(s.getCell(2, col(h)).numFmt).toBe(FMT.MONEY);
        expect(s.getCell(2, col(h)).font?.color?.argb).not.toBe(`FF${NEGATIVE_TEXT}`);
      }
      expect(s.getCell(2, col('Reason')).value).toBe('Deduction — returns exceeded sales');
      const col1: unknown[] = [];
      b.getWorksheet('About')!.eachRow((r) => col1.push(r.getCell(1).value));
      expect(col1[col1.indexOf('Data notes') + 1]).toBe(note);
      expect(note).toBe(
        'Some outlets show negative points because sales returns exceeded sales this month. These are shown as calculated; any deduction is applied separately by Gifsy. 1 outlet(s) net negative (−1,23,456 pts).',
      );
    });

    it('MONEY_NEG keeps Indian grouping for negatives: explicit "-" in the two conditional (lakh / crore) sections, Excel’s own minus in the last', () => {
      const sections = FMT.MONEY_NEG.split(';');
      expect(sections).toEqual(['[<=-10000000]-##","##","##","##0', '[<=-100000]-##","##","##0', '##,##0']);
      // Same digit pattern as the positive MONEY format, mirrored.
      expect(FMT.MONEY.split(';').map((x) => x.replace(/^\[[^\]]+\]/, ''))).toEqual(sections.map((x) => x.replace(/^\[[^\]]+\]-?/, '')));
    });

    it('writes a numeric code as text if the row builder passes a number', async () => {
      const b = await load(await writeTrackerWorkbook(INPUT, { ...ROWS, ws: [wsRow({ CODE: 12345 })] }, SUMMARY, GENERATED));
      const c = b.getWorksheet('Ws')!.getCell(2, col('CODE'));
      expect(c.value).toBe('12345');
      expect(c.type).toBe(ExcelJS.ValueType.String);
    });
  });

  it('Exceptions sheet lists Code | Name | Reason', () => {
    const ws = wb.getWorksheet('Exceptions')!;
    expect(rowValues(ws, 1, 3)).toEqual(['Code', 'Name', 'Reason']);
    expect(rowValues(ws, 2, 3)).toEqual(['00777', 'Ghost Outlet', 'No sales chain (unassigned ISR)']);
    expect(ws.getCell(2, 1).type).toBe(ExcelJS.ValueType.String);
  });

  describe('About', () => {
    it('has client, month, sales-up-to, IST generated-at and the notes — NO Status row on the daily tracker', () => {
      const ws = wb.getWorksheet('About')!;
      const all: unknown[][] = [];
      ws.eachRow((r) => all.push([r.getCell(1).value, r.getCell(2).value]));
      const kv = Object.fromEntries(all.filter((r) => r[1] != null).map((r) => [r[0], r[1]]));
      expect(kv['Client']).toBe('Bajaj Consumer Care');
      expect(kv['Month']).toBe('November 2026 (2026-11)');
      expect(all.map((r) => r[0])).not.toContain('Status');
      expect(ws.getCell(3, 1).value).toBe('Sales up to');
      expect(kv['Sales up to']).toBe('27 Nov 2026');
      expect(kv['Generated at']).toBe('27 Nov 2026 12:05 IST');
      expect(String(kv['Exceptions'])).toContain('1 outlet');
      const col1 = all.map((r) => r[0]);
      for (const n of ABOUT_NOTES) expect(col1).toContain(n);
      expect(ABOUT_NOTES).toContain('Only outlets whose KYC is currently approved by Gifsy are included.');
      expect(ABOUT_NOTES).toContain('Gifsy Approval = 1 when the outlet earns a payout / points in this report.');
      expect(ABOUT_NOTES.some((n) => /KYC not approved|include only KYC-approved/.test(n))).toBe(false);
      expect(ABOUT_NOTES.some((n) => n.startsWith('Score = 30%'))).toBe(true);
      expect(ABOUT_NOTES).toContain(BSC_NOTE);
      expect(BSC_NOTE).toContain('Score = 50% × WoA + 50% × Ach %');
    });

    it('prints every CLIENT data note as its own row under "Data notes" (formula-safe); ops-only notes never; none → no section', async () => {
      const notes = [
        { audience: 'client' as const, text: 'Consistency bonus (Oct–Dec 2026) not computed: October 2026 was imported' },
        { audience: 'ops' as const, text: 'OPS ONLY: 3 outlet code(s) not in the master: A, B, C' },
        { audience: 'client' as const, text: '=HYPERLINK("x")' },
      ];
      const b = await load(await writeTrackerWorkbook({ ...INPUT, notes }, ROWS, SUMMARY, GENERATED));
      const col1: unknown[] = [];
      b.getWorksheet('About')!.eachRow((r) => col1.push(r.getCell(1).value));
      const at = col1.indexOf('Data notes');
      expect(at).toBeGreaterThan(-1);
      expect(col1[at + 1]).toBe(notes[0].text);
      expect(String(col1[at + 2])).not.toMatch(/^=/); // cellSafe
      expect(String(col1[at + 2])).toContain('HYPERLINK');
      expect(col1.some((v) => String(v).includes('OPS ONLY'))).toBe(false);
      const opsOnly = await load(await writeTrackerWorkbook({ ...INPUT, notes: [notes[1]] }, ROWS, SUMMARY, GENERATED));
      const c2: unknown[] = [];
      opsOnly.getWorksheet('About')!.eachRow((r) => c2.push(r.getCell(1).value));
      expect(c2).not.toContain('Data notes');
      const none: unknown[] = [];
      wb.getWorksheet('About')!.eachRow((r) => none.push(r.getCell(1).value));
      expect(none).not.toContain('Data notes');
    });

    it('closed month: still no Status row on the daily tracker', async () => {
      const b = await load(await writeTrackerWorkbook({ ...INPUT, provisional: false }, ROWS, SUMMARY, GENERATED));
      const col1: unknown[] = [];
      b.getWorksheet('About')!.eachRow((r) => col1.push(r.getCell(1).value));
      expect(col1).not.toContain('Status');
    });
  });

  /** Every string cell of every sheet in the workbook. */
  const allText = (b: ExcelJS.Workbook): string => {
    const out: string[] = [];
    b.eachSheet((s) => s.eachRow((r) => r.eachCell((c) => out.push(String(c.value ?? '')))));
    return out.join('\n');
  };

  it('owner 2026-12-08: the daily tracker workbook carries NO provisional / "will change" / "not a payment file" wording', async () => {
    for (const provisional of [true, false]) {
      const b = await load(await writeTrackerWorkbook({ ...INPUT, provisional }, ROWS, SUMMARY, GENERATED));
      const t = allText(b);
      expect([provisional, /provisional/i.test(t)]).toEqual([provisional, false]);
      expect([provisional, /not a payment file/i.test(t)]).toEqual([provisional, false]);
      expect([provisional, /will change/i.test(t)]).toEqual([provisional, false]);
      expect([provisional, t.includes('Payout Tracker')]).toEqual([provisional, false]);
    }
  });

  describe('PAYMENT FILE keeps its wording (unchanged by the 2026-12-08 tracker rename)', () => {
    const PF = { prevMonthLabel: 'October 2026', rulesInForce: 'Payouts (₹) and points are calculated by Gifsy using the rules in force for November 2026: X.' };

    it('closed month: old title, no provisional line, About Status row = FINAL in row 3', async () => {
      const b = await load(await writeTrackerWorkbook({ ...INPUT, provisional: false, paymentFile: PF }, ROWS, SUMMARY, GENERATED));
      const s = b.getWorksheet('Summary')!;
      expect(s.getCell('A1').value).toBe('Bajaj Consumer Care — Payout Tracker — November 2026');
      expect(s.getCell('A2').value).toBeNull();
      expect(s.getCell('A3').value).toBe('1. Zone Summary - RLP');
      const a = b.getWorksheet('About')!;
      expect(a.getCell(3, 1).value).toBe('Status');
      expect(a.getCell(3, 2).value).toBe('FINAL — November 2026 is closed.');
      expect(a.getCell(4, 1).value).toBe('Sales up to');
    });

    it('(defensive — payment.ts refuses an open month) an open month still prints the old provisional line + Status', async () => {
      const b = await load(await writeTrackerWorkbook({ ...INPUT, provisional: true, paymentFile: PF }, ROWS, SUMMARY, GENERATED));
      const s = b.getWorksheet('Summary')!;
      expect(s.getCell('A1').value).toBe('Bajaj Consumer Care — Payout Tracker — November 2026');
      const p = s.getCell('A2');
      expect(p.value).toBe(provisionalLine('November 2026', '27 Nov 2026'));
      expect(p.value).toBe(
        'PROVISIONAL — November 2026 to date (sales up to 27 Nov 2026). Figures will change until the month is closed. Not a payment file.',
      );
      expect(p.font?.color?.argb).toBe('FFC00000');
      const a = b.getWorksheet('About')!;
      expect(a.getCell(3, 1).value).toBe('Status');
      expect(String(a.getCell(3, 2).value)).toMatch(/^PROVISIONAL — November 2026 is still open/);
      expect(a.getCell(3, 2).font?.color?.argb).toBe('FFC00000');
    });
  });

  it('formatIst crosses the IST day boundary', () => {
    expect(formatIst(new Date(Date.UTC(2026, 11, 31, 19, 0)))).toBe('01 Jan 2027 00:30 IST');
  });

  it('empty rows + empty summary still produce a valid workbook', async () => {
    const empty: TrackerSummary = {
      zoneRlp: [], zoneBsc: [], zoneNotBilling: [], smRlp: [], smBsc: [], smNotBilling: [], bottomAsm: [],
      totals: { retailPayout: 0, wsPoints: 0, retailOutlets: 0, wsOutlets: 0 },
    };
    const b = await load(await writeTrackerWorkbook(INPUT, { retail: [], ws: [], exceptions: [] }, empty, GENERATED));
    expect(b.worksheets.map((w) => w.name)).toEqual(['Summary', 'retail', 'Ws', 'About']);
    expect(rowValues(b.getWorksheet('retail')!, 1, RETAIL_COLUMNS.length)).toEqual([...RETAIL_COLUMNS]);
    expect(b.getWorksheet('retail')!.getCell(2, 1).value).toBeNull();
    const s = b.getWorksheet('Summary')!;
    const t = findRow(s, '1. Zone Summary - RLP');
    expect(s.getCell(t + 3, 1).value).toBe(NO_DATA_TEXT);
    expect(s.getCell(findRow(s, '2. Zone Summary - BSC') + 3, 1).value).toBe(NO_DATA_TEXT);
    expect(findRow(s, '7. Bottom 10 ASM HQs (by score)')).toBeGreaterThan(t);
    expect(provisionalLine('X', 'Y')).toContain('Not a payment file.');
    expect(FMT.MONEY).toContain('[>=100000]');
  });
});

// ─── Visual formatting (owner 2026-11-27): section-coloured headers + conditional formatting on Summary values only ──
describe('writeTrackerWorkbook — visual formatting', () => {
  let wb: ExcelJS.Workbook;
  type CF = {
    ref: string;
    rules: Array<{
      type: string;
      formulae?: string[];
      cfvo?: Array<{ type: string; value?: number }>;
      style?: { fill?: { bgColor?: { argb?: string } }; font?: { color?: { argb?: string } } };
    }>;
  };
  const cfsOf = (b: ExcelJS.Workbook, name: string): CF[] =>
    (b.getWorksheet(name) as unknown as { conditionalFormattings?: CF[] }).conditionalFormattings ?? [];
  const cfs = (name: string) => cfsOf(wb, name);
  const headerFill = (ws: ExcelJS.Worksheet, r: number, c: number) => (ws.getCell(r, c).fill as ExcelJS.FillPattern | undefined)?.fgColor?.argb;

  beforeAll(async () => {
    wb = await load(await writeTrackerWorkbook(INPUT, ROWS, SUMMARY, GENERATED));
  });

  it('retail header: each column filled by its section, white bold text, 6 sections', () => {
    const ws = wb.getWorksheet('retail')!;
    const expectSection: Record<string, Section> = {
      Zone: 'outlet', 'Customer Name': 'outlet', Program: 'outlet', 'SM HQ': 'hierarchy', 'ISR Name': 'hierarchy',
      'Total Target': 'target', 'Line Target': 'target', 'Total Ach': 'achievement', 'FB Ach %': 'achievement', WOA: 'achievement',
      'Visibility Status': 'visibility', 'Potential Payout': 'visibility', 'Total Payout': 'outcome', 'Visibility Payout': 'outcome',
      Reason: 'outcome', 'Gifsy Approval': 'outcome',
    };
    for (const [h, s] of Object.entries(expectSection)) {
      const c = (RETAIL_COLUMNS as readonly string[]).indexOf(h) + 1;
      expect([h, headerFill(ws, 1, c)]).toEqual([h, `FF${SECTION_FILL[s]}`]);
      expect(ws.getCell(1, c).font?.color?.argb).toBe(`FF${HEADER_TEXT}`);
      expect(ws.getCell(1, c).font?.bold).toBe(true);
    }
    const fills = new Set(RETAIL_COLUMNS.map((_, i) => headerFill(ws, 1, i + 1)));
    expect(fills.size).toBe(6);
    for (const f of fills) expect(Object.values(SECTION_FILL).map((x) => `FF${x}`)).toContain(f);
  });

  it('Ws header: points / bonus / final points = outcome; cases = achievement; Target = target', () => {
    const ws = wb.getWorksheet('Ws')!;
    const headers = wsColumns(INPUT.quarterLabel);
    const at = (h: string) => headerFill(ws, 1, headers.indexOf(h) + 1);
    expect(at('Target')).toBe(`FF${SECTION_FILL.target}`);
    expect(at('Ach%')).toBe(`FF${SECTION_FILL.achievement}`);
    expect(at('FB2 Cases')).toBe(`FF${SECTION_FILL.achievement}`);
    expect(at('Base Points')).toBe(`FF${SECTION_FILL.outcome}`);
    expect(at('Consistency Bonus (Oct–Dec 2026)')).toBe(`FF${SECTION_FILL.outcome}`);
    expect(at('Final Points')).toBe(`FF${SECTION_FILL.outcome}`);
    expect(at('ASM HQ')).toBe(`FF${SECTION_FILL.hierarchy}`);
    expect(at('WH Name')).toBe(`FF${SECTION_FILL.outlet}`);
    expect(outletSheetSection('Something new')).toBe('outlet');
  });

  it('outlet rows stay plain: NO conditional formatting on retail / Ws / Exceptions / About, no data-cell fill', () => {
    for (const name of ['retail', 'Ws', 'Exceptions', 'About']) expect([name, cfs(name)]).toEqual([name, []]);
    const ws = wb.getWorksheet('retail')!;
    for (let c = 1; c <= RETAIL_COLUMNS.length; c++) expect(headerFill(ws, 2, c)).toBeUndefined();
  });

  it('Summary headers are section-coloured (label = hierarchy, Value Target = target, Score = outcome…)', () => {
    const ws = wb.getWorksheet('Summary')!;
    const h = findRow(ws, '1. Zone Summary - RLP') + 2;
    rlpHeaders('Zone').forEach((name, i) => {
      expect([name, headerFill(ws, h, i + 1)]).toEqual([name, `FF${SECTION_FILL[summarySection(name, i)]}`]);
    });
    expect(summarySection('Value Target', 4)).toBe('target');
    expect(summarySection('Approved %', 10)).toBe('visibility');
    expect(summarySection('Score', 13)).toBe('outcome');
    const zh = findRow(ws, '1. Zone Summary - RLP') + 2;
    expect([headerFill(ws, zh, 16), headerFill(ws, zh, 17), headerFill(ws, zh, 18)]).toEqual(
      [`FF${SECTION_FILL.achievement}`, `FF${SECTION_FILL.achievement}`, `FF${SECTION_FILL.outlet}`],
    );
    const bh = findRow(ws, '2. Zone Summary - BSC') + 2;
    bscHeaders('Zone').forEach((name, i) => {
      expect([name, headerFill(ws, bh, i + 1)]).toEqual([name, `FF${SECTION_FILL[summarySection(name, i)]}`]);
    });
    const nbh = findRow(ws, '3. Zone Summary - Outlets Not yet Started Billing') + 1;
    expect(headerFill(ws, nbh, 5)).toBe(`FF${SECTION_FILL.achievement}`); // Retail %
    expect(headerFill(ws, nbh, 8)).toBe(`FF${SECTION_FILL.outlet}`); // Last month ₹0 - Retail
  });

  it('Summary CF: RAG on ratio columns, colour scales on Score and ₹ — data rows only, never a Total row', () => {
    const ws = wb.getWorksheet('Summary')!;
    const list = cfs('Summary');
    expect(list.length).toBeGreaterThan(0);
    const t1 = findRow(ws, '1. Zone Summary - RLP');
    const north = t1 + 3; // title, weights, header, North, Total
    const total = t1 + 4;
    const byRef = new Map(list.map((c) => [c.ref, c]));

    const ach = byRef.get(`G${north}:G${north}`)!; // Ach %
    expect(ach).toBeDefined();
    expect(ach.rules.map((r) => r.type)).toEqual(['expression', 'expression', 'expression']);
    const x = `INT(ROUND(G${north}*1000000000,0)/1000000)/1000`; // banded on the value FLOORED to the printed 1-decimal %
    expect(ach.rules[0].formulae![0]).toBe(`AND(ISNUMBER(G${north}),${x}>=1)`);
    expect(ach.rules[1].formulae![0]).toBe(`AND(ISNUMBER(G${north}),${x}>=0.9,${x}<1)`);
    expect(ach.rules[2].formulae![0]).toBe(`AND(ISNUMBER(G${north}),${x}<0.9)`);
    expect(ach.rules[0].style?.fill?.bgColor?.argb).toBe(`FF${BAND_STYLE.green.fill}`);
    expect(ach.rules[2].style?.font?.color?.argb).toBe(`FF${BAND_STYLE.red.text}`);
    for (const col of ['D', 'K', 'M']) expect([col, byRef.has(`${col}${north}:${col}${north}`)]).toEqual([col, true]); // WoA, Approved %, % Outlets

    const score = byRef.get(`N${north}:N${north}`)!;
    expect(score.rules[0].type).toBe('colorScale');
    expect(score.rules[0].cfvo).toEqual([{ type: 'num', value: 0.4 }, { type: 'num', value: 0.6 }, { type: 'num', value: 0.8 }]);
    // ₹ min→max scale is skipped on a ONE-data-row table (Excel would paint it blue; the email shows white)
    expect(byRef.has(`E${north}:E${north}`)).toBe(false);
    expect(byRef.has(`F${north}:F${north}`)).toBe(false);

    // counts / rank / label columns: never formatted
    for (const col of ['A', 'B', 'C', 'H', 'I', 'J', 'L', 'O', 'P', 'R']) expect([col, byRef.has(`${col}${north}:${col}${north}`)]).toEqual([col, false]);
    // Zone RLP Retail % (Q): lower is better, rounded UP
    expect(byRef.get(`Q${north}:Q${north}`)!.rules[0].formulae![0]).toBe(`AND(ISNUMBER(Q${north}),-INT(-ROUND(Q${north}*1000000000,0)/1000000)/1000<=0.1)`);

    // Zone BSC: WoA (D), Ach % (G), WS % (K) RAG; Score (H) scale; ₹ (E, F) scale over North..South; counts / rank plain
    const bT = findRow(ws, '2. Zone Summary - BSC');
    const [b1, b2] = [bT + 3, bT + 4];
    for (const col of ['D', 'G', 'K']) expect([col, byRef.get(`${col}${b1}:${col}${b2}`)?.rules.length]).toEqual([col, 3]);
    expect(byRef.get(`K${b1}:K${b2}`)!.rules[2].formulae![0]).toBe(`AND(ISNUMBER(K${b1}),-INT(-ROUND(K${b1}*1000000000,0)/1000000)/1000>0.25)`);
    expect(byRef.get(`H${b1}:H${b2}`)!.rules[0].type).toBe('colorScale');
    for (const col of ['E', 'F']) expect([col, byRef.get(`${col}${b1}:${col}${b2}`)!.rules[0].cfvo!.map((c) => c.type)]).toEqual([col, ['min', 'max']]);
    for (const col of ['A', 'B', 'C', 'I', 'J', 'L']) expect([col, byRef.has(`${col}${b1}:${col}${b2}`)]).toEqual([col, false]);

    // no range on the Summary sheet touches ANY Total row
    const totalRows: number[] = [];
    ws.eachRow((row, r) => {
      if (row.getCell(1).value === 'Total') totalRows.push(r);
    });
    expect(totalRows).toContain(total);
    for (const c of list) {
      const [, a, b] = /^[A-Z]+(\d+):[A-Z]+(\d+)$/.exec(c.ref)!;
      for (const tr of totalRows) expect([c.ref, tr >= Number(a) && tr <= Number(b)]).toEqual([c.ref, false]);
    }
    expect(ws.getCell(total, 7).font?.bold).toBe(true);
    expect(headerFill(ws, total, 7)).toBe('FFF4F6FA');

    // not-billing: Retail % (E) / WS % (G), lower is better, over North..South; counts plain
    const nbT = findRow(ws, '3. Zone Summary - Outlets Not yet Started Billing');
    const nbcf = byRef.get(`E${nbT + 2}:E${nbT + 3}`)!;
    const e = `-INT(-ROUND(E${nbT + 2}*1000000000,0)/1000000)/1000`; // lower-is-better → banded on the value rounded UP
    expect(nbcf.rules[0].formulae![0]).toBe(`AND(ISNUMBER(E${nbT + 2}),${e}<=0.1)`);
    expect(nbcf.rules[2].formulae![0]).toBe(`AND(ISNUMBER(E${nbT + 2}),${e}>0.25)`);
    expect(byRef.has(`G${nbT + 2}:G${nbT + 3}`)).toBe(true);
    expect(byRef.has(`D${nbT + 2}:D${nbT + 3}`)).toBe(false);

    // Bottom ASM (no Total row) is formatted too
    const aT = findRow(ws, '7. Bottom 10 ASM HQs (by score)');
    expect(byRef.has(`G${aT + 3}:G${aT + 3}`)).toBe(true);
  });

  it('keeps the Indian-grouping numFmt (quoted commas) on coloured ₹ cells', () => {
    const ws = wb.getWorksheet('Summary')!;
    const north = findRow(ws, '1. Zone Summary - RLP') + 3;
    expect(ws.getCell(north, 5).numFmt).toBe(FMT.MONEY);
    expect(FMT.MONEY).toContain('##","##","##0');
    expect(FMT.MONEY.includes(String.fromCharCode(92))).toBe(false); // no backslash escapes
  });

  it('a table that is ONLY a Total row gets no conditional formatting', async () => {
    const onlyTotal: TrackerSummary = { ...SUMMARY, zoneRlp: [rlp('Total', 0.6, null)], zoneBsc: [], zoneNotBilling: [], smRlp: [], smBsc: [], smNotBilling: [], bottomAsm: [] };
    const b = await load(await writeTrackerWorkbook(INPUT, ROWS, onlyTotal, GENERATED));
    expect(cfsOf(b, 'Summary')).toEqual([]);
  });

  it('₹ min→max scale present on a table with ≥ 2 data rows (Total still excluded)', async () => {
    const two: TrackerSummary = { ...SUMMARY, zoneRlp: [rlp('North', 0.6, 1), rlp('East', 0.5, 2), rlp('Total', 0.55, null)] };
    const b = await load(await writeTrackerWorkbook(INPUT, ROWS, two, GENERATED));
    const s = b.getWorksheet('Summary')!;
    const first = findRow(s, '1. Zone Summary - RLP') + 3;
    const refs = new Map(cfsOf(b, 'Summary').map((c) => [c.ref, c]));
    expect(refs.get(`E${first}:E${first + 1}`)!.rules[0].cfvo!.map((c) => c.type)).toEqual(['min', 'max']);
    expect(refs.get(`F${first}:F${first + 1}`)!.rules[0].type).toBe('colorScale');
    expect(s.getCell(first + 2, 1).value).toBe('Total');
  });

  it('Total detection is the shared exact-label helper (a "total"-ish label is a normal row)', async () => {
    const odd: TrackerSummary = { ...SUMMARY, zoneRlp: [rlp(' total ', 0.6, 1), rlp('Total', 0.6, null)], zoneBsc: [], zoneNotBilling: [], smRlp: [], smBsc: [], smNotBilling: [], bottomAsm: [] };
    const b = await load(await writeTrackerWorkbook(INPUT, ROWS, odd, GENERATED));
    const s = b.getWorksheet('Summary')!;
    const first = findRow(s, '1. Zone Summary - RLP') + 3;
    expect(cfsOf(b, 'Summary').some((c) => c.ref === `G${first}:G${first}`)).toBe(true); // coloured like any data row
    expect(s.getCell(first, 1).font?.bold).toBeFalsy();
    expect(s.getCell(first + 1, 1).font?.bold).toBe(true);
  });

  it('ragFormula / colLetter helpers', () => {
    const up = '-INT(-ROUND(E5*1000000000,0)/1000000)/1000';
    expect(ragFormula('E5', VALUE_RULES['Retail %'] as RagRule, 'amber')).toBe(`AND(ISNUMBER(E5),${up}>0.1,${up}<=0.25)`);
    expect(ragFormula('G5', VALUE_RULES['WS %'] as RagRule, 'green')).toBe('AND(ISNUMBER(G5),-INT(-ROUND(G5*1000000000,0)/1000000)/1000<=0.1)');
    const down = 'INT(ROUND(D5*1000000000,0)/1000000)/1000';
    expect(ragFormula('D5', VALUE_RULES['WoA'] as RagRule, 'red')).toBe(`AND(ISNUMBER(D5),${down}<0.3)`);
    expect([colLetter(1), colLetter(15), colLetter(26), colLetter(27), colLetter(52)]).toEqual(['A', 'O', 'Z', 'AA', 'AZ']);
  });

  it('1-decimal % cells STORE the floored fraction (never 100.0% while short); band agrees with the shown number', async () => {
    const line: ZoneRlpLine = { ...rlp('North', 0.6, 1), achPct: 0.99951, woa: 0.29951, visApprovedPct: 0.9999999999, linesPct: 1 };
    const nbl: NotBillingLine = { ...nb('North'), retailZeroPct: 0.10049, wsZeroPct: 0.25049 };
    const nbs: NotBillingLine = { ...nb('South'), retailZeroPct: 0.1, wsZeroPct: 0 };
    const nbTot: NotBillingLine = { ...nb('Total'), retailZeroPct: 0.10001, wsZeroPct: 0.1 + 0.2 - 0.2 };
    const s: TrackerSummary = { ...SUMMARY, zoneRlp: [line, { ...line, label: 'Total', rank: null }], zoneNotBilling: [nbl, nbs, nbTot] };
    const rows: TrackerRows = {
      retail: [retailRow({ 'Total Ach %': 0.99951, 'Line Ach %': 0.29951, 'ADHO Ach %': 1 })],
      ws: [wsRow({ 'Ach%': 0.99999 })],
      exceptions: [],
    };
    const b = await load(await writeTrackerWorkbook(INPUT, rows, s, GENERATED));
    const sum = b.getWorksheet('Summary')!;
    const north = findRow(sum, '1. Zone Summary - RLP') + 3;
    expect([4, 7, 11, 13].map((c) => sum.getCell(north, c).value)).toEqual([0.299, 0.999, 1, 1]); // WoA, Ach %, Approved %, % Outlets
    expect(sum.getCell(north + 1, 7).value).toBe(0.999); // Total row floored too (just not coloured)
    expect(sum.getCell(north, 5).value).toBe(1234567.5); // ₹ untouched
    expect(sum.getCell(north, 14).value).toBe(0.6); // Score untouched (2-decimal, not a %)
    const nbT = findRow(sum, '3. Zone Summary - Outlets Not yet Started Billing');
    // lower-is-better Retail % (E) / WS % (G) round UP — data rows AND the Total row
    expect([sum.getCell(nbT + 2, 5).value, sum.getCell(nbT + 2, 7).value]).toEqual([0.101, 0.251]); // North
    expect([sum.getCell(nbT + 3, 5).value, sum.getCell(nbT + 3, 7).value]).toEqual([0.1, 0]); // South: exact 0.1, 0
    expect(sum.getCell(nbT + 4, 1).value).toBe('Total');
    expect([sum.getCell(nbT + 4, 5).value, sum.getCell(nbT + 4, 7).value]).toEqual([0.101, 0.1]); // 0.10001 ↑, 0.1+0.2-0.2
    expect(Object.is(sum.getCell(nbT + 3, 7).value, -0)).toBe(false);
    const nbcf = cfsOf(b, 'Summary').find((c) => c.ref === `E${nbT + 2}:E${nbT + 3}`)!;
    expect(nbcf.rules[0].formulae![0]).toBe(`AND(ISNUMBER(E${nbT + 2}),-INT(-ROUND(E${nbT + 2}*1000000000,0)/1000000)/1000<=0.1)`);

    const retail = b.getWorksheet('retail')!;
    const rc = (h: string) => (RETAIL_COLUMNS as readonly string[]).indexOf(h) + 1;
    expect([rc('Total Ach %'), rc('Line Ach %'), rc('ADHO Ach %')].map((c) => retail.getCell(2, c).value)).toEqual([0.999, 0.299, 1]);
    expect(retail.getCell(2, rc('Total Ach')).value).toBe(58500.5); // non-% untouched
    const wsh = wsColumns(INPUT.quarterLabel);
    expect(b.getWorksheet('Ws')!.getCell(2, wsh.indexOf('Ach%') + 1).value).toBe(0.999);
    expect(b.getWorksheet('Ws')!.getCell(2, wsh.indexOf('Total Cases') + 1).value).toBe(12.5);

    // the stored (floored) value drives the band exactly like ragBand: 0.999 < 1 → amber, 0.299 < 0.3 → red
    const ach = VALUE_RULES['Ach %'] as RagRule;
    expect(ragBand(ach, 0.99951)).toBe('amber');
    expect(ragBand(VALUE_RULES['WoA'] as RagRule, 0.29951)).toBe('red');
    expect(ragBand(VALUE_RULES['Retail %'] as RagRule, 0.10049)).toBe('amber'); // stored 0.101 > 0.1
    expect(ragBand(VALUE_RULES['Retail %'] as RagRule, 0.1)).toBe('green');
    expect(ragBand(VALUE_RULES['WS %'] as RagRule, 0.25049)).toBe('red'); // stored 0.251 > 0.25
    expect(ragBand(ach, 1)).toBe('green');
  });

  it('ceilPct: snap to 9 dp, then round UP at 3 dp of the fraction; direction per rule', () => {
    expect([0.10001, 0.1, 0.1 + 0.2 - 0.2, 0, 0.10049, 0.25, 0.25001, 0.9999999999, 0.0000001, 0.1000004, 0.1000000000001].map(ceilPct))
      .toEqual([0.101, 0.1, 0.1, 0, 0.101, 0.25, 0.251, 1, 0.001, 0.101, 0.1]);
    expect(ragBand(VALUE_RULES['Retail %'] as RagRule, 0.1000004)).toBe('amber'); // 10.1% (audit F1)
    expect(Object.is(ceilPct(-0.0004), -0)).toBe(false); // never −0
    expect(pctRoundsUp(VALUE_RULES['Retail %'])).toBe(true);
    expect(pctRoundsUp(VALUE_RULES['WS %'])).toBe(true);
    for (const h of ['WoA', 'Ach %', 'Approved %', '% Outlets', 'Score', 'Value Target']) expect([h, pctRoundsUp(VALUE_RULES[h])]).toEqual([h, false]);
    expect(pctRoundsUp(null)).toBe(false);
  });

  it('floorPct: snap to 9 dp, then round DOWN at 3 dp of the fraction', () => {
    expect([0.99951, 1, 0.29951, 0.10049, 0.9999999999, 0.1 + 0.2, 0.7 * 0.3 * 10, 1.1667, 0.29, 0.57, 0].map(floorPct))
      .toEqual([0.999, 1, 0.299, 0.1, 1, 0.3, 2.1, 1.166, 0.29, 0.57, 0]);
    expect(floorPct(-0.0004)).toBe(-0.001); // round DOWN is toward −∞ (Excel INT does the same)
  });

  it('audit F1: a hair short of a threshold never snaps up to it (9 dp snap, not 6)', () => {
    const ach = VALUE_RULES['Ach %'] as RagRule;
    // ₹19,99,999 of ₹20,00,000 = 0.9999995 (a 6 dp half-up snap would have made it 1.0 → "100.0%" green)
    expect([floorPct(1999999 / 2000000), ragBand(ach, 1999999 / 2000000)]).toEqual([0.999, 'amber']);
    expect([floorPct(0.8999996), ragBand(ach, 0.8999996)]).toEqual([0.899, 'red']);
    // ₹10 crore target, ₹40 short
    expect([floorPct(99999960 / 100000000), ragBand(ach, 99999960 / 100000000)]).toEqual([0.999, 'amber']);
    // noise still absorbed, exact values / thresholds unchanged
    expect([floorPct(0.1 + 0.2), floorPct(1), ragBand(ach, 1), ragBand(ach, 0.9)]).toEqual([0.3, 1, 'green', 'amber']);
    expect([ceilPct(0.1), ragBand(VALUE_RULES['Retail %'] as RagRule, 0.1), ceilPct(0.25), ragBand(VALUE_RULES['WS %'] as RagRule, 0.25)])
      .toEqual([0.1, 'green', 0.25, 'amber']);
  });

  it('audit F1: Excel stores the 9 dp-snapped value (₹1 short of ₹20 lakh → 0.999, ₹40 short of ₹10 cr → 0.999)', async () => {
    const line: ZoneRlpLine = { ...rlp('North', 0.6, 1), valueTarget: 2000000, valueAch: 1999999, achPct: 1999999 / 2000000, woa: 0.8999996 };
    const tot: ZoneRlpLine = { ...line, label: 'Total', rank: null, valueTarget: 100000000, valueAch: 99999960, achPct: 99999960 / 100000000 };
    const nbl: NotBillingLine = { ...nb('North'), retailZeroPct: 0.1000004 };
    const s: TrackerSummary = { ...SUMMARY, zoneRlp: [line, tot], zoneNotBilling: [nbl, nb('South'), nb('Total')] };
    const b = await load(await writeTrackerWorkbook(INPUT, ROWS, s, GENERATED));
    const sum = b.getWorksheet('Summary')!;
    const north = findRow(sum, '1. Zone Summary - RLP') + 3;
    expect([sum.getCell(north, 7).value, sum.getCell(north, 4).value, sum.getCell(north + 1, 7).value]).toEqual([0.999, 0.899, 0.999]);
    const nbT = findRow(sum, '3. Zone Summary - Outlets Not yet Started Billing');
    expect(sum.getCell(nbT + 2, 5).value).toBe(0.101);
  });

  it('About sheet carries the colour key', () => {
    const col1: unknown[] = [];
    wb.getWorksheet('About')!.eachRow((r) => col1.push(r.getCell(1).value));
    const at = col1.indexOf(COLOUR_KEY_INTRO);
    expect(at).toBeGreaterThan(-1);
    expect(String(col1[at + 1])).toContain('Ach %: green ≥ 100%');
  });
});
