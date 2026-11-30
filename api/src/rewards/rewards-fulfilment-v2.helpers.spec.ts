/**
 * Fulfilment sheet v2 (2026-11-30): lenient New Status + aliases, the one-upload jump planner, the
 * Dispatch / Delivery date columns (parse + every rule + notices), and the template's New Status
 * drop-down + Read me status table — read back from the generated workbook.
 *
 * Dates are computed relative to `new Date()` (never hardcoded).
 */
import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { istDateKey } from '../common/ist-date';
import {
  buildFulfilmentTemplateBuffer,
  DELIVERY_DATE_COL,
  DISPATCH_DATE_COL,
  FULFILMENT_COLS,
  FULFILMENT_README_SHEET,
  FULFILMENT_STATUS_CHOICES,
  fyLabelOfDayKey,
  normaliseNewStatus,
  parseFulfilmentUploadBuffer,
  parseSheetDate,
  planStatusSteps,
  resolveStepDates,
  StepDateInput,
} from './rewards-fulfilment.helpers';

const DAY = 86_400_000;
const now = new Date();
/** IST day key `n` days before today. */
const daysAgo = (n: number) => istDateKey(new Date(now.getTime() - n * DAY));
const ddmmyyyy = (key: string) => key.split('-').reverse().join('-');
/** 12:00 IST of a day key as an instant. */
const istNoon = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12) - 330 * 60_000);
};

describe('normaliseNewStatus — lenient input', () => {
  it.each([
    ['Delivered', 'DELIVERED'],
    ['  delivered ', 'DELIVERED'],
    ['DISPATCHED', 'DISPATCHED'],
    ['processing', 'PROCESSING'],
    ['Transit', 'DISPATCHED'],
    ['In transit', 'DISPATCHED'],
    ['In-transit', 'DISPATCHED'],
    ['IN  TRANSIT', 'DISPATCHED'],
    ['in_transit', 'DISPATCHED'],
    ['Cancelled', 'CANCELLED'],
    ['returned', 'RETURNED'],
    ['failed', 'FAILED'],
    ['confirmed', 'CONFIRMED'],
  ])('%p → %p', (raw, expected) => {
    expect(normaliseNewStatus(raw)).toEqual({ status: expected });
  });

  it('an unknown value is refused with the valid words listed', () => {
    const r = normaliseNewStatus(' Shipped ');
    expect(r).toEqual({ error: expect.stringContaining('Unknown New Status "Shipped"') });
    const msg = (r as { error: string }).error;
    for (const s of FULFILMENT_STATUS_CHOICES) expect(msg).toContain(s);
    expect(msg).toContain('"In transit" = DISPATCHED');
  });
});

