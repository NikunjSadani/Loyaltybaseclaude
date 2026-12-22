// Unit tests for PointsComputeService (Points Compute Engine — Wave 1, read-only compute/preview).
// Uses the REAL pure evaluator/validator (points-engine.helper) so OK/SKIP outcomes are genuine;
// mocks Prisma + PointsEngineService.getActiveForAttachment + TenantSettingsService.
// Covers: an OK rate run (points + counts), a SKIP (missing target for a reject-input rule),
// a NO_RULE outlet, tenant scoping, engineDisabled reflects the flag, and — critically — that the
// service performs NO write (it is read-only; no CreditBatch create / update / $transaction).
// Run: npx jest --no-coverage src/points-engine/points-compute.service.spec.ts

import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { PointsComputeService } from './points-compute.service';
import { PrismaService } from '../prisma/prisma.service';
import { PointsEngineService } from './points-engine.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { CreditsService } from '../credits/credits.service';
import { TenantService } from '../tenant/tenant.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PointsRule } from '@prisma/client';
import { approvedKycFindMany, approvedOwner } from './points-compute-kyc.fixture-spec';
import { summarizeVisibility } from './points-engine-visibility.loader';

// ── Prisma mock (read methods used by the service + write methods that MUST stay unused) ──
const mockPrisma = {
  pointsRule: { findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  outlet: { findMany: jest.fn() },
  // KYC gate (owner 2026-12-02): owner KYC, one batched query. Default = APPROVED for every partner (pre-gate behaviour).
  kycSubmission: { findMany: jest.fn() },
  outletSalesRecord: { findMany: jest.fn() },
  outletTarget: { findMany: jest.fn() },
  creditBatch: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn(), count: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  wallet: { update: jest.fn() },
  creditField: { findMany: jest.fn() },
  // APPLIES-TO KPI scope lookup (D5). Default [] = no scoped KPI → pre-scope behaviour.
  kpiDef: { findMany: jest.fn() },
  // Visibility (POSM) inputs (§3a) — read ONLY when a rule declares a visibility:* input.
  visibilityCapture: { findMany: jest.fn() },
  outletVisibilityRecord: { findMany: jest.fn() },
  $queryRaw: jest.fn(),
  auditLog: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  // Pay-a-period-once ledger reads (points-compute-releases): reversals of earlier engine batches + actor names.
  creditReversal: { findMany: jest.fn().mockResolvedValue([]) },
  user: { findMany: jest.fn().mockResolvedValue([]) },
  $transaction: jest.fn(),
  // Returns measures (audit I2): read ONLY when a stored achievement of the run is negative.
  salesKpiDefinition: { findMany: jest.fn().mockResolvedValue([]) },
};

const mockEngine = { getActiveForAttachment: jest.fn() };
const mockSettings = {
  getEffectiveSettings: jest.fn(),
  getPointsEngineFlagsUncached: jest.fn(),
  getPointsEngineFirstLiveMonthUncached: jest.fn().mockResolvedValue(null),
  // Read UNCACHED only when the cached settings say allowNegativeRatePoints is ON (audit N1).
  getPointsEngineAllowNegativeRatePointsUncached: jest.fn().mockResolvedValue(false),
  getCreditUploadNegativeDeductionsUncached: jest.fn().mockResolvedValue(false),
};
// CreditsService.createBatch is the existing credits rail the commit path reuses (NOT re-implemented).
const mockCredits = { createBatch: jest.fn() };
// TenantService — read ONLY when a rule declares a visibility:* input (visibility master switch + capture mode).
const mockTenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };

const clientAdmin: JwtPayload = {
  sub: 'u_client', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '1', name: 'CA',
};

