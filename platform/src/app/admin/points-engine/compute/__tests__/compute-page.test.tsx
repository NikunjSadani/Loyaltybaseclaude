/// <reference types="vitest/globals" />
/**
 * Points Engine — COMPUTE → PREVIEW → EXPORT / COMMIT screen.
 *  - PE-C1: running a preview renders the summary cards + an OK row + an ERROR row.
 *  - PE-C2: engineDisabled shows the amber "engine is disabled" banner.
 *  - PE-C3: the direct-credit block is hidden when the preview has no OK rows.
 *  - PE-C4: clicking "Credit in portal" calls commitCompute and renders the returned
 *           batchCode + the "review & confirm in Credits & Payouts" link.
 *  - PE-C11..C13: the Program + KPI filters are searchable dropdowns (options from
 *           outletPrograms + /api/admin/kpis); a selection drives the preview param; empty = no filter.
 */

import React from 'react';
import { render, screen, waitFor, fireEvent, within, act, cleanup } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import ComputePage from '../page';
import {
  previewCompute,
  commitCompute,
  downloadExport,
  downloadPreviewReport,
  downloadPayoutReport,
  voidRelease,
  releasesStatus,
  downloadPayoutWorkingFile,
  trackerPaymentCheck,
  fetchExportStatus,
} from '@/lib/points-engine/api';
import type { ComputePreview, ComputeCommitResult, ComputePreviewRow } from '@/lib/points-engine/types';
import { latestEndedQuarterKey } from '@/lib/points-engine/types';

vi.mock('@/lib/points-engine/api', () => ({
  previewCompute: vi.fn(),
  commitCompute: vi.fn(),
  downloadExport: vi.fn(),
  downloadPreviewReport: vi.fn(),
  downloadPayoutReport: vi.fn(),
  voidRelease: vi.fn(),
  releasesStatus: vi.fn(),
  downloadPayoutWorkingFile: vi.fn(),
  trackerPaymentCheck: vi.fn(),
  fetchExportStatus: vi.fn(),
}));

// next/link → a plain anchor so href is assertable.
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'}>{children}</a>
  ),
}));

// Session role (the imported-months confirmation is Gifsy-admin only). Default: Gifsy admin.
const sessionRole = vi.hoisted(() => ({ role: 'GIFSY_ADMIN' as string }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: sessionRole.role }) }));

// Program options come from the tenant's configured programs (same source as the rule builder).
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({ outletPrograms: ['BSC', 'Unnati', 'SAMT'] }),
}));

const previewMock = previewCompute as unknown as ReturnType<typeof vi.fn>;
const commitMock = commitCompute as unknown as ReturnType<typeof vi.fn>;
const exportMock = downloadExport as unknown as ReturnType<typeof vi.fn>;
const reportMock = downloadPreviewReport as unknown as ReturnType<typeof vi.fn>;
const payoutReportMock = downloadPayoutReport as unknown as ReturnType<typeof vi.fn>;
const voidMock = voidRelease as unknown as ReturnType<typeof vi.fn>;
const releasesMock = releasesStatus as unknown as ReturnType<typeof vi.fn>;
const workingMock = downloadPayoutWorkingFile as unknown as ReturnType<typeof vi.fn>;
const checkMock = trackerPaymentCheck as unknown as ReturnType<typeof vi.fn>;
const exportStatusMock = fetchExportStatus as unknown as ReturnType<typeof vi.fn>;
const CHECK_OK = { formatName: 'Bajaj', period: '2026-11', blockers: [], alreadyPaid: null, notes: { client: [], ops: [] } };

/** A preview.visibility block (§3a) — defaults: available, nothing pending, no exceptions. */
function vis(over: Partial<NonNullable<ComputePreview['visibility']>> = {}): NonNullable<ComputePreview['visibility']> {
  return {
    month: '2026-10', mode: 'PHOTO_APPROVAL', available: true, windows: 2, openWindowsInMonth: 0,
    outletsApproved: 3, outletsWithData: 5, outletsWaitingReview: 0, outletsOpenWindow: 0, outletsPending: 0,
    countedOutsideDatedScope: 0, excluded: { olderFrequency: 0, notInProgramme: 0, notLive: 0 },
    waitingOutletCodes: [], openOutletCodes: [], pendingKey: '',
    ...over,
  };
}

function makePreview(over: Partial<ComputePreview> = {}): ComputePreview {
  return {
    clientId: 'deoleo',
    period: '2026-09',
    counts: { total: 2, ok: 1, skip: 0, error: 1, noRule: 0 },
    totalPoints: 1300,
    totalPayoutRupees: 0,
    engineDisabled: false,
    directCreditEnabled: true,
    sourceKey: 'deoleo|2026-09|cf_x|v7',
    payoutKey: 'pp_x',
    ruleVersionsUsed: [{ ruleId: 'rule_cases_q3', version: 7 }],
    rows: [
      {
        outletCode: 'OUT-001',
        outletName: 'Alpha Store',
        kpiCode: 'CASES_SOLD',
        status: 'OK',
        points: 1300,
        achievement: 120,
        target: 100,
        explanation: 'Gate passed → slab 100%+ → milestone +1000',
      },
      {
        outletCode: 'OUT-002',
        outletName: 'Beta Store',
        kpiCode: 'CASES_SOLD',
        status: 'ERROR',
        reason: 'Missing target value',
      },
    ],
    ...over,
  };
}

const COMMIT_RESULT: ComputeCommitResult = {
  batchId: 'b1',
  batchCode: 'PEB-2026-09-001',
  status: 'PENDING_CONFIRM',
  period: '2026-09',
  totalPoints: 1300,
  totalOutlets: 1,
  counts: { total: 2, ok: 1, skip: 0, error: 1, noRule: 0 },
  sourceKey: 'deoleo|2026-09|cf_x|v7',
  idempotentHit: false,
  priorBatchesThisPeriod: 0,
};

// KPI options are fetched from GET /api/admin/kpis (same source as the rule builder); one disabled KPI
// is included to prove `enabled === false` codes are filtered out.
const KPI_RESPONSE = {
  success: true,
  data: [
    { code: 'CASES_SOLD', enabled: true },
    { code: 'LITRES_SOLD', enabled: true },
    { code: 'DISABLED_KPI', enabled: false },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  previewMock.mockResolvedValue({ success: true, data: makePreview() });
  commitMock.mockResolvedValue({ success: true, data: COMMIT_RESULT });
  exportMock.mockResolvedValue({ kind: 'downloaded', fileName: 'points-credit-upload.xlsx' });
  reportMock.mockResolvedValue({ kind: 'downloaded', fileName: 'points-preview.xlsx' });
  payoutReportMock.mockResolvedValue({ kind: 'downloaded', fileName: 'points-payout-report.xlsx' });
  // Every API the page calls after a download / commit has a real default (an undefined mock result used to surface as
  // 7 unhandled rejections AFTER the tests finished — the full-suite gate failure of 2b940d8f).
  releasesMock.mockResolvedValue({ success: true, data: { items: [], refused: {} } });
  checkMock.mockResolvedValue({ success: true, data: CHECK_OK });
  exportStatusMock.mockResolvedValue({ success: true, data: { id: 'x', status: 'RUNNING' } });
  workingMock.mockResolvedValue({ kind: 'downloaded', fileName: 'w.xlsx' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        typeof url === 'string' && url.includes('/api/admin/kpis')
          ? KPI_RESPONSE
          : { success: true, data: [] },
    })) as unknown as typeof fetch,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// A preview that mixes a POINTS OK row, a PAYOUT OK row, and (optionally) nothing else.
const PAYOUT_ROW: ComputePreviewRow = {
  outletCode: 'OUT-003',
  outletName: 'Gamma Store',
  kpiCode: 'CASES_SOLD',
  status: 'OK',
  awardType: 'PAYOUT',
  payoutRupees: 2500,
  achievement: 150,
  target: 100,
  explanation: 'Gate passed → slab 100%+ → ₹2,500',
};
const POINTS_ROW: ComputePreviewRow = {
  outletCode: 'OUT-001',
  outletName: 'Alpha Store',
  kpiCode: 'CASES_SOLD',
  status: 'OK',
  awardType: 'POINTS',
  points: 1300,
  achievement: 120,
  target: 100,
  explanation: 'Gate passed → slab 100%+ → milestone +1000',
};

async function runPreview() {
  fireEvent.click(screen.getByRole('button', { name: /run preview/i }));
  await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(1));
}