describe('planStatusSteps — one-upload jump', () => {
  it('CONFIRMED → DELIVERED = PROCESSING, DISPATCHED, DELIVERED', () => {
    expect(planStatusSteps('CONFIRMED', 'DELIVERED')).toEqual({ steps: ['PROCESSING', 'DISPATCHED', 'DELIVERED'], sameStatus: false });
  });
  it('PROCESSING → DELIVERED = DISPATCHED, DELIVERED', () => {
    expect(planStatusSteps('PROCESSING', 'DELIVERED')).toEqual({ steps: ['DISPATCHED', 'DELIVERED'], sameStatus: false });
  });
  it('a direct forward edge is one step', () => {
    expect(planStatusSteps('DISPATCHED', 'DELIVERED')).toEqual({ steps: ['DELIVERED'], sameStatus: false });
  });
  it('other edges stay single-step (CANCELLED / FAILED / RETURNED)', () => {
    expect(planStatusSteps('PROCESSING', 'CANCELLED')).toEqual({ steps: ['CANCELLED'], sameStatus: false });
    expect(planStatusSteps('PROCESSING', 'FAILED')).toEqual({ steps: ['FAILED'], sameStatus: false });
    expect(planStatusSteps('DELIVERED', 'RETURNED')).toEqual({ steps: ['RETURNED'], sameStatus: false });
  });
  it('the current status = no step (idempotent)', () => {
    expect(planStatusSteps('DISPATCHED', 'DISPATCHED')).toEqual({ steps: [], sameStatus: true });
  });
  it('a backward target names the current status and the allowed next steps', () => {
    expect(planStatusSteps('DELIVERED', 'DISPATCHED')).toEqual({
      error: "Can't move this order to DISPATCHED: it is DELIVERED; from DELIVERED it can only go to RETURNED",
    });
    expect(planStatusSteps('DISPATCHED', 'PROCESSING')).toEqual({
      error: "Can't move this order to PROCESSING: it is DISPATCHED; from DISPATCHED it can only go to DELIVERED, RETURNED",
    });
  });
  it('unreachable targets: FAILED from CONFIRMED / anything from a final status / PENDING forward', () => {
    expect((planStatusSteps('CONFIRMED', 'FAILED') as { error: string }).error).toBe(
      "Can't move this order to FAILED: it is CONFIRMED; from CONFIRMED it can only go to PROCESSING, DISPATCHED, DELIVERED, CANCELLED, RETURNED",
    );
    expect((planStatusSteps('CANCELLED', 'DELIVERED') as { error: string }).error).toMatch(/it is CANCELLED, a final status/);
    expect((planStatusSteps('PENDING', 'DELIVERED') as { error: string }).error).toMatch(/from PENDING it can only go to CANCELLED/);
  });
});

describe('parseSheetDate', () => {
  it('DD-MM-YYYY text (and / . separators, single digits) and ISO', () => {
    expect(parseSheetDate('28-03-2026')).toBe('2026-03-28');
    expect(parseSheetDate('8/3/2026')).toBe('2026-03-08');
    expect(parseSheetDate('08.03.2026')).toBe('2026-03-08');
    expect(parseSheetDate('2026-03-08')).toBe('2026-03-08');
  });
  it('an Excel serial number (a date cell read raw) → that calendar day; a fractional part is ignored', () => {
    expect(parseSheetDate(46109)).toBe('2026-03-28'); // 28-Mar-2026
    expect(parseSheetDate(46109.75)).toBe('2026-03-28');
    expect(parseSheetDate(45658)).toBe('2025-01-01');
  });
  it('blank → undefined; garbage / impossible dates → null', () => {
    expect(parseSheetDate(null)).toBeUndefined();
    expect(parseSheetDate('  ')).toBeUndefined();
    expect(parseSheetDate('31-02-2026')).toBeNull();
    expect(parseSheetDate('yesterday')).toBeNull();
    expect(parseSheetDate('03-28-2026')).toBeNull(); // US order — month 28
    expect(parseSheetDate(0)).toBeNull();
    expect(parseSheetDate(true)).toBeNull();
  });
});