// ── fixtures ────────────────────────────────────────────────────────────────────────────
function ruleRow(partial: Partial<PointsRule> = {}): PointsRule {
  return {
    id: 'row_1',
    ruleId: 'rule_cases',
    clientId: 'deoleo',
    version: 3,
    status: 'published',
    effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    effectiveTo: null,
    evaluationBasis: 'PERIOD_AGGREGATE',
    attachsTo: { scope: 'program_kpi', program: 'GOLD', programCategory: null, kpiCode: 'CASES_SOLD' } as never,
    output: { awardType: 'POINTS', fieldId: 'cf1' } as never,
    rounding: { mode: 'half_up', scale: 0 } as never,
    inputs: [{ ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' }] as never,
    pipeline: [{ type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 2 }] as never,
    kpiCode: 'CASES_SOLD',
    program: 'GOLD',
    programCategory: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    createdBy: 'u1',
    ...partial,
  } as PointsRule;
}

function outletRow(code: string, program: string | null = 'GOLD', metro: string | null = null) {
  return {
    outletCode: code,
    name: `Outlet ${code}`,
    programName: program,
    programCategory: null,
    metro,
    outletType: { code: 'SSS' },
    ...approvedOwner(code),
  };
}

function expectNoWrite() {
  expect(mockPrisma.pointsRule.create).not.toHaveBeenCalled();
  expect(mockPrisma.pointsRule.update).not.toHaveBeenCalled();
  expect(mockPrisma.creditBatch.create).not.toHaveBeenCalled();
  expect(mockPrisma.creditBatch.update).not.toHaveBeenCalled();
  expect(mockPrisma.wallet.update).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
}

describe('PointsComputeService (Wave 1 — read-only preview)', () => {
  let service: PointsComputeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getEffectiveSettings.mockResolvedValue({
      pointsEngine: { enabled: true, directCreditEnabled: false },
    });
    // Direct-credit money gate reads the UNCACHED flags; default = engine on, direct-credit OFF.
    mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: false });
    // default inputs
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.kycSubmission.findMany.mockImplementation(approvedKycFindMany);
    // Default output field: active, POINTS-classified for outlet type SSS (the fixture's type) → OK rows
    // survive the live-classification reconciliation. Individual tests override to prove demotion.
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } },
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(null);
    mockPrisma.creditBatch.findFirst.mockResolvedValue(null);
    mockPrisma.creditBatch.count.mockResolvedValue(0);
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('OK: a rate rule computes points and counts correctly (and performs NO write)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows).toHaveLength(1);
    const r = preview.rows[0];
    expect(r.status).toBe('OK');
    expect(r.points).toBe(200); // 100 cases × rate 2
    expect(r.achievement).toBe(100);
    expect(r.awardType).toBe('POINTS');
    expect(r.fieldId).toBe('cf1');
    expect(r.fieldName).toBe('Q1 Reward'); // resolved from CreditField — required for the credits-upload round-trip
    expect(r.ruleVersion).toBe(3);
    expect(r.explanation).toContain('200 pts');
    expect(preview.counts).toEqual({ total: 1, ok: 1, skip: 0, error: 0, noRule: 0 });
    expect(preview.totalPoints).toBe(200);
    expect(preview.ruleVersionsUsed).toEqual([{ ruleId: 'rule_cases', version: 3 }]);
    expect(preview.engineDisabled).toBe(false);
    expectNoWrite();

    // mapPreviewToUploadRows → 1 OK row, whole points (no ×100).
    const uploadRows = PointsComputeService.mapPreviewToUploadRows(preview);
    expect(uploadRows).toHaveLength(1);
    expect(uploadRows[0]).toMatchObject({
      rowNum: 1, outletId: 'O1', fieldId: 'cf1', amount: 200, awardType: 'POINTS', status: 'OK',
    });
  });

  it('REASON: a rule that paid 0 says why on the row (missing skipRule target; opt-in gate failReason)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1'), outletRow('O2')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O2', kpiValues: { CASES_SOLD: 100 } },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'O2', targetValues: { CASES_SOLD: 0 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({
        inputs: [
          { ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
          { ref: 'target', source: 'target:CASES_SOLD', type: 'number', nullAs: 'skipRule' },
        ] as never,
        pipeline: [
          { type: 'gate', id: 'g', when: { op: 'gt', left: { var: 'target' }, right: { lit: 0 } }, onFail: 'zero', failReason: 'Target is 0', failAs: 'zero' },
          { type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 2 },
        ] as never,
      }),
    );
    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const by = new Map(preview.rows.map((r) => [r.outletCode, r]));
    expect(by.get('O1')).toMatchObject({ status: 'OK', points: 0, reason: 'No CASES_SOLD target' });
    expect(by.get('O2')).toMatchObject({ status: 'OK', points: 0, reason: 'Target is 0' });
  });

  it('DEMOTE→ERROR: output field is PAYOUT-classified for the outlet type (would be ×100 on upload)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    // The live field classifies SSS as PAYOUT → a whole-points award would be re-derived as a ₹ payout.
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'PAYOUT' } },
    ]);

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows[0].status).toBe('ERROR');
    expect(preview.rows[0].reason).toMatch(/PAYOUT|payout|×100/);
    expect(preview.rows[0].points).toBeUndefined(); // cleared — never summed or exported
    expect(preview.counts).toMatchObject({ total: 1, ok: 0, error: 1 });
    expect(preview.totalPoints).toBe(0);
    expectNoWrite();
  });

  it('DEMOTE→ERROR: output field is inactive (would be silently dropped on upload)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: false, outletTypeAwards: { SSS: 'POINTS' } },
    ]);

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows[0].status).toBe('ERROR');
    expect(preview.rows[0].reason).toMatch(/inactive/i);
    expect(preview.counts).toMatchObject({ total: 1, ok: 0, error: 1 });
    expectNoWrite();
  });

  it('PAYOUT: a PAYOUT-award rule computes to a REPORT amount (whole INR) and NEVER enters the credit path', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    // Rule outputs to a PAYOUT bucket; the field is an ACTIVE PAYOUT field for the outlet type (SSS).
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({ output: { awardType: 'PAYOUT', fieldId: 'cf1' } as never }),
    );
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Visibility Payout', isActive: true, outletTypeAwards: { SSS: 'PAYOUT' } },
    ]);

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    const r = preview.rows[0];
    expect(r.status).toBe('OK'); // computes — no longer demoted
    expect(r.awardType).toBe('PAYOUT');
    expect(r.payoutRupees).toBe(200); // 100 × 2, whole INR (report-only)
    expect(r.points).toBeUndefined(); // kept entirely out of the points/credit path
    expect(preview.counts).toMatchObject({ total: 1, ok: 1, error: 0 });
    expect(preview.totalPoints).toBe(0);
    expect(preview.totalPayoutRupees).toBe(200);
    // SAFETY: a PAYOUT row must NOT map into the credit-upload / direct-credit rows.
    expect(PointsComputeService.mapPreviewToUploadRows(preview)).toHaveLength(0);
    expectNoWrite();
  });

  it('DEMOTE→ERROR: a PAYOUT rule whose field is POINTS-classified for the outlet type is an honest config error', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({ output: { awardType: 'PAYOUT', fieldId: 'cf1' } as never }),
    );
    // Field is POINTS for SSS, but the rule says PAYOUT → mismatch → ERROR (not a silent payout).
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } },
    ]);

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows[0].status).toBe('ERROR');
    expect(preview.rows[0].reason).toMatch(/not PAYOUT|POINTS/i);
    expect(preview.rows[0].payoutRupees).toBeUndefined();
    expect(preview.counts).toMatchObject({ total: 1, ok: 0, error: 1 });
    expect(preview.totalPayoutRupees).toBe(0);
    expectNoWrite();
  });

  it('idempotency key ignores non-creditable (PAYOUT) rule versions — republishing a payout rule does NOT change a POINTS run key', async () => {
    // One outlet, two KPIs: CASES_SOLD → a POINTS rule (creditable), VISIBILITY → a PAYOUT rule (report-only).
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }, { kpiCode: 'VISIBILITY' }]);
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100, VISIBILITY: 50 } },
    ]);
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Points', isActive: true, outletTypeAwards: { SSS: 'POINTS' } },
      { id: 'cf_p', name: 'Payout', isActive: true, outletTypeAwards: { SSS: 'PAYOUT' } },
    ]);
    const pointsRule = ruleRow({ ruleId: 'rule_cases', version: 3 }); // POINTS cf1, rate 2, CASES_SOLD
    const makePayout = (v: number) =>
      ruleRow({
        ruleId: 'rule_pay',
        version: v,
        kpiCode: 'VISIBILITY',
        attachsTo: { scope: 'program_kpi', program: 'GOLD', programCategory: null, kpiCode: 'VISIBILITY' } as never,
        output: { awardType: 'PAYOUT', fieldId: 'cf_p' } as never,
        inputs: [{ ref: 'value', kpiCode: 'VISIBILITY', type: 'number', nullAs: 'reject' }] as never,
        pipeline: [{ type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 10 }] as never,
      });
    const wire = (payoutV: number) =>
      mockEngine.getActiveForAttachment.mockImplementation((_c, _p, _pc, kpi) =>
        Promise.resolve(kpi === 'VISIBILITY' ? makePayout(payoutV) : pointsRule),
      );

    wire(1);
    const p1 = await service.previewCompute(clientAdmin, { period: '2026-02' });
    wire(2); // payout rule republished to v2 — nothing about the creditable POINTS row changed
    const p2 = await service.previewCompute(clientAdmin, { period: '2026-02' });

    // Same creditable content → SAME idempotency key (the fix): a payout-rule republish can't spawn a 2nd batch.
    expect(p1.sourceKey).toBe(p2.sourceKey);
    // Sanity: the run really did contain BOTH a creditable points row and a report-only payout row…
    const pts = p1.rows.find((r) => r.kpiCode === 'CASES_SOLD');
    const pay = p1.rows.find((r) => r.kpiCode === 'VISIBILITY');
    expect(pts).toMatchObject({ status: 'OK', awardType: 'POINTS', points: 200 });
    expect(pay).toMatchObject({ status: 'OK', awardType: 'PAYOUT', payoutRupees: 500 });
    // …and the informational ruleVersionsUsed DID change, proving the key's independence is deliberate.
    expect(p1.ruleVersionsUsed).not.toEqual(p2.ruleVersionsUsed);
  });

  it('SKIP: a reject-input rule skips when its target is missing', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    // No OutletTarget rows → target:CASES_SOLD is absent → the reject input SKIPs the row.
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({
        inputs: [
          { ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'zero' },
          { ref: 'target', source: 'target:CASES_SOLD', type: 'number', nullAs: 'reject' },
        ] as never,
      }),
    );

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0].status).toBe('SKIP');
    expect(preview.rows[0].reason).toMatch(/target/i);
    expect(preview.counts).toMatchObject({ total: 1, ok: 0, skip: 1 });
    expect(preview.totalPoints).toBe(0);
    expectNoWrite();
  });

  it('NO_RULE: an outlet with no active rule for the attachment', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1', 'SILVER')]);
    mockEngine.getActiveForAttachment.mockResolvedValue(null); // nothing governs SILVER × CASES_SOLD

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0].status).toBe('NO_RULE');
    expect(preview.counts).toMatchObject({ total: 1, noRule: 1, ok: 0 });
    expect(preview.ruleVersionsUsed).toEqual([]);
    expectNoWrite();
  });

  it('tenant scope: every input query + rule resolution is pinned to the caller clientId', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 10 } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());

    await service.previewCompute(clientAdmin, { period: '2026-02' });

    expect(mockPrisma.pointsRule.findMany.mock.calls[0][0].where.clientId).toBe('deoleo');
    expect(mockPrisma.outlet.findMany.mock.calls[0][0].where.clientId).toBe('deoleo');
    expect(mockPrisma.outletSalesRecord.findMany.mock.calls[0][0].where.clientId).toBe('deoleo');
    expect(mockPrisma.outletTarget.findMany.mock.calls[0][0].where.clientId).toBe('deoleo');
    expect(mockEngine.getActiveForAttachment.mock.calls[0][0]).toBe('deoleo'); // first arg = clientId
  });

  it('engineDisabled reflects the per-tenant pointsEngine.enabled flag', async () => {
    mockSettings.getEffectiveSettings.mockResolvedValue({
      pointsEngine: { enabled: false, directCreditEnabled: false },
    });
    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(preview.engineDisabled).toBe(true);
    expectNoWrite();
  });

  it('a program filter scopes the outlet query and echoes into the preview filter', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    const preview = await service.previewCompute(clientAdmin, { period: '2026-02', program: 'GOLD' });
    expect(mockPrisma.outlet.findMany.mock.calls[0][0].where.programName).toBe('GOLD');
    expect(preview.filter).toEqual({ program: 'GOLD', kpiCode: null });
  });

  it('a kpiCode filter pins the run to that one KPI without the active-rules discovery query', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    mockEngine.getActiveForAttachment.mockResolvedValue(null);
    await service.previewCompute(clientAdmin, { period: '2026-02', kpiCode: 'LITRES' });
    // kpiCode filter short-circuits the discovery findMany on pointsRule.
    expect(mockPrisma.pointsRule.findMany).not.toHaveBeenCalled();
    expect(mockEngine.getActiveForAttachment.mock.calls[0][3]).toBe('LITRES'); // kpiCode arg
  });

  // ── metro segment field (additive 4th segment facet) ─────────────────────────────────────
  it('loads Outlet.metro in the outlet select', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
    await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(mockPrisma.outlet.findMany.mock.calls[0][0].select.metro).toBe(true);
  });

  it('the per-outlet segment carries metro, and a metro segmentFilter restricts (null metro → withheld, like outletType null)', async () => {
    // A rule that only accrues for metro = "Metro" outlets.
    const metroRule = ruleRow({
      pipeline: [
        { type: 'segmentFilter', id: 'sf_metro', field: 'metro', allow: ['Metro'], onFail: 'zero' },
        { type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 2 },
      ] as never,
    });
    mockPrisma.outlet.findMany.mockResolvedValue([
      outletRow('O_METRO', 'GOLD', 'Metro'),
      outletRow('O_NON', 'GOLD', 'Non-Metro'),
      outletRow('O_NULL', 'GOLD', null), // outlet master didn't set metro
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O_METRO', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O_NON', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O_NULL', kpiValues: { CASES_SOLD: 100 } },
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(metroRule);

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const byCode = Object.fromEntries(preview.rows.map((r) => [r.outletCode, r]));

    // Metro outlet → the filter passes → full accrual.
    expect(byCode['O_METRO'].status).toBe('OK');
    expect(byCode['O_METRO'].points).toBe(200);
    // Non-Metro + null-metro outlets → segmentFilter withholds (onFail 'zero') → OK row paying 0,
    // the SAME mechanism/semantics as a non-matching or null outletType.
    expect(byCode['O_NON'].status).toBe('OK');
    expect(byCode['O_NON'].points).toBe(0);
    expect(byCode['O_NULL'].status).toBe('OK');
    expect(byCode['O_NULL'].points).toBe(0);
    // Only the Metro outlet contributed points.
    expect(preview.totalPoints).toBe(200);
    expectNoWrite();
  });

  it('ADDITIVE/Deoleo-safe: a rule that does not reference metro computes identically regardless of the outlet metro value', async () => {
    // Same plain rate rule; two outlets differing ONLY in metro → identical points.
    mockPrisma.outlet.findMany.mockResolvedValue([
      outletRow('O_A', 'GOLD', 'Metro'),
      outletRow('O_B', 'GOLD', null),
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O_A', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O_B', kpiValues: { CASES_SOLD: 100 } },
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow()); // plain rate, no metro usage

    const preview = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const byCode = Object.fromEntries(preview.rows.map((r) => [r.outletCode, r]));
    expect(byCode['O_A'].points).toBe(200);
    expect(byCode['O_B'].points).toBe(200); // metro is ignored by a rule that doesn't use it
  });

  // ── Wave 2: direct-credit commit ──────────────────────────────────────────────────────────
  describe('commitCompute (direct-credit)', () => {
    /** Wire a single-OK-row run (O1 × CASES_SOLD × rate 2 × 100 = 200 pts). */
    function wireOkRun() {
      mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1')]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
      mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    }

    it('refuses when the per-tenant engine is disabled (uncached gate)', async () => {
      mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: false, directCreditEnabled: true });
      await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockCredits.createBatch).not.toHaveBeenCalled();
    });

    it('refuses when Gifsy has NOT enabled direct crediting (default) — a tenant admin cannot self-enable', async () => {
      // beforeEach default: enabled:true, directCreditEnabled:false.
      wireOkRun();
      await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockCredits.createBatch).not.toHaveBeenCalled();
    });

    it('creates a PENDING points-only batch from OK rows through the existing credits rail (no direct wallet write)', async () => {
      mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
      wireOkRun();
      mockCredits.createBatch.mockResolvedValue({
        id: 'cb1', batchCode: 'CB-2026-02-001', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: 200, totalOutlets: 1,
      });

      const res = await service.commitCompute(clientAdmin, { period: '2026-02' });

      // Routed through CreditsService.createBatch with a POINTS_ENGINE source + idempotency key; pure points.
      expect(mockCredits.createBatch).toHaveBeenCalledTimes(1);
      const [, dto, source] = mockCredits.createBatch.mock.calls[0];
      expect(dto).toMatchObject({ period: '2026-02', totalOutlets: 1, totalPoints: 200, totalPayoutPaise: 0 });
      expect(dto.rows).toHaveLength(1);
      expect(dto.rows[0]).toMatchObject({ outletId: 'O1', amount: 200, awardType: 'POINTS' });
      expect(source.kind).toBe('POINTS_ENGINE');
      expect(source.key).toMatch(/^pe_[0-9a-f]{64}$/);
      expect(res).toMatchObject({ batchId: 'cb1', status: 'PENDING_CONFIRM', totalPoints: 200, idempotentHit: false });
      // The service itself NEVER moves money (money moves only on the operator's confirmBatch).
      expectNoWrite();
    });

    it('is idempotent: a run whose batch already exists reports idempotentHit (no double-credit)', async () => {
      mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
      wireOkRun();
      mockPrisma.creditBatch.findFirst.mockResolvedValue({ id: 'cb1' }); // same sourceKey already has a batch
      mockCredits.createBatch.mockResolvedValue({
        id: 'cb1', batchCode: 'CB-2026-02-001', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: 200, totalOutlets: 1,
      });

      const res = await service.commitCompute(clientAdmin, { period: '2026-02' });
      expect(res.idempotentHit).toBe(true);
    });

    it('refuses a run with no creditable (OK) rows', async () => {
      mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
      mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1', 'SILVER')]); // no rule → NO_RULE, 0 OK rows
      mockEngine.getActiveForAttachment.mockResolvedValue(null);
      await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(BadRequestException);
      expect(mockCredits.createBatch).not.toHaveBeenCalled();
    });

    it('TOCTOU: refuses to commit when the fresh run no longer matches the reviewed key', async () => {
      mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
      wireOkRun();
      await expect(
        service.commitCompute(clientAdmin, { period: '2026-02', expectedKey: 'pe_staleKeyThatWontMatch' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mockCredits.createBatch).not.toHaveBeenCalled();
    });
  });

  // ── Wave 3: pure rule simulation (authoring aid) ─────────────────────────────────────────────
  describe('simulate (authoring)', () => {
    const validDraft = {
      attachsTo: { scope: 'program_kpi', program: 'GOLD', programCategory: null, kpiCode: 'CASES_SOLD' } as never,
      output: { awardType: 'POINTS' as const, fieldId: 'cf1' },
      rounding: { mode: 'half_up' as const, scale: 0 },
      inputs: [{ ref: 'value', kpiCode: 'CASES_SOLD', type: 'number' as const, nullAs: 'reject' as const }],
      pipeline: [{ type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 2 }] as never,
    };

    it('evaluates a valid draft against a sample context and returns the trace (no DB)', () => {
      const res = service.simulate(clientAdmin, { ...validDraft, context: { achievements: { CASES_SOLD: 50 } } });
      expect(res.valid).toBe(true);
      expect(res.outcome?.status).toBe('OK');
      expect(res.outcome && 'points' in res.outcome ? res.outcome.points : null).toBe(100); // 50 × 2
      expect(res.outcome?.trace.length).toBeGreaterThan(0);
      expectNoWrite();
    });

    it('returns valid:false + errors for a malformed draft (POINTS award with fractional rounding)', () => {
      const res = service.simulate(clientAdmin, {
        ...validDraft,
        rounding: { mode: 'half_up', scale: 2 }, // POINTS must be scale 0 → invalid
        context: { achievements: { CASES_SOLD: 50 } },
      });
      expect(res.valid).toBe(false);
      expect(res.errors.length).toBeGreaterThan(0);
      expect(res.outcome).toBeUndefined();
      expectNoWrite();
    });
  });
});

