import * as XLSX from 'xlsx';
import { ForbiddenException } from '@nestjs/common';
import { ScratchApprovalsService } from './scratch-approvals.service';
import {
  APPROVAL_IMPORT_MAX_ROWS,
  APPROVAL_REMARK_MAX,
  approvalMessageDue,
  approvedMessageView,
  APPROVED_RESEND_HINT,
  capForScreen,
  notAppliedCells,
  buildApprovalExportRows,
  approvalExportCells,
  approvalExportHeaders,
  APPROVAL_EXPORT_HEADERS,
  checkDecision,
  classifyApprovalRows,
  parseApprovalDecision,
  parseApprovalSheet,
  type ApprovalCardInfo,
} from './approvals.rules';

const sheet = (rows: unknown[][]): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Approvals');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};

const HEAD = ['Card number', 'Redemption ref', 'Outlet ID', 'Amount (₹)', 'Approval status', 'Current remark', 'Decision', 'Decision remark'];

describe('approvals.rules — decision + remark', () => {
  it('reads only APPROVED / REJECTED (any case, also approve / reject); blank = no decision', () => {
    expect(parseApprovalDecision('APPROVED')).toBe('APPROVED');
    expect(parseApprovalDecision(' approve ')).toBe('APPROVED');
    expect(parseApprovalDecision('Rejected')).toBe('REJECTED');
    expect(parseApprovalDecision('reject')).toBe('REJECTED');
    expect(parseApprovalDecision('')).toBeNull();
    expect(parseApprovalDecision('   ')).toBeNull();
    expect(parseApprovalDecision('PENDING')).toEqual({ error: expect.stringContaining('APPROVED or REJECTED') });
    expect(parseApprovalDecision('yes')).toEqual({ error: expect.stringContaining('"yes"') });
  });

  it('a rejection needs a remark; an approval does not; remarks are trimmed and capped', () => {
    expect(checkDecision('REJECTED', '')).toEqual({ error: expect.stringContaining('remark') });
    expect(checkDecision('REJECTED', '   ')).toEqual({ error: expect.stringContaining('remark') });
    expect(checkDecision('REJECTED', ' outlet not in our sales system ')).toEqual({ remark: 'outlet not in our sales system' });
    expect(checkDecision('APPROVED', '')).toEqual({ remark: null });
    expect(checkDecision('APPROVED', 'ok')).toEqual({ remark: 'ok' });
    expect(checkDecision('APPROVED', 'x'.repeat(APPROVAL_REMARK_MAX + 1))).toEqual({ error: expect.stringContaining(String(APPROVAL_REMARK_MAX)) });
  });
});

describe('approvals.rules — APPROVED message trigger (M9 / OQ-6)', () => {
  it('due only when no card is PENDING, at least one APPROVED, and not yet notified', () => {
    expect(approvalMessageDue({ pending: 0, approved: 1, notified: false })).toBe(true);
    expect(approvalMessageDue({ pending: 1, approved: 2, notified: false })).toBe(false);
    expect(approvalMessageDue({ pending: 0, approved: 0, notified: false })).toBe(false); // all rejected
    expect(approvalMessageDue({ pending: 0, approved: 3, notified: true })).toBe(false); // once per redemption
  });
});

