/**
 * Fulfilment sheet v2 (2026-11-30): lenient New Status + aliases, the one-upload jump planner, the
 * Dispatch / Delivery date columns (parse + every rule + notices), and the template's New Status
 * drop-down + Read me status table — read back from the generated workbook.
 *
 * Dates are computed relative to `new Date()` (never hardcoded).
 */
import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { istDateKey } from '../common/ist-date';
import {
  BLANK_ORDER_NUMBER_MESSAGE,
  buildFulfilmentTemplateBuffer,
  DELIVERY_DATE_COL,
  deliveryPeriodNotice,
  DISPATCH_DATE_COL,
  EFFECTIVE_SOURCE,
  FULFILMENT_COLS,
  FULFILMENT_MAX_ROWS,
  FULFILMENT_README_SHEET,
  FULFILMENT_STATUS_CHOICES,
  fyLabelOfDayKey,
  fyQuarterOfDayKey,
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
    floor: { at: createdAt, status: null },
    existingDispatchedAt: null,
    existingDeliveredAt: null,
    now,
    ...over,
  });
  const err = (over: Partial<StepDateInput>) => (resolveStepDates(base(over)) as { error?: string }).error;
  const ok = (over: Partial<StepDateInput>) => {
    const plan = resolveStepDates(base(over));
    if ('error' in plan) throw new Error(plan.error);
    return plan;
  };

  it('no dates → every step happens now (no back-dating, no notices)', () => {
    expect(resolveStepDates(base({}))).toEqual({ effectiveAt: {}, effectiveSource: {}, notices: {} });
  });

  it('a past date → 12:00 IST that day; today → now; dateless earlier steps take the next dated step (INHERITED source)', () => {
    const d = daysAgo(10);
    const plan = ok({ dispatchDate: d, deliveryDate: istDateKey(now) });
    expect(plan.effectiveAt.DISPATCHED).toEqual(istNoon(d));
    expect(plan.effectiveAt.PROCESSING).toEqual(istNoon(d)); // never after the dispatch
    expect(plan.effectiveAt.DELIVERED).toBeUndefined(); // today = now
    expect(plan.effectiveSource).toEqual({ DISPATCHED: EFFECTIVE_SOURCE.SHEET, PROCESSING: EFFECTIVE_SOURCE.FROM_DISPATCH });
  });

  it('only a Delivery date in a jump: DISPATCHED + PROCESSING take it (marked inherited), and the dispatch is called out', () => {
    const d = daysAgo(5);
    const plan = ok({ deliveryDate: d });
    expect(plan.effectiveAt).toEqual({ PROCESSING: istNoon(d), DISPATCHED: istNoon(d), DELIVERED: istNoon(d) });
    expect(plan.effectiveSource).toEqual({
      PROCESSING: EFFECTIVE_SOURCE.FROM_DELIVERY,
      DISPATCHED: EFFECTIVE_SOURCE.FROM_DELIVERY,
      DELIVERED: EFFECTIVE_SOURCE.SHEET,
    });
    expect(plan.notices.DISPATCHED).toEqual([{ kind: 'DISPATCH_FROM_DELIVERY_DATE', message: ddmmyyyy(d) }]);
  });

  it('a date for a step that neither happens in the row nor has happened is a row error', () => {
    expect(err({ steps: [], currentStatus: 'PROCESSING', dispatchDate: daysAgo(2) })).toBe(
      `${DISPATCH_DATE_COL} applies only when the status moves to DISPATCHED in this row, but this row does not change its status (PROCESSING) — clear the ${DISPATCH_DATE_COL}`,
    );
    expect(err({ steps: ['PROCESSING'], deliveryDate: daysAgo(2) })).toMatch(
      /Delivery date applies only when the status moves to DELIVERED in this row, but this row moves it CONFIRMED → PROCESSING/,
    );
  });

  it('RE-UPLOAD: a date for a step already done that equals the saved IST day is no change; a different one names the saved date', () => {
    const savedDispatch = istNoon(daysAgo(4));
    const savedDelivery = istNoon(daysAgo(2));
    const done = { steps: [] as string[], currentStatus: 'DELIVERED', existingDispatchedAt: savedDispatch, existingDeliveredAt: savedDelivery };
    expect(resolveStepDates(base({ ...done, dispatchDate: daysAgo(4), deliveryDate: daysAgo(2) }))).toEqual({
      effectiveAt: {}, effectiveSource: {}, notices: {},
    });
    expect(err({ ...done, deliveryDate: daysAgo(3) })).toBe(
      `${DELIVERY_DATE_COL} already saved as ${ddmmyyyy(daysAgo(2))}; it can't be changed from the sheet`,
    );
    expect(err({ ...done, dispatchDate: daysAgo(5) })).toBe(
      `${DISPATCH_DATE_COL} already saved as ${ddmmyyyy(daysAgo(4))}; it can't be changed from the sheet`,
    );
  });

  it('RE-UPLOAD after a partial stop: the saved Dispatch date is accepted, the Delivery date still applies', () => {
    const savedDispatch = istNoon(daysAgo(4));
    const plan = ok({
      steps: ['DELIVERED'], currentStatus: 'DISPATCHED', existingDispatchedAt: savedDispatch,
      floor: { at: savedDispatch, status: 'DISPATCHED' }, dispatchDate: daysAgo(4), deliveryDate: daysAgo(2),
    });
    expect(plan.effectiveAt).toEqual({ DELIVERED: istNoon(daysAgo(2)) });
  });

  it('not after today (IST)', () => {
    const tomorrow = istDateKey(new Date(now.getTime() + DAY));
    expect(err({ deliveryDate: tomorrow })).toBe(`${DELIVERY_DATE_COL} ${ddmmyyyy(tomorrow)} is in the future (today is ${ddmmyyyy(istDateKey(now))})`);
  });

  it('not before the redemption day when the order has no later status (IST)', () => {
    const before = daysAgo(31);
    expect(err({ dispatchDate: before })).toBe(
      `${DISPATCH_DATE_COL} ${ddmmyyyy(before)} is before the order was redeemed (${ddmmyyyy(istDateKey(createdAt))})`,
    );
  });

  it("not before the order's LATEST existing status time (e.g. its CONFIRMED / OTP row), named in the error", () => {
    const confirmed = istNoon(daysAgo(20));
    expect(err({ floor: { at: confirmed, status: 'CONFIRMED' }, dispatchDate: daysAgo(21) })).toBe(
      `${DISPATCH_DATE_COL} ${ddmmyyyy(daysAgo(21))} is before the order's last status change (CONFIRMED on ${ddmmyyyy(daysAgo(20))})`,
    );
    // Same day as the floor → clamped to no earlier than it.
    const at15 = new Date(confirmed.getTime() + 3 * 3_600_000);
    expect(ok({ floor: { at: at15, status: 'PROCESSING' }, dispatchDate: daysAgo(20) }).effectiveAt.DISPATCHED).toEqual(at15);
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
    expect(ok({ ...stored, deliveryDate: daysAgo(6) }).effectiveAt.DELIVERED).toEqual(dispatched);
  });

  it('a Delivery date in an EARLIER financial year → the previous-FY notice (full sentence)', () => {
    const old = daysAgo(400); // always in an earlier Indian FY than today
    const plan = ok({
      steps: ['DELIVERED'], currentStatus: 'DISPATCHED',
      floor: { at: new Date(now.getTime() - 500 * DAY), status: null }, deliveryDate: old,
    });
    const fy = fyLabelOfDayKey(old);
    expect(plan.notices.DELIVERED).toEqual([{
      kind: 'PREVIOUS_FY_DELIVERY',
      message: `Delivery date ${ddmmyyyy(old)} is in FY ${fy}, so this gift counts in FY ${fy} for 194R TDS. Check that year's TDS figures.`,
    }]);
  });

  it("today's Delivery date has no notice", () => {
    expect(ok({ steps: ['DELIVERED'], currentStatus: 'DISPATCHED', deliveryDate: istDateKey(now) }).notices).toEqual({});
  });

  it('fyLabelOfDayKey / fyQuarterOfDayKey: Apr–Mar, Q1 Apr–Jun … Q4 Jan–Mar', () => {
    const y = now.getUTCFullYear();
    expect(fyLabelOfDayKey(`${y}-03-31`)).toBe(`${y - 1}-${String(y).slice(2)}`);
    expect(fyLabelOfDayKey(`${y}-04-01`)).toBe(`${y}-${String(y + 1).slice(2)}`);
    expect([`${y}-04-01`, `${y}-06-30`, `${y}-07-01`, `${y}-09-30`, `${y}-10-01`, `${y}-12-31`, `${y}-01-01`, `${y}-03-31`].map(fyQuarterOfDayKey))
      .toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
  });
});