// ── APPLIES-TO D5: out-of-scope (outlet, KPI) pair → SKIP with the exact owner reason ─────────────
describe('PointsComputeService — APPLIES-TO KPI scope (D5)', () => {
  let service: PointsComputeService;
  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getEffectiveSettings.mockResolvedValue({ pointsEngine: { enabled: true, directCreditEnabled: false } });
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockPrisma.kycSubmission.findMany.mockImplementation(approvedKycFindMany);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O2', kpiValues: { CASES_SOLD: 100 } },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } },
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow({ program: null, attachsTo: { scope: 'program_kpi', program: null, programCategory: null, kpiCode: 'CASES_SOLD' } as never }));
    // O1 = GOLD/Urban, O2 = SILVER/Rural (both SSS).
    mockPrisma.outlet.findMany.mockResolvedValue([
      { ...outletRow('O1', 'GOLD'), programCategory: 'Urban' },
      { ...outletRow('O2', 'SILVER'), programCategory: 'Rural' },
    ]);
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('a KPI scoped to program GOLD → the SILVER outlet is SKIP with the exact reason; GOLD computes OK', async () => {
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'CASES_SOLD', outletType: null, outletTypes: [], programs: ['gold'], subPrograms: [] },
    ]);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const o1 = p.rows.find((r) => r.outletCode === 'O1')!;
    const o2 = p.rows.find((r) => r.outletCode === 'O2')!;
    expect(o1.status).toBe('OK');
    expect(o1.points).toBe(200);
    expect(o2.status).toBe('SKIP');
    expect(o2.reason).toBe('KPI not applicable to this outlet (KPI scope)');
    expect(o2.skipKind).toBe('KPI_SCOPE');
    expect(o2.points).toBeUndefined();
    expect(p.counts).toEqual({ total: 2, ok: 1, skip: 1, error: 0, noRule: 0 });
    // The scope lookup is tenant-pinned and limited to the active KPI codes.
    expect(mockPrisma.kpiDef.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', code: { in: ['CASES_SOLD'] } });
    // The skipped pair never resolves a rule (one rule lookup for GOLD only).
    expect(mockEngine.getActiveForAttachment).toHaveBeenCalledTimes(1);
  });

  it('sub-program + legacy outletType scopes also SKIP (AND across facets)', async () => {
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'CASES_SOLD', outletType: null, outletTypes: ['SSS'], programs: [], subPrograms: ['Rural'] },
    ]);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.rows.find((r) => r.outletCode === 'O1')!.status).toBe('SKIP');
    expect(p.rows.find((r) => r.outletCode === 'O2')!.status).toBe('OK');
  });

  it('UNSCOPED KPI (Deoleo) → identical preview to a run with no KpiDef scope row at all', async () => {
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    const baseline = await service.previewCompute(clientAdmin, { period: '2026-02' });
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'CASES_SOLD', outletType: null, outletTypes: [], programs: [], subPrograms: [] },
    ]);
    const unscoped = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(unscoped).toEqual(baseline);
    expect(unscoped.rows.every((r) => r.status === 'OK')).toBe(true);
  });

  // ── audit #1: bonus inputs are masked by THEIR OWN KPI scope ─────────────────────────────
  // Attached CASES_SOLD is unscoped; the rule adds a bonus from LITRES (achievement + target:) which
  // is scoped to GOLD. The SILVER outlet has STORED LITRES values — they must read as ABSENT.
  describe('audit #1 — bonus inputs masked by their own KPI scope', () => {
  const bonusRule = () =>
    ruleRow({
      program: null,
      attachsTo: { scope: 'program_kpi', program: null, programCategory: null, kpiCode: 'CASES_SOLD' } as never,
      inputs: [
        { ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
        { ref: 'bonus', source: 'achievement:LITRES', type: 'number', nullAs: 'zero' },
        { ref: 'bt', source: 'target:LITRES', type: 'number', nullAs: 'zero' },
      ] as never,
      pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: 'value + bonus + bt' }] as never,
    });

  beforeEach(() => {
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100, LITRES: 10 } },
      { outletCode: 'O2', kpiValues: { CASES_SOLD: 100, LITRES: 10 } },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([
      { outletCode: 'O1', targetValues: { LITRES: 5 } },
      { outletCode: 'O2', targetValues: { LITRES: 5 } },
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(bonusRule());
  });

  it('an out-of-scope BONUS input KPI reads as absent (nullAs) — its stored value is never used', async () => {
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'CASES_SOLD', outletType: null, outletTypes: [], programs: [], subPrograms: [] },
      { code: 'LITRES', outletType: null, outletTypes: [], programs: ['GOLD'], subPrograms: [] },
    ]);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.rows.find((r) => r.outletCode === 'O1')!.points).toBe(115); // 100 + 10 + 5 (LITRES in scope)
    expect(p.rows.find((r) => r.outletCode === 'O2')!.points).toBe(100); // LITRES out of scope → 0 + 0
    // Scopes are loaded for EVERY referenced KPI code (active + stored keys), not only the attached one.
    const codes = mockPrisma.kpiDef.findMany.mock.calls[0][0].where.code.in as string[];
    expect([...codes].sort()).toEqual(['CASES_SOLD', 'LITRES']);
  });

  it('an out-of-scope bonus input with nullAs=reject SKIPs the row (absent, not the stored value)', async () => {
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({
        ...bonusRule(),
        inputs: [
          { ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'reject' },
          { ref: 'p', source: 'pct:LITRES', type: 'number', nullAs: 'reject' },
        ] as never,
        pipeline: [{ type: 'formula', id: 'f1', output: 'set', expr: 'value + p' }] as never,
      }),
    );
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'LITRES', outletType: 'SSS', outletTypes: [], programs: [], subPrograms: ['Urban'] },
    ]);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.rows.find((r) => r.outletCode === 'O1')!.points).toBe(300); // 100 + 200% of target
    const o2 = p.rows.find((r) => r.outletCode === 'O2')!;
    expect(o2.status).toBe('SKIP');
    expect(o2.reason).toContain('pct:LITRES');
  });

  it('UNSCOPED bonus KPIs → identical preview to no KpiDef rows (Deoleo byte-identity)', async () => {
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    const baseline = await service.previewCompute(clientAdmin, { period: '2026-02' });
    mockPrisma.kpiDef.findMany.mockResolvedValue([
      { code: 'CASES_SOLD', outletType: null, outletTypes: [], programs: [], subPrograms: [] },
      { code: 'LITRES', outletType: '', outletTypes: [], programs: [], subPrograms: [] },
    ]);
    const unscoped = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(unscoped).toEqual(baseline);
    expect(baseline.rows.every((r) => r.points === 115)).toBe(true);
  });
  });
});

