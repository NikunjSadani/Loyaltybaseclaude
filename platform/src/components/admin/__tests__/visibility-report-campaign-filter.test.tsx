/// <reference types="vitest/globals" />
/**
 * VRC — the Visibility report's Campaign filter (VISIBILITY-CAMPAIGNS-DESIGN.md "Reports: campaign filter").
 *
 * VRC1: campaigns on → the campaign list loads; picking one narrows the report + the outlet list and BOTH Excel
 *       downloads carry it
 * VRC2: switch off (Bajaj) → no campaign request, no filter, the report/export calls of before
 * VRC3: the campaign list fails → a plain error with Retry (the report still shows every outlet, said so)
 * VRC4: "Standing (no campaign)" (value STANDING) narrows to the standing outlets (campaigns are additive, 2027-01-01)
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const getReport = vi.fn();
const getOutlets = vi.fn();
const downloadExport = vi.fn();
const listCampaignOptions = vi.fn();

const settings = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => settings.current }));

vi.mock('@/lib/visibility', () => ({
  visibilityApi: { downloadExport: (...a: unknown[]) => downloadExport(...a) },
}));
vi.mock('@/lib/visibility-campaigns-access', async (orig) => ({
  ...(await orig<typeof import('@/lib/visibility-campaigns-access')>()),
  listCampaignOptions: () => listCampaignOptions(),
}));
vi.mock('@/lib/visibility-report', async (orig) => {
  const actual = await orig<typeof import('@/lib/visibility-report')>();
  return {
    ...actual,
    currentIstMonth: () => '2027-01',
    monthOptions: () => [{ value: '2027-01', label: 'Jan 2027' }],
    visibilityReportApi: {
      getReport: (...a: unknown[]) => getReport(...a),
      getOutlets: (...a: unknown[]) => getOutlets(...a),
    },
  };
});

import { VisibilityReportView } from '../VisibilityReportView';

const tally = {
  inScope: 4, approved: 1, waiting: 1, needsRetake: 0, rejected: 1, closedNotApproved: 0, notCaptured: 1, missed: 0, notTracked: 0, partOldApp: 0,
  coveragePct: 25,
};
const REPORT = {
  month: '2027-01', windowKey: null, windows: [{ key: '2027-01-P1', closed: false }], windowClosed: false, frequencyPerMonth: 1,
  outletScope: ['RET'], outletsInScope: 4, summary: tally, notCounted: { outOfScope: 0, otherWindow: 0 },
  breakdowns: { programme: [], rep: [], manager: [] },
};
const OUTLETS = {
  month: '2027-01', windowKey: null, status: null, group: null, groupKey: null, groupLabel: null, rows: [],
  pagination: { page: 1, pageSize: 50, total: 0, pages: 1 },
};
const CAMPAIGNS = {
  success: true,
  data: {
    campaigns: [
      { id: 'cz', name: 'Zeta', startMonth: '2027-01', endMonth: '2027-03', status: 'LIVE', statusLabel: 'Live' },
      { id: 'ca', name: 'Alpha', startMonth: '2026-11', endMonth: '2026-12', status: 'ENDED', statusLabel: 'Ended' },
    ],
    pagination: { total: 2 },
  },
};
const ON = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { campaigns: true } };

beforeEach(() => {
  getReport.mockReset(); getOutlets.mockReset(); downloadExport.mockReset(); listCampaignOptions.mockReset();
  getReport.mockResolvedValue({ success: true, data: REPORT });
  getOutlets.mockResolvedValue({ success: true, data: OUTLETS });
  downloadExport.mockResolvedValue({ success: true });
  listCampaignOptions.mockResolvedValue(CAMPAIGNS);
  settings.current = ON;
});

describe('VRC — report campaign filter', () => {
  it('VRC1: picking a campaign narrows the report, the outlet list and both downloads', async () => {
    render(<VisibilityReportView variant="tenant" />);
    const select = await screen.findByRole('combobox', { name: 'Report campaign' });
    await waitFor(() => expect(select).not.toBeDisabled());
    const labels = Array.from((select as HTMLSelectElement).options).map((o) => o.textContent);
    expect(labels).toEqual([
      'All outlets',
      'Standing (no campaign)',
      'Alpha · November 2026 – December 2026 (Ended)',
      'Zeta · January 2027 – March 2027 (Live)',
    ]);
    fireEvent.change(select, { target: { value: 'cz' } });
    await waitFor(() => expect(getReport).toHaveBeenLastCalledWith('tenant', { month: '2027-01', windowKey: undefined, campaignId: 'cz' }));
    expect(await screen.findByText(/Coverage — Jan 2027 · Campaign: Zeta/)).toBeInTheDocument();
    expect(screen.getByTestId('report-export-campaign-note').textContent).toContain('“Zeta”');

    fireEvent.click(screen.getByRole('button', { name: /^Export Excel/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith('2027-01-P1', undefined, 'cz'));
    fireEvent.click(screen.getByRole('button', { name: /^Export Jan 2027/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith(undefined, '2027-01', 'cz'));

    fireEvent.click(screen.getByRole('button', { name: /^In scope: 4/ }));
    await waitFor(() => expect(getOutlets).toHaveBeenCalledWith('tenant', expect.objectContaining({ campaignId: 'cz' })));
  });

  it('VRC4: "Standing (no campaign)" sends campaignId=STANDING to the report, the outlet list and both downloads', async () => {
    render(<VisibilityReportView variant="tenant" />);
    const select = await screen.findByRole('combobox', { name: 'Report campaign' });
    await waitFor(() => expect(select).not.toBeDisabled());
    fireEvent.change(select, { target: { value: 'STANDING' } });
    await waitFor(() => expect(getReport).toHaveBeenLastCalledWith('tenant', { month: '2027-01', windowKey: undefined, campaignId: 'STANDING' }));
    expect(await screen.findByText(/Coverage — Jan 2027 · Standing \(no campaign\)/)).toBeInTheDocument();
    expect(screen.getByTestId('report-export-campaign-note').textContent).toBe('Both files include only the standing outlets (no campaign).');
    fireEvent.click(screen.getByRole('button', { name: /^Export Excel/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith('2027-01-P1', undefined, 'STANDING'));
    fireEvent.click(screen.getByRole('button', { name: /^Export Jan 2027/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith(undefined, '2027-01', 'STANDING'));
    fireEvent.click(screen.getByRole('button', { name: /^In scope: 4/ }));
    await waitFor(() => expect(getOutlets).toHaveBeenCalledWith('tenant', expect.objectContaining({ campaignId: 'STANDING' })));
  });

  it('VRC2: switch off → no campaign request, no filter, calls of before', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { outletScope: [] } };
    render(<VisibilityReportView variant="tenant" />);
    expect(await screen.findByText(/^Coverage — Jan 2027/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Report campaign' })).toBeNull();
    expect(listCampaignOptions).not.toHaveBeenCalled();
    expect(getReport).toHaveBeenCalledWith('tenant', { month: '2027-01', windowKey: undefined });
    fireEvent.click(screen.getByRole('button', { name: /^Export Excel/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalled());
    expect(downloadExport.mock.calls[0]).toEqual(['2027-01-P1']);
    fireEvent.click(screen.getByRole('button', { name: /^In scope: 4/ }));
    await waitFor(() => expect(getOutlets).toHaveBeenCalled());
    expect(getOutlets.mock.calls[0][1]).not.toHaveProperty('campaignId');
  });

  it('VRC5: TWO STREAMS — one outlet with a standing AND a campaign row → two rows, a Campaign column tells them apart', async () => {
    const base = {
      outletId: 'o1', outletCode: 'D1', outletName: 'Dual Store', programme: null, subProgramme: null, windowKey: '2027-01-P1',
      status: 'WAITING', captureId: null, rep: null, manager: null, capturedBy: null, capturedOn: null, reviewedBy: null,
      reviewedOn: null, imported: false,
    };
    getOutlets.mockResolvedValue({ success: true, data: { ...OUTLETS, rows: [
      { ...base, captureId: 'cap-s', campaignId: null, campaignName: null },
      { ...base, captureId: 'cap-c', campaignId: 'cz', campaignName: 'Zeta' },
    ], pagination: { page: 1, pageSize: 50, total: 2, pages: 1 } } });
    render(<VisibilityReportView variant="tenant" />);
    fireEvent.click(await screen.findByRole('button', { name: /^In scope: 4/ }));
    const standing = await screen.findByTestId('report-outlet-row-o1|2027-01-P1|');
    const campaign = screen.getByTestId('report-outlet-row-o1|2027-01-P1|cz');
    expect(screen.getByRole('columnheader', { name: 'Campaign' })).toBeInTheDocument();
    expect(standing.textContent).toContain('Standing');
    expect(campaign.textContent).toContain('Zeta');
  });

  it('VRC6: Bajaj rows (no campaignId key) → no Campaign column', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { outletScope: [] } };
    getOutlets.mockResolvedValue({ success: true, data: { ...OUTLETS, rows: [{
      outletId: 'o1', outletCode: 'P1', outletName: 'Plain Store', programme: null, subProgramme: null, windowKey: '2027-01-P1',
      status: 'WAITING', captureId: null, rep: null, manager: null, capturedBy: null, capturedOn: null, reviewedBy: null,
      reviewedOn: null, imported: false,
    }], pagination: { page: 1, pageSize: 50, total: 1, pages: 1 } } });
    render(<VisibilityReportView variant="tenant" />);
    fireEvent.click(await screen.findByRole('button', { name: /^In scope: 4/ }));
    expect(await screen.findByText('Plain Store')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Campaign' })).toBeNull();
  });

  it('VRC7: switched OFF with recorded campaignPeriods → the filter is still shown and applies', async () => {
    settings.current = {
      visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL',
      visibilityConfig: { outletScope: [], campaignPeriods: [{ fromMonth: '2026-11', toMonth: '2026-12' }] },
    };
    render(<VisibilityReportView variant="tenant" />);
    const select = await screen.findByRole('combobox', { name: 'Report campaign' });
    await waitFor(() => expect(select).not.toBeDisabled());
    fireEvent.change(select, { target: { value: 'ca' } });
    await waitFor(() => expect(getReport).toHaveBeenLastCalledWith('tenant', { month: '2027-01', windowKey: undefined, campaignId: 'ca' }));
  });

  it('VRC8: switched OFF, the campaign list is refused → Standing / All still offered, the reason said', async () => {
    settings.current = {
      visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL',
      visibilityConfig: { outletScope: [], campaignPeriods: [{ fromMonth: '2026-11', toMonth: '2026-12' }] },
    };
    listCampaignOptions.mockResolvedValue({ success: false, error: 'Visibility campaigns are off for this client.' });
    render(<VisibilityReportView variant="tenant" />);
    const note = await screen.findByTestId('report-campaign-filter-off-note');
    expect(note.textContent).toContain("Campaigns are switched off, so past campaigns can't be listed here");
    expect(screen.queryByTestId('report-campaign-filter-error')).toBeNull();
    const select = screen.getByRole('combobox', { name: 'Report campaign' });
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual(['All outlets', 'Standing (no campaign)']);
    fireEvent.change(select, { target: { value: 'STANDING' } });
    await waitFor(() => expect(getReport).toHaveBeenLastCalledWith('tenant', { month: '2027-01', windowKey: undefined, campaignId: 'STANDING' }));
  });

  it('VRC9: no settings flag, but the report response carries the campaign key → the filter is shown', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { outletScope: [] } };
    getReport.mockResolvedValue({ success: true, data: { ...REPORT, campaignId: null } });
    render(<VisibilityReportView variant="tenant" />);
    expect(await screen.findByRole('combobox', { name: 'Report campaign' })).toBeInTheDocument();
    expect(listCampaignOptions).toHaveBeenCalled();
  });

  it('VRC3: a failed campaign list says so and can be retried', async () => {
    listCampaignOptions.mockResolvedValueOnce({ success: false, error: 'Server error' });
    render(<VisibilityReportView variant="tenant" />);
    const alert = await screen.findByTestId('report-campaign-filter-error');
    expect(alert.textContent).toContain("Couldn't load the campaign list — Server error. The report shows every outlet (standing and campaign).");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Report campaign' })).toBeInTheDocument();
    expect(listCampaignOptions).toHaveBeenCalledTimes(2);
  });
});
