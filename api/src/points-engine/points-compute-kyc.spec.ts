// Pure KYC-gate helpers (owner 2026-12-02). Run: npx jest src/points-engine/points-compute-kyc.spec.ts
import { KYC_EXCLUDED_CODES_CAP, applyKycGate, kycStatusWords, outletPayability } from './points-compute-kyc';
import type { ComputePreviewRow } from './points-compute.types';

const t = (d: number) => new Date(Date.UTC(2026, 0, d));
const sub = (status: string, d = 1, u = d, id = `k${d}${status}`) => ({ status, createdAt: t(d), updatedAt: t(u), id });

describe('outletPayability (mirrors isPartnerPayable)', () => {
  const live = { isActive: true, deletedAt: null };
  it('APPROVED latest + active + live → payable', () => {
    expect(outletPayability(live, [sub('APPROVED')])).toEqual({ payable: true });
    expect(outletPayability({ isActive: null, deletedAt: null }, [sub('APPROVED')])).toEqual({ payable: true }); // null = default true
  });
  it('the LATEST submission decides (re-KYC after approval; approval after rejection; updatedAt tiebreak)', () => {
    expect(outletPayability(live, [sub('APPROVED', 1), sub('RE_KYC_REQUIRED', 5)]).reason).toBe('KYC not approved (re-KYC required)');
    expect(outletPayability(live, [sub('REJECTED', 1), sub('APPROVED', 5)]).payable).toBe(true);
    expect(outletPayability(live, [sub('APPROVED', 4, 4, 'z'), sub('RE_KYC_REQUIRED', 4, 6, 'a')]).payable).toBe(false);
  });
  it('names why: no partner / no submission / pending / account removed beats inactive beats KYC', () => {
    expect(outletPayability(null, [])).toEqual({ payable: false, reason: 'KYC not approved (no KYC submitted)' });
    expect(outletPayability(live, []).reason).toBe('KYC not approved (no KYC submitted)');
    expect(outletPayability(live, [sub('PENDING_GIFSY')]).reason).toBe('KYC not approved (awaiting Gifsy approval)');
    expect(outletPayability({ isActive: false, deletedAt: t(2) }, [sub('APPROVED')]).reason).toBe('Outlet owner account removed');
    expect(outletPayability({ isActive: false, deletedAt: null }, [sub('PENDING_GIFSY')]).reason).toBe('Outlet owner account inactive');
  });
  it('unknown statuses fall back to plain lower-case words', () => {
    expect(kycStatusWords('SOME_NEW_STATE')).toBe('some new state');
    expect(kycStatusWords(null)).toBe('no KYC submitted');
  });
});

describe('applyKycGate', () => {
  const ok = (code: string, points = 10): ComputePreviewRow => ({
    outletCode: code, kpiCode: 'K', status: 'OK', awardType: 'POINTS', fieldId: 'f', ruleId: 'r', ruleVersion: 1, points, explanation: 'x',
  });
  it('an outlet missing from the map is NOT payable (fail-closed); non-OK rows are never touched', () => {
    const rows: ComputePreviewRow[] = [ok('A'), { outletCode: 'A', kpiCode: 'K2', status: 'ERROR', reason: 'bad' }];
    const s = applyKycGate(rows, new Map(), 'Feb 2026');
    expect(rows[0]).toMatchObject({ status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', ruleId: 'r', fieldId: 'f' });
    expect(rows[1]).toEqual({ outletCode: 'A', kpiCode: 'K2', status: 'ERROR', reason: 'bad' });
    expect(s).toMatchObject({ outlets: 1, rows: 1, withheldPoints: 10 });
  });
  it('amounts are formatted en-IN (points grouped; ₹ with at most 2 decimals) and named with the period', () => {
    const big = ok('A', 123456);
    const pay: ComputePreviewRow = { ...ok('B'), awardType: 'PAYOUT', points: undefined, payoutRupees: 123456.5 };
    applyKycGate([big, pay], new Map(), 'Nov 2026');
    expect(big.reason).toBe('KYC not approved (no KYC submitted) — not paid for Nov 2026; the rule would have paid 1,23,456 pts');
    expect(pay.reason).toBe('KYC not approved (no KYC submitted) — not paid for Nov 2026; the rule would have paid ₹1,23,456.5');
  });

  it('codes are sorted + capped; the counts stay complete', () => {
    const n = KYC_EXCLUDED_CODES_CAP + 7;
    const rows = Array.from({ length: n }, (_, i) => ok(`C${String(i).padStart(3, '0')}`));
    const s = applyKycGate(rows, new Map(rows.map((r) => [r.outletCode, { payable: false, reason: 'KYC not approved (rejected)' }])), 'Feb 2026')!;
    expect(s.outlets).toBe(n);
    expect(s.codes).toHaveLength(KYC_EXCLUDED_CODES_CAP);
    expect(s.codes[0]).toBe('C000');
    expect(s.byReason).toEqual([{ reason: 'KYC not approved (rejected)', outlets: n }]);
  });
  it('nothing withheld → undefined (the preview stays byte-identical)', () => {
    const rows = [ok('A')];
    expect(applyKycGate(rows, new Map([['A', { payable: true }]]), 'Feb 2026')).toBeUndefined();
    expect(rows[0].status).toBe('OK');
  });
});