describe('PointsComputeService — visibility (POSM) inputs (§3a)', () => {
  let service: PointsComputeService;
  const bajajAdmin: JwtPayload = { sub: 'u_b', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '1', name: 'BA' };
  const visConfig = { outletScope: ['SSS'], frequencyPerMonth: 1, programs: [], subPrograms: [] };

  // Unnati-style payout rule: ₹500 Metro / ₹250 Non Metro when visibility approved AND TOTAL billing ≥ 4,000.
  const unnatiRule = () =>
    ruleRow({
      ruleId: 'rule_unnati_vis',
      clientId: 'bajaj',
      kpiCode: 'TOTAL',
      attachsTo: { scope: 'program_kpi', program: null, programCategory: null, kpiCode: 'TOTAL' } as never,
      output: { awardType: 'PAYOUT', fieldId: 'cf_vis' } as never,
      inputs: [
        { ref: 'TOTAL', kpiCode: 'TOTAL', type: 'number', nullAs: 'zero' },
        { ref: 'visApproved', source: 'visibility:approved', type: 'number', nullAs: 'reject' },
        { ref: 'metro', source: 'segment:metro', type: 'enum', nullAs: 'reject', values: ['Metro', 'Non Metro'] },
      ] as never,
      pipeline: [
        { type: 'formula', id: 'f1', expr: "if(visApproved == 1 && TOTAL >= 4000, if(metro == 'Metro', 500, 250), 0)", output: 'set' },
      ] as never,
    });

  function outlet(code: string, metro: string, type = 'SSS') {
    return { ...outletRow(code, null, metro), outletType: { code: type }, ...approvedOwner(code, 'bajaj') };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getEffectiveSettings.mockResolvedValue({
      pointsEngine: { enabled: true, directCreditEnabled: false },
      visibilityConfig: visConfig,
    });
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockPrisma.kycSubmission.findMany.mockImplementation(approvedKycFindMany);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'TOTAL' }]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf_vis', name: 'Visibility Payout', isActive: true, outletTypeAwards: { SSS: 'PAYOUT', WS: 'PAYOUT' } },
    ]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'M1', kpiValues: { TOTAL: 5000 } },
      { outletCode: 'N1', kpiValues: { TOTAL: 4000 } },
      { outletCode: 'L1', kpiValues: { TOTAL: 3999 } },
      { outletCode: 'P1', kpiValues: { TOTAL: 9000 } },
      { outletCode: 'W1', kpiValues: { TOTAL: 9000 } },
    ]);
    const computeOutlets = [
      { ...outlet('M1', 'Metro'), programName: 'GOLD' }, outlet('N1', 'Non Metro'), outlet('L1', 'Metro'), outlet('P1', 'Metro'), outlet('W1', 'Metro', 'WS'),
    ];
    // outlet.findMany serves BOTH the compute universe and the per-window visibility universe (filters on outletType).
    mockPrisma.outlet.findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve(
        'outletType' in args.where
          ? [{ outletCode: 'M1' }, { outletCode: 'N1' }, { outletCode: 'L1' }, { outletCode: 'P1' }]
          : computeOutlets.filter((o) => !args.where.programName || o.programName === args.where.programName),
      ),
    );
    // Old-app go-live lookups: portal live long before the month, no imported captures.
    mockPrisma.$queryRaw.mockImplementation((q: { strings?: string[] }) =>
      Promise.resolve((q.strings ?? []).join('?').includes('MIN(') ? [{ goLive: new Date('2026-01-01T00:00:00.000Z') }] : []),
    );
    mockPrisma.auditLog.create.mockResolvedValue({});
    mockPrisma.auditLog.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([
      { windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'M1', outletType: { code: 'SSS' } } },
      { windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'N1', outletType: { code: 'SSS' } } },
      { windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'L1', outletType: { code: 'SSS' } } },
      { windowKey: '2026-10-P1', status: 'SUBMITTED', outlet: { outletCode: 'P1', outletType: { code: 'SSS' } } }, // waiting
    ]);
    mockEngine.getActiveForAttachment.mockResolvedValue(unnatiRule());
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('Unnati payout: Metro ₹500 · Non Metro ₹250 · below 4,000 ₹0 · waiting review ₹0 · out of scope ₹0 (loud)', async () => {
    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10' });
    const by = new Map(preview.rows.map((r) => [r.outletCode, r]));
    expect(by.get('M1')).toMatchObject({ status: 'OK', payoutRupees: 500 });
    expect(by.get('N1')).toMatchObject({ status: 'OK', payoutRupees: 250 });
    expect(by.get('L1')).toMatchObject({ status: 'OK', payoutRupees: 0 });
    expect(by.get('P1')).toMatchObject({ status: 'OK', payoutRupees: 0 });
    expect(by.get('P1')!.visibility).toMatchObject({ approved: 0, waitingWindows: 1, scope: 'IN_SCOPE' });
    expect(by.get('P1')!.explanation).toMatch(/0 of 1 window approved \(1 waiting for review\)/);
    expect(by.get('W1')).toMatchObject({ status: 'OK', payoutRupees: 0 });
    expect(by.get('W1')!.visibility).toMatchObject({ approved: 0, inScope: 0, scope: 'NOT_IN_SCOPE' });
    expect(by.get('W1')!.explanation).toMatch(/not in visibility scope \(outlet type WS/);
    expect(by.get('M1')!.explanation).toMatch(/^Visibility 2026-10: 1 of 1 window approved → approved=1 · /);
    expect(preview.totalPayoutRupees).toBe(750);
    expect(preview.visibility).toMatchObject({
      month: '2026-10', mode: 'PHOTO_APPROVAL', available: true, outletsApproved: 3, outletsWithData: 4,
      outletsWaitingReview: 1, outletsOpenWindow: 0, outletsPending: 1,
    });
    // Loaded ONCE for the whole run (not per outlet) and tenant-scoped.
    expect(mockPrisma.visibilityCapture.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where.clientId).toBe('bajaj');
    expect(mockTenant.resolveVisibilityEnabled).toHaveBeenCalledTimes(1);
  });

  it('a rule WITHOUT visibility inputs never touches visibility (Deoleo / existing rules unchanged)', async () => {
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({
        kpiCode: 'TOTAL',
        attachsTo: { scope: 'program_kpi', program: null, programCategory: null, kpiCode: 'TOTAL' } as never,
        output: { awardType: 'PAYOUT', fieldId: 'cf_vis' } as never,
        inputs: [{ ref: 'value', kpiCode: 'TOTAL', type: 'number', nullAs: 'reject' }] as never,
      }),
    );
    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10' });
    expect(preview.visibility).toBeUndefined();
    expect(preview.rows.every((r) => r.visibility === undefined)).toBe(true);
    expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.outletVisibilityRecord.findMany).not.toHaveBeenCalled();
    expect(mockTenant.resolveVisibilityEnabled).not.toHaveBeenCalled();
    expect(mockTenant.resolveVisibilityCaptureMode).not.toHaveBeenCalled();
  });

  it('visibility switched off → inputs absent → reject SKIPs every row WITH the reason (never a silent 0)', async () => {
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10' });
    expect(preview.rows.every((r) => r.status === 'SKIP')).toBe(true);
    expect(preview.rows[0].reason).toMatch(/visApproved \(visibility:approved\).*Visibility is switched off/);
    expect(preview.visibility).toMatchObject({ available: false });
    expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
  });

  it('AMOUNT_UPLOAD tenant: the uploaded APPROVED status for the month drives visibilityApproved', async () => {
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
    mockPrisma.outletVisibilityRecord.findMany.mockResolvedValue([
      { outletCode: 'M1', status: 'APPROVED' },
      { outletCode: 'N1', status: 'UNDER_REVIEW' },
    ]);
    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10' });
    const by = new Map(preview.rows.map((r) => [r.outletCode, r]));
    expect(by.get('M1')).toMatchObject({ status: 'OK', payoutRupees: 500 });
    expect(by.get('N1')).toMatchObject({ status: 'OK', payoutRupees: 0 });
    expect(by.get('P1')!.visibility).toMatchObject({ scope: 'NO_RECORD', approved: 0 });
    expect(mockPrisma.outletVisibilityRecord.findMany).toHaveBeenCalledWith({
      where: { clientId: 'bajaj', month: '2026-10' },
      select: { outletCode: true, status: true },
    });
    expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
  });

  it('PENDING gate: commit is refused until the admin accepts the pending outlet count; the acceptance is audited', async () => {
    // A POINTS rule gated on visibility so commit has creditable rows.
    mockEngine.getActiveForAttachment.mockResolvedValue(
      ruleRow({
        clientId: 'bajaj',
        kpiCode: 'TOTAL',
        attachsTo: { scope: 'program_kpi', program: null, programCategory: null, kpiCode: 'TOTAL' } as never,
        inputs: [
          { ref: 'value', kpiCode: 'TOTAL', type: 'number', nullAs: 'zero' },
          { ref: 'vis', source: 'visibility:approved', type: 'number', nullAs: 'reject' },
        ] as never,
        pipeline: [
          { type: 'gate', id: 'g', when: { op: 'eq', left: { var: 'vis' }, right: { lit: 1 } }, onFail: 'zero' },
          { type: 'rate', id: 'r', measure: { var: 'value' }, rate: 1 },
        ] as never,
      }),
    );
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS', WS: 'POINTS' } },
    ]);
    mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
    mockCredits.createBatch.mockResolvedValue({ id: 'b1', batchCode: 'CB-1', status: 'PENDING_CONFIRM', period: '2026-10', totalPoints: 1, totalOutlets: 1 });

    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10' });
    const key = preview.visibility!.pendingKey;
    expect(key).toMatch(/^vp_/);
    expect(preview.visibility!.waitingOutletCodes).toEqual(['P1']);

    await expect(service.commitCompute(bajajAdmin, { period: '2026-10' })).rejects.toThrow(/1 outlet will read visibility = NOT approved/);
    // A key for a DIFFERENT pending outlet set is refused (the set changed since acceptance).
    await expect(
      service.commitCompute(bajajAdmin, { period: '2026-10', acceptVisibilityPendingKey: 'vp_other' }),
    ).rejects.toThrow(/outlets with pending visibility changed since you accepted/);
    expect(mockCredits.createBatch).not.toHaveBeenCalled();

    await service.commitCompute(bajajAdmin, { period: '2026-10', acceptVisibilityPendingKey: key });
    expect(mockCredits.createBatch).toHaveBeenCalledTimes(1);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'APPROVE',
        entityType: 'POINTS_ENGINE_VISIBILITY_PENDING_ACCEPTED',
        entityId: 'b1',
        actorId: 'u_b',
        metadata: expect.objectContaining({
          outletsPending: 1, outletsWaitingReview: 1, route: 'commit', period: '2026-10', pendingKey: key,
          waitingOutletCodes: ['P1'], openOutletCodes: [], outletCodesCapped: false,
        }),
      }),
    });

    // Idempotent repeat (same batch, acceptance already recorded) → NO second audit row.
    mockPrisma.creditBatch.findFirst.mockResolvedValue({ id: 'b1' });
    mockPrisma.auditLog.findFirst.mockResolvedValue({ id: 'a1' });
    const again = await service.commitCompute(bajajAdmin, { period: '2026-10', acceptVisibilityPendingKey: key });
    expect(again.idempotentHit).toBe(true);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);

    // The audit write failing AFTER the batch exists never turns the commit into a 500; a repeat retries it.
    mockPrisma.auditLog.findFirst.mockResolvedValue(null);
    mockPrisma.auditLog.create.mockRejectedValueOnce(new Error('db blip'));
    await expect(service.commitCompute(bajajAdmin, { period: '2026-10', acceptVisibilityPendingKey: key })).resolves.toMatchObject({ batchId: 'b1' });
    await service.commitCompute(bajajAdmin, { period: '2026-10', acceptVisibilityPendingKey: key });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(3); // 1st ok, 2nd failed (logged), 3rd retried ok
  });

  it('preview figures cover only the run: a program filter excludes other programmes’ outlets from the pending set', async () => {
    // Only M1 is in programme GOLD; P1 (waiting for review) is outside the run → nothing pending for THIS run.
    const preview = await service.previewCompute(bajajAdmin, { period: '2026-10', program: 'GOLD' });
    expect(preview.rows.map((r) => r.outletCode)).toEqual(['M1']);
    expect(preview.visibility).toMatchObject({ outletsWithData: 1, outletsApproved: 1, outletsPending: 0, pendingKey: '' });
  });

  it('assertVisibilityPendingAccepted: nothing pending / no visibility → no gate', () => {
    const base = { period: '2026-10', rows: [] } as never;
    expect(() => PointsComputeService.assertVisibilityPendingAccepted(base, null)).not.toThrow();
    expect(() =>
      PointsComputeService.assertVisibilityPendingAccepted(
        { period: '2026-10', visibility: { available: true, outletsPending: 0 } } as never,
        null,
      ),
    ).not.toThrow();
  });

  it('simulate: rejects impossible visibility test values', () => {
    const r = unnatiRule();
    const sim = (visibility: Record<string, number>) =>
      service.simulate(bajajAdmin, {
        attachsTo: r.attachsTo as never, output: r.output as never, rounding: r.rounding as never,
        inputs: r.inputs, pipeline: r.pipeline,
        context: { achievements: { TOTAL: 4500 }, segment: { metro: 'Metro' }, visibility },
      });
    expect(sim({ approved: 2 }).errors.join(' ')).toMatch(/must be 0 or 1/);
    expect(sim({ approved: 1, approvedWindows: 3, windows: 2 }).errors.join(' ')).toMatch(/cannot be more than/);
    expect(sim({ approvedWindows: -1 }).errors.join(' ')).toMatch(/whole number/);
    expect(sim({ approvedWindows: 1.5 }).errors.join(' ')).toMatch(/whole number/);
    expect(sim({ approved: 0, approvedWindows: 1, windows: 1 }).errors.join(' ')).toMatch(/exactly when/);
    expect(sim({ inScope: 0, approved: 1, approvedWindows: 1, windows: 1 }).errors.join(' ')).toMatch(/outside the visibility programme/);
    // The REAL out-of-scope shape: inScope 0, approved 0, approvedWindows 0, windows = the month's count → accepted.
    expect(sim({ inScope: 0, approved: 0, approvedWindows: 0, windows: 2 }).valid).toBe(true);
    expect(sim({ approved: 1, approvedWindows: 2, windows: 2, inScope: 1 }).valid).toBe(true);
  });

  it('simulate: accepts test visibility values and echoes the ones the rule read', () => {
    const r = unnatiRule();
    const res = service.simulate(bajajAdmin, {
      attachsTo: r.attachsTo as never,
      output: r.output as never,
      rounding: r.rounding as never,
      inputs: r.inputs,
      pipeline: r.pipeline,
      context: { achievements: { TOTAL: 4500 }, segment: { metro: 'Non Metro' }, visibility: { approved: 1 } },
    });
    expect(res.valid).toBe(true);
    expect(res.outcome).toMatchObject({ status: 'OK', points: 250 });
    expect(res.visibilityUsed).toEqual([{ ref: 'visApproved', source: 'visibility:approved', value: 1 }]);
    // Blank test value → absent → reject → SKIP (the same nullAs as real compute).
    const blank = service.simulate(bajajAdmin, {
      attachsTo: r.attachsTo as never, output: r.output as never, rounding: r.rounding as never,
      inputs: r.inputs, pipeline: r.pipeline,
      context: { achievements: { TOTAL: 4500 }, segment: { metro: 'Metro' } },
    });
    expect(blank.outcome?.status).toBe('SKIP');
    expect(blank.visibilityUsed).toEqual([{ ref: 'visApproved', source: 'visibility:approved', value: null }]);
  });
});