describe('Points Engine compute page', () => {
  it('PE-C1: a preview renders the summary cards + an OK row + an ERROR row', async () => {
    render(<ComputePage />);
    await runPreview();

    // Summary cards (labels).
    expect(await screen.findByText('Total points')).toBeInTheDocument();
    expect(await screen.findByText('No rule')).toBeInTheDocument();
    // 1,300 appears in both the Total-points card and the OK row's points cell — assert presence, not uniqueness.
    expect((await screen.findAllByText('1,300')).length).toBeGreaterThan(0);

    // OK row (table) + ERROR row (panel).
    expect(await screen.findByTestId('group-OK')).toBeInTheDocument();
    expect(await screen.findByText('OUT-001')).toBeInTheDocument();
    expect(await screen.findByTestId('group-ERROR')).toBeInTheDocument();
    expect(await screen.findByText('OUT-002')).toBeInTheDocument();
    expect(await screen.findByText(/missing target value/i)).toBeInTheDocument();

    // Rule versions chip.
    expect(await screen.findByText('rule_cases_q3@7')).toBeInTheDocument();
  });

  it('PE-C1n: a NAMED rule shows its name on the rule-versions chip (ruleId on hover; small for Gifsy admins)', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ ruleNames: { rule_cases_q3: 'Unnati – ADHO 2.5%' } }) });
    render(<ComputePage />);
    await runPreview();
    const chip = await screen.findByTestId('rule-version-chip');
    expect(chip).toHaveTextContent('Unnati – ADHO 2.5% v7');
    expect(chip).toHaveAttribute('title', 'rule_cases_q3@7');
    expect(chip).toHaveTextContent('rule_cases_q3'); // GIFSY_ADMIN session in this suite
  });

  it('PE-C2: engineDisabled shows the amber banner', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ engineDisabled: true }) });
    render(<ComputePage />);
    await runPreview();

    expect(await screen.findByTestId('engine-disabled')).toBeInTheDocument();
    expect(await screen.findByText(/points engine is disabled for this tenant/i)).toBeInTheDocument();
    // No direct-credit affordance when the engine is disabled.
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
  });

  it('PE-C2b: visibility summary when a rule read visibility', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        visibility: vis({ countedOutsideDatedScope: 2, excluded: { olderFrequency: 1, notInProgramme: 0, notLive: 3 } }),
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect((await screen.findByTestId('visibility-summary')).textContent).toMatch(/3 outlets with approved visibility/);
    const exc = (await screen.findByTestId('visibility-exceptions')).textContent ?? '';
    expect(exc).toMatch(/2 approved capture\(s\) counted for outlets added or KYC-approved after their window/);
    expect(exc).toMatch(/1 approved capture\(s\) NOT counted — taken under an older capture frequency/);
    expect(exc).toMatch(/3 approved capture\(s\) NOT counted — the outlet is removed, deactivated/);
    expect(screen.queryByTestId('visibility-pending')).not.toBeInTheDocument();
  });

  it('PE-C2b2: amber banner + the reason when a rule reads visibility but there is no visibility result', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        visibility: vis({
          available: false, windows: 0, outletsApproved: 0, outletsWithData: 0,
          unavailableReason: 'Visibility is switched off for this tenant, so there is no visibility result to read.',
        }),
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('visibility-unavailable')).toBeInTheDocument();
    expect(screen.getByText(/Visibility is switched off for this tenant/)).toBeInTheDocument();
  });

  it('PE-C2d: pending visibility blocks Export / Credit until the admin ticks "I accept N", then sends N', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        visibility: vis({
          outletsWaitingReview: 2, outletsOpenWindow: 3, outletsPending: 4, openWindowsInMonth: 1,
          waitingOutletCodes: ['A', 'B'], openOutletCodes: ['B', 'C', 'D'], pendingKey: 'vp_set1',
        }),
      }),
    });
    render(<ComputePage />);
    await runPreview();
    const box = await screen.findByTestId('visibility-pending');
    expect(box.textContent).toMatch(/4 outlets will read visibility = NOT approved/);
    expect(box.textContent).toMatch(/2 with a capture still waiting for review · 3 with a window still open/);
    const creditBtn = await screen.findByRole('button', { name: /credit in portal/i });
    expect(creditBtn).toBeDisabled();
    fireEvent.click(creditBtn);
    expect(commitMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('visibility-accept'));
    expect(creditBtn).not.toBeDisabled();
    fireEvent.click(creditBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock).toHaveBeenCalledWith(expect.objectContaining({ acceptVisibilityPendingKey: 'vp_set1' }));
    expect(screen.getByTestId('visibility-pending-codes').textContent).toBe('Outlets: A, B, C, D');
  });

  it('PE-C2e: an OK row that paid 0 shows its reason', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        rows: [{ outletCode: 'OUT-009', kpiCode: 'ADHO', status: 'OK', points: 0, reason: 'Target is 0', explanation: '0 pts' }],
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect((await screen.findByTestId('row-reason')).textContent).toMatch(/Target is 0/);
  });

  it('PE-C2c: no visibility block when no rule read visibility', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview() });
    render(<ComputePage />);
    await runPreview();
    await screen.findByText('Total points');
    expect(screen.queryByTestId('visibility-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('visibility-unavailable')).not.toBeInTheDocument();
  });

  it('PE-C3: the direct-credit block is hidden when there are no OK rows', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 1, ok: 0, skip: 0, error: 1, noRule: 0 },
        totalPoints: 0,
        rows: [
          {
            outletCode: 'OUT-002',
            outletName: 'Beta Store',
            kpiCode: 'CASES_SOLD',
            status: 'ERROR',
            reason: 'Missing target value',
          },
        ],
      }),
    });
    render(<ComputePage />);
    await runPreview();

    expect(await screen.findByTestId('group-ERROR')).toBeInTheDocument();
    // Export is still available, direct credit is not.
    expect(await screen.findByRole('button', { name: /download credit-upload file/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
  });

  it('PE-C4: Credit in portal calls commitCompute and renders the batch + confirm link', async () => {
    render(<ComputePage />);
    await runPreview();

    const creditBtn = await screen.findByRole('button', { name: /credit in portal/i });
    fireEvent.click(creditBtn);

    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    // TOCTOU: the previewed run's sourceKey is passed back as expectedKey so a stale run 409s.
    expect(commitMock).toHaveBeenCalledWith(
      expect.objectContaining({ period: expect.any(String), expectedKey: 'deoleo|2026-09|cf_x|v7' }),
    );

    expect(await screen.findByTestId('commit-result')).toBeInTheDocument();
    expect(await screen.findByText('PEB-2026-09-001')).toBeInTheDocument();

    const link = await screen.findByRole('link', { name: /review .* confirm this batch in credits/i });
    expect(link).toHaveAttribute('href', '/admin/credits-payouts/status');
  });

  it('PE-C5: a commit returning a 409 surfaces the "computation changed" message', async () => {
    commitMock.mockResolvedValue({
      success: false,
      status: 409,
      error: 'The computation changed since you last previewed it. Re-preview and review the new result.',
    });
    render(<ComputePage />);
    await runPreview();

    const creditBtn = await screen.findByRole('button', { name: /credit in portal/i });
    fireEvent.click(creditBtn);

    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/computation changed since you last previewed/i)).toBeInTheDocument();
    // No success batch panel on a rejected commit.
    expect(screen.queryByTestId('commit-result')).not.toBeInTheDocument();
  });

  it('PE-C6: the prior-batches warning counts ANY credit batch for the period', async () => {
    commitMock.mockResolvedValue({
      success: true,
      data: { ...COMMIT_RESULT, priorBatchesThisPeriod: 2 },
    });
    render(<ComputePage />);
    await runPreview();

    fireEvent.click(await screen.findByRole('button', { name: /credit in portal/i }));
    expect(await screen.findByTestId('commit-result')).toBeInTheDocument();
    expect(await screen.findByText(/already 2 credit batches for this period/i)).toBeInTheDocument();
  });

  it('PE-C7: engineDisabled OK-group footer omits the credit-upload file reference', async () => {
    // >25 OK rows so the "showing the first N" footer renders, with the engine disabled.
    const okRows = Array.from({ length: 30 }, (_, i) => ({
      outletCode: `OUT-${i}`,
      kpiCode: 'CASES_SOLD',
      status: 'OK' as const,
      points: 100,
      achievement: 10,
      target: 10,
      explanation: 'ok',
    }));
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        engineDisabled: true,
        counts: { total: 30, ok: 30, skip: 0, error: 0, noRule: 0 },
        rows: okRows,
      }),
    });
    render(<ComputePage />);
    await runPreview();

    expect(await screen.findByTestId('group-OK')).toBeInTheDocument();
    const footer = await screen.findByText(/showing the first/i);
    expect(footer.textContent).toMatch(/review report/i);
    expect(footer.textContent).not.toMatch(/credit-upload file/i);
  });

  it('PE-C8: a payout preview renders the "Total payout" card + the payout group with ₹ amounts', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 2, ok: 2, skip: 0, error: 0, noRule: 0 },
        totalPoints: 1300,
        totalPayoutRupees: 2500,
        rows: [POINTS_ROW, PAYOUT_ROW],
      }),
    });
    render(<ComputePage />);
    await runPreview();

    // Total payout card. ₹2,500 shows in both the card and the payout row — assert presence, not uniqueness.
    expect(await screen.findByText('Total payout')).toBeInTheDocument();
    expect((await screen.findAllByText('₹2,500')).length).toBeGreaterThan(0);

    // The payout group renders its rows with ₹ amounts.
    const payoutGroup = await screen.findByTestId('group-PAYOUT');
    expect(payoutGroup).toBeInTheDocument();
    expect(await screen.findByText('OUT-003')).toBeInTheDocument();
    expect(payoutGroup.textContent).toMatch(/to pay out/i);
  });

  it('PE-C9: Download payout report calls downloadPayoutReport with the applied filter', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        filter: { program: 'TRADE', kpiCode: 'CASES_SOLD' },
        counts: { total: 1, ok: 1, skip: 0, error: 0, noRule: 0 },
        totalPoints: 0,
        totalPayoutRupees: 2500,
        rows: [PAYOUT_ROW],
      }),
    });
    render(<ComputePage />);
    await runPreview();

    const payoutBtn = await screen.findByRole('button', { name: /download payout report/i });
    fireEvent.click(payoutBtn);

    await waitFor(() => expect(payoutReportMock).toHaveBeenCalledTimes(1));
    // Period defaults to the previous calendar month — mirror getPreviousMonth() in page.tsx and
    // compute it relative to now, so this never breaks on a month rollover (date-relative-tests rule).
    const _now = new Date();
    const _py = _now.getMonth() === 0 ? _now.getFullYear() - 1 : _now.getFullYear();
    const _pm = _now.getMonth() === 0 ? 12 : _now.getMonth();
    const expectedPeriod = `${_py}-${String(_pm).padStart(2, '0')}`;
    expect(payoutReportMock).toHaveBeenCalledWith(
      expect.objectContaining({ period: expectedPeriod }),
    );
    expect(await screen.findByText(/payout report downloaded/i)).toBeInTheDocument();
  });

  it('PE-C9b: a big payout report (202) says it is being prepared and links to Downloads', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        filter: { program: 'TRADE', kpiCode: 'CASES_SOLD' },
        counts: { total: 1, ok: 1, skip: 0, error: 0, noRule: 0 },
        totalPoints: 0,
        totalPayoutRupees: 2500,
        rows: [PAYOUT_ROW],
      }),
    });
    payoutReportMock.mockResolvedValueOnce({ kind: 'queued', message: "We're preparing your file.", exportRequestId: 'exp-1' });
    render(<ComputePage />);
    await runPreview();
    fireEvent.click(await screen.findByRole('button', { name: /download payout report/i }));
    const note = await screen.findByTestId('download-queued');
    expect(note).toHaveTextContent("We're preparing your file.");
    expect(await screen.findByRole('link', { name: /open downloads/i })).toHaveAttribute('href', '/admin/downloads');
    expect(screen.queryByText(/payout report downloaded/i)).not.toBeInTheDocument();
  });

  it('PE-C10: a PAYOUT-only preview disables the credit-upload file + offers no in-portal credit', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 1, ok: 1, skip: 0, error: 0, noRule: 0 },
        totalPoints: 0,
        totalPayoutRupees: 2500,
        rows: [PAYOUT_ROW],
      }),
    });
    render(<ComputePage />);
    await runPreview();

    expect(await screen.findByTestId('group-PAYOUT')).toBeInTheDocument();
    // No points rows → the credit-upload file is disabled and in-portal crediting is not offered.
    expect(await screen.findByRole('button', { name: /download credit-upload file/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
    // The payout report is still available.
    expect(await screen.findByRole('button', { name: /download payout report/i })).toBeInTheDocument();
  });

  it('PE-C11: the Program filter is a searchable dropdown listing the tenant\'s configured programs', async () => {
    render(<ComputePage />);
    // The free-text input is gone; the searchable combobox input is present.
    const programInput = screen.getByTestId('pe-program-input');
    expect(programInput).toHaveAttribute('role', 'combobox');

    // Open the list → the configured programs (from outletPrograms) are the options.
    fireEvent.click(programInput);
    expect(await screen.findByTestId('pe-program-option-Unnati')).toBeInTheDocument();
    expect(await screen.findByTestId('pe-program-option-BSC')).toBeInTheDocument();
    expect(await screen.findByTestId('pe-program-option-SAMT')).toBeInTheDocument();
  });

  it('PE-C12: the KPI filter dropdown lists the enabled codes from /api/admin/kpis and omits disabled ones', async () => {
    render(<ComputePage />);
    // Wait for the KPI fetch to populate options.
    const kpiInput = screen.getByTestId('pe-kpi-input');
    expect(kpiInput).toHaveAttribute('role', 'combobox');
    fireEvent.click(kpiInput);

    expect(await screen.findByTestId('pe-kpi-option-CASES_SOLD')).toBeInTheDocument();
    expect(await screen.findByTestId('pe-kpi-option-LITRES_SOLD')).toBeInTheDocument();
    // enabled:false is filtered out (parity with the rule builder).
    expect(screen.queryByTestId('pe-kpi-option-DISABLED_KPI')).not.toBeInTheDocument();
  });

  it('PE-C13: selecting a Program + KPI drives the preview request params', async () => {
    render(<ComputePage />);

    // Pick a program from the dropdown.
    fireEvent.click(screen.getByTestId('pe-program-input'));
    fireEvent.mouseDown(await screen.findByTestId('pe-program-option-Unnati'));

    // Pick a KPI from the dropdown.
    fireEvent.click(screen.getByTestId('pe-kpi-input'));
    fireEvent.mouseDown(await screen.findByTestId('pe-kpi-option-LITRES_SOLD'));

    await runPreview();
    expect(previewMock).toHaveBeenCalledWith(
      expect.objectContaining({ program: 'Unnati', kpiCode: 'LITRES_SOLD' }),
    );
  });

  it('PE-C14: leaving both filters empty previews with no program/KPI filter (null)', async () => {
    render(<ComputePage />);
    await runPreview();
    expect(previewMock).toHaveBeenCalledWith(
      expect.objectContaining({ program: null, kpiCode: null }),
    );
  });

  it('PE-C15 (APPLIES-TO D5): a KPI-scope SKIP row shows its reason and the SKIP group counts scope skips', async () => {
    const scopeSkip = (code: string): ComputePreviewRow => ({
      outletCode: code, outletName: 'Store', kpiCode: 'UNNATI_VOL', status: 'SKIP',
      reason: 'KPI not applicable to this outlet (KPI scope)', skipKind: 'KPI_SCOPE',
    });
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 4, ok: 0, skip: 4, error: 0, noRule: 0 },
        rows: [
          scopeSkip('OUT-7'),
          scopeSkip('OUT-8'),
          { outletCode: 'OUT-9', kpiCode: 'CASES_SOLD', status: 'SKIP', reason: 'Target is zero' },
          // A gate failReason that merely SAYS "(KPI scope)" is NOT a KPI-scope skip (structured flag only).
          { outletCode: 'OUT-10', kpiCode: 'CASES_SOLD', status: 'SKIP', reason: 'Not eligible (KPI scope) per Bajaj' },
        ],
      }),
    });
    render(<ComputePage />);
    await runPreview();
    const group = await screen.findByTestId('group-SKIP');
    expect(await within(group).findAllByText(/KPI not applicable to this outlet \(KPI scope\)/)).toHaveLength(2);
    expect(await within(group).findByTestId('skip-kpi-scope-count')).toHaveTextContent("2 because the KPI doesn't apply to that outlet (KPI scope)");
  });

  it('PE-C16: no scope-skip line when no SKIP row is a KPI-scope skip', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 1, ok: 0, skip: 1, error: 0, noRule: 0 },
        rows: [{ outletCode: 'OUT-9', kpiCode: 'CASES_SOLD', status: 'SKIP', reason: 'Target is zero' }],
      }),
    });
    render(<ComputePage />);
    await runPreview();
    await screen.findByTestId('group-SKIP');
    expect(screen.queryByTestId('skip-kpi-scope-count')).not.toBeInTheDocument();
    expect(screen.queryByTestId('skip-kyc-count')).not.toBeInTheDocument();
    expect(screen.queryByTestId('kyc-excluded')).not.toBeInTheDocument();
  });

  it('PE-C17 (KYC gate, owner 2026-12-02): withheld outlets are shown LOUDLY near the top + counted in the Skipped group', async () => {
    const kycSkip = (code: string, reason: string): ComputePreviewRow => ({
      outletCode: code, outletName: 'Store', kpiCode: 'CASES_SOLD', status: 'SKIP', awardType: 'POINTS', fieldId: 'cf1',
      ruleId: 'rule_a', ruleVersion: 1, skipKind: 'KYC_NOT_APPROVED', reason,
    });
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 3, ok: 0, skip: 3, error: 0, noRule: 0 },
        rows: [
          kycSkip('OUT-1', 'KYC not approved (awaiting ASM approval) — not paid; the rule would have paid 200 pts'),
          kycSkip('OUT-2', 'Outlet owner account inactive — not paid; the rule would have paid 100 pts'),
          { outletCode: 'OUT-9', kpiCode: 'CASES_SOLD', status: 'SKIP', reason: 'Target is zero' },
        ],
        kycExcluded: {
          outlets: 52, rows: 52, codes: ['OUT-1', 'OUT-2'],
          byReason: [
            { reason: 'KYC not approved (awaiting ASM approval)', outlets: 51 },
            { reason: 'Outlet owner account inactive', outlets: 1 },
          ],
          withheldPoints: 300, withheldPayoutRupees: 500,
        },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    const banner = await screen.findByTestId('kyc-excluded');
    // The period is the page's date-relative default month (never a hardcoded date).
    expect(within(banner).getByTestId('kyc-excluded-heading')).toHaveTextContent(
      /^52 outlets not paid for [A-Z][a-z]+ \d{4} — KYC not approved or owner account inactive$/,
    );
    expect(within(banner).getByTestId('kyc-excluded-summary')).toHaveTextContent(/are not paid 300 pts and ₹500 for [A-Z][a-z]+ \d{4}\./);
    expect(within(banner).getByTestId('kyc-excluded-summary')).toHaveTextContent('Re-running this period later — even after their KYC is approved — will not pay them.');
    expect(banner.textContent).not.toMatch(/later payment|will be paid|catch.?up/i);
    // The alert role covers the heading + summary only — never the 50-code list.
    const alert = within(banner).getByRole('alert');
    expect(alert).toContainElement(within(banner).getByTestId('kyc-excluded-heading'));
    expect(alert).not.toContainElement(within(banner).getByTestId('kyc-excluded-codes'));
    expect(within(banner).getByTestId('kyc-excluded-reasons')).toHaveTextContent('KYC not approved (awaiting ASM approval): 51 outlets');
    expect(within(banner).getByTestId('kyc-excluded-reasons')).toHaveTextContent('Outlet owner account inactive: 1 outlet');
    expect(within(banner).getByTestId('kyc-excluded-codes')).toHaveTextContent('OUT-1, OUT-2 … and 50 more — full list in the review report');
    const group = await screen.findByTestId('group-SKIP');
    expect(await within(group).findByTestId('skip-kyc-count')).toHaveTextContent(
      '2 rows (2 outlets) not paid for this period — KYC not approved or owner account inactive',
    );
    expect(await within(group).findByText(/KYC not approved \(awaiting ASM approval\) — not paid/)).toBeInTheDocument();
  });
});

