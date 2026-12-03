// The client-format PAYMENT FILE preparation shared by the export kind and the Compute page pre-check (owner 2026-12-02).
import { PayoutTrackerDataService } from './payout-tracker.data.service';
import { blockersMessage, clientFormatName, prepareTrackerPayment, trackerFileKey } from './payout-tracker.payment';
import type { OutletInput, TrackerInput } from './payout-tracker.types';
import type { ComputePreview, ComputePreviewRow } from '../../points-engine/points-compute.types';

const NOW = new Date('2026-12-02T06:00:00.000Z');
const outlet = (code: string, over: Partial<OutletInput> = {}): OutletInput => ({
  code, name: `Shop ${code}`, ownerName: 'O', zone: 'North', state: 'Delhi', town: 'Delhi', beat: 'B', metro: 'Metro', sapCode: 'S',
  dbName: 'D', program: 'Unnati', subProgram: 'Unnati', outletTypeCode: 'SSS_TOT', outletTypeLabel: 'SSS TOT', gifsyApproved: true,
  visibility: 'APPROVED', chain: [], targets: { TOTAL: 1000 }, achievements: { TOTAL: 1100 }, lastMonthTotal: 900,
  payout: { ADHO: { amount: 100, reason: null }, VISIBILITY: { amount: 500, reason: null } }, ...over,
});
const INPUT: TrackerInput = {
  clientName: 'Bajaj Consumer Care', month: '2026-11', monthLabel: 'November 2026', salesAsOf: '30 Nov 2026', provisional: false,
  quarterLabel: 'Oct–Dec 2026', bonusPaidIn: 'December 2026', isQuarterEnd: false, outlets: [outlet('U1')],
  notes: [{ audience: 'client', text: 'Visibility pending for 2 outlets' }, { audience: 'ops', text: '1 outlet(s) paid 0 — no rule for LINES: U7' }],
};
const pay = (code: string, kpiCode: string, payoutRupees: number): ComputePreviewRow => ({
  outletCode: code, kpiCode, status: 'OK', awardType: 'PAYOUT', fieldId: `f_${kpiCode}`, payoutRupees,
});
const MONTHLY: ComputePreview = {
  clientId: 'bajaj', period: '2026-11', counts: { total: 5, ok: 4, skip: 1, error: 0, noRule: 0 }, totalPoints: 0,
  totalPayoutRupees: 840, // 100 + 500 (U1, on the file) + 40 (Z9, no month row) + 200 (H1, held back)
  rows: [
    pay('U1', 'ADHO', 100), pay('U1', 'TOTAL', 500), pay('Z9', 'ADHO', 40), pay('H1', 'ADHO', 200),
    { outletCode: 'K1', kpiCode: 'ADHO', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'f_ADHO', withheldAmount: 6043 },
  ],
  engineDisabled: false, directCreditEnabled: false, ruleVersionsUsed: [], sourceKey: 'pe', payoutKey: 'pp_nov',
};
const deps = () => ({
  prisma: {
    programSetting: { findUnique: jest.fn().mockResolvedValue({ settingValue: { enabled: true } }) },
    pointsRule: { findMany: jest.fn().mockResolvedValue([]) },
  } as never,
  compute: {} as never,
  settings: {} as never,
});

afterEach(() => jest.restoreAllMocks());