// ── KYC GATE (owner 2026-12-02 — platform-wide, always on): only payable outlets are paid ─────────────────────────
describe('PointsComputeService — KYC gate (isPartnerPayable)', () => {
  let service: PointsComputeService;
  const t0 = new Date('2026-01-01T00:00:00.000Z');
  const t1 = new Date('2026-01-05T00:00:00.000Z');
  const sub = (partnerId: string, status: string, createdAt = t0, updatedAt = createdAt) => ({
    id: `k_${partnerId}_${status}`, partnerId, status, createdAt, updatedAt,
  });
  const owner = (code: string, partner: Partial<{ clientId: string; isActive: boolean; deletedAt: Date | null }> = {}) => ({
    partnerId: `p_${code}`,
    partner: { clientId: 'deoleo', isActive: true, deletedAt: null, ...partner },
  });

  // OK  = approved + active · NP = no partner · PE = pending ASM · RK = re-KYC after an approval · RJ = rejected
  // IN  = approved but owner inactive · DL = approved but owner deleted · XT = partner of ANOTHER tenant (approved)
  const outlets = () => [
    { ...outletRow('OK'), ...owner('OK') },
    { ...outletRow('NP'), partnerId: null, partner: null },
    { ...outletRow('PE'), ...owner('PE') },
    { ...outletRow('RK'), ...owner('RK') },
    { ...outletRow('RJ'), ...owner('RJ') },
    { ...outletRow('IN'), ...owner('IN', { isActive: false }) },
    { ...outletRow('DL'), ...owner('DL', { deletedAt: t1 }) },
    { ...outletRow('XT'), ...owner('XT', { clientId: 'bajaj' }) },
  ];
  const subs = [
    sub('p_OK', 'APPROVED'),
    sub('p_PE', 'PENDING_ASM_APPROVAL'),
    sub('p_RK', 'APPROVED', t0),
    sub('p_RK', 'RE_KYC_REQUIRED', t1), // the LATEST submission wins → not payable
    sub('p_RJ', 'REJECTED'),
    sub('p_IN', 'APPROVED'),
    sub('p_DL', 'APPROVED'),
    sub('p_XT', 'APPROVED'),
  ];
  const CODES = ['OK', 'NP', 'PE', 'RK', 'RJ', 'IN', 'DL', 'XT'];

  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getEffectiveSettings.mockResolvedValue({ pointsEngine: { enabled: true, directCreditEnabled: false } });
    mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockPrisma.outlet.findMany.mockResolvedValue(outlets());
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue(CODES.map((c) => ({ outletCode: c, kpiValues: { CASES_SOLD: 100 } })));
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.creditField.findMany.mockResolvedValue([
      { id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } },
      { id: 'cf_p', name: 'Payout', isActive: true, outletTypeAwards: { SSS: 'PAYOUT' } },
    ]);
    // Honour the tenant filter like the DB would (a partner of another tenant has no visible submission).
    mockPrisma.kycSubmission.findMany.mockImplementation((args: { where: { partnerId: { in: string[] } } }) =>
      Promise.resolve(subs.filter((s) => args.where.partnerId.in.includes(s.partnerId) && s.partnerId !== 'p_XT')),
    );
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    mockPrisma.creditBatch.findFirst.mockResolvedValue(null);
    mockPrisma.creditBatch.count.mockResolvedValue(0);
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('only the approved + active outlet stays OK; every other one is SKIP KYC_NOT_APPROVED with a plain reason', async () => {
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const by = new Map(p.rows.map((r) => [r.outletCode, r]));
    expect(by.get('OK')).toMatchObject({ status: 'OK', points: 200 });
    expect(by.get('OK')!.skipKind).toBeUndefined();
    const expected: Record<string, string> = {
      NP: 'KYC not approved (no KYC submitted)',
      PE: 'KYC not approved (awaiting ASM approval)',
      RK: 'KYC not approved (re-KYC required)',
      RJ: 'KYC not approved (rejected)',
      IN: 'Outlet owner account inactive',
      DL: 'Outlet owner account removed',
      XT: 'Outlet owner belongs to another client', // another client's partner — never payable, never queried
    };
    for (const [code, reason] of Object.entries(expected)) {
      const r = by.get(code)!;
      expect(r.status).toBe('SKIP');
      expect(r.skipKind).toBe('KYC_NOT_APPROVED');
      expect(r.reason).toBe(`${reason} — not paid for Feb 2026; the rule would have paid 200 pts`);
      expect(r.withheldAmount).toBe(200);
      expect(r.points).toBeUndefined();
      expect(r.explanation).toBeUndefined();
      // Award type / field / rule identity are KEPT (the row stays in its report).
      expect(r).toMatchObject({ awardType: 'POINTS', fieldId: 'cf1', fieldName: 'Q1 Reward', ruleId: 'rule_cases', ruleVersion: 3 });
    }
    expect(p.counts).toEqual({ total: 8, ok: 1, skip: 7, error: 0, noRule: 0 });
    expect(p.totalPoints).toBe(200);
    expect(p.kycExcluded).toEqual({
      outlets: 7,
      rows: 7,
      codes: ['DL', 'IN', 'NP', 'PE', 'RJ', 'RK', 'XT'],
      byReason: [
        { reason: 'KYC not approved (awaiting ASM approval)', outlets: 1 },
        { reason: 'KYC not approved (no KYC submitted)', outlets: 1 },
        { reason: 'KYC not approved (re-KYC required)', outlets: 1 },
        { reason: 'KYC not approved (rejected)', outlets: 1 },
        { reason: 'Outlet owner account inactive', outlets: 1 },
        { reason: 'Outlet owner account removed', outlets: 1 },
        { reason: 'Outlet owner belongs to another client', outlets: 1 },
      ],
      withheldPoints: 1400,
      withheldPayoutRupees: 0,
    });
    // Export / direct-credit mapping: only the payable outlet.
    expect(PointsComputeService.mapPreviewToUploadRows(p).map((r) => r.outletId)).toEqual(['OK']);
    expectNoWrite();
  });

  it('ONE batched, tenant-scoped KYC query for the whole run (no N+1); another tenant partner is never queried', async () => {
    await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(mockPrisma.kycSubmission.findMany).toHaveBeenCalledTimes(1);
    const where = mockPrisma.kycSubmission.findMany.mock.calls[0][0].where;
    expect(where.partner).toEqual({ clientId: 'deoleo' });
    expect([...where.partnerId.in].sort()).toEqual(['p_DL', 'p_IN', 'p_OK', 'p_PE', 'p_RJ', 'p_RK']);
    // The outlet query loads the partner facts in the same single query.
    const sel = mockPrisma.outlet.findMany.mock.calls[0][0].select;
    expect(sel.partnerId).toBe(true);
    expect(sel.partner).toEqual({ select: { clientId: true, isActive: true, deletedAt: true } });
  });

  it('sourceKey equals a run containing ONLY the payable outlet (withheld rows never enter the key)', async () => {
    const gated = await service.previewCompute(clientAdmin, { period: '2026-02' });
    mockPrisma.outlet.findMany.mockResolvedValue([outlets()[0]]);
    const onlyOk = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(gated.sourceKey).toBe(onlyOk.sourceKey);
    expect(gated.payoutKey).toBe(onlyOk.payoutKey);
    expect(onlyOk.kycExcluded).toBeUndefined(); // absent when nothing was withheld
  });

  it('PAYOUT rule: withheld rows keep awardType/field/rule (payout report), totals + payoutKey exclude them', async () => {
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow({ output: { awardType: 'PAYOUT', fieldId: 'cf_p' } as never }));
    const gated = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const pe = gated.rows.find((r) => r.outletCode === 'PE')!;
    expect(pe).toMatchObject({ status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'cf_p', ruleId: 'rule_cases', ruleVersion: 3 });
    expect(pe.payoutRupees).toBeUndefined();
    expect(pe.reason).toBe('KYC not approved (awaiting ASM approval) — not paid for Feb 2026; the rule would have paid ₹200');
    expect(pe.withheldAmount).toBe(200);
    expect(gated.totalPayoutRupees).toBe(200);
    expect(gated.kycExcluded).toMatchObject({ outlets: 7, withheldPoints: 0, withheldPayoutRupees: 1400 });
    mockPrisma.outlet.findMany.mockResolvedValue([outlets()[0]]);
    const onlyOk = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(gated.payoutKey).toBe(onlyOk.payoutKey);
  });

  it('a config ERROR / rule SKIP / NO_RULE row of a non-payable outlet keeps its own diagnostic (not relabelled)', async () => {
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'PE', kpiValues: {} }]); // reject input → rule SKIP
    mockPrisma.outlet.findMany.mockResolvedValue([outlets()[2]]);
    const skip = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(skip.rows[0].status).toBe('SKIP');
    expect(skip.rows[0].skipKind).toBeUndefined();
    expect(skip.kycExcluded).toBeUndefined();

    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'PE', kpiValues: { CASES_SOLD: 100 } }]);
    mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'cf1', name: 'Q1 Reward', isActive: false, outletTypeAwards: { SSS: 'POINTS' } }]);
    const err = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(err.rows[0].status).toBe('ERROR');
    expect(err.rows[0].reason).toMatch(/inactive/);

    mockEngine.getActiveForAttachment.mockResolvedValue(null);
    const noRule = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(noRule.rows[0].status).toBe('NO_RULE');
  });

  it('audit M2: an OK row that paid 0 for a non-payable outlet withholds nothing — stays OK (reason prefixed), not counted', async () => {
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'PE', kpiValues: { CASES_SOLD: 0 } }]);
    mockPrisma.outlet.findMany.mockResolvedValue([outlets()[2]]);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.rows[0]).toMatchObject({ status: 'OK', points: 0, reason: 'KYC not approved (awaiting ASM approval) — the rule paid 0' });
    expect(p.rows[0].skipKind).toBeUndefined();
    expect(p.kycExcluded).toBeUndefined();
    expect(PointsComputeService.mapPreviewToUploadRows(p).filter((r) => r.amount > 0)).toHaveLength(0);
  });

  it('no outlets → no KYC query at all', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(mockPrisma.kycSubmission.findMany).not.toHaveBeenCalled();
  });

  it('direct credit: the batch holds ONLY the payable outlet', async () => {
    mockCredits.createBatch.mockResolvedValue({
      id: 'cb1', batchCode: 'CB-2026-02-001', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: 200, totalOutlets: 1,
    });
    await service.commitCompute(clientAdmin, { period: '2026-02' });
    const [, dto] = mockCredits.createBatch.mock.calls[0];
    expect(dto).toMatchObject({ totalOutlets: 1, totalPoints: 200 });
    expect(dto.rows.map((r: { outletId: string }) => r.outletId)).toEqual(['OK']);
  });

  it('direct credit: a run where NO outlet is payable is refused (nothing creditable), no batch', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue(outlets().slice(1));
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(BadRequestException);
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });
});