describe('PE-Q: quarter run (owner-approved 2026-11-25)', () => {
  it('PE-Q1: picking a quarter runs the preview with period YYYY-Qn and shows the quarter banner + credit month', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        period: '2026-Q3',
        quarter: { key: '2026-Q3', label: 'Oct–Dec 2026', fyLabel: 'Q3 FY2026-27', months: ['2026-10', '2026-11', '2026-12'], monthLabels: ['Oct 2026', 'Nov 2026', 'Dec 2026'], creditPeriod: '2026-12', openMonths: [] },
      }),
    });
    render(<ComputePage />);
    fireEvent.click(screen.getByLabelText('Quarter run (quarterly rules only)'));
    const pick = screen.getByLabelText('Quarter *') as HTMLSelectElement;
    expect(pick.options[0].value).toMatch(/^\d{4}-Q[1-4]$/);
    expect(pick.options[0].textContent).toMatch(/^[A-Z][a-z]{2}–[A-Z][a-z]{2} \d{4} \(Q[1-4] FY\d{4}-\d{2}\)$/);
    fireEvent.change(pick, { target: { value: pick.options[0].value } });
    fireEvent.click(screen.getByRole('button', { name: /Run preview/ }));
    await waitFor(() => expect(previewMock).toHaveBeenCalledWith(expect.objectContaining({ period: pick.options[0].value })));
    const banner = await screen.findByTestId('quarter-run');
    expect(within(banner).getByText(/Quarter run — Oct–Dec 2026 \(Q3 FY2026-27\)/)).toBeTruthy();
    expect(banner.textContent).toMatch(/Oct 2026, Nov 2026, Dec 2026/);
    expect(banner.textContent).toMatch(/December 2026/);
  });
});
describe('PE-Q: quarter run audit fixes (2026-11-26)', () => {
  const Q = { key: '2026-Q3', label: 'Oct–Dec 2026', fyLabel: 'Q3 FY2026-27', months: ['2026-10', '2026-11', '2026-12'], monthLabels: ['Oct 2026', 'Nov 2026', 'Dec 2026'], creditPeriod: '2026-12' };
  const nowYm = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

  it('PE-Q2: the quarter picker defaults to the latest FULLY ENDED quarter', () => {
    render(<ComputePage />);
    fireEvent.click(screen.getByLabelText('Quarter run (quarterly rules only)'));
    expect((screen.getByLabelText('Quarter *') as HTMLSelectElement).value).toBe(latestEndedQuarterKey(nowYm()));
  });

  async function runQuarter(over: Partial<ComputePreview>) {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ period: '2026-Q3', quarter: { ...Q, openMonths: [] }, ...over }) });
    render(<ComputePage />);
    fireEvent.click(screen.getByLabelText('Quarter run (quarterly rules only)'));
    fireEvent.click(screen.getByRole('button', { name: /Run preview/ }));
    await screen.findByTestId('quarter-run');
  }

  it('PE-Q3: months not ended → red banner names them up front; export + credit blocked', async () => {
    await runQuarter({ quarter: { ...Q, openMonths: ['Nov 2026', 'Dec 2026'] } });
    expect(screen.getByTestId('quarter-open-months').textContent).toMatch(/Oct–Dec 2026 is not finished — Nov 2026, Dec 2026 have not ended yet/);
    expect((screen.getByRole('button', { name: /Download credit-upload file/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Credit in portal/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('PE-Q4: imported months → red banner; actions blocked until the Gifsy tick; the confirm key is sent', async () => {
    await runQuarter({ importedMonths: { firstLiveMonth: '2026-11', months: ['2026-10'], monthLabels: ['Oct 2026'], confirmKey: 'im_k' } });
    expect(screen.getByTestId('imported-months').textContent).toMatch(/Oct 2026 is before this programme.s first live month/);
    const credit = screen.getByRole('button', { name: /Credit in portal/ }) as HTMLButtonElement;
    expect(credit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('imported-months-confirm'));
    expect(credit.disabled).toBe(false);
    fireEvent.click(credit);
    await waitFor(() => expect(commitMock).toHaveBeenCalledWith(expect.objectContaining({ period: latestEndedQuarterKey(nowYm()), confirmImportedMonthsKey: 'im_k' })));
  });

  it('PE-Q5: an OK quarter row shows its narration; an empty quarter run shows why', async () => {
    const okRow: ComputePreviewRow = { outletCode: 'W1', kpiCode: 'BSC_CASES', status: 'OK', points: 275, narration: 'Consistency bonus Oct–Dec 2026', explanation: 'x' };
    await runQuarter({ rows: [okRow], counts: { total: 1, ok: 1, skip: 0, error: 0, noRule: 0 } });
    expect(screen.getByTestId('row-narration').textContent).toBe('Credit narration: Consistency bonus Oct–Dec 2026');
  });

  it('PE-Q6: prior-batch warning names a likely duplicate (same quarter + same field) in red', async () => {
    commitMock.mockResolvedValue({
      success: true,
      data: {
        ...COMMIT_RESULT, period: '2026-12', priorBatchesThisPeriod: 2, quarter: { key: '2026-Q3', label: 'Oct–Dec 2026' },
        priorBatches: [
          { batchCode: 'CB-2026-12-001', kind: 'MONTHLY_ENGINE', likelyDuplicate: false },
          { batchCode: 'CB-2026-12-002', kind: 'QUARTER_ENGINE', quarter: 'Oct–Dec 2026', likelyDuplicate: true },
        ],
      },
    });
    await runQuarter({});
    fireEvent.click(screen.getByRole('button', { name: /Credit in portal/ }));
    const w = await screen.findByTestId('prior-batches');
    expect(w.textContent).toMatch(/Possible double credit: CB-2026-12-002 \(quarterly bonus Oct–Dec 2026\).*same quarter \(Oct–Dec 2026\)/);
    expect(w.textContent).not.toMatch(/CB-2026-12-001/);
  });
});

describe('PE-Q: empty quarter run reason', () => {
  it('PE-Q7: shows the emptyReason', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({ period: '2026-Q3', rows: [], counts: { total: 0, ok: 0, skip: 0, error: 0, noRule: 0 }, emptyReason: 'No published quarterly rule is effective during Oct–Dec 2026.' }),
    });
    render(<ComputePage />);
    fireEvent.click(screen.getByLabelText('Quarter run (quarterly rules only)'));
    fireEvent.click(screen.getByRole('button', { name: /Run preview/ }));
    expect((await screen.findByTestId('empty-reason')).textContent).toMatch(/No published quarterly rule is effective/);
  });
});
describe('PE-Q: imported months — non-Gifsy admins', () => {
  afterEach(() => { sessionRole.role = 'GIFSY_ADMIN'; });
  it('PE-Q8: a client admin sees the confirmation DISABLED with an explanation; actions stay blocked', async () => {
    sessionRole.role = 'CLIENT_ADMIN';
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({ importedMonths: { firstLiveMonth: '2026-11', months: ['2026-09'], monthLabels: ['Sep 2026'], confirmKey: 'im_k' } }),
    });
    render(<ComputePage />);
    fireEvent.click(screen.getByRole('button', { name: /Run preview/ }));
    const box = (await screen.findByTestId('imported-months-confirm')) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(screen.getByTestId('imported-months-gifsy-only').textContent).toMatch(/Only a Gifsy admin can confirm imported months/);
    expect((screen.getByRole('button', { name: /Credit in portal/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('PE-K: KYC gate + pay a period once (owner 2026-12-02)', () => {
  const withheldPayout = (code: string): ComputePreviewRow => ({
    outletCode: code, kpiCode: 'VIS', status: 'SKIP', awardType: 'PAYOUT', fieldId: 'fp', skipKind: 'KYC_NOT_APPROVED',
    reason: 'KYC not approved (no KYC submitted) — not paid for Sep 2026; the rule would have paid ₹500', withheldAmount: 500,
  });
  const releases = (over: Partial<NonNullable<ComputePreview['releases']>> = {}): NonNullable<ComputePreview['releases']> => ({
    items: [
      { id: 'r1', route: 'creditUpload', what: 'the credit-upload file downloaded on 3 Oct 2026 by Asha', at: '2026-10-03T06:00:00Z', paidOutlets: 12, withheldOutlets: 2, state: 'LIVE', voidable: true },
    ],
    refused: { creditUpload: 'Sep 2026 was already paid for 1 outlet (OUT-001) — refused.', directCredit: 'Sep 2026 was already paid for 1 outlet (OUT-001) — refused.' },
    ...over,
  });

  beforeEach(() => {
    sessionRole.role = 'GIFSY_ADMIN';
  });

  it('PE-K1 (UX H2): the payout report button shows even when EVERY payout row was withheld; Skipped footer names the payout report', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 30, ok: 0, skip: 30, error: 0, noRule: 0 },
        totalPoints: 0,
        rows: Array.from({ length: 30 }, (_, i) => withheldPayout(`P-${i}`)),
        kycExcluded: { outlets: 30, rows: 30, codes: ['P-0'], byReason: [{ reason: 'KYC not approved (no KYC submitted)', outlets: 30 }], withheldPoints: 0, withheldPayoutRupees: 15000 },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByRole('button', { name: /Download payout report/ })).toBeInTheDocument();
    expect(within(screen.getByTestId('group-SKIP')).getByText(/download the payout report for the full list/)).toBeInTheDocument();
    expect(screen.getByTestId('kyc-excluded-codes')).toHaveTextContent('… and 29 more — full list in the payout report');
  });

  it('PE-K2: earlier releases are listed; the refused money paths are disabled and their exact server message is shown', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ releases: releases() }) });
    render(<ComputePage />);
    await runPreview();
    const panel = await screen.findByTestId('period-releases');
    expect(panel).toHaveTextContent(/[A-Z][a-z]+ \d{4} has already been paid — a period is paid only once/);
    expect(within(panel).getAllByTestId('period-release-refusal')).toHaveLength(1); // the same message once
    expect(panel).toHaveTextContent('the credit-upload file downloaded on 3 Oct 2026 by Asha — 12 outlets paid, 2 not paid (KYC)');
    expect(screen.getByRole('button', { name: /Download credit-upload file/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Credit in portal/ })).toBeDisabled();
  });

  it('PE-K2b (round-6 audit): a server warning about deductions missing from the uploaded batch is shown loudly in the releases panel', async () => {
    const warn = '2 deductions from the credit-upload file prepared on 3 Oct 2026 by Asha were not in the uploaded batch CB-UP (B, C) — they were NOT applied.';
    previewMock.mockResolvedValue({ success: true, data: makePreview({ releases: releases({ warnings: [warn] }) }) });
    render(<ComputePage />);
    await runPreview();
    const box = await screen.findByTestId('period-release-warnings');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent(warn);
  });

  it('PE-K3: a Gifsy admin voids an earlier file (warning shown; reason min 10 chars) → the releases panel refreshes (no recompute)', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ releases: releases() }) });
    voidMock.mockResolvedValue({ success: true, data: { voided: true } });
    releasesMock.mockResolvedValue({ success: true, data: { items: [{ ...releases().items[0], state: 'VOIDED', voidable: false, voidReason: 'not used for payment' }], refused: {} } });
    render(<ComputePage />);
    await runPreview();
    const open = await screen.findByTestId('release-void-open');
    expect(open).toHaveTextContent('Void — this file/report was not used for payment');
    fireEvent.click(open);
    expect(screen.getByTestId('release-void-warning')).toHaveTextContent(
      'Only void if this file/report was NOT used to pay anyone. If it was, voiding allows a double payment.',
    );
    const confirm = screen.getByTestId('release-void-confirm');
    fireEvent.change(screen.getByTestId('release-void-reason'), { target: { value: 'short' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByTestId('release-void-reason'), { target: { value: 'never uploaded to credits' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(voidMock).toHaveBeenCalledWith('r1', 'never uploaded to credits'));
    await waitFor(() => expect(releasesMock).toHaveBeenCalledWith(expect.objectContaining({ pointsPaid: expect.any(Array), payoutPaid: expect.any(Array), filtered: false })));
    expect(previewMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('period-releases')).toHaveTextContent('voided (not used for payment)'));
    expect(screen.getByRole('button', { name: /Download credit-upload file/ })).not.toBeDisabled();
  });

  it('PE-K5 (strict): a FILTERED run can be reviewed but never paid — money buttons disabled with the plain reason', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview() });
    render(<ComputePage />);
    fireEvent.click(screen.getByTestId('pe-program-input'));
    fireEvent.mouseDown(await screen.findByTestId('pe-program-option-Unnati'));
    await runPreview();
    expect(await screen.findByTestId('unfiltered-only')).toHaveTextContent(
      'To pay a period, run it for all programmes and KPIs at once — a period is paid only once.',
    );
    expect(screen.getByRole('button', { name: /Download credit-upload file/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Credit in portal/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Download review report/ })).not.toBeDisabled();
  });

  it('PE-K6 (strict): the payout report area says downloading it records the period payment (locks it)', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({ rows: [{ outletCode: 'P1', kpiCode: 'VIS', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', payoutRupees: 500 }], totalPayoutRupees: 500 }),
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('payout-report-lock-note')).toHaveTextContent(
      "Requesting the payout report records it as this period's payment once the file is ready on the Downloads page. Send it for approval only when the data is final; to correct it later a Gifsy admin must void it.",
    );
  });

  it('PE-K7 (audit L2): after a download / in-portal credit the releases panel refreshes and the next money action is disabled', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview() });
    exportMock.mockResolvedValue({ kind: 'downloaded', fileName: 'points-credit-upload.xlsx' });
    releasesMock.mockResolvedValue({ success: true, data: releases() });
    render(<ComputePage />);
    await runPreview();
    expect(screen.queryByTestId('period-releases')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Download credit-upload file/ }));
    await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('period-releases')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Credit in portal/ })).toBeDisabled();
  });

  it('PE-K4: a client admin never gets the void control', async () => {
    sessionRole.role = 'CLIENT_ADMIN';
    previewMock.mockResolvedValue({ success: true, data: makePreview({ releases: releases() }) });
    render(<ComputePage />);
    await runPreview();
    await screen.findByTestId('period-releases');
    expect(screen.queryByTestId('release-void-open')).not.toBeInTheDocument();
  });
});