describe('prepareTrackerPayment', () => {
  it('reconciles preview ₹ → file ₹ exactly, naming every outlet not on the file; KYC ₹ is already outside the preview', async () => {
    jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine').mockResolvedValue({
      input: INPUT, monthly: MONTHLY,
      heldBack: [{ code: 'H1', name: 'Shop H1', programme: 'Unnati', reasons: ['ADHO (rule X): engine error'] }],
    });
    const prep = await prepareTrackerPayment(deps(), 'bajaj', '2026-11', NOW);
    expect(prep.reconciliation).toEqual({
      previewPayout: 840,
      filePayout: 600,
      kycWithheld: { amount: 6043, outlets: 1 },
      notOnFile: [
        { code: 'H1', amount: 200, why: 'held back — ADHO (rule X): engine error' },
        { code: 'Z9', amount: 40, why: 'no target or sales record for the month (not in the month’s outlet list)' },
      ],
      other: 0, // engine payouts are whole ₹ already — no per-part rounding difference
    });
    expect(prep.blockers).toEqual([{ code: 'H1', name: 'Shop H1', programme: 'Unnati', reasons: ['ADHO (rule X): engine error'], kind: 'HELD_BACK' }]);
    expect(prep.notes).toEqual({ client: ['Visibility pending for 2 outlets'], ops: ['1 outlet(s) paid 0 — no rule for LINES: U7'] });
    expect(prep.fileKey).toBe(trackerFileKey('pp_nov', prep.pack));
    expect(prep.formatName).toBe('Bajaj');
    expect(prep.fileTotals).toMatchObject({ retailPayout: 600, retailOutlets: 1 });
  });

  it('the file key changes when ANY paid figure changes (a different file ≠ a re-download)', async () => {
    jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine').mockResolvedValue({ input: INPUT, monthly: MONTHLY, heldBack: [] });
    const a = await prepareTrackerPayment(deps(), 'bajaj', '2026-11', NOW);
    jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine').mockResolvedValue({
      input: { ...INPUT, outlets: [outlet('U1', { payout: { ADHO: { amount: 101, reason: null }, VISIBILITY: { amount: 500, reason: null } } })] },
      monthly: MONTHLY, heldBack: [],
    });
    const b = await prepareTrackerPayment(deps(), 'bajaj', '2026-11', NOW);
    expect(a.fileKey).not.toBe(b.fileKey);
  });

  it('an Exceptions-sheet outlet blocks only when it could lose money (non-zero award or an engine error); zero earners are a note', async () => {
    jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine').mockResolvedValue({
      input: {
        ...INPUT,
        // T0 / T1 / T2: unknown programme "TOT" → the Exceptions sheet. T0 earns nothing (KPI-scope skips only, like
        // Bajaj's SSS_TOT outlets), T1 earns ₹50, T2 has an engine ERROR row.
        outlets: [outlet('U1'), outlet('T0', { program: 'TOT', subProgram: 'TOT' }), outlet('T1', { program: 'TOT', subProgram: 'TOT' }), outlet('T2', { program: 'TOT', subProgram: 'TOT' })],
      },
      monthly: {
        ...MONTHLY,
        rows: [
          ...MONTHLY.rows,
          { outletCode: 'T0', kpiCode: 'TOTAL', status: 'SKIP', skipKind: 'KPI_SCOPE' },
          { outletCode: 'T0', kpiCode: 'ADHO', status: 'OK', awardType: 'PAYOUT', fieldId: 'f_ADHO', payoutRupees: 0 },
          pay('T1', 'ADHO', 50),
          { outletCode: 'T2', kpiCode: 'ADHO', status: 'ERROR', reason: 'rule failed' },
        ],
      },
      heldBack: [],
    });
    const prep = await prepareTrackerPayment(deps(), 'bajaj', '2026-11', NOW);
    expect(prep.blockers.map((b) => [b.code, b.kind]).sort()).toEqual([['T1', 'EXCEPTION'], ['T2', 'EXCEPTION']]);
    expect(prep.notes.ops.some((n) => /1 outlet\(s\) on the Exceptions sheet earn nothing this month.*T0/.test(n))).toBe(true);
  });

  it('names: format from the slug; blocker message lists outlets plainly', () => {
    expect(clientFormatName('bajaj')).toBe('Bajaj');
    expect(clientFormatName('acme-foods')).toBe('Acme Foods');
    expect(blockersMessage('November 2026', [{ code: 'X1', name: null, programme: null, reasons: ['Unknown programme "Mystery"'], kind: 'EXCEPTION' }])).toBe(
      'The November 2026 payment file cannot be made while 1 outlet has a data problem — fix it first (a period is paid only once): X1: Unknown programme "Mystery"',
    );
  });
});
