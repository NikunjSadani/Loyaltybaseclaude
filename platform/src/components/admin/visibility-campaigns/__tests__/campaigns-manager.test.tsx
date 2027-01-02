/// <reference types="vitest/globals" />
/**
 * VCM — Visibility campaigns management (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens").
 *
 * VCM1: switch OFF (Bajaj) → "not turned on" note, NO campaign request; hydrating → skeleton (never the off note).
 * VCM2: list → rows (status, months, outlets, form version) · empty · error + Retry.
 * VCM3: create → server refusal shown in its own words; success opens the campaign.
 * VCM4: date edit refused 409 → the clashing outlets + other campaign NAMED (details.clashes), "…and N more".
 * VCM5: un-archive clash (top-level clashes) named; End now asks first and shows the server refusal.
 * VCM6: remove outlets → the 3 outcomes, each listed with the server's per-outlet message; refusal shown.
 * VCM7: add outlets → preview (counts + reasons incl. a named clash) → confirm → added + refused-at-confirm listed.
 * VCM8: ended campaign → details/outlets read-only (no remove/add controls).
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

let mockSettings: Record<string, unknown> = {};
const mockReady = { current: true };
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => mockSettings,
  useGifsySettingsReady: () => mockReady.current,
  refreshGifsySettings: vi.fn(),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));

const m = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), endNow: vi.fn(), archive: vi.fn(), unarchive: vi.fn(),
  uploadSampleImage: vi.fn(), previewOutletsFile: vi.fn(), previewOutletsFilter: vi.fn(), confirmOutlets: vi.fn(),
  listOutlets: vi.fn(), removeOutlets: vi.fn(), downloadRefused: vi.fn(), history: vi.fn(), getForm: vi.fn(),
  saveFormDraft: vi.fn(), publishForm: vi.fn(),
}));
vi.mock('@/lib/visibility-campaigns', async () => {
  const actual = await vi.importActual<typeof import('@/lib/visibility-campaigns')>('@/lib/visibility-campaigns');
  return { ...actual, visibilityCampaignsApi: m };
});

import { CampaignsManager } from '../CampaignsManager';
import { currentIstMonth } from '@/lib/visibility-report';
import { shiftMonth } from './month-test-helpers';

const CUR = currentIstMonth();
const NEXT = shiftMonth(CUR, 1);
const LATER = shiftMonth(CUR, 3);

const ON = {
  visibilityEnabled: true,
  visibilityCaptureMode: 'PHOTO_APPROVAL',
  visibilityConfig: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, campaigns: true },
};

function camp(over: Record<string, unknown> = {}) {
  return {
    id: 'c1', name: 'Summer Cooler', startMonth: CUR, endMonth: LATER, instructions: null, sampleImageKeys: [], sampleImageUrls: [],
    status: 'LIVE', statusLabel: 'Live', archivedAt: null, outletCount: 12, formVersion: 1,
    createdAt: '2027-01-01T00:00:00Z', createdBy: { id: 'u', name: 'HO', role: 'CLIENT_ADMIN' },
    updatedAt: '2027-01-01T00:00:00Z', updatedBy: null,
    progress: { month: CUR, outletsThisMonth: 12, submitted: 3, onHold: 1, approved: 5, rejected: 1, changesRequested: 0 },
    ...over,
  };
}
const page1 = { page: 1, limit: 20, total: 1, pages: 1 };
const clash = (code: string) => ({
  outletId: `o-${code}`, outletCode: code, outletName: 'Sharma Stores', otherCampaignId: 'c9', otherCampaignName: 'Diwali Push',
  otherFromMonth: CUR, otherToMonth: NEXT, fromMonth: CUR, toMonth: LATER,
});

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  mockSettings = ON;
  mockReady.current = true;
  Object.values(m).forEach((f) => f.mockReset());
  apiGet.mockReset();
  apiGet.mockResolvedValue({ success: true, data: { outletTypes: [{ code: 'SSS', label: 'SSS' }], programs: [], subPrograms: [] } });
  m.list.mockResolvedValue({ success: true, data: { campaigns: [camp()], pagination: page1 } });
  m.get.mockResolvedValue({ success: true, data: { campaign: camp() } });
  m.listOutlets.mockResolvedValue({ success: true, data: { outlets: [], pagination: { page: 1, limit: 50, total: 0, pages: 0 } } });
  m.history.mockResolvedValue({ success: true, data: { events: [] } });
});

async function openCampaign() {
  render(<CampaignsManager />);
  fireEvent.click(await screen.findByRole('button', { name: 'Summer Cooler' }));
  await screen.findByTestId('campaign-detail');
}

describe('VCM1 — the switch gates everything', () => {
  it('switch OFF → the not-turned-on note and NO campaign request', () => {
    mockSettings = { ...ON, visibilityConfig: { ...ON.visibilityConfig, campaigns: undefined } };
    render(<CampaignsManager />);
    expect(screen.getByTestId('campaigns-off')).toHaveTextContent('Visibility campaigns are not turned on for this client.');
    expect(m.list).not.toHaveBeenCalled();
  });
  it('visibility off or amount-upload mode → off even with campaigns: true', () => {
    mockSettings = { ...ON, visibilityCaptureMode: 'AMOUNT_UPLOAD' };
    const { unmount } = render(<CampaignsManager />);
    expect(screen.getByTestId('campaigns-off')).toBeInTheDocument();
    unmount();
    mockSettings = { ...ON, visibilityEnabled: false };
    render(<CampaignsManager />);
    expect(screen.getByTestId('campaigns-off')).toBeInTheDocument();
    expect(m.list).not.toHaveBeenCalled();
  });
  it('settings still hydrating → skeleton, not the off note', () => {
    mockReady.current = false;
    render(<CampaignsManager />);
    expect(screen.getByTestId('campaigns-settings-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('campaigns-off')).not.toBeInTheDocument();
  });
});

describe('VCM2 — list', () => {
  it('renders status, months, outlet count, this month and form version', async () => {
    render(<CampaignsManager />);
    const row = (await screen.findByRole('button', { name: 'Summer Cooler' })).closest('tr')!;
    expect(within(row).getByText('Live')).toBeInTheDocument();
    expect(within(row).getByText('12')).toBeInTheDocument();
    expect(within(row).getByText(/5 approved/)).toBeInTheDocument();
    expect(within(row).getByText(/1 on hold/)).toBeInTheDocument();
    expect(within(row).getByText('Version 1')).toBeInTheDocument();
  });
  it('unpublished form is called out', async () => {
    m.list.mockResolvedValue({ success: true, data: { campaigns: [camp({ formVersion: null })], pagination: page1 } });
    render(<CampaignsManager />);
    expect(await screen.findByText(/Not published — reps cannot capture/)).toBeInTheDocument();
  });
  it('empty → plain empty state', async () => {
    m.list.mockResolvedValue({ success: true, data: { campaigns: [], pagination: { ...page1, total: 0, pages: 0 } } });
    render(<CampaignsManager />);
    expect(await screen.findByTestId('campaign-list-empty')).toHaveTextContent('No campaigns yet.');
  });
  it('error → the server reason + Retry reloads', async () => {
    m.list.mockResolvedValueOnce({ success: false, error: 'Open a client first ("Work in client") — visibility campaigns belong to one client. Nothing was changed.', status: 400 });
    render(<CampaignsManager />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Open a client first/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Summer Cooler' })).toBeInTheDocument();
    expect(m.list).toHaveBeenCalledTimes(2);
  });
});

describe('VCM3 — create', () => {
  it('refusal shown in the server words; a second click while saving does nothing', async () => {
    let resolve!: (v: unknown) => void;
    m.create.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<CampaignsManager />);
    fireEvent.click(await screen.findByRole('button', { name: /new campaign/i }));
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Winter' } });
    fireEvent.change(screen.getByLabelText('End month (included)'), { target: { value: NEXT } });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Saving…' }));
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create).toHaveBeenCalledWith({ name: 'Winter', startMonth: CUR, endMonth: NEXT, instructions: null, sampleImageKeys: [] });
    resolve({ success: false, error: 'A campaign named "Winter" already exists for this client. Choose another name.', status: 400 });
    expect(await screen.findByTestId('campaign-refusal')).toHaveTextContent('A campaign named "Winter" already exists');
  });
  it('success opens the new campaign', async () => {
    m.create.mockResolvedValue({ success: true, data: { campaign: camp({ id: 'c2', name: 'Winter', status: 'SCHEDULED', statusLabel: 'Scheduled' }) } });
    m.get.mockResolvedValue({ success: true, data: { campaign: camp({ id: 'c2', name: 'Winter', status: 'SCHEDULED', statusLabel: 'Scheduled' }) } });
    render(<CampaignsManager />);
    fireEvent.click(await screen.findByRole('button', { name: /new campaign/i }));
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Winter' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
    expect(await screen.findByRole('heading', { name: 'Winter' })).toBeInTheDocument();
    expect(m.get).toHaveBeenCalledWith('c2');
  });
});

describe('VCM4 — overlap refusal on a date edit names the clash', () => {
  it('lists each clashing outlet with the other campaign and both month ranges, plus the remainder count', async () => {
    m.update.mockResolvedValue({
      success: false, status: 409,
      error: 'This change would put 21 outlets in two live campaigns at once. Nothing was changed. The first 20 are listed.',
      clashes: [clash('OUT-1'), clash('OUT-2')], totalClashes: 21,
    });
    await openCampaign();
    fireEvent.change(screen.getByLabelText('End month (included)'), { target: { value: shiftMonth(CUR, 5) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const note = await screen.findByTestId('campaign-refusal');
    expect(note).toHaveTextContent('This change would put 21 outlets in two live campaigns at once.');
    const items = within(screen.getByTestId('campaign-clash-list')).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Outlet OUT-1 (Sharma Stores) is already in the campaign "Diwali Push"');
    expect(note).toHaveTextContent('…and 19 more.');
    // Only the changed key was sent (start is locked on a live campaign and unchanged).
    expect(m.update).toHaveBeenCalledWith('c1', { endMonth: shiftMonth(CUR, 5) });
  });
  it('a saved edit says so and re-seeds the fields from the server', async () => {
    m.update.mockResolvedValue({ success: true, data: { campaign: camp({ name: 'Summer Cooler 2', updatedAt: '2027-01-02T00:00:00Z' }) } });
    await openCampaign();
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Summer Cooler 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Campaign saved.')).toBeInTheDocument();
    expect(m.update).toHaveBeenCalledWith('c1', { name: 'Summer Cooler 2' });
    expect(screen.getByRole('heading', { name: 'Summer Cooler 2' })).toBeInTheDocument();
    expect(screen.getByLabelText('Campaign name')).toHaveValue('Summer Cooler 2');
  });
  it('live campaign → start month locked with the reason', async () => {
    await openCampaign();
    expect(screen.getByLabelText('Start month')).toBeDisabled();
    expect(screen.getByText(/its start month can no longer change/)).toBeInTheDocument();
  });
});

describe('VCM5 — lifecycle actions', () => {
  it('un-archive clash is refused with the named campaign', async () => {
    m.get.mockResolvedValue({ success: true, data: { campaign: camp({ status: 'ARCHIVED', statusLabel: 'Archived', archivedAt: '2027-01-01T00:00:00Z', startMonth: NEXT }) } });
    m.unarchive.mockResolvedValue({ success: false, status: 409, error: 'This change would put 1 outlet in two live campaigns at once. Nothing was changed.', clashes: [clash('OUT-7')], totalClashes: 1 });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Un-archive' }));
    const note = await screen.findByTestId('campaign-action-refusal');
    expect(note).toHaveTextContent('Outlet OUT-7 (Sharma Stores) is already in the campaign "Diwali Push"');
  });
  it('End now asks first; "no" sends nothing; a refusal is shown', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    m.endNow.mockResolvedValue({ success: false, status: 400, error: 'This campaign already ends after January 2027. Nothing was changed.' });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'End now' }));
    expect(m.endNow).not.toHaveBeenCalled();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'End now' }));
    expect(await screen.findByTestId('campaign-action-refusal')).toHaveTextContent('already ends after');
    confirmSpy.mockRestore();
  });
});

describe('VCM6 — remove outlets: the three outcomes', () => {
  const rows = ['A1', 'B2', 'C3'].map((code, i) => ({
    membershipId: `m${i}`, outletId: `o${i}`, outletCode: code, outletName: `Outlet ${code}`, state: 'MH', zone: 'W',
    fromMonth: CUR, toMonth: LATER, addedAt: '', addedBy: { id: 'u', name: 'HO', role: 'CLIENT_ADMIN' }, removedAt: null, removedBy: null,
  }));
  beforeEach(() => {
    m.listOutlets.mockResolvedValue({ success: true, data: { outlets: rows, pagination: { page: 1, limit: 50, total: 3, pages: 1 } } });
  });

  it('each outcome is shown with its outlets and the server message', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    m.removeOutlets.mockResolvedValue({
      success: true,
      data: {
        removed: 1, endedAtPreviousMonth: 1, endsAfterThisMonth: 1, campaign: camp({ outletCount: 10 }),
        outcomes: [
          { outletId: 'o0', outletCode: 'A1', outcome: 'ENDS_AFTER_THIS_MONTH', message: 'Removed from next month — a photo was already taken this month.' },
          { outletId: 'o1', outletCode: 'B2', outcome: 'ENDED_LAST_MONTH', message: 'Removed from this month — its photos from earlier months stay in the campaign.' },
          { outletId: 'o2', outletCode: 'C3', outcome: 'REMOVED', message: 'Removed from the campaign.' },
        ],
      },
    });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    fireEvent.click(screen.getByRole('button', { name: /Remove selected \(3\)/ }));
    const box = await screen.findByTestId('remove-outcomes');
    expect(m.removeOutlets).toHaveBeenCalledWith('c1', ['o0', 'o1', 'o2']);
    expect(box).toHaveTextContent('1 removed · 1 left from this month · 1 stay this month and leave from next month');
    expect(within(screen.getByTestId('remove-outcome-ENDS_AFTER_THIS_MONTH')).getByText(/A1/).closest('li')).toHaveTextContent('a photo was already taken this month');
    expect(within(screen.getByTestId('remove-outcome-ENDED_LAST_MONTH')).getByText(/B2/)).toBeInTheDocument();
    expect(within(screen.getByTestId('remove-outcome-REMOVED')).getByText(/C3/)).toBeInTheDocument();
  });

  it('a refusal (whole request) is shown in the server words', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    m.removeOutlets.mockResolvedValue({ success: false, status: 400, error: '1 of the selected outlets is not in this campaign any more. Nothing was changed. Refresh the list and try again.' });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    fireEvent.click(await screen.findByLabelText('Select outlet A1'));
    fireEvent.click(screen.getByRole('button', { name: /Remove selected \(1\)/ }));
    expect(await screen.findByTestId('remove-refusal')).toHaveTextContent('not in this campaign any more');
  });

  it('outlet list error → reason + Retry', async () => {
    m.listOutlets.mockResolvedValueOnce({ success: false, error: 'Visibility campaigns are not turned on for this client.', status: 403 });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    expect(await screen.findByText('Visibility campaigns are not turned on for this client.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('A1')).toBeInTheDocument();
  });
});

describe('VCM7 — add outlets: preview → confirm', () => {
  const preview = {
    previewId: 'p1', fromMonth: CUR, toMonth: LATER, refusedDownloadUrl: '/v1/visibility/campaigns/c1/outlets/preview/p1/refused.xlsx',
    counts: { WILL_ADD: 2, ALREADY_IN: 0, UNKNOWN_CODE: 1, NOT_APPLICABLE: 0, NOT_CAPTURABLE_WARN: 0, DUPLICATE_IN_FILE: 0, CLASH: 1 },
    rows: [
      { rowNumber: 2, outletCode: 'A1', outletId: 'o1', outletName: 'A', state: null, zone: null, status: 'WILL_ADD', statusLabel: 'Will add', message: null, clash: null },
      { rowNumber: 3, outletCode: 'A2', outletId: 'o2', outletName: 'B', state: null, zone: null, status: 'WILL_ADD', statusLabel: 'Will add', message: null, clash: null },
      { rowNumber: 4, outletCode: 'ZZ', outletId: null, outletName: null, state: null, zone: null, status: 'UNKNOWN_CODE', statusLabel: 'Unknown outlet code', message: 'No outlet with this code exists for this client.', clash: null },
      { rowNumber: 5, outletCode: 'C9', outletId: 'o9', outletName: 'C', state: null, zone: null, status: 'CLASH', statusLabel: 'Clash — already in another campaign', message: 'Outlet C9 is already in the campaign "Diwali Push" for January 2027, which overlaps …', clash: null },
    ],
  };

  it('file preview lists refused rows with reasons; confirm adds and lists the ones refused at confirm', async () => {
    m.previewOutletsFile.mockResolvedValue({ success: true, data: preview });
    m.confirmOutlets.mockResolvedValue({
      success: true,
      data: {
        added: 1, refusedDownloadUrl: null, campaign: camp({ outletCount: 13 }),
        refused: [{ ...preview.rows[1], status: 'CLASH', statusLabel: 'Clash', message: 'Outlet A2 is already in the campaign "Rival" for …' }],
      },
    });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    fireEvent.click(await screen.findByRole('button', { name: /add outlets/i }));
    // No file chosen → a plain refusal, no request.
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByTestId('preview-refusal')).toHaveTextContent('Choose an Excel (.xlsx) file');
    expect(m.previewOutletsFile).not.toHaveBeenCalled();

    const file = new File(['x'], 'outlets.xlsx');
    fireEvent.change(screen.getByLabelText(/Excel file \(\.xlsx\)/), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const box = await screen.findByTestId('outlet-preview');
    expect(m.previewOutletsFile).toHaveBeenCalledWith('c1', file);
    expect(within(box).getByTestId('preview-count-WILL_ADD')).toHaveTextContent('Will add: 2');
    expect(within(box).getByTestId('preview-count-CLASH')).toHaveTextContent('In another campaign: 1');
    expect(within(box).getByText('No outlet with this code exists for this client.')).toBeInTheDocument();
    expect(within(box).getByText(/already in the campaign "Diwali Push"/)).toBeInTheDocument();
    // WILL_ADD rows are hidden unless asked for.
    expect(within(box).queryByText('A1')).not.toBeInTheDocument();

    fireEvent.click(within(box).getByRole('button', { name: 'Add 2 outlets' }));
    const res = await screen.findByTestId('confirm-result');
    expect(m.confirmOutlets).toHaveBeenCalledWith('c1', 'p1');
    expect(res).toHaveTextContent('Added 1 outlet.');
    expect(res).toHaveTextContent('1 outlet was not added');
    expect(res).toHaveTextContent('already in the campaign "Rival"');
  });

  it('filter matches nothing → a plain "no outlets match" empty state (not an error), filters kept; nothing addable disables confirm', async () => {
    m.previewOutletsFilter.mockResolvedValueOnce({ success: false, status: 400, error: 'No outlets in visibility scope match this filter. Nothing to preview.' });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    fireEvent.click(await screen.findByRole('button', { name: /add outlets/i }));
    fireEvent.click(screen.getByRole('button', { name: 'By filter' }));
    fireEvent.change(screen.getByLabelText(/States/), { target: { value: 'MH, GJ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByTestId('preview-no-match')).toHaveTextContent('No outlets match these filters');
    expect(screen.queryByTestId('preview-refusal')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/States/)).toHaveValue('MH, GJ');
    expect(m.previewOutletsFilter).toHaveBeenCalledWith('c1', expect.objectContaining({ states: ['MH', 'GJ'] }));
    // Editing a filter clears the empty state.
    fireEvent.change(screen.getByLabelText(/States/), { target: { value: 'MH' } });
    expect(screen.queryByTestId('preview-no-match')).not.toBeInTheDocument();

    // A different 400 is still a refusal in the server's words.
    m.previewOutletsFilter.mockResolvedValueOnce({ success: false, status: 400, error: 'Pick at most 50 states.' });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByTestId('preview-refusal')).toHaveTextContent('Pick at most 50 states.');

    m.previewOutletsFilter.mockResolvedValueOnce({
      success: true,
      data: { ...preview, counts: { ...preview.counts, WILL_ADD: 0 }, rows: preview.rows.slice(2) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const box = await screen.findByTestId('outlet-preview');
    expect(within(box).getByRole('button', { name: 'Add 0 outlets' })).toBeDisabled();
    expect(within(box).getByText(/None of these outlets can be added/)).toBeInTheDocument();
  });
});

describe('VCM8 — ended campaign is read-only', () => {
  it('no save / add / remove controls, with the reason', async () => {
    m.get.mockResolvedValue({ success: true, data: { campaign: camp({ status: 'ENDED', statusLabel: 'Ended', startMonth: shiftMonth(CUR, -3), endMonth: shiftMonth(CUR, -1) }) } });
    await openCampaign();
    expect(screen.getByText('This campaign has ended — it can no longer be changed.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End now' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));
    await waitFor(() => expect(m.listOutlets).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /add outlets/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove selected/i })).not.toBeInTheDocument();
  });
});