describe('PE-B: client-format payout report (Bajaj, owner 2026-12-02)', () => {
  const payRow: ComputePreviewRow = { outletCode: 'P1', kpiCode: 'VIS', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', payoutRupees: 500 };

  it('PE-B1: a client-format tenant gets "Download payout report (Bajaj format)" + "Download working file (internal)" with one-line explanations', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({ clientId: 'bajaj', rows: [payRow], totalPayoutRupees: 500, payoutReportFormat: 'CLIENT_TRACKER', payoutReportFormatName: 'Bajaj' }),
    });
    workingMock.mockResolvedValue({ kind: 'downloaded', fileName: 'w.xlsx' });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByRole('button', { name: /Download payout report \(Bajaj format\)/ })).toBeInTheDocument();
    const working = screen.getByRole('button', { name: /Download working file \(internal\)/ });
    const note = screen.getByTestId('payout-client-format-note');
    expect(note).toHaveTextContent('the payment file: the client');
    expect(note).toHaveTextContent('It is not a payment record and does not lock the month.');
    // The lock copy names the Bajaj-format report (the first button) only.
    expect(screen.getByTestId('payout-report-lock-note')).toHaveTextContent(
      "Requesting the payout report (Bajaj format) records it as this period's payment once the file is ready on the Downloads page.",
    );
    expect(await screen.findByTestId('payment-file-ok')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download payout report \(Bajaj format\)/ })).not.toBeDisabled();
    fireEvent.click(working);
    await waitFor(() => expect(workingMock).toHaveBeenCalledTimes(1));
    expect(releasesMock).not.toHaveBeenCalled(); // the working file is never a release → nothing to refresh
  });

  it('PE-B2: a standard tenant (Deoleo) keeps "Download payout report" and has no working-file button', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview({ rows: [payRow], totalPayoutRupees: 500 }) });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByRole('button', { name: /^Download payout report$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /working file/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('payout-client-format-note')).not.toBeInTheDocument();
  });
});

