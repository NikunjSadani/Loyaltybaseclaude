/// <reference types="vitest/globals" />
/**
 * VCX — campaign screens UI/UX audit fixes.
 *
 * VCX1 (U12): campaign tabs are plain buttons with aria-pressed (no tablist); loading blocks are announced (role=status).
 * VCX2 (U1/U2): a page past the end after a remove is moved back to the last page; an empty page with outlets left says so.
 * VCX3 (U3): "Select all N matching outlets" → confirm states N (en-IN) + the search → the matching body; 409 → message +
 *            refetch; more than 10,000 → no select-all, told to narrow.
 * VCX4 (U4/U5): unsaved Details edits → switching tabs / going back / a lifecycle action ask first; the dirty state is
 *            reported up (onDirtyChange) and the browser unload warning is armed; a new campaign asks on Back.
 * VCX5 (U8): history — actor name + role word, months worded, times in IST, outlet events summarised, counts grouped.
 * VCX6 (U9): counts in en-IN grouping (list, header, outlets pager).
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const mockSettings = {
  visibilityEnabled: true,
  visibilityCaptureMode: 'PHOTO_APPROVAL',
  visibilityConfig: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, campaigns: true },
};
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => mockSettings,
  useGifsySettingsReady: () => true,
  refreshGifsySettings: vi.fn(),
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));

const m = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), endNow: vi.fn(), archive: vi.fn(), unarchive: vi.fn(),
  uploadSampleImage: vi.fn(), previewOutletsFile: vi.fn(), previewOutletsFilter: vi.fn(), confirmOutlets: vi.fn(),
  listOutlets: vi.fn(), removeOutlets: vi.fn(), downloadRefused: vi.fn(), history: vi.fn(), getForm: vi.fn(),
  saveFormDraft: vi.fn(), publishForm: vi.fn(), switchSummary: vi.fn(),
}));
vi.mock('@/lib/visibility-campaigns', async () => {
  const actual = await vi.importActual<typeof import('@/lib/visibility-campaigns')>('@/lib/visibility-campaigns');
  return { ...actual, visibilityCampaignsApi: m };
});

import { CampaignsManager, UNSAVED_NEW_CAMPAIGN_TEXT } from '../CampaignsManager';
import { UNSAVED_DETAILS_TEXT } from '../CampaignDetail';
import { currentIstMonth } from '@/lib/visibility-report';
import { shiftMonth } from './month-test-helpers';

const CUR = currentIstMonth();
const LATER = shiftMonth(CUR, 3);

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
function outletRow(i: number) {
  return {
    membershipId: `m${i}`, outletId: `o${i}`, outletCode: `OC${i}`, outletName: `Outlet ${i}`, state: 'MH', zone: 'W',
    fromMonth: CUR, toMonth: LATER, addedAt: '', addedBy: { id: 'u', name: 'HO', role: 'CLIENT_ADMIN' }, removedAt: null, removedBy: null,
  };
}
const rowsN = (n: number, from = 0) => Array.from({ length: n }, (_, i) => outletRow(from + i));

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  apiGet.mockReset();
  apiGet.mockResolvedValue({ success: true, data: { outletTypes: [], programs: [], subPrograms: [] } });
  m.list.mockResolvedValue({ success: true, data: { campaigns: [camp()], pagination: { page: 1, limit: 20, total: 1, pages: 1 } } });
  m.get.mockResolvedValue({ success: true, data: { campaign: camp() } });
  m.listOutlets.mockResolvedValue({ success: true, data: { outlets: [], pagination: { page: 1, limit: 50, total: 0, pages: 0 }, removableTotal: 0 } });
  m.history.mockResolvedValue({ success: true, data: { events: [] } });
});

async function openCampaign(props: { onDirtyChange?: (d: boolean) => void } = {}) {
  render(<CampaignsManager {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Summer Cooler' }));
  await screen.findByTestId('campaign-detail');
}
const openOutlets = () => fireEvent.click(screen.getByRole('button', { name: 'Outlets' }));

describe('VCX1 — tabs + loading (U12)', () => {
  it('campaign tabs are buttons with aria-pressed, no tablist / tab roles', async () => {
    await openCampaign();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Outlets' })).toHaveAttribute('aria-pressed', 'false');
    openOutlets();
    expect(screen.getByRole('button', { name: 'Outlets' })).toHaveAttribute('aria-pressed', 'true');
    await screen.findByTestId('campaign-outlets-empty');
  });

  it('a loading block is a polite status with readable text', async () => {
    m.list.mockReturnValue(new Promise(() => {}));
    render(<CampaignsManager />);
    const status = await screen.findByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Loading campaigns…');
  });
});

describe('VCX2 — outlet pages after a remove (U1/U2)', () => {
  it('the last page emptied by a remove → moves back to the page that exists and refetches it', async () => {
    let total = 51;
    m.listOutlets.mockImplementation(async (_id: string, q: { page: number }) => {
      const pages = Math.ceil(total / 50);
      const start = (q.page - 1) * 50;
      const rows = rowsN(Math.max(0, Math.min(50, total - start)), start);
      return { success: true, data: { outlets: rows, pagination: { page: q.page, limit: 50, total, pages }, removableTotal: total } };
    });
    m.removeOutlets.mockImplementation(async () => {
      total = 50;
      return { success: true, data: { removed: 1, endedAtPreviousMonth: 0, endsAfterThisMonth: 0, outcomes: [{ outletId: 'o50', outletCode: 'OC50', outcome: 'REMOVED', message: 'Removed from the campaign.' }], campaign: camp({ outletCount: 50 }) } };
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await openCampaign();
    openOutlets();
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    fireEvent.click(await screen.findByLabelText('Select outlet OC50'));
    fireEvent.click(screen.getByRole('button', { name: /Remove selected \(1\)/ }));
    await screen.findByTestId('remove-outcomes');
    // page 2 no longer exists → page 1 is fetched and shown (never "No outlets in this campaign yet").
    await waitFor(() => expect(m.listOutlets).toHaveBeenLastCalledWith('c1', expect.objectContaining({ page: 1 })));
    expect(await screen.findByText('OC0')).toBeInTheDocument();
    expect(screen.queryByTestId('campaign-outlets-empty')).not.toBeInTheDocument();
  });

  it('an empty page while the list still has outlets says so (not "no outlets")', async () => {
    m.listOutlets.mockResolvedValue({ success: true, data: { outlets: [], pagination: { page: 1, limit: 50, total: 1234, pages: 25 }, removableTotal: 1234 } });
    await openCampaign();
    openOutlets();
    expect(await screen.findByTestId('campaign-outlets-page-empty')).toHaveTextContent('No outlets on this page — the list has 1,234 outlets.');
    expect(screen.queryByTestId('campaign-outlets-empty')).not.toBeInTheDocument();
  });
});

describe('VCX3 — remove all matching (U3)', () => {
  const page = (removableTotal: number, q?: string) => ({
    success: true,
    data: { outlets: rowsN(3), pagination: { page: 1, limit: 50, total: removableTotal, pages: Math.ceil(removableTotal / 50) }, removableTotal, q },
  });

  it('whole page ticked → "Select all 1,234" → confirm states the count → sends the matching body', async () => {
    m.listOutlets.mockResolvedValue(page(1234));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    m.removeOutlets.mockResolvedValue({ success: true, data: { removed: 1234, endedAtPreviousMonth: 0, endsAfterThisMonth: 0, outcomes: [], campaign: camp({ outletCount: 0 }) } });
    await openCampaign();
    openOutlets();
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    const banner = screen.getByTestId('select-all-matching');
    expect(banner).toHaveTextContent('All 3 outlets on this page are selected.');
    fireEvent.click(within(banner).getByRole('button', { name: 'Select all 1,234 outlets in this campaign' }));
    expect(screen.getByTestId('select-all-matching')).toHaveTextContent('All 1,234 outlets in this campaign are selected.');
    fireEvent.click(screen.getByRole('button', { name: 'Remove all matching (1,234)' }));
    expect(confirmSpy.mock.calls[0][0]).toMatch(/Remove all 1,234 outlets from "Summer Cooler"\?/);
    await screen.findByTestId('remove-outcomes');
    expect(m.removeOutlets).toHaveBeenCalledWith('c1', { matching: { q: undefined }, expectedTotal: 1234 });
    expect(screen.getByTestId('remove-outcomes')).toHaveTextContent('Done: 1,234 removed');
  });

  it('with a search → the banner + confirm name the search, and the body carries it', async () => {
    m.listOutlets.mockResolvedValue(page(120));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    m.removeOutlets.mockResolvedValue({ success: true, data: { removed: 120, endedAtPreviousMonth: 0, endsAfterThisMonth: 0, outcomes: [], campaign: camp() } });
    await openCampaign();
    openOutlets();
    await screen.findByText('OC0');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search outlets' }), { target: { value: 'Sharma' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search outlets' }));
    await waitFor(() => expect(m.listOutlets).toHaveBeenLastCalledWith('c1', expect.objectContaining({ q: 'Sharma' })));
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    fireEvent.click(screen.getByRole('button', { name: 'Select all 120 outlets matching "Sharma"' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove all matching (120)' }));
    expect(confirmSpy.mock.calls[0][0]).toContain('Remove all 120 outlets matching "Sharma" from "Summer Cooler"?');
    await waitFor(() => expect(m.removeOutlets).toHaveBeenCalledWith('c1', { matching: { q: 'Sharma' }, expectedTotal: 120 }));
  });

  it('409 (the list changed) → the server message, nothing selected, the list refetched', async () => {
    m.listOutlets.mockResolvedValue(page(1234));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    m.removeOutlets.mockResolvedValue({ success: false, status: 409, error: 'The list changed — 1,200 outlets now match. Nothing was removed; check the list and try again.' });
    await openCampaign();
    openOutlets();
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    fireEvent.click(screen.getByRole('button', { name: 'Select all 1,234 outlets in this campaign' }));
    const calls = m.listOutlets.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Remove all matching (1,234)' }));
    expect(await screen.findByTestId('remove-refusal')).toHaveTextContent('The list changed — 1,200 outlets now match. Nothing was removed');
    await waitFor(() => expect(m.listOutlets.mock.calls.length).toBeGreaterThan(calls));
    expect(screen.getByRole('button', { name: 'Remove selected' })).toBeDisabled();
    expect(screen.queryByTestId('select-all-matching')).not.toBeInTheDocument();
  });

  it('more than 10,000 match → no "select all", told to narrow the search; unticking one row clears the banner', async () => {
    m.listOutlets.mockResolvedValue(page(12000));
    await openCampaign();
    openOutlets();
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    expect(screen.getByTestId('select-all-matching-too-many')).toHaveTextContent('12,000 outlets match — more than 10,000');
    expect(screen.queryByRole('button', { name: /^Select all .* in this campaign$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Select outlet OC0'));
    expect(screen.queryByTestId('select-all-matching')).not.toBeInTheDocument();
  });

  it('all matching rows already on the page → no banner', async () => {
    m.listOutlets.mockResolvedValue(page(3));
    await openCampaign();
    openOutlets();
    fireEvent.click(await screen.findByLabelText('Select all outlets on this page'));
    expect(screen.queryByTestId('select-all-matching')).not.toBeInTheDocument();
  });
});

describe('VCX4 — unsaved changes guard (U4/U5)', () => {
  it('unsaved Details → switching tab asks; Cancel stays, OK leaves; dirty is reported up and unload is warned', async () => {
    const onDirty = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await openCampaign({ onDirtyChange: onDirty });
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Summer Cooler 2' } });
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(true));

    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);

    openOutlets();
    expect(confirmSpy).toHaveBeenCalledWith(UNSAVED_DETAILS_TEXT);
    expect(screen.getByLabelText('Campaign name')).toHaveValue('Summer Cooler 2');

    confirmSpy.mockReturnValue(true);
    openOutlets();
    expect(await screen.findByTestId('campaign-outlets')).toBeInTheDocument();
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
  });

  it('unsaved Details → "All campaigns" asks first', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await openCampaign();
    fireEvent.change(screen.getByLabelText('Instructions for reps (optional)'), { target: { value: 'Shoot the cooler' } });
    fireEvent.click(screen.getByRole('button', { name: /All campaigns/ }));
    expect(confirmSpy).toHaveBeenCalledWith(UNSAVED_DETAILS_TEXT);
    expect(screen.getByTestId('campaign-detail')).toBeInTheDocument();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /All campaigns/ }));
    expect(await screen.findByTestId('campaign-list')).toBeInTheDocument();
  });

  it('nothing changed → no question on tab switch', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    await openCampaign();
    openOutlets();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('campaign-outlets')).toBeInTheDocument();
  });

  it('a lifecycle action with unsaved Details says the edits will be lost', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await openCampaign();
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'X' } });
    fireEvent.click(screen.getByRole('button', { name: 'End now' }));
    expect(confirmSpy.mock.calls[0][0]).toContain('Your unsaved changes to the details will be lost.');
    expect(m.endNow).not.toHaveBeenCalled();
  });

  it('a new campaign with something typed → Back asks; Cancel does not', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<CampaignsManager />);
    fireEvent.click(await screen.findByRole('button', { name: /new campaign/i }));
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Winter' } });
    fireEvent.click(screen.getByRole('button', { name: /All campaigns/ }));
    expect(confirmSpy).toHaveBeenCalledWith(UNSAVED_NEW_CAMPAIGN_TEXT);
    expect(screen.getByTestId('campaign-editor')).toBeInTheDocument();
    confirmSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('campaign-list')).toBeInTheDocument();
  });
});

describe('VCX5 — history wording (U8)', () => {
  it('actor with role word, months worded, IST time, outlet events summarised, counts grouped', async () => {
    m.history.mockResolvedValue({
      success: true,
      data: {
        events: [
          {
            id: 'e1', action: 'UPDATED', actionLabel: 'Details changed', outletCount: null, outletCodes: null,
            changes: { endMonth: { before: '2027-03', after: '2027-05' }, archived: { before: true, after: false } },
            actor: { id: 'u1', name: 'Asha', role: 'CLIENT_ADMIN' }, createdAt: '2027-01-01T08:35:00Z',
          },
          {
            id: 'e2', action: 'OUTLETS_REMOVED', actionLabel: 'Outlets removed', outletCount: 1234, outletCodes: ['A1'],
            changes: { removed: 1000, endedAtPreviousMonth: 200, endsAfterThisMonth: 34, previousMonth: '2026-12', currentMonth: '2027-01' },
            actor: { id: 'g', name: 'Ravi', role: 'GIFSY_ADMIN' }, createdAt: '2027-01-02T10:00:00Z',
          },
          {
            id: 'e3', action: 'OUTLETS_ADDED', actionLabel: 'Outlets added', outletCount: 3, outletCodes: null,
            changes: { fromMonth: '2027-01', toMonth: '2027-03', added: 3, addedWithWarning: 1, refused: 2 },
            actor: { id: 'x', name: null, role: null }, createdAt: '2027-01-03T10:00:00Z',
          },
        ],
      },
    });
    await openCampaign();
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    const e1 = await screen.findByTestId('campaign-history-event-e1');
    expect(e1).toHaveTextContent('Asha (Head office)');
    expect(e1).toHaveTextContent('End month: March 2027 → May 2027');
    expect(e1).toHaveTextContent('Archived: Yes → No');
    expect(e1).toHaveTextContent('1 Jan 2027');
    expect(e1).toHaveTextContent('IST');
    const e2 = screen.getByTestId('campaign-history-event-e2');
    expect(e2).toHaveTextContent('Ravi (Gifsy)');
    expect(e2).toHaveTextContent('1,234 outlets');
    expect(e2).toHaveTextContent('1,000 removed · 200 left from January 2027 · 34 stay in January 2027 and leave from the next month');
    const e3 = screen.getByTestId('campaign-history-event-e3');
    expect(e3).toHaveTextContent('Unknown user');
    expect(e3).toHaveTextContent('For January 2027 – March 2027 · 1 added with a warning · 2 not added');
  });
});

describe('VCX6 — en-IN counts (U9)', () => {
  it('list, campaign header and the outlets pager group digits', async () => {
    m.list.mockResolvedValue({ success: true, data: { campaigns: [camp({ outletCount: 123456 })], pagination: { page: 1, limit: 20, total: 1, pages: 1 } } });
    m.get.mockResolvedValue({ success: true, data: { campaign: camp({ outletCount: 123456 }) } });
    m.listOutlets.mockResolvedValue({ success: true, data: { outlets: rowsN(2), pagination: { page: 1, limit: 50, total: 123456, pages: 2470 }, removableTotal: 123456 } });
    render(<CampaignsManager />);
    const row = (await screen.findByRole('button', { name: 'Summer Cooler' })).closest('tr')!;
    expect(within(row).getByText('1,23,456')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Summer Cooler' }));
    await screen.findByTestId('campaign-detail');
    expect(screen.getByText(/1,23,456 outlets ·/)).toBeInTheDocument();
    openOutlets();
    expect(await screen.findByText('Page 1 of 2,470 · 1,23,456 outlets')).toBeInTheDocument();
  });
});