describe('resolveStepDates — Dispatch / Delivery date rules', () => {
  const createdAt = new Date(now.getTime() - 30 * DAY);
  const base = (over: Partial<StepDateInput>): StepDateInput => ({
    steps: ['PROCESSING', 'DISPATCHED', 'DELIVERED'],
    currentStatus: 'CONFIRMED',
    orderCreatedAt: createdAt,
    existingDispatchedAt: null,
    now,
    ...over,
  });
  const err = (over: Partial<StepDateInput>) => (resolveStepDates(base(over)) as { error?: string }).error;

  it('no dates → every step happens now (no back-dating, no notices)', () => {
    expect(resolveStepDates(base({}))).toEqual({ effectiveAt: {}, notices: {} });
  });

  it('a past date → 12:00 IST that day; today → now; dateless earlier steps take the next dated step', () => {
    const d = daysAgo(10);
    const plan = resolveStepDates(base({ dispatchDate: d, deliveryDate: istDateKey(now) }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.effectiveAt.DISPATCHED).toEqual(istNoon(d));
    expect(plan.effectiveAt.PROCESSING).toEqual(istNoon(d)); // never after the dispatch
    expect(plan.effectiveAt.DELIVERED).toBeUndefined(); // today = now
  });

  it('only a Delivery date in a jump: DISPATCHED + PROCESSING take it, and the dispatch is called out', () => {
    const d = daysAgo(5);
    const plan = resolveStepDates(base({ deliveryDate: d }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.effectiveAt).toEqual({ PROCESSING: istNoon(d), DISPATCHED: istNoon(d), DELIVERED: istNoon(d) });
    expect(plan.notices.DISPATCHED).toEqual([`no ${DISPATCH_DATE_COL} given — dispatch recorded on the ${DELIVERY_DATE_COL} ${ddmmyyyy(d)}`]);
  });

  it('a date for a step that does NOT happen in the row is a row error', () => {
    // Already DISPATCHED, no status change, a Dispatch date given.
    expect(err({ steps: [], currentStatus: 'DISPATCHED', dispatchDate: daysAgo(2) })).toBe(
      `${DISPATCH_DATE_COL} applies only when the status moves to DISPATCHED in this row, but this row does not change its status (DISPATCHED) — clear the ${DISPATCH_DATE_COL}`,
    );
    // DISPATCHED → DELIVERED with a Dispatch date.
    expect(err({ steps: ['DELIVERED'], currentStatus: 'DISPATCHED', dispatchDate: daysAgo(2) })).toMatch(
      /applies only when the status moves to DISPATCHED in this row, but this row moves it DISPATCHED → DELIVERED/,
    );
    // CONFIRMED → PROCESSING with a Delivery date.
    expect(err({ steps: ['PROCESSING'], deliveryDate: daysAgo(2) })).toMatch(/Delivery date applies only when the status moves to DELIVERED/);
  });

  it('not after today (IST)', () => {
    const tomorrow = istDateKey(new Date(now.getTime() + DAY));
    expect(err({ deliveryDate: tomorrow })).toBe(`${DELIVERY_DATE_COL} ${ddmmyyyy(tomorrow)} is in the future (today is ${ddmmyyyy(istDateKey(now))})`);
  });

  it('not before the redemption day (IST)', () => {
    const before = daysAgo(31);
    expect(err({ dispatchDate: before })).toBe(
      `${DISPATCH_DATE_COL} ${ddmmyyyy(before)} is before the order was redeemed (${ddmmyyyy(istDateKey(createdAt))})`,
    );
  });

  it('delivery not before the dispatch date given in the row', () => {
    expect(err({ dispatchDate: daysAgo(3), deliveryDate: daysAgo(4) })).toBe(
      `${DELIVERY_DATE_COL} ${ddmmyyyy(daysAgo(4))} is before the dispatch date ${ddmmyyyy(daysAgo(3))}`,
    );
  });

  it("delivery not before the order's stored dispatchedAt; same day is clamped to after it", () => {
    const dispatched = new Date(istNoon(daysAgo(6)).getTime() + 3 * 3_600_000); // 15:00 IST, 6 days ago
    const stored = { steps: ['DELIVERED'], currentStatus: 'DISPATCHED', existingDispatchedAt: dispatched };
    expect(err({ ...stored, deliveryDate: daysAgo(7) })).toMatch(/is before the dispatch date/);
    const plan = resolveStepDates(base({ ...stored, deliveryDate: daysAgo(6) }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.effectiveAt.DELIVERED).toEqual(dispatched); // noon would be BEFORE the dispatch → clamped
  });

  it('a past day on the redemption day is clamped to no earlier than createdAt', () => {
    const created = new Date(istNoon(daysAgo(3)).getTime() + 2 * 3_600_000); // 14:00 IST
    const plan = resolveStepDates(base({ orderCreatedAt: created, dispatchDate: daysAgo(3) }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.effectiveAt.DISPATCHED).toEqual(created);
  });

  it('a Delivery date in an EARLIER financial year is allowed but listed as a notice', () => {
    const old = daysAgo(400); // always in an earlier Indian FY than today
    const plan = resolveStepDates(base({
      steps: ['DELIVERED'], currentStatus: 'DISPATCHED',
      orderCreatedAt: new Date(now.getTime() - 500 * DAY), deliveryDate: old,
    }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.notices.DELIVERED).toEqual([`delivery date ${ddmmyyyy(old)} counts in FY ${fyLabelOfDayKey(old)} for 194R TDS`]);
  });

  it('a Delivery date in the current financial year has no notice', () => {
    const plan = resolveStepDates(base({ steps: ['DELIVERED'], currentStatus: 'DISPATCHED', deliveryDate: istDateKey(now) }));
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.notices).toEqual({});
  });

  it('fyLabelOfDayKey: Apr–Mar', () => {
    expect(fyLabelOfDayKey('2026-03-31')).toBe('2025-26');
    expect(fyLabelOfDayKey('2026-04-01')).toBe('2026-27');
  });
});

describe('parseFulfilmentUploadBuffer — date columns', () => {
  const sheet = (rows: unknown[][]) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Order Number', 'New Status', DISPATCH_DATE_COL, DELIVERY_DATE_COL], ...rows]), 'Fulfilment');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  };
  it('reads DD-MM-YYYY text and Excel date cells; an unreadable date is a row error', () => {
    const { rows } = parseFulfilmentUploadBuffer(sheet([
      ['O-1', 'Delivered', '20-11-2026', 46109],
      ['O-2', 'DELIVERED', 'last week', null],
      ['O-3', 'DELIVERED', null, null],
    ]));
    expect(rows[0]).toMatchObject({ orderNumber: 'O-1', newStatus: 'Delivered', dispatchDate: '2026-11-20', deliveryDate: '2026-03-28' });
    expect(rows[1]).toEqual({ rowIndex: 3, orderNumber: 'O-2', error: `${DISPATCH_DATE_COL} "last week" is not a date — use DD-MM-YYYY (e.g. 28-11-2026)` });
    expect(rows[2].dispatchDate).toBeUndefined();
    expect(rows[2].deliveryDate).toBeUndefined();
  });
});

describe('template v2 — New Status drop-down + Read me, read back from the workbook', () => {
  const orders = [
    { orderNumber: 'O-1', reward: 'R', mode: 'GIFT_CARD', currentStatus: 'CONFIRMED' },
    { orderNumber: 'O-2', reward: 'R', mode: 'PHYSICAL_GIFT', currentStatus: 'PROCESSING' },
    { orderNumber: 'O-3', reward: 'R', mode: 'PHYSICAL_GIFT', currentStatus: 'DISPATCHED' },
  ];

  it('the New Status column carries a list validation of the statuses on every order row', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildFulfilmentTemplateBuffer(orders)) as never);
    const ws = wb.getWorksheet('Fulfilment')!;
    const col = XLSX.utils.encode_col(FULFILMENT_COLS.indexOf('New Status'));
    for (const r of [2, 3, 4]) {
      const dv = ws.getCell(`${col}${r}`).dataValidation;
      expect(dv).toMatchObject({
        type: 'list',
        allowBlank: true,
        formulae: [`"${FULFILMENT_STATUS_CHOICES.join(',')}"`],
        showErrorMessage: true,
      });
    }
    expect(ws.getCell(`${col}5`).dataValidation).toBeUndefined(); // only the order rows
    // The header and other columns carry no validation.
    expect(ws.getCell(`${col}1`).dataValidation).toBeUndefined();
    expect(ws.getCell('A2').dataValidation).toBeUndefined();
  });

  it('keeps the guarantees: headers incl. the date columns, text cells, widths, date format, Read me second, parser reads the first sheet', async () => {
    const buf = await buildFulfilmentTemplateBuffer(orders);
    const sj = XLSX.read(buf, { type: 'buffer', cellNF: true });
    expect(sj.SheetNames).toEqual(['Fulfilment', FULFILMENT_README_SHEET]);
    const ws = sj.Sheets.Fulfilment;
    const header = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 })[0];
    expect(header).toEqual([...FULFILMENT_COLS]);
    expect(header.slice(-3)).toEqual(['New Status', DISPATCH_DATE_COL, DELIVERY_DATE_COL]);
    for (const label of ['Voucher Code', 'Voucher PIN', 'Phone', 'Delivery phone', 'PIN code']) {
      expect(ws[XLSX.utils.encode_cell({ r: 1, c: FULFILMENT_COLS.indexOf(label as never) })].z).toBe('@');
    }
    const ej = new ExcelJS.Workbook();
    await ej.xlsx.load(buf as never);
    const f = ej.getWorksheet('Fulfilment')!;
    expect(f.getColumn(FULFILMENT_COLS.indexOf('Voucher Code') + 1).width).toBe(22);
    expect(f.getColumn(FULFILMENT_COLS.indexOf('Tracking URL') + 1).width).toBe(28);
    expect(f.getColumn(FULFILMENT_COLS.indexOf(DISPATCH_DATE_COL) + 1).numFmt).toBe('dd-mm-yyyy');
    expect(f.getColumn(FULFILMENT_COLS.indexOf(DELIVERY_DATE_COL) + 1).numFmt).toBe('dd-mm-yyyy');
    // Text format also on the COLUMN (so a value typed below the data keeps its leading zeros).
    expect(f.getColumn(FULFILMENT_COLS.indexOf('Voucher PIN') + 1).numFmt).toBe('@');
    expect(parseFulfilmentUploadBuffer(buf).rows.map((r) => r.orderNumber)).toEqual(['O-1', 'O-2', 'O-3']);
  });

  it('the Read me tab has the status table (meaning + allowed from) and explains the jump, dates and blank status', async () => {
    const sj = XLSX.read(await buildFulfilmentTemplateBuffer(orders), { type: 'buffer' });
    const aoa = XLSX.utils.sheet_to_json<string[]>(sj.Sheets[FULFILMENT_README_SHEET], { header: 1, defval: '' });
    const text = aoa.map((r) => r.join(' | ')).join('\n');
    const hdr = aoa.findIndex((r) => r[0] === 'Status' && r[1] === 'What it means');
    expect(hdr).toBeGreaterThan(0);
    const table = Object.fromEntries(aoa.slice(hdr + 1, hdr + 1 + FULFILMENT_STATUS_CHOICES.length).map((r) => [r[0], r]));
    expect(Object.keys(table)).toEqual([...FULFILMENT_STATUS_CHOICES]);
    expect(table.PROCESSING[2]).toBe('CONFIRMED');
    expect(table.DISPATCHED[2]).toBe('PROCESSING (in one upload also from CONFIRMED)');
    expect(table.DELIVERED[2]).toBe('DISPATCHED (in one upload also from CONFIRMED, PROCESSING)');
    expect(table.CANCELLED[2]).toBe('PENDING, CONFIRMED, PROCESSING');
    expect(table.FAILED[2]).toBe('PROCESSING');
    expect(table.RETURNED[2]).toBe('CONFIRMED, DISPATCHED, DELIVERED');
    expect(table.DISPATCHED[1]).toMatch(/In transit/);
    expect(text).toMatch(/Leave New Status BLANK to save only the voucher \/ tracking columns/);
    expect(text).toMatch(/Jump in one upload/);
    expect(text).toMatch(/Dispatch date when the status moves to DISPATCHED, Delivery date when it moves to DELIVERED/);
    expect(text).toMatch(/may not be before the order was redeemed, nor after today/);
    expect(text).toMatch(/earlier financial year/);
    // The existing saved-columns line is kept (and now names the date columns).
    expect(text).toMatch(/Tracking Number, Tracking URL, New Status, Dispatch date, Delivery date/);
  });
});