describe('PE-P: client-format payment file pre-check (owner D1, UX-H2 / UX-M1 / UX-L5, audit L2 / L4)', () => {
  const payRow: ComputePreviewRow = { outletCode: 'P1', kpiCode: 'VIS', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', payoutRupees: 500 };
  const bajaj = (over: Partial<ComputePreview> = {}) =>
    makePreview({ clientId: 'acme', rows: [payRow], totalPayoutRupees: 500, payoutReportFormat: 'CLIENT_TRACKER', payoutReportFormatName: 'Acme', ...over });

  it('PE-P1: blockers are listed BEFORE the click and the payment-file button is disabled with a visible reason; label from the server', async () => {
    previewMock.mockResolvedValue({ success: true, data: bajaj() });
    checkMock.mockResolvedValue({
      success: true,
      data: { ...CHECK_OK, formatName: 'Acme', blockers: [{ code: 'H1', name: null, programme: 'Unnati', reasons: ['ADHO: engine error'], kind: 'HELD_BACK' }] },
    });
    render(<ComputePage />);
    await runPreview();
    const blockers = await screen.findByTestId('payment-file-blockers');
    expect(blockers).toHaveTextContent('1 outlet with a data problem — the payment file cannot be made until it is fixed');
    expect(blockers).toHaveTextContent('H1 (Unnati): ADHO: engine error');
    expect(screen.getByRole('button', { name: /Download payout report \(Acme format\)/ })).toBeDisabled();
    expect(screen.getByTestId('money-disabled-reasons')).toHaveTextContent('Payout report (Acme format): 1 outlet with a data problem');
    expect(screen.getByRole('button', { name: /Download working file \(internal\)/ })).not.toBeDisabled();
    // The previewed month + its payoutKey (cacheable, not fresh).
    expect(checkMock).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-\d{2}$/), { payoutKey: 'pp_x', fresh: false });
  });

  it('PE-P2: the reconciliation preview ₹ → file ₹ and the data notes (client + internal) are shown', async () => {
    previewMock.mockResolvedValue({ success: true, data: bajaj() });
    checkMock.mockResolvedValue({
      success: true,
      data: {
        ...CHECK_OK,
        reconciliation: { previewPayout: 840, filePayout: 600, kycWithheld: { amount: 6043, outlets: 1 }, notOnFile: [{ code: 'Z9', amount: 240, why: 'no target or sales record for the month' }], other: 0 },
        notes: { client: ['Visibility pending for 2 outlets'], ops: ['1 outlet(s) paid 0 — no rule for LINES: U7'] },
      },
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('payment-file-reconciliation')).toHaveTextContent(
      'Preview ₹840 (already excludes ₹6,043 not payable for KYC, 1 outlet) − ₹240 not on the file (Z9 ₹240: no target or sales record for the month) → file ₹600.',
    );
    const notes = screen.getByTestId('payment-file-notes');
    expect(notes).toHaveTextContent('Visibility pending for 2 outlets (printed on the file)');
    expect(notes).toHaveTextContent('1 outlet(s) paid 0 — no rule for LINES: U7 (internal)');
  });

  it('PE-P3: engine disabled / month not closed / already paid by another file → the payment-file button is disabled, reason visible', async () => {
    previewMock.mockResolvedValue({ success: true, data: bajaj({ engineDisabled: true }) });
    render(<ComputePage />);
    await runPreview();
    await screen.findByTestId('payment-file-ok');
    expect(screen.getByRole('button', { name: /Download payout report \(Acme format\)/ })).toBeDisabled();
    expect(screen.getByTestId('money-disabled-reasons')).toHaveTextContent('The points engine is disabled for this client');
    cleanup();
    previewMock.mockResolvedValue({ success: true, data: bajaj() });
    checkMock.mockResolvedValue({ success: true, data: { ...CHECK_OK, refusal: 'November 2026 is not closed yet — …' } });
    render(<ComputePage />);
    fireEvent.click(screen.getByRole('button', { name: /run preview/i }));
    expect(await screen.findByTestId('payment-file-refusal')).toHaveTextContent('November 2026 is not closed yet');
    expect(screen.getByRole('button', { name: /Download payout report \(Acme format\)/ })).toBeDisabled();
  });

  it('PE-P4 (audit L2): a queued payment file is polled; once READY the releases + the check are refreshed (timers cleaned up)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      previewMock.mockResolvedValue({ success: true, data: bajaj() });
      payoutReportMock.mockResolvedValue({ kind: 'queued', message: 'Being prepared', exportRequestId: 'exp-5' });
      render(<ComputePage />);
      await runPreview();
      await screen.findByTestId('payment-file-ok');
      fireEvent.click(screen.getByRole('button', { name: /Download payout report \(Acme format\)/ }));
      await waitFor(() => expect(payoutReportMock).toHaveBeenCalledTimes(1));
      expect(payoutReportMock.mock.calls[0][1]).toMatch(/^Acme payout report - [A-Z][a-z]{2} \d{4}\.xlsx$/); // same name as the server
      await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1)); // right after queueing
      exportStatusMock.mockResolvedValue({ success: true, data: { id: 'exp-5', status: 'READY' } });
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      await waitFor(() => expect(exportStatusMock).toHaveBeenCalledWith('exp-5'));
      await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(2)); // once more when READY
      const checks = checkMock.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(20000);
      });
      expect(exportStatusMock).toHaveBeenCalledTimes(1); // polling stopped
      expect(checkMock.mock.calls.length).toBe(checks);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PE-R4: fix round 4 (audit L1 / L3)', () => {
  const payRow: ComputePreviewRow = { outletCode: 'P1', kpiCode: 'VIS', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', payoutRupees: 500 };
  const ptsRow: ComputePreviewRow = { outletCode: 'P2', kpiCode: 'CASES_SOLD', status: 'OK', awardType: 'POINTS', fieldId: 'cf', points: 100 };
  const bajaj = () =>
    makePreview({ clientId: 'acme', rows: [payRow, ptsRow], totalPayoutRupees: 500, payoutReportFormat: 'CLIENT_TRACKER', payoutReportFormatName: 'Acme', payoutKey: 'pp_r4' });

  it('L1: the first check sends the payoutKey (cacheable); a credit-upload download does NOT re-check; a payout download re-checks fresh', async () => {
    previewMock.mockResolvedValue({ success: true, data: bajaj() });
    render(<ComputePage />);
    await runPreview();
    await screen.findByTestId('payment-file-ok');
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(checkMock.mock.calls[0][1]).toEqual({ payoutKey: 'pp_r4', fresh: false });
    fireEvent.click(screen.getByRole('button', { name: /Download credit-upload file/ }));
    await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1));
    expect(checkMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Download payout report \(Acme format\)/ }));
    await waitFor(() => expect(checkMock).toHaveBeenCalledTimes(2));
    expect(checkMock.mock.calls[1][1]).toEqual({ payoutKey: 'pp_r4', fresh: true });
  });

  it('L3: a pre-check answer for a period that is no longer the applied one is ignored', async () => {
    let resolveFirst: (v: unknown) => void = () => undefined;
    checkMock.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    previewMock.mockResolvedValue({ success: true, data: bajaj() });
    render(<ComputePage />);
    await runPreview(); // check #1 (still in flight)
    // A different month is previewed before check #1 answers.
    fireEvent.change(screen.getByLabelText(/Period \*/), { target: { value: '2025-01' } });
    fireEvent.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(2));
    await screen.findByTestId('payment-file-ok'); // check #2 (default mock) for 2025-01
    await act(async () => {
      resolveFirst({ success: true, data: { ...CHECK_OK, period: checkMock.mock.calls[0][0], refusal: 'STALE ANSWER' } });
    });
    expect(screen.queryByText('STALE ANSWER')).not.toBeInTheDocument();
  });
});