describe('deliveryPeriodNotice — earlier quarter of this FY (owner 2026-11-30) / previous FY', () => {
  // Years derived from today (never a hardcoded year); the quarter boundaries are fixed calendar facts.
  const y = now.getUTCFullYear();
  const fy = (start: number) => `${start}-${String(start + 1).slice(2)}`;

  it('30 Jun / 1 Jul: a 30-Jun delivery seen in Q2 → Q1 notice; 1 Jul → none', () => {
    expect(deliveryPeriodNotice(`${y}-06-30`, `${y}-07-01`)).toEqual({
      kind: 'EARLIER_QUARTER_DELIVERY',
      message: `Delivery date 30-06-${y} is in Q1 (Apr–Jun) of FY ${fy(y)} — check whether that quarter's 194R TDS is already filed.`,
    });
    expect(deliveryPeriodNotice(`${y}-07-01`, `${y}-07-01`)).toBeNull();
  });

  it('31 Dec / 1 Jan: a 31-Dec delivery seen on 1 Jan (Q4) → Q3 notice; 1 Jan → none', () => {
    expect(deliveryPeriodNotice(`${y}-12-31`, `${y + 1}-01-01`)).toEqual({
      kind: 'EARLIER_QUARTER_DELIVERY',
      message: `Delivery date 31-12-${y} is in Q3 (Oct–Dec) of FY ${fy(y)} — check whether that quarter's 194R TDS is already filed.`,
    });
    expect(deliveryPeriodNotice(`${y + 1}-01-01`, `${y + 1}-01-01`)).toBeNull();
  });

  it('31 Mar / 1 Apr: a 31-Mar delivery seen on 1 Apr → ONLY the previous-FY notice (not both)', () => {
    expect(deliveryPeriodNotice(`${y}-03-31`, `${y}-04-01`)).toEqual({
      kind: 'PREVIOUS_FY_DELIVERY',
      message: `Delivery date 31-03-${y} is in FY ${fy(y - 1)}, so this gift counts in FY ${fy(y - 1)} for 194R TDS. Check that year's TDS figures.`,
    });
    expect(deliveryPeriodNotice(`${y}-04-01`, `${y}-04-01`)).toBeNull();
  });

  it('Q1 delivery seen in Q4 of the same FY → Q1 notice; same quarter → none', () => {
    expect(deliveryPeriodNotice(`${y - 1}-04-01`, `${y}-03-31`)?.message).toMatch(/is in Q1 \(Apr–Jun\) of FY/);
    expect(deliveryPeriodNotice(`${y}-01-15`, `${y}-03-31`)).toBeNull();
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

describe('parseFulfilmentUploadBuffer — a filled row with a blank Order Number', () => {
  it('is a row error (never silently skipped); a fully-blank / info-only row is still skipped', () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['Order Number', 'Reward', 'Tracking Number', 'New Status', DELIVERY_DATE_COL],
      ['O-1', 'R', '', 'DELIVERED', ''],
      ['', 'R', 'TRK-1', '', ''],          // tracking but no key → error
      ['', '', '', 'Delivered', ''],        // status but no key → error
      ['', '', '', '', '20-11-2026'],       // date but no key → error
      ['', 'Some reward', '', '', ''],      // info column only → skipped
    ]), 'Fulfilment');
    const { rows } = parseFulfilmentUploadBuffer(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(rows.map((r) => [r.rowIndex, r.orderNumber, r.error ?? null])).toEqual([
      [2, 'O-1', null],
      [3, '', BLANK_ORDER_NUMBER_MESSAGE],
      [4, '', BLANK_ORDER_NUMBER_MESSAGE],
      [5, '', BLANK_ORDER_NUMBER_MESSAGE],
    ]);
  });
});

describe('template v2 — New Status drop-down + Read me, read back from the workbook', () => {
  const mk = (n: number, mode = 'PHYSICAL_GIFT') =>
    Array.from({ length: n }, (_, i) => ({ orderNumber: `O-${i + 1}`, reward: 'R', mode, currentStatus: 'CONFIRMED' }));
  const orders = [
    { orderNumber: 'O-1', reward: 'R', mode: 'GIFT_CARD', currentStatus: 'CONFIRMED' },
    { orderNumber: 'O-2', reward: 'R', mode: 'PHYSICAL_GIFT', currentStatus: 'PROCESSING' },
    { orderNumber: 'O-3', reward: 'R', mode: 'PHYSICAL_GIFT', currentStatus: 'DISPATCHED' },
  ];
  /** The <dataValidation> elements of the first sheet's XML (sqref + full tag). */
  const validationsInXml = async (buf: Buffer) => {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    return [...xml.matchAll(/<dataValidation\b[^>]*>/g)].map((m) => ({ tag: m[0], sqref: /sqref="([^"]+)"/.exec(m[0])?.[1] }));
  };
  const statusCol = XLSX.utils.encode_col(FULFILMENT_COLS.indexOf('New Status'));

  it.each([3, 12, 2000])('exactly ONE status validation range over all %p order rows (no overlapping ranges)', async (n) => {
    const dvs = await validationsInXml(await buildFulfilmentTemplateBuffer(mk(n)));
    expect(dvs).toHaveLength(1);
    expect(dvs[0].sqref).toBe(`${statusCol}2:${statusCol}${n + 1}`);
    expect(dvs[0].tag).toMatch(/type="list"/);
    expect(dvs[0].tag).toMatch(/errorStyle="warning"/);
    // The 2000-row workbook build + XML read-back takes a few seconds alone but exceeded the 30 s default under the
    // full-suite pre-push load (2026-12-03) — generous timeout, the assertion is about the range, not speed.
  }, 120_000);

  it('the list holds the statuses; the warning says "In transit" and any capitals are accepted (click Yes)', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildFulfilmentTemplateBuffer(orders)) as never);
    const dv = wb.getWorksheet('Fulfilment')!.getCell(`${statusCol}3`).dataValidation;
    expect(dv).toMatchObject({ type: 'list', allowBlank: true, formulae: [`"${FULFILMENT_STATUS_CHOICES.join(',')}"`], showErrorMessage: true });
    expect(dv.error).toMatch(/"In transit" and any capitals are also accepted — if that is what you typed, click Yes/);
  });

  it('a sheet of ONLY cash orders gets no status drop-down (they cannot be moved here)', async () => {
    expect(await validationsInXml(await buildFulfilmentTemplateBuffer(mk(4, 'UPI')))).toHaveLength(0);
    expect(await validationsInXml(await buildFulfilmentTemplateBuffer([...mk(2, 'BANK_TRANSFER'), ...mk(1)]))).toHaveLength(1);
  });

  it('keeps the guarantees: headers incl. the date columns, TEXT cells (dates too), widths, header notes, Read me second, parser reads the first sheet', async () => {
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
    // Date columns are TEXT: typed "05-11-2026" stays DD-MM-YYYY in any Excel locale.
    for (const label of [DISPATCH_DATE_COL, DELIVERY_DATE_COL]) {
      const c = FULFILMENT_COLS.indexOf(label as never) + 1;
      expect(f.getColumn(c).numFmt).toBe('@');
      expect(String(f.getRow(1).getCell(c).note)).toMatch(/Type the date as DD-MM-YYYY/);
    }
    expect(String(f.getRow(1).getCell(FULFILMENT_COLS.indexOf('New Status') + 1).note)).toMatch(/"In transit" and any capitals are accepted/);
    expect(f.getColumn(FULFILMENT_COLS.indexOf('Voucher PIN') + 1).numFmt).toBe('@');
    expect(parseFulfilmentUploadBuffer(buf).rows.map((r) => r.orderNumber)).toEqual(['O-1', 'O-2', 'O-3']);
  });

  it('the Read me tab has the status table (meaning + allowed from) and explains the jump, dates, re-upload, cash and blank status', async () => {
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
    // Every refund status carries the issued-voucher block (the code refuses all three).
    for (const s of ['CANCELLED', 'FAILED', 'RETURNED']) expect(table[s][1]).toMatch(/Not allowed once a voucher code is issued\./);
    expect(text).toMatch(/Leave New Status BLANK to save only the voucher \/ tracking columns/);
    expect(text).toMatch(/Jump in one upload/);
    expect(text).toMatch(/checked BEFORE anything is saved/);
    expect(text).toContain('For a jump, the outlet gets one message for the last status reached (none if it only reaches PROCESSING). If a jump stops part-way, the message is for the status it stopped at.');
    expect(text).toContain('If an upload is interrupted, re-upload the same sheet — rows already done are skipped and part-moved rows continue.');
    expect(text).toContain(`Upload at most ${FULFILMENT_MAX_ROWS} rows at a time`);
    expect(FULFILMENT_MAX_ROWS).toBe(500); // owner 2026-12-01 default (mirrored in the platform help text)
    expect(text).toMatch(/Cash orders \(Mode UPI or BANK_TRANSFER\) cannot be moved from this sheet/);
    expect(text).toMatch(/type the date as DD-MM-YYYY/);
    expect(text).toMatch(/re-uploading the same sheet changes nothing/);
    expect(text).toMatch(/may not be before the order's last status change \(or its redemption\), nor after today/);
    expect(text).toMatch(/earlier quarter of this financial year/);
    expect(text).toMatch(/Tracking Number, Tracking URL, New Status, Dispatch date, Delivery date/);
  });
});