// ── PAY A PERIOD ONCE (owner 2026-12-02): direct credit is REFUSED when the period was already paid ─────────────────
describe('PointsComputeService — pay a period once (direct credit)', () => {
  let service: PointsComputeService;
  const engineBatch = (over: Record<string, unknown> = {}) => ({
    id: 'b0', batchCode: 'CB-2026-02-001', status: 'CONFIRMED', uploadedBy: 'u_ops', createdAt: new Date('2026-03-02T06:00:00Z'),
    sourceKey: 'pe_older_run', rows: [{ outletId: 'O1', fieldId: 'cf1', amount: 150 }], ...over,
  });
  const wire = (o: { batches?: unknown[]; records?: unknown[]; reversals?: unknown[] }) => {
    mockPrisma.creditBatch.findMany.mockImplementation((a: { where: { sourceKind?: string } }) =>
      Promise.resolve(a.where.sourceKind !== undefined ? o.batches ?? [] : []),
    );
    mockPrisma.auditLog.findMany.mockImplementation((a: { where: { entityType: string } }) =>
      Promise.resolve(a.where.entityType === 'POINTS_ENGINE_RELEASE' ? o.records ?? [] : []),
    );
    mockPrisma.creditReversal.findMany.mockResolvedValue(o.reversals ?? []);
    mockPrisma.user.findMany.mockResolvedValue([{ id: 'u_ops', name: 'Ops Person' }]);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getEffectiveSettings.mockResolvedValue({ pointsEngine: { enabled: true, directCreditEnabled: true } });
    mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockPrisma.outlet.findMany.mockResolvedValue([outletRow('O1'), outletRow('O2')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O2', kpiValues: { CASES_SOLD: 50 } },
    ]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.kycSubmission.findMany.mockImplementation(approvedKycFindMany);
    mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    mockPrisma.creditBatch.findFirst.mockResolvedValue(null);
    mockPrisma.creditBatch.count.mockResolvedValue(0);
    mockCredits.createBatch.mockResolvedValue({ id: 'b9', batchCode: 'CB-2026-02-009', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: 300, totalOutlets: 2 });
    wire({});
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('REFUSED (409) when an earlier engine batch of the period exists — names batch, date, who', async () => {
    wire({ batches: [engineBatch()] });
    const err = await service.commitCompute(clientAdmin, { period: '2026-02' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(
      'Feb 2026 has already been paid by credit batch CB-2026-02-001 (in-portal credit, created on 2 Mar 2026 by Ops Person, confirmed). ' +
        'A period is paid only once, so this in-portal credit is refused. Only a batch reversed in full (every outlet) in Credits & Payouts frees the period.',
    );
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });

  it('STRICT: an earlier batch that paid OTHER outlets still locks the period (no remainder / top-up run)', async () => {
    wire({ batches: [engineBatch({ rows: [{ outletId: 'O7', fieldId: 'cf1', amount: 150 }] })] });
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(ConflictException);
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });

  it('STRICT: a FILTERED run is never released — 400 with the page words, before any compute', async () => {
    const err = await service.commitCompute(clientAdmin, { period: '2026-02', program: 'GOLD' }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('To pay a period, run it for all programmes and KPIs at once — a period is paid only once.');
    await expect(service.commitCompute(clientAdmin, { period: '2026-02', kpiCode: 'CASES_SOLD' })).rejects.toBeInstanceOf(BadRequestException);
    expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });

  it('a client admin sees Gifsy staff as "Gifsy team" in the refusal', async () => {
    wire({ batches: [engineBatch({ uploadedBy: 'g_staff' })] });
    mockPrisma.user.findMany.mockResolvedValue([{ id: 'g_staff', name: 'Neha', role: 'GIFSY_STAFF' }]);
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toThrow(/created on 2 Mar 2026 by Gifsy team, confirmed/);
  });

  it('REFUSED when an earlier credit-upload file / payout report WITHHELD an outlet for KYC (lost for the period)', async () => {
    wire({ records: [{ id: 'r1', actorId: 'u_ops', createdAt: new Date('2026-03-02T06:00:00Z'), metadata: { clientId: 'deoleo', route: 'creditUpload', key: 'pe_x', paid: { cf1: ['O9'] }, withheld: { cf1: ['O2'] } } }] });
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toThrow(
      /Feb 2026 has already been paid by the credit-upload file prepared on 2 Mar 2026 by Ops Person\..*1 outlet of this run \(O2\) was held back for KYC by that release — not paid for Feb 2026, ever\./,
    );
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });

  it('ALLOWED when the earlier batch was reversed in full; NOT when the reversal left a shortfall settled off-platform (audit M1)', async () => {
    wire({ batches: [engineBatch()], reversals: [{ batchId: 'b0', outletId: 'O1', fieldId: 'cf1', approvedPaise: 150n, shortfallPaise: 0n }] });
    await service.commitCompute(clientAdmin, { period: '2026-02' });
    expect(mockCredits.createBatch).toHaveBeenCalledTimes(1);

    wire({ batches: [engineBatch()], reversals: [{ batchId: 'b0', outletId: 'O1', fieldId: 'cf1', approvedPaise: 150n, shortfallPaise: 20n }] });
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(ConflictException);
    expect(mockCredits.createBatch).toHaveBeenCalledTimes(1);
  });

  it('the identical run (same sourceKey) stays an idempotent re-commit, never a refusal', async () => {
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    wire({ batches: [engineBatch({ sourceKey: p.sourceKey, rows: [{ outletId: 'O1', fieldId: 'cf1', amount: 200 }, { outletId: 'O2', fieldId: 'cf1', amount: 100 }] })] });
    mockPrisma.creditBatch.findFirst.mockResolvedValue({ id: 'b0' });
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).resolves.toMatchObject({ idempotentHit: true });
  });

  it('the guard runs INSIDE createBatch (per-period lock) and the release is recorded with the batch, in the same tx', async () => {
    const tx = { ...mockPrisma };
    mockCredits.createBatch.mockImplementation(async (_u, _dto, source) => {
      await source.guard(tx);
      const b = { id: 'b9', batchCode: 'CB-2026-02-009', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: 300, totalOutlets: 2 };
      await source.onCreated(tx, b);
      return b;
    });
    await service.commitCompute(clientAdmin, { period: '2026-02' });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityType: 'POINTS_ENGINE_RELEASE', entityId: 'deoleo:2026-02',
          metadata: expect.objectContaining({ route: 'directCredit', batchId: 'b9', batchCode: 'CB-2026-02-009', paid: { cf1: ['O1', 'O2'] } }),
        }),
      }),
    );
    // A batch that appeared between the early check and the lock (concurrent commit) → refused inside the lock.
    let calls = 0;
    mockPrisma.creditBatch.findMany.mockImplementation((a: { where: { sourceKind?: string } }) =>
      Promise.resolve(a.where.sourceKind !== undefined && calls++ > 0 ? [engineBatch()] : []),
    );
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('voidRelease is GIFSY ADMIN only', () => {
    expect(() => service.voidRelease(clientAdmin, 'r1', 'never uploaded anywhere')).toThrow(ForbiddenException);
  });
});

// ── audit L1: a non-payable outlet's pending visibility never forces the acceptance ───────────────────────────────
describe('PointsComputeService — KYC gate × visibility pending (audit L1)', () => {
  it('summarizeVisibility leaves not-payable outlets out of the pending set / key (still counted with data)', () => {
    const facts = (waiting: number, open: number) => ({ approved: 0, approvedWindows: 0, windows: 1, inScope: 1, scope: 'IN_SCOPE', waitingWindows: waiting, openWindows: open, excludedApprovals: { olderFrequency: 0, notInProgramme: 0 }, note: '' });
    const data = {
      month: '2026-10', mode: 'PHOTO_APPROVAL', available: true, windows: 1, openWindowsInMonth: 0,
      byOutlet: new Map([['A', facts(1, 0)], ['B', facts(0, 1)]]),
      countedOutsideByOutlet: new Map(), excludedByOutlet: new Map(),
    } as unknown as Parameters<typeof summarizeVisibility>[0];
    const all = summarizeVisibility(data);
    expect(all.outletsPending).toBe(2);
    const gated = summarizeVisibility(data, undefined, new Set(['B']));
    expect(gated).toMatchObject({ outletsPending: 1, outletsWaitingReview: 1, outletsOpenWindow: 0, outletsWithData: 2, openOutletCodes: [] });
    expect(gated.pendingKey).not.toBe(all.pendingKey);
  });
});

describe('PointsComputeService — returns exceeded sales (negative rate points, owner 2026-12-21)', () => {
  let service: PointsComputeService;
  const payable = (code: string) => outletRow(code);
  const notPayable = (code: string) => ({ ...outletRow(code), partnerId: null, partner: null });
  /** O1 +100 cases, O2 −10 cases, O3 −4 cases (not payable) → rate 2: +200 / −20 / −8. */
  function wire(allowNegativeRatePoints: boolean | undefined, uploadDeductions = true) {
    mockSettings.getPointsEngineAllowNegativeRatePointsUncached.mockResolvedValue(allowNegativeRatePoints === true);
    mockSettings.getCreditUploadNegativeDeductionsUncached.mockResolvedValue(uploadDeductions);
    mockPrisma.salesKpiDefinition.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockSettings.getEffectiveSettings.mockResolvedValue({
      pointsEngine: { enabled: true, directCreditEnabled: true, ...(allowNegativeRatePoints !== undefined ? { allowNegativeRatePoints } : {}) },
    });
    mockPrisma.outlet.findMany.mockResolvedValue([payable('O1'), payable('O2'), notPayable('O3')]);
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
      { outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } },
      { outletCode: 'O2', kpiValues: { CASES_SOLD: -10 } },
      { outletCode: 'O3', kpiValues: { CASES_SOLD: -4 } },
    ]);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings.getPointsEngineFlagsUncached.mockResolvedValue({ enabled: true, directCreditEnabled: true });
    mockPrisma.pointsRule.findMany.mockResolvedValue([{ kpiCode: 'CASES_SOLD' }]);
    mockPrisma.outletTarget.findMany.mockResolvedValue([]);
    mockPrisma.kpiDef.findMany.mockResolvedValue([]);
    mockPrisma.kycSubmission.findMany.mockImplementation(approvedKycFindMany);
    mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'cf1', name: 'Q1 Reward', isActive: true, outletTypeAwards: { SSS: 'POINTS' } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow());
    mockPrisma.creditBatch.findFirst.mockResolvedValue(null);
    mockPrisma.creditBatch.count.mockResolvedValue(0);
    mockPrisma.creditBatch.findMany.mockResolvedValue([]);
    mockPrisma.auditLog.findMany.mockResolvedValue([]);
    mockCredits.createBatch.mockImplementation(async (_u: unknown, dto: { totalPoints: number; totalOutlets: number }) => ({
      id: 'cb1', batchCode: 'CB-2026-02-001', status: 'PENDING_CONFIRM', period: '2026-02', totalPoints: dto.totalPoints, totalOutlets: dto.totalOutlets,
    }));
    service = new PointsComputeService(
      mockPrisma as unknown as PrismaService,
      mockEngine as unknown as PointsEngineService,
      mockSettings as unknown as TenantSettingsService,
      mockCredits as unknown as CreditsService,
      mockTenant as unknown as TenantService,
    );
  });

  it('setting OFF (absent): negative measures are held at 0 with the reason; no deductions; key identical to a run without them', async () => {
    wire(undefined);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const by = new Map(p.rows.map((r) => [r.outletCode, r]));
    expect(by.get('O1')).toMatchObject({ status: 'OK', points: 200 });
    expect(by.get('O1')!.returns).toBeUndefined();
    expect(by.get('O2')).toMatchObject({ status: 'OK', points: 0, returns: 'HELD_AT_ZERO', reason: 'Held at 0 — returns exceeded sales' });
    expect(by.get('O2')!.returnsWouldBe).toBeUndefined(); // OFF tenants see only the reason (surfaces #10)
    expect(p.totalPoints).toBe(200);
    expect(p.deductions).toBeUndefined();
    expect(p.allowNegativeRatePoints).toBeUndefined();
    expect(p.heldAtZero).toEqual({ rows: 2, outlets: 2, pointsNotDeducted: 0, payoutRupeesNotDeducted: 0 });
    // cached OFF → no uncached switch read (byte-identical query set for OFF tenants)
    expect(mockSettings.getPointsEngineAllowNegativeRatePointsUncached).not.toHaveBeenCalled();
    // the returns-measure KPIs are only the Sales-Import AMOUNT / QUANTITY definitions
    expect(mockPrisma.salesKpiDefinition.findMany).toHaveBeenCalledWith({
      where: { clientId: 'deoleo', enabled: true, measure: { in: ['AMOUNT', 'QUANTITY'] } },
      select: { kpiCode: true },
    });
    // The credit key is the same as for a run whose negative outlets bought nothing (held rows credit nothing).
    mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { CASES_SOLD: 100 } }]);
    mockPrisma.outlet.findMany.mockResolvedValue([payable('O1'), payable('O2'), notPayable('O3')]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow({ inputs: [{ ref: 'value', kpiCode: 'CASES_SOLD', type: 'number', nullAs: 'zero' }] as never }));
    const p0 = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p0.sourceKey).toBe(p.sourceKey);
  });

  it('setting ON: a deduction row (−20), positive / deducted / net totals apart, KYC-held deduction not applied', async () => {
    wire(true);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    const by = new Map(p.rows.map((r) => [r.outletCode, r]));
    expect(by.get('O2')).toMatchObject({ status: 'OK', points: -20, returns: 'DEDUCTION', returnsWouldBe: -20, reason: 'Deduction — returns exceeded sales' });
    expect(by.get('O3')).toMatchObject({ status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', withheldAmount: -8 });
    expect(by.get('O3')!.reason).toContain('deduction not applied for Feb 2026; the rule computed -8 pts (returns exceeded sales)');
    expect(p.totalPoints).toBe(200);
    expect(p.deductions).toEqual({ rows: 1, outlets: 1, points: 20, netPoints: 180 });
    expect(p.allowNegativeRatePoints).toBe(true);
    // audit N3: a withheld deduction is not a "not paid" outlet — counted apart
    expect(p.kycExcluded).toMatchObject({ outlets: 0, rows: 0, codes: [], withheldPoints: 0, withheldDeductionPoints: 8, withheldDeductionRows: 1 });
    // the credit-upload rows carry the deduction; the key covers it
    const up = PointsComputeService.mapPreviewToUploadRows(p);
    expect(up.map((r) => [r.outletId, r.amount])).toEqual([['O1', 200], ['O2', -20]]);
  });

  it('direct credit NEVER deducts: the batch holds only the credits and the deduction rows are reported loudly', async () => {
    wire(true);
    const res = await service.commitCompute(clientAdmin, { period: '2026-02' });
    const [, dto] = mockCredits.createBatch.mock.calls[0];
    expect(dto.rows.map((r: { outletId: string; amount: number }) => [r.outletId, r.amount])).toEqual([['O1', 200]]);
    expect(dto.totalPoints).toBe(200);
    expect(res.deductionsNotApplied).toEqual({
      rows: 1, outlets: 1, points: 20,
      message: '1 deduction row not applied — once this batch is confirmed, download the credit file (it then holds only the deductions) and upload it to deduct',
    });
  });

  it('a run with ONLY deductions: commit refuses with the deduction wording (nothing to credit)', async () => {
    wire(true);
    mockPrisma.outlet.findMany.mockResolvedValue([payable('O2')]);
    await expect(service.commitCompute(clientAdmin, { period: '2026-02' })).rejects.toThrow(
      /only 1 deduction row \(returns exceeded sales\)\. In-portal credit never deducts — download the credit file and upload it in Credits & Payouts → Upload to deduct them\./,
    );
    expect(mockCredits.createBatch).not.toHaveBeenCalled();
  });

  it('a ₹ PAYOUT rule stays 0 with the setting ON — the reason names the ₹ not deducted', async () => {
    wire(true);
    mockPrisma.outlet.findMany.mockResolvedValue([payable('O2')]);
    mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'cf_p', name: 'Payout', isActive: true, outletTypeAwards: { SSS: 'PAYOUT' } }]);
    mockEngine.getActiveForAttachment.mockResolvedValue(ruleRow({ output: { awardType: 'PAYOUT', fieldId: 'cf_p' } as never, pipeline: [{ type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 120 }] as never }));
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.rows[0]).toMatchObject({
      status: 'OK', payoutRupees: 0, returns: 'HELD_AT_ZERO', returnsWouldBe: -1200,
      reason: "Held at 0 — returns exceeded sales (−₹1,200 not deducted — ₹ payouts can't be negative)",
    });
    expect(p.heldAtZero).toMatchObject({ payoutRupeesNotDeducted: 1200 });
    expect(p.deductions).toBeUndefined();
    // setting OFF: the plain held reason, no ₹ amount (the ₹ note is for opted-in tenants only)
    mockSettings.getEffectiveSettings.mockResolvedValue({ pointsEngine: { enabled: true, directCreditEnabled: true } });
    mockSettings.getPointsEngineAllowNegativeRatePointsUncached.mockResolvedValue(false);
    const off = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(off.rows[0]).toMatchObject({ payoutRupees: 0, returns: 'HELD_AT_ZERO', reason: 'Held at 0 — returns exceeded sales' });
    expect(off.rows[0].returnsWouldBe).toBeUndefined();
    expect(off.heldAtZero).toMatchObject({ payoutRupeesNotDeducted: 0 });
  });

  it('audit N1: cached ON but the uncached read says OFF (just switched off) → no deductions on any path', async () => {
    wire(true);
    mockSettings.getPointsEngineAllowNegativeRatePointsUncached.mockResolvedValue(false);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.deductions).toBeUndefined();
    expect(p.rows.find((r) => r.outletCode === 'O2')).toMatchObject({ points: 0, returns: 'HELD_AT_ZERO' });
  });

  it('audit I3: setting ON but the upload deduction switch OFF → deductions shown, NOT exportable (not in the file key / rows), commit says why', async () => {
    wire(true, false);
    const p = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.deductionsNotExportable).toBe(true);
    expect(p.deductions).toEqual({ rows: 1, outlets: 1, points: 20, netPoints: 180 });
    expect(PointsComputeService.mapPreviewToUploadRows(p).map((r) => [r.outletId, r.amount])).toEqual([['O1', 200]]);
    // the key equals a run without the deduction (the file carries the credits only)
    wire(undefined);
    const off = await service.previewCompute(clientAdmin, { period: '2026-02' });
    expect(p.sourceKey).toBe(off.sourceKey);
    wire(true, false);
    const res = await service.commitCompute(clientAdmin, { period: '2026-02' });
    expect(res.deductionsNotApplied?.message).toBe(
      "1 deduction row not applied — the client's credit-upload deduction switch is OFF, so they cannot be exported or applied",
    );
  });

  it('round 4 nit: releasesStatus caps the credit / deduction amount maps like the pair lists', async () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 200_001; i++) big[`O${i}\tcf1`] = 1;
    await expect(
      service.releasesStatus(clientAdmin, { period: '2026-02', sourceKey: 'k', payoutKey: 'p', pointsPaid: [], payoutPaid: [], filtered: false, pointsCredits: big }),
    ).rejects.toThrow('pointsCredits must contain at most 200000 entries');
  });
});