describe('PE-N: returns exceeded sales — negative rate points (owner 2026-12-21)', () => {
  const DEDUCTION_ROW: ComputePreviewRow = {
    outletCode: 'OUT-020', outletName: 'Returns Store', kpiCode: 'CASES_SOLD', status: 'OK', awardType: 'POINTS',
    points: -50, achievement: -10, target: 100, returns: 'DEDUCTION', returnsWouldBe: -50,
    reason: 'Deduction — returns exceeded sales', explanation: '−10 × 5 = −50',
  };
  const HELD_ROW: ComputePreviewRow = {
    outletCode: 'OUT-021', outletName: 'Held Store', kpiCode: 'CASES_SOLD', status: 'OK', awardType: 'POINTS',
    points: 0, achievement: -4, target: 100, returns: 'HELD_AT_ZERO', returnsWouldBe: -20,
    reason: 'Held at 0 — returns exceeded sales', explanation: '−4 × 5 = −20 → 0',
  };
  const HELD_PAYOUT_ROW: ComputePreviewRow = {
    outletCode: 'OUT-022', kpiCode: 'CASES_SOLD', status: 'OK', awardType: 'PAYOUT', payoutRupees: 0,
    achievement: -3, target: 100, returns: 'HELD_AT_ZERO', returnsWouldBe: -40,
    reason: 'Held at 0 — returns exceeded sales (−₹40 not deducted — ₹ payouts can\'t be negative)', explanation: '→ ₹0',
  };
  const NEG_PREVIEW = () =>
    makePreview({
      clientId: 'bajaj',
      counts: { total: 4, ok: 4, skip: 0, error: 0, noRule: 0 },
      totalPoints: 1300,
      rows: [POINTS_ROW, DEDUCTION_ROW, HELD_ROW, HELD_PAYOUT_ROW],
      allowNegativeRatePoints: true,
      deductions: { rows: 1, outlets: 1, points: 50, netPoints: 1250 },
      heldAtZero: { rows: 2, outlets: 2, pointsNotDeducted: 0, payoutRupeesNotDeducted: 40 },
    });

  it('PE-N1: totals split into Credited / Deductions / Net (never only a net number) + the loud info box', async () => {
    previewMock.mockResolvedValue({ success: true, data: NEG_PREVIEW() });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('total-credited')).toHaveTextContent('+1,300Points to credit');
    expect(screen.queryByText('Credited points')).not.toBeInTheDocument();
    expect(screen.getByTestId('total-deductions')).toHaveTextContent('−50Deductions1 row / 1 outlet');
    expect(screen.getByTestId('total-net')).toHaveTextContent('1,250Net points');
    expect(screen.queryByText('Total points')).not.toBeInTheDocument();
    const box = screen.getByTestId('deductions-info');
    expect(box).toHaveTextContent('1 deduction row (−50 pts) — returns exceeded sales on rate rules.');
    expect(box).toHaveTextContent(
      "They go out in this month's credit file together with the credits (one file per month); upload it in Credits & Payouts → Upload. In-portal credit is not available for a month with deductions.",
    );
    expect(screen.queryByTestId('deductions-not-exportable')).not.toBeInTheDocument();
    // One credit file per month (owner 2026-12-22): no follow-up / deductions-only file is ever mentioned.
    expect(document.body.textContent).not.toMatch(/deductions-only|holds only the deductions|#excl/i);
    expect(screen.getByTestId('held-at-zero-info')).toHaveTextContent('2 rows (2 outlets) held at 0 — returns exceeded sales.');
    expect(screen.getByTestId('held-payout-not-deducted')).toHaveTextContent('−₹40 not deducted — ₹ payouts can\'t be negative');
  });

  it('PE-N2: a deduction row shows red −50 + its label; a held row shows 0 + the reason + would-be (never a bare 0)', async () => {
    previewMock.mockResolvedValue({ success: true, data: NEG_PREVIEW() });
    render(<ComputePage />);
    await runPreview();
    const okGroup = await screen.findByTestId('group-OK');
    const ded = within(okGroup).getByTestId('row-deduction-amount');
    expect(ded).toHaveTextContent('−50');
    expect(ded.className).toMatch(/text-red-600/);
    expect(within(okGroup).getByTestId('ok-group-deduction-count')).toHaveTextContent('1 of them is a deduction');
    const reasons = within(okGroup).getAllByTestId('row-reason').map((n) => n.textContent);
    expect(reasons).toContain('Deduction — returns exceeded sales —');
    expect(reasons).toContain('Held at 0 — returns exceeded sales —');
    expect(within(okGroup).getByTestId('row-held-amount')).toHaveTextContent('0');
    expect(within(okGroup).getByTestId('row-held-would-be')).toHaveTextContent('would be −20');
    // The held PAYOUT row: ₹0 + would be −₹40 + the server's reason.
    const payoutGroup = await screen.findByTestId('group-PAYOUT');
    expect(within(payoutGroup).getByTestId('row-held-amount')).toHaveTextContent('₹0');
    expect(within(payoutGroup).getByTestId('row-held-would-be')).toHaveTextContent('would be −₹40');
    expect(within(payoutGroup).getByTestId('row-reason')).toHaveTextContent(/−₹40 not deducted/);
  });

  it('PE-N3: a month with ANY deduction (plus credits) offers no Credit in portal — names the month + an example; credit file stays', async () => {
    previewMock.mockResolvedValue({ success: true, data: NEG_PREVIEW() });
    render(<ComputePage />);
    await runPreview();
    const msg = await screen.findByTestId('direct-credit-deductions');
    // The month is the page's date-relative default (never a hardcoded date).
    expect(msg.textContent).toMatch(
      /^[A-Z][a-z]+ \d{4} has 1 deduction \(e\.g\. OUT-020 −50\)\. In-portal credit can't deduct — download the credit file instead\.$/,
    );
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
    expect(commitMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /download credit-upload file/i })).not.toBeDisabled();
    expect(document.body.textContent).not.toMatch(/deductions-only|holds only the deductions|after you confirm the batch|#excl/i);
  });

  it('PE-N4: a run with ONLY deductions — same: no Credit in portal, the message (plural), and the credit file', async () => {
    const second: ComputePreviewRow = { ...DEDUCTION_ROW, outletCode: 'C', points: -20 };
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 2, ok: 2, skip: 0, error: 0, noRule: 0 },
        totalPoints: 0,
        rows: [second, DEDUCTION_ROW],
        allowNegativeRatePoints: true,
        deductions: { rows: 2, outlets: 2, points: 70, netPoints: -70 },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect((await screen.findByTestId('direct-credit-deductions')).textContent).toMatch(
      /has 2 deductions \(e\.g\. C −20\)\. In-portal credit can't deduct — download the credit file instead\.$/,
    );
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /download credit-upload file/i })).not.toBeDisabled();
    expect(screen.getByTestId('total-net')).toHaveTextContent('−70Net points');
  });

  it('PE-N5: the KYC banner names the deductions not applied', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        kycExcluded: { outlets: 1, rows: 1, codes: ['OUT-7'], byReason: [{ reason: 'KYC not approved', outlets: 1 }], withheldPoints: 0, withheldPayoutRupees: 0, withheldDeductionPoints: 30 },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('kyc-excluded-deductions')).toHaveTextContent('· −30 pts of deductions not applied (KYC)');
  });

  it('PE-N6: a preview WITHOUT the new fields renders as before (Deoleo)', async () => {
    previewMock.mockResolvedValue({ success: true, data: makePreview() });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByText('Total points')).toBeInTheDocument();
    for (const id of [
      'total-credited', 'total-deductions', 'total-net', 'deductions-info', 'held-at-zero-info', 'row-deduction-amount',
      'row-held-amount', 'ok-group-deduction-count', 'direct-credit-deductions', 'deductions-not-exportable',
    ]) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: /credit in portal/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /credit in portal/i }));
    expect(await screen.findByTestId('commit-result')).toBeInTheDocument();
    // Setting OFF tenant: the releases payload is the old shape — no pointsAmounts, pointsPaid keeps the `> 0` filter.
    await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1));
    expect(releasesMock.mock.calls[0][0]).not.toHaveProperty('pointsAmounts');
  });

  // ── Audit fix round (2026-12-21): upload deduction switch OFF, KYC deductions with no withheld outlets ──
  const DED_F: ComputePreviewRow = { ...DEDUCTION_ROW, fieldId: 'cf_pts' };
  const POS_F: ComputePreviewRow = { ...POINTS_ROW, fieldId: 'cf_pts' };
  const withRows = (over: Partial<ComputePreview> = {}) =>
    makePreview({
      clientId: 'bajaj',
      counts: { total: 2, ok: 2, skip: 0, error: 0, noRule: 0 },
      totalPoints: 1300,
      rows: [POS_F, DED_F],
      allowNegativeRatePoints: true,
      deductions: { rows: 1, outlets: 1, points: 50, netPoints: 1250 },
      ...over,
    });

  it('PE-N7: deductionsNotExportable → red box, credit-file download DISABLED with that reason; no in-portal credit', async () => {
    previewMock.mockResolvedValue({ success: true, data: withRows({ deductionsNotExportable: true }) });
    render(<ComputePage />);
    await runPreview();
    const REASON =
      "The credit file can't be downloaded: this client's credit-upload deductions are OFF, so this 1 deduction would be lost. Turn on credit-upload deductions for this client (Gifsy console → Clients → this client → Credits upload deductions), then run the preview again.";
    const warn = await screen.findByTestId('deductions-not-exportable');
    expect(warn).toHaveAttribute('role', 'alert');
    expect(warn).toHaveTextContent(REASON);
    expect(screen.queryByTestId('deductions-info')).not.toBeInTheDocument();
    const btn = screen.getByRole('button', { name: /download credit-upload file/i });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', REASON);
    expect(screen.getByTestId('money-disabled-reasons')).toHaveTextContent(REASON);
    fireEvent.click(btn);
    expect(exportMock).not.toHaveBeenCalled();
    // No in-portal credit either (a month with deductions), and it doesn't point at the blocked file.
    expect(screen.queryByRole('button', { name: /credit in portal/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('direct-credit-deductions').textContent).toMatch(
      /In-portal credit can't deduct — and the credit file is blocked until credit-upload deductions are turned on \(see above\)\.$/,
    );
    expect(screen.getByTestId('ok-group-deduction-count')).toHaveTextContent(
      "the credit file is blocked (this client's credit-upload deductions are OFF)",
    );
    expect(document.body.textContent).not.toMatch(/deductions-only|holds only the deductions|#excl/i);
  });

  it('PE-N8: setting ON → releasesStatus pointsPaid includes deduction pairs (≠ 0) + signed NET pointsAmounts per pair', async () => {
    const plusSamePair: ComputePreviewRow = { ...POS_F, outletCode: 'OUT-020', points: 30 };
    previewMock.mockResolvedValue({ success: true, data: withRows({ rows: [POS_F, DED_F, plusSamePair] }) });
    render(<ComputePage />);
    await runPreview();
    fireEvent.click(await screen.findByRole('button', { name: /download credit-upload file/i }));
    await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1));
    const body = releasesMock.mock.calls[0][0];
    expect(body.pointsPaid).toEqual(['OUT-001\tcf_pts', 'OUT-020\tcf_pts', 'OUT-020\tcf_pts']);
    expect(body.pointsAmounts).toEqual({ 'OUT-001\tcf_pts': 1300, 'OUT-020\tcf_pts': -20 });
    for (const gone of ['pointsDeductions', 'pointsCredits', 'pointsDeductionAmounts']) expect(body).not.toHaveProperty(gone);
  });

  it('PE-N8b: setting OFF → pointsPaid keeps the old > 0 filter and no pointsAmounts (byte-identical payload)', async () => {
    const zero: ComputePreviewRow = { ...POS_F, outletCode: 'OUT-030', points: 0 };
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({ counts: { total: 2, ok: 2, skip: 0, error: 0, noRule: 0 }, rows: [POS_F, zero] }),
    });
    render(<ComputePage />);
    await runPreview();
    fireEvent.click(await screen.findByRole('button', { name: /credit in portal/i }));
    await waitFor(() => expect(releasesMock).toHaveBeenCalledTimes(1));
    const body = releasesMock.mock.calls[0][0];
    expect(body.pointsPaid).toEqual(['OUT-001\tcf_pts']);
    expect(Object.keys(body).sort()).toEqual(['filtered', 'payoutKey', 'payoutPaid', 'period', 'pointsPaid', 'sourceKey']);
  });

  it('PE-N9: KYC-withheld deductions show even when no outlet credit was withheld (outlets 0)', async () => {
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        kycExcluded: {
          outlets: 0, rows: 0, codes: [], byReason: [], withheldPoints: 0, withheldPayoutRupees: 0,
          withheldDeductionRows: 2, withheldDeductionPoints: 70,
        },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    const line = await screen.findByTestId('kyc-excluded-deductions');
    expect(line).toHaveTextContent('−70 pts of deductions not applied (KYC) — 2 deduction rows of outlets whose KYC is not approved');
    expect(screen.queryByTestId('kyc-excluded')).not.toBeInTheDocument(); // no "0 outlets not paid" banner
  });

  it('PE-N10: setting OFF fixture (no returnsWouldBe) — a held row shows 0 + reason and no "would be"', async () => {
    const { returnsWouldBe: _drop, ...heldNoWouldBe } = HELD_ROW;
    void _drop;
    previewMock.mockResolvedValue({
      success: true,
      data: makePreview({
        counts: { total: 1, ok: 1, skip: 0, error: 0, noRule: 0 },
        totalPoints: 0,
        rows: [heldNoWouldBe],
        heldAtZero: { rows: 1, outlets: 1, pointsNotDeducted: 0, payoutRupeesNotDeducted: 0 },
      }),
    });
    render(<ComputePage />);
    await runPreview();
    expect(await screen.findByTestId('row-held-amount')).toHaveTextContent('0');
    expect(screen.getByTestId('row-reason')).toHaveTextContent('Held at 0 — returns exceeded sales');
    expect(screen.queryByTestId('row-held-would-be')).not.toBeInTheDocument();
    expect(screen.queryByTestId('held-payout-not-deducted')).not.toBeInTheDocument();
    expect(screen.queryByTestId('deductions-info')).not.toBeInTheDocument();
    expect(screen.getByText('Total points')).toBeInTheDocument();
  });
});