describe('approvals.rules — parseApprovalSheet', () => {
  it('reads card number, ref, decision and decision remark only — never status / amount columns', () => {
    const p = parseApprovalSheet(
      sheet([
        HEAD,
        ['pl-aaaa2222', 'sc-diw-000001', '1001', 999999, 'REJECTED', 'old', 'Approved', ''],
        ['PL-BBBB3333', 'SC-DIW-000001', '1001', 5, 'APPROVED', '', '', ''],
        ['', '', '', '', '', '', '', ''],
        ['PL-CCCC4444', 'SC-DIW-000002', '1002', 5, '', '', 'reject', 'not our outlet'],
      ]),
    );
    expect(p.fileError).toBeNull();
    expect(p.rowsInFile).toBe(4);
    expect(p.blankRows).toBe(1);
    expect(p.rows).toEqual([
      { rowNumber: 2, cardNumber: 'pl-aaaa2222', cardKey: 'PL-AAAA2222', ref: 'sc-diw-000001', refKey: 'SC-DIW-000001', decisionRaw: 'Approved', remarkRaw: '' },
      { rowNumber: 3, cardNumber: 'PL-BBBB3333', cardKey: 'PL-BBBB3333', ref: 'SC-DIW-000001', refKey: 'SC-DIW-000001', decisionRaw: '', remarkRaw: '' },
      { rowNumber: 5, cardNumber: 'PL-CCCC4444', cardKey: 'PL-CCCC4444', ref: 'SC-DIW-000002', refKey: 'SC-DIW-000002', decisionRaw: 'reject', remarkRaw: 'not our outlet' },
    ]);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('whole-file errors: unreadable, no Decision column, no card column, too many rows', () => {
    expect(parseApprovalSheet(Buffer.from('not a spreadsheet at all')).fileError).toBeTruthy();
    expect(parseApprovalSheet(sheet([['Card number', 'Redemption ref'], ['PL-1', 'SC-1']])).fileError).toMatch(/Decision/);
    expect(parseApprovalSheet(sheet([['Redemption ref', 'Decision'], ['SC-1', 'APPROVED']])).fileError).toMatch(/Card number/);
    expect(parseApprovalSheet(sheet([['Card number', 'Decision'], ['PL-1', 'APPROVED']])).fileError).toMatch(/Redemption ref/);
    const many: unknown[][] = [['Card number', 'Redemption ref', 'Decision']];
    for (let i = 0; i < APPROVAL_IMPORT_MAX_ROWS + 1; i++) many.push([`PL-${i}`, 'SC-1', '']);
    expect(parseApprovalSheet(sheet(many)).fileError).toMatch(/more than/);
  });
});

describe('approvals.rules — classifyApprovalRows', () => {
  const card = (n: string, over: Partial<ApprovalCardInfo> = {}): ApprovalCardInfo => ({
    id: `id-${n}`,
    cardNumber: n,
    status: 'ISSUED',
    redemptionId: 'r1',
    ref: 'SC-DIW-000001',
    approvalStatus: 'PENDING',
    approvedAt: null,
    amountPaise: 5_000n,
    ...over,
  });
  const row = (rowNumber: number, cardNumber: string, decisionRaw: string, remarkRaw = '', ref = 'SC-DIW-000001') => ({
    rowNumber,
    cardNumber,
    cardKey: cardNumber.toUpperCase(),
    ref,
    refKey: ref.toUpperCase(),
    decisionRaw,
    remarkRaw,
  });

  it('applies valid decisions, lists every refused / already-done row with a reason, counts blank decisions', () => {
    const cards = new Map(
      [
        card('PL-A'),
        card('PL-B'),
        card('PL-C', { approvalStatus: 'APPROVED', approvedAt: new Date('2026-12-01T06:00:00Z') }),
        card('PL-D', { approvalStatus: 'REJECTED', approvedAt: new Date('2026-12-01T06:00:00Z') }),
        card('PL-E', { status: 'HELD', redemptionId: null, ref: null, approvalStatus: null, amountPaise: null }),
        card('PL-F', { ref: 'SC-DIW-000009' }),
        card('PL-G'),
        card('PL-H'),
      ].map((c) => [c.cardNumber, c]),
    );
    const out = classifyApprovalRows(
      [
        row(2, 'PL-A', 'APPROVED'),
        row(3, 'PL-B', 'REJECTED', 'not our outlet'),
        row(4, 'PL-C', 'APPROVED'), // already approved — no change
        row(5, 'PL-D', 'APPROVED'), // already rejected — can't change
        row(6, 'PL-E', 'APPROVED'), // not issued
        row(7, 'PL-F', 'APPROVED'), // ref mismatch
        row(8, 'PL-Z', 'APPROVED'), // unknown card
        row(9, 'PL-G', 'REJECTED'), // no remark
        row(10, 'PL-H', 'maybe'), // not understood
        row(11, 'PL-G', ''), // blank decision
        row(12, '', 'APPROVED'), // no card number
        row(13, 'PL-Q', 'APPROVED', '', ''), // no ref
      ],
      cards,
    );
    expect(out.apply).toEqual([
      { rowNumber: 2, cardId: 'id-PL-A', cardNumber: 'PL-A', redemptionId: 'r1', ref: 'SC-DIW-000001', decision: 'APPROVED', remark: null, amountPaise: 5_000n },
      { rowNumber: 3, cardId: 'id-PL-B', cardNumber: 'PL-B', redemptionId: 'r1', ref: 'SC-DIW-000001', decision: 'REJECTED', remark: 'not our outlet', amountPaise: 5_000n },
    ]);
    const reasons = Object.fromEntries(out.skipped.map((s) => [s.rowNumber, s]));
    expect(reasons[4]).toMatchObject({ kind: 'ALREADY_DONE', reason: expect.stringContaining('Already approved') });
    expect(reasons[5]).toMatchObject({ kind: 'REFUSED', reason: expect.stringContaining('already rejected') });
    expect(reasons[6].reason).toMatch(/not been given to an outlet/);
    expect(reasons[7].reason).toMatch(/SC-DIW-000009/);
    expect(reasons[8].reason).toMatch(/not a card of this campaign/);
    expect(reasons[9].reason).toMatch(/remark/);
    expect(reasons[10].reason).toMatch(/"maybe"/);
    expect(reasons[12].reason).toMatch(/Card number is missing/);
    expect(reasons[13].reason).toMatch(/Redemption ref is missing/);
    expect(out.skipped.map((s) => s.rowNumber)).toEqual([4, 5, 6, 7, 8, 9, 10, 12, 13]);
    expect(out.noDecision).toEqual([{ rowNumber: 11, cardNumber: 'PL-G' }]);
  });

  it('a card with decisions on more than one row refuses every one of those rows', () => {
    const cards = new Map([[ 'PL-A', card('PL-A') ]]);
    const out = classifyApprovalRows([row(2, 'PL-A', 'APPROVED'), row(3, 'pl-a', 'REJECTED', 'x')], cards);
    expect(out.apply).toEqual([]);
    expect(out.skipped).toHaveLength(2);
    expect(out.skipped[0].reason).toMatch(/more than one row \(rows 2, 3\)/);
  });
});

describe('approvals.rules — buildApprovalExportRows', () => {
  it('one row per card with "not in list", blank Decision columns, amount in rupees', () => {
    const rows = buildApprovalExportRows([
      {
        cardNumber: 'PL-A',
        ref: 'SC-DIW-000001',
        redeemedAt: new Date('2026-12-01T06:30:00Z'),
        outletCode: '1001',
        outletName: '=HYPERLINK("x")',
        inList: false,
        repName: 'Ravi',
        repCode: 'E1',
        club: 'Gold',
        amountPaise: 12_345n,
        revealed: true,
        upiCaptured: false,
        approvalStatus: 'APPROVED',
        approvalRemark: 'ok',
        decidedBy: 'HO',
        decidedAt: new Date('2026-12-01T07:00:00Z'),
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      'Card number': 'PL-A',
      'Redemption ref': 'SC-DIW-000001',
      'Outlet ID': '1001',
      'Not in list': 'Yes — not in the uploaded outlet list',
      'Amount (₹)': 123.45,
      Scratched: 'Yes',
      'UPI given': 'No',
      'Approval status': 'Approved',
      'Current remark': 'ok',
      Decision: '',
      'Decision remark': '',
    });
  });
});

describe('approvals.rules — audit 2026-12-02 fixes', () => {
  it('a non-breaking space (U+00A0) around a decision / remark is trimmed like a space', () => {
    expect(parseApprovalDecision('\u00a0APPROVED\u00a0')).toBe('APPROVED');
    expect(parseApprovalDecision('\u00a0')).toBeNull();
    expect(checkDecision('REJECTED', '\u00a0\u00a0')).toEqual({ error: expect.stringContaining('remark') });
  });

  it('screen lists are capped (counts complete); the not-applied Excel rows carry every row, sorted', () => {
    const many = Array.from({ length: 450 }, (_, i) => i);
    expect(capForScreen(many)).toEqual({ shown: many.slice(0, 200), total: 450, truncated: true });
    expect(capForScreen([1, 2])).toEqual({ shown: [1, 2], total: 2, truncated: false });
    const cells = notAppliedCells(
      [{ rowNumber: 5, cardNumber: 'PL-5', ref: 'SC-5', decision: 'APPROVED', kind: 'REFUSED', reason: 'x' }],
      [{ rowNumber: 2, cardNumber: 'PL-2' }],
    );
    expect(cells.map((c) => [c[0], c[4]])).toEqual([[2, 'No decision'], [5, 'Refused']]);
  });

  describe('approvedMessageView', () => {
    const NOW = Date.now();
    const at = (ms: number) => new Date(NOW - ms);
    it('SENT but reported NOT delivered → a red problem with the re-send hint', () => {
      const v = approvedMessageView({ status: 'SENT', createdAt: at(60_000), sentAt: at(59_000), attemptedAt: at(60_000) }, { status: 'FAILED', error: 'Not delivered: blocked' }, NOW);
      expect(v).toMatchObject({ status: 'FAILED', problem: true, hint: APPROVED_RESEND_HINT, error: 'Not delivered: blocked' });
    });
    it('QUEUED + claimed over 2 minutes ago → never sent (problem); unclaimed QUEUED = still waiting', () => {
      const stuck = approvedMessageView({ status: 'QUEUED', createdAt: at(600_000), sentAt: null, attemptedAt: at(180_000) }, { status: 'QUEUED', error: null }, NOW);
      expect(stuck).toMatchObject({ status: 'NEVER_SENT', problem: true, hint: APPROVED_RESEND_HINT });
      const waiting = approvedMessageView({ status: 'QUEUED', createdAt: at(600_000), sentAt: null, attemptedAt: null }, { status: 'QUEUED', error: null }, NOW);
      expect(waiting).toMatchObject({ status: 'QUEUED', problem: false, hint: null });
    });
    it('delivered → fine', () => {
      expect(approvedMessageView({ status: 'SENT', createdAt: at(1), sentAt: at(1), attemptedAt: at(1) }, { status: 'DELIVERED', error: null }, NOW)).toMatchObject({ status: 'DELIVERED', problem: false });
    });
  });
});
describe('approvals export — "Outlet beats + ISR mapping" columns (owner 2026-12-08)', () => {
  const src = {
    cardNumber: 'PL-1', ref: 'SC-1', redeemedAt: new Date(), outletCode: '', outletName: 'Ravi', inList: false, repName: 'Rep', repCode: 'R1',
    club: 'Gold', amountPaise: null, revealed: false, upiCaptured: false, approvalStatus: 'PENDING', approvalRemark: null, decidedBy: null, decidedAt: null,
    beatName: 'Mon', mappedIsr: 'Ravi · ISR1',
  };
  it('OFF: headers + cells exactly as before; ON: Beat name + Mapped ISR after Outlet name, cells line up', () => {
    expect(approvalExportHeaders()).toEqual([...APPROVAL_EXPORT_HEADERS]);
    expect(approvalExportCells(src)).toHaveLength(APPROVAL_EXPORT_HEADERS.length);
    const hs = approvalExportHeaders(true);
    const cells = approvalExportCells(src, true);
    expect(cells).toHaveLength(hs.length);
    expect(hs.slice(hs.indexOf('Outlet name'), hs.indexOf('Outlet name') + 3)).toEqual(['Outlet name', 'Beat name', 'Mapped ISR']);
    expect(cells[hs.indexOf('Beat name')]).toBe('Mon');
    expect(cells[hs.indexOf('Mapped ISR')]).toBe('Ravi · ISR1');
    expect(cells[hs.indexOf('Outlet ID')]).toBe('— (new, no ID yet)');
    expect(cells[hs.indexOf('Card number')]).toBe('PL-1');
  });
  it('the upload still reads the file with the extra columns (columns are matched by name)', () => {
    const hs = approvalExportHeaders(true);
    const row = approvalExportCells(src, true).map((c, i) => (hs[i] === 'Decision' ? 'APPROVED' : c));
    const parsed = parseApprovalSheet(sheet([hs, row]));
    expect(JSON.stringify(parsed)).toMatch(/PL-1/);
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin NEVER approves ───────────────────────────────────────────────
describe('approvals — the zonal admin (ZONAL_ADMIN) is refused (403) on every entry, nothing read or written', () => {
  const ZTMSE = { sub: 'u-ztmse', role: 'ZONAL_ADMIN', clientId: 'pladis', phone: '', name: 'Zed' };
  const db = () => {
    const touched = jest.fn(() => {
      throw new Error('no database access expected');
    });
    return new Proxy({}, { get: () => new Proxy(touched, { get: () => touched }) });
  };
  const svc = () => new ScratchApprovalsService(db() as never, {} as never);
  const calls: Array<[string, (s: ScratchApprovalsService) => Promise<unknown>]> = [
    ['list', (s) => s.list(ZTMSE as never, 'c1', {} as never)],
    ['export', (s) => s.exportXlsx(ZTMSE as never, 'c1', {} as never)],
    ['approve one', (s) => s.decideOne(ZTMSE as never, 'card1', 'APPROVED', undefined)],
    ['import preview', (s) => s.importPreview(ZTMSE as never, 'c1', undefined)],
    ['import confirm', (s) => s.importConfirm(ZTMSE as never, 'c1', undefined, 'sha')],
  ];
  it.each(calls)('%s', async (_n, run) => {
    await expect(run(svc())).rejects.toThrow(ForbiddenException);
  });
});
