/// <reference types="vitest/globals" />
/**
 * VGE — Visibility GUIDE editor (VISIBILITY-GUIDE-DESIGN.md §7): load / version picker + locks, grid edit → save with
 * expectedUpdatedAt, client-side validation, 409 → reload, image upload (compress → guide media), campaigns
 * (overlap + End now + D5a "Can replace" photo), on/off switch, Test an outlet, Unmapped states, client-admin audience.
 */
import React from 'react';
import { render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type {
  GuideCampaign,
  GuideOutletValues,
  GuideOverview,
  GuideVersionDetail,
  VisibilityGuideGrid,
} from '@/lib/visibility-guide-types';
import {
  DEFAULT_GUIDE_POSM_TYPES,
  GUIDE_CONFLICT_MESSAGE,
  GUIDE_CURRENT_MONTH_NEEDS_COPY,
  GUIDE_SWITCH_GIFSY_ONLY,
} from '@/lib/visibility-guide-types';

const api = vi.hoisted(() => ({
  getOverview: vi.fn(),
  setEnabled: vi.fn(),
  getVersion: vi.fn(),
  createVersion: vi.fn(),
  saveVersion: vi.fn(),
  deleteVersion: vi.fn(),
  createCampaign: vi.fn(),
  updateCampaign: vi.fn(),
  endCampaign: vi.fn(),
  deleteCampaign: vi.fn(),
  uploadMedia: vi.fn(),
  getOutletValues: vi.fn(),
  preview: vi.fn(),
  getHistory: vi.fn(),
}));
const getForm = vi.hoisted(() => vi.fn());
const compressImage = vi.hoisted(() => vi.fn(async (f: Blob) => f));

vi.mock('@/lib/visibility-guide', async (orig) => {
  const actual = await orig<typeof import('@/lib/visibility-guide')>();
  return { ...actual, visibilityGuideApi: api };
});
vi.mock('@/lib/visibility', () => ({
  visibilityApi: { getForm },
  mediaViewUrl: (k: string) => `/media?key=${k}`,
  postMultipart: vi.fn(),
}));
vi.mock('@/components/visibility/VisibilityCaptureForm', () => ({ compressImage }));

import { GUIDE_OFF_CLIENT_NOTE, VisibilityGuideEditor } from '../VisibilityGuideEditor';

const T1 = '2026-11-29T10:00:00.000Z';

function baseGrid(): VisibilityGuideGrid {
  return {
    brands: [{ code: 'ADHO', name: 'ADHO' }, { code: 'CNO_BLUE', name: 'CNO Blue' }],
    posmTypes: DEFAULT_GUIDE_POSM_TYPES,
    images: { 'ADHO|WINDOW': 'visibility-media/c1/guide/2026-12/a.jpg' },
    programmeRules: [
      { id: 'priv', programName: 'SAMT', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 },
    ],
    stateRows: [{ label: 'Bihar + JH', zone: 'East', outletStates: ['Bihar'], brands: { priv: ['ADHO', 'CNO_BLUE'] } }],
  };
}

function overview(over: Partial<GuideOverview> = {}): GuideOverview {
  return {
    enabled: true,
    currentMonth: '2026-12',
    updatedAt: T1,
    versions: [
      { id: 'v-nov', validFromMonth: '2026-11', locked: true, updatedAt: T1, updatedById: 'u1', updatedByName: 'Asha' },
      { id: 'v-dec', validFromMonth: '2026-12', locked: false, updatedAt: T1, updatedById: 'u1', updatedByName: 'Asha' },
    ],
    campaigns: [],
    photoSlots: 2,
    ...over,
  };
}

function detail(id: string, month: string, locked: boolean, grid = baseGrid()): GuideVersionDetail {
  return { id, validFromMonth: month, locked, updatedAt: T1, updatedById: 'u1', updatedByName: 'Asha', grid };
}

const outletValues: GuideOutletValues & { versionId: string | null; missing: { state: number; subProgramme: number } } = {
  states: [{ value: 'Bihar', outlets: 40 }, { value: 'Jharkhand', outlets: 12 }],
  programmes: [{ value: 'SAMT', outlets: 52 }],
  subProgrammes: [{ value: 'Privilege', outlets: 30 }, { value: 'Elite', outlets: 22 }],
  unmappedStates: [{ value: 'Jharkhand', outlets: 12 }],
  versionId: 'v-dec',
  missing: { state: 3, subProgramme: 0 },
};

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  getForm.mockReset();
  compressImage.mockClear();
  api.getOverview.mockResolvedValue({ success: true, data: overview() });
  api.getVersion.mockImplementation(async (id: string) => ({
    success: true,
    data: id === 'v-nov' ? detail('v-nov', '2026-11', true) : detail('v-dec', '2026-12', false),
  }));
  api.getOutletValues.mockResolvedValue({ success: true, data: outletValues });
  api.getHistory.mockResolvedValue({ success: true, data: { rows: [], page: 1, total: 0 } });
  getForm.mockResolvedValue({
    success: true,
    data: { formSchema: { captureGpsOnSubmit: false, fields: [
      { id: 'np9d0cc', type: 'CAMERA', label: 'Photo 2', required: false, order: 2 },
      { id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
    ] } },
  });
});

async function renderLoaded(audience: 'gifsy' | 'client' = 'gifsy') {
  const user = userEvent.setup();
  render(<VisibilityGuideEditor audience={audience} />);
  await screen.findByTestId('guide-rules');
  return user;
}

describe('VGE — Visibility guide editor', () => {
  it('VGE1: loads the version in use now with its badges, grid and unmapped states', async () => {
    await renderLoaded();
    expect(api.getVersion).toHaveBeenCalledWith('v-dec');
    const badges = screen.getByTestId('guide-version-badges');
    expect(within(badges).getByText('In use now')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Bihar + JH')).toBeInTheDocument();
    const unmapped = await screen.findByTestId('guide-unmapped');
    expect(within(unmapped).getByText('Jharkhand')).toBeInTheDocument();
    expect(within(unmapped).getByText('12 outlets')).toBeInTheDocument();
    // Outlets with no state at all are called out, never dropped silently.
    expect(within(unmapped).getByTestId('guide-missing-values')).toHaveTextContent('3 in-scope outlets have no state');
    // D7: a brand × POSM cell without an image says so.
    expect(within(screen.getByTestId('guide-image-CNO_BLUE-WINDOW')).getByText('No reference image yet')).toBeInTheDocument();
  });

  it('VGE2: editing a row and saving sends the cleaned grid + expectedUpdatedAt', async () => {
    api.saveVersion.mockImplementation(async (_id: string, input: { grid: VisibilityGuideGrid }) => ({
      success: true, data: { ...detail('v-dec', '2026-12', false, input.grid), updatedAt: '2026-11-29T11:00:00.000Z' },
    }));
    const user = await renderLoaded();
    const row = screen.getByTestId('guide-row-0');
    await user.click(within(row).getByLabelText(/Jharkhand \(12\)/));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    // Unmapped panel follows the draft.
    expect(await within(screen.getByTestId('guide-unmapped')).findByText(/Every in-scope outlet state is in a row/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save version/i }));
    await waitFor(() => expect(api.saveVersion).toHaveBeenCalledTimes(1));
    const [id, body] = api.saveVersion.mock.calls[0];
    expect(id).toBe('v-dec');
    expect(body.expectedUpdatedAt).toBe(T1);
    expect(body.grid.stateRows[0].outletStates).toEqual(['Bihar', 'Jharkhand']);
    expect(await screen.findByText('Saved · applies from Dec 2026')).toBeInTheDocument();
  });

  it('VGE3: problems are listed and nothing is sent (photo 2 not set; duplicate state)', async () => {
    const user = await renderLoaded();
    await user.selectOptions(screen.getByLabelText('Bihar + JH · SAMT Privilege · photo 2 brand'), '');
    await user.click(screen.getByRole('button', { name: /add state row/i }));
    const row2 = screen.getByTestId('guide-row-1');
    await user.type(within(row2).getByLabelText('Row name'), 'Bihar again');
    await user.click(within(row2).getByLabelText(/Bihar \(40\)/));
    await user.click(screen.getByRole('button', { name: /save version/i }));
    const alert = await screen.findByText('Fix these before saving:');
    const box = alert.closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText(/pick a brand for photo 2/)).toBeInTheDocument();
    expect(within(box).getByText(/"Bihar" is in more than one row/)).toBeInTheDocument();
    expect(api.saveVersion).not.toHaveBeenCalled();
  });

  it('VGE4: a 409 shows "Someone else just changed this guide — reload" and Reload refetches', async () => {
    api.saveVersion.mockResolvedValue({ success: false, error: GUIDE_CONFLICT_MESSAGE, status: 409 });
    const user = await renderLoaded();
    await user.clear(screen.getByLabelText('Zone (optional)'));
    await user.click(screen.getByRole('button', { name: /save version/i }));
    const banner = await screen.findByTestId('guide-conflict');
    expect(banner).toHaveTextContent(GUIDE_CONFLICT_MESSAGE);
    const overviewCalls = api.getOverview.mock.calls.length;
    const versionCalls = api.getVersion.mock.calls.length;
    await user.click(within(banner).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(api.getOverview.mock.calls.length).toBe(overviewCalls + 1));
    await waitFor(() => expect(api.getVersion.mock.calls.length).toBe(versionCalls + 1));
    await waitFor(() => expect(screen.queryByTestId('guide-conflict')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Zone (optional)')).toHaveValue('East');
  });

  it('VGE5: a locked past version is read-only and offers "Copy to new version from <month>"', async () => {
    api.createVersion.mockResolvedValue({ success: true, data: detail('v-jan', '2027-01', false) });
    const user = await renderLoaded();
    await user.selectOptions(screen.getByLabelText('Version'), 'v-nov');
    const locked = await screen.findByTestId('guide-locked');
    await waitFor(() => expect(screen.getByLabelText('Row name')).toBeDisabled());
    expect(screen.queryByRole('button', { name: /save version/i })).not.toBeInTheDocument();
    await user.click(within(locked).getByRole('button', { name: 'Copy to a new version' }));
    const form = screen.getByTestId('guide-new-version');
    // Dec 2026 already has a version → the first free month is offered.
    expect(within(form).getByLabelText('Applies from month')).toHaveValue('2027-01');
    expect(within(form).getByLabelText('Start from')).toHaveValue('v-nov');
    await user.click(within(form).getByRole('button', { name: 'Create version' }));
    await waitFor(() => expect(api.createVersion).toHaveBeenCalledWith({ validFromMonth: '2027-01', copyFromVersionId: 'v-nov' }));
  });

  it('VGE3b: server grid-validation problems are shown as a list', async () => {
    api.saveVersion.mockResolvedValue({
      success: false, status: 400, error: 'The guide has 2 problem(s): …',
      details: { errors: ['Row "Bihar + JH": unknown brand', 'Image key not in this guide'] },
    });
    const user = await renderLoaded();
    await user.clear(screen.getByLabelText('Zone (optional)'));
    await user.click(screen.getByRole('button', { name: /save version/i }));
    const box = (await screen.findByText('Fix these before saving:')).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Row "Bihar + JH": unknown brand', 'Image key not in this guide']);
    expect(screen.queryByTestId('guide-conflict')).not.toBeInTheDocument();
  });

  it('VGE6: an image is compressed then uploaded to the guide media route, and saved in the grid', async () => {
    api.uploadMedia.mockResolvedValue({ success: true, data: { key: 'visibility-media/c1/guide/2026-12/new.jpg', fileUrl: '', mimeType: 'image/jpeg', fileSizeBytes: 3 } });
    api.saveVersion.mockImplementation(async (_id: string, input: { grid: VisibilityGuideGrid }) => ({ success: true, data: detail('v-dec', '2026-12', false, input.grid) }));
    const user = await renderLoaded();
    const cell = screen.getByTestId('guide-image-CNO_BLUE-WINDOW');
    const file = new File(['abc'], 'cno.png', { type: 'image/png' });
    await user.upload(within(cell).getByLabelText('Upload reference image for CNO Blue — Window'), file);
    await waitFor(() => expect(api.uploadMedia).toHaveBeenCalledTimes(1));
    expect(compressImage).toHaveBeenCalledWith(file);
    expect(api.uploadMedia.mock.calls[0][1]).toBe('cno.png');
    expect(await within(cell).findByRole('img', { name: 'CNO Blue — Window reference' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save version/i }));
    await waitFor(() => expect(api.saveVersion).toHaveBeenCalled());
    expect(api.saveVersion.mock.calls[0][1].grid.images['CNO_BLUE|WINDOW']).toBe('visibility-media/c1/guide/2026-12/new.jpg');
  });

  it('VGE7: campaigns — overlap warning; a started campaign can only End now', async () => {
    const c = (over: Partial<GuideCampaign>): GuideCampaign => ({
      id: 'c1', name: 'Winter', brandCode: null, brandLabel: 'ADHO', startMonth: '2026-12', endMonth: '2027-01',
      states: [], subPrograms: [], images: {}, replaceSlot: 1, archivedAt: null, started: true, updatedAt: T1, ...over,
    });
    api.getOverview.mockResolvedValue({ success: true, data: overview({ campaigns: [c({}), c({ id: 'c2', name: 'Diwali', startMonth: '2027-01', endMonth: '2027-01', started: false })] }) });
    api.endCampaign.mockResolvedValue({ success: true, data: c({ archivedAt: T1 }) });
    const user = await renderLoaded();
    const winter = await screen.findByTestId('guide-campaign-c1');
    expect(within(winter).getByText(/Overlaps with Diwali/)).toBeInTheDocument();
    expect(within(winter).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    await user.click(within(winter).getByRole('button', { name: 'End now' }));
    // Lane A: End now keeps the campaign for the current month and stops it from the next.
    expect(within(winter).getByText(/The campaign stays for Dec 2026 and stops from Jan 2027\./)).toBeInTheDocument();
    await user.click(within(winter).getByRole('button', { name: 'End campaign' }));
    await waitFor(() => expect(api.endCampaign).toHaveBeenCalledWith('c1', T1));
    // The upcoming one can be deleted.
    expect(within(screen.getByTestId('guide-campaign-c2')).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('VGE8: the on/off switch asks before turning off', async () => {
    api.setEnabled.mockResolvedValue({ success: true, data: { enabled: false, updatedAt: T1 } });
    const user = await renderLoaded();
    const sw = screen.getByRole('switch', { name: /show the guide to reps and reviewers/i });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    await user.click(sw);
    expect(api.setEnabled).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(api.setEnabled).toHaveBeenCalledWith(false, T1));
  });

  it('VGE9: Test an outlet shows the resolved answer (incl. the "No guide yet" message)', async () => {
    api.preview.mockResolvedValue({
      success: true,
      data: {
        guideEnabled: false,
        month: '2026-12',
        outlet: { outletCode: 'BJ001', name: 'Sharma Stores', state: 'Bihar', programName: 'TOT', programCategory: 'TOT', inScope: false },
        photoFields: [{ id: 'wtk11hn', label: 'Photo 1' }],
        resolution: {
          configured: true, month: '2026-12', versionId: 'v-dec', validFromMonth: '2026-12', status: 'PROGRAMME_NOT_IN_GUIDE',
          message: 'No guide yet for Bihar / TOT', stateLabel: 'Bihar + JH', programmeLabel: null, posmType: null, slots: [], warnings: [],
        },
      },
    });
    const user = await renderLoaded();
    const panel = screen.getByTestId('guide-preview');
    await user.type(within(panel).getByLabelText('Outlet code'), ' BJ001 ');
    await user.click(within(panel).getByRole('button', { name: 'Test' }));
    // Rendered by the SAME GuideExpectation display the rep (per-photo lines + notice, D2a) + reviewer strip use.
    await within(panel).findByTestId('guide-rep-view');
    expect(within(panel).getByTestId('guide-strip')).toBeInTheDocument();
    expect(within(panel).getAllByText('No guide yet for Bihar / TOT')).toHaveLength(2);
    expect(within(panel).getByTestId('guide-preview-outlet')).toHaveTextContent('BJ001 · Sharma Stores');
    expect(within(panel).getByText(/isn’t in visibility scope today/)).toBeInTheDocument();
    expect(within(panel).getByText(/The guide is switched off/)).toBeInTheDocument();
    expect(api.preview).toHaveBeenCalledWith({ outletCode: 'BJ001', month: '2026-12' });
  });

  it('VGE10: load failure → plain error + Retry', async () => {
    api.getOverview.mockResolvedValueOnce({ success: false, error: 'Visibility is off for this client', status: 403 });
    const user = userEvent.setup();
    render(<VisibilityGuideEditor audience="client" />);
    const err = await screen.findByTestId('guide-load-error');
    expect(err).toHaveTextContent('Visibility is off for this client');
    await user.click(within(err).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('guide-rules')).toBeInTheDocument();
  });

  it('VGE11: client admin — full edit, but the form-photo mapping is read-only (no form read)', async () => {
    await renderLoaded('client');
    expect(getForm).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('guide-slot-mapping')).getByText(/Only Gifsy can change this mapping/)).toBeInTheDocument();
    expect(screen.getByLabelText('Row name')).not.toBeDisabled();
  });

  it('VGE12: Gifsy can map guide photos to form photo fields (form order)', async () => {
    api.saveVersion.mockImplementation(async (_id: string, input: { grid: VisibilityGuideGrid }) => ({ success: true, data: detail('v-dec', '2026-12', false, input.grid) }));
    const user = await renderLoaded();
    const card = screen.getByTestId('guide-slot-mapping');
    await user.click(await within(card).findByLabelText('Pick the form photo for each guide photo'));
    const selects = within(card).getAllByRole('combobox');
    expect(selects).toHaveLength(2);
    expect(within(selects[0]).getAllByRole('option').map((o) => o.textContent)).toEqual(['— Pick —', 'Photo 1', 'Photo 2']);
    fireEvent.change(selects[0], { target: { value: 'wtk11hn' } });
    fireEvent.change(selects[1], { target: { value: 'np9d0cc' } });
    await user.click(screen.getByRole('button', { name: /save version/i }));
    await waitFor(() => expect(api.saveVersion).toHaveBeenCalled());
    expect(api.saveVersion.mock.calls[0][1].grid.slotFieldIds).toEqual(['wtk11hn', 'np9d0cc']);
  });

  it('VGA1: two uploads finishing out of order + typing meanwhile — nothing is lost; busy blocks Save + version switch', async () => {
    const pending: Record<string, (v: unknown) => void> = {};
    api.uploadMedia.mockImplementation((_b: Blob, name: string) => new Promise((res) => { pending[name] = res; }));
    api.saveVersion.mockImplementation(async (_id: string, input: { grid: VisibilityGuideGrid }) => ({ success: true, data: detail('v-dec', '2026-12', false, input.grid) }));
    const user = await renderLoaded();
    await user.upload(screen.getByLabelText('Upload reference image for CNO Blue — Window'), new File(['a'], 'w.png', { type: 'image/png' }));
    await user.upload(screen.getByLabelText('Upload reference image for CNO Blue — Self Talker'), new File(['b'], 's.png', { type: 'image/png' }));
    await waitFor(() => expect(api.uploadMedia).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: /uploading image/i })).toBeDisabled();
    expect(screen.getByLabelText('Version')).toBeDisabled();
    await user.type(screen.getByLabelText('Zone (optional)'), ' 2');
    pending['s.png']({ success: true, data: { key: 'k/s.jpg', mimeType: 'image/png', fileSizeBytes: 1 } });
    pending['w.png']({ success: true, data: { key: 'k/w.jpg', mimeType: 'image/png', fileSizeBytes: 1 } });
    const save = await screen.findByRole('button', { name: /save version/i });
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(api.saveVersion).toHaveBeenCalled());
    const g = api.saveVersion.mock.calls[0][1].grid as VisibilityGuideGrid;
    expect(g.images['CNO_BLUE|WINDOW']).toBe('k/w.jpg');
    expect(g.images['CNO_BLUE|SELF_TALKER']).toBe('k/s.jpg');
    expect(g.images['ADHO|WINDOW']).toBe('visibility-media/c1/guide/2026-12/a.jpg');
    expect(g.stateRows[0].zone).toBe('East 2');
  });

  it('VGA2: a late reply for a version no longer selected is ignored', async () => {
    let releaseNov!: (v: unknown) => void;
    api.getVersion.mockImplementation((id: string) =>
      id === 'v-nov'
        ? new Promise((res) => { releaseNov = res; })
        : Promise.resolve({ success: true, data: detail('v-dec', '2026-12', false) }));
    const user = await renderLoaded();
    await user.selectOptions(screen.getByLabelText('Version'), 'v-nov');
    await user.selectOptions(screen.getByLabelText('Version'), 'v-dec');
    await waitFor(() => expect(screen.getByLabelText('Row name')).not.toBeDisabled());
    releaseNov({ success: true, data: detail('v-nov', '2026-11', true, { ...baseGrid(), stateRows: [{ label: 'NOV ROW', outletStates: ['Bihar'], brands: {} }] }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByLabelText('Row name')).toHaveValue('Bihar + JH');
    expect(screen.queryByDisplayValue('NOV ROW')).not.toBeInTheDocument();
  });

  it('VGA3: a campaign 409 is local — grid edits survive and Save stays usable; Reload campaigns reloads only the list', async () => {
    const camp: GuideCampaign = {
      id: 'c1', name: 'Winter', brandCode: null, brandLabel: 'ADHO', startMonth: '2026-12', endMonth: '2027-01',
      states: [], subPrograms: [], images: {}, replaceSlot: 1, archivedAt: null, started: true, updatedAt: T1,
    };
    api.getOverview.mockResolvedValue({ success: true, data: overview({ campaigns: [camp] }) });
    api.endCampaign.mockResolvedValue({ success: false, status: 409, error: GUIDE_CONFLICT_MESSAGE });
    const user = await renderLoaded();
    await user.type(screen.getByLabelText('Zone (optional)'), 'X');
    const card = screen.getByTestId('guide-campaign-c1');
    await user.click(within(card).getByRole('button', { name: 'End now' }));
    await user.click(within(card).getByRole('button', { name: 'End campaign' }));
    const banner = await screen.findByTestId('guide-campaign-conflict');
    expect(screen.queryByTestId('guide-conflict')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save version/i })).toBeEnabled();
    const versionCalls = api.getVersion.mock.calls.length;
    await user.click(within(banner).getByRole('button', { name: 'Reload campaigns' }));
    await waitFor(() => expect(screen.queryByTestId('guide-campaign-conflict')).not.toBeInTheDocument());
    expect(api.getVersion.mock.calls.length).toBe(versionCalls);
    expect(screen.getByLabelText('Zone (optional)')).toHaveValue('EastX');
  });

  it('VGA4: an on/off 409 is local too — grid edits survive', async () => {
    api.setEnabled.mockResolvedValue({ success: false, status: 409, error: GUIDE_CONFLICT_MESSAGE });
    const user = await renderLoaded();
    await user.type(screen.getByLabelText('Zone (optional)'), 'Y');
    await user.click(screen.getByRole('switch', { name: /show the guide/i }));
    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    const banner = await screen.findByTestId('guide-switch-conflict');
    expect(screen.queryByTestId('guide-conflict')).not.toBeInTheDocument();
    await user.click(within(banner).getByRole('button', { name: 'Reload switch' }));
    await waitFor(() => expect(screen.queryByTestId('guide-switch-conflict')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Zone (optional)')).toHaveValue('EastY');
  });

  it('VGA5: while outlet values load / after they fail — no "(no outlets now)" guesses; Retry', async () => {
    let fail!: (v: unknown) => void;
    api.getOutletValues.mockImplementationOnce(() => new Promise((res) => { fail = res; }));
    const user = await renderLoaded();
    const row = screen.getByTestId('guide-row-0');
    expect(within(row).getByTestId('guide-pending-values')).toHaveTextContent('Loading outlet values… Selected: Bihar.');
    expect(screen.queryByText(/no outlets now/)).not.toBeInTheDocument();
    expect(screen.queryByText('No in-scope outlet states found.')).not.toBeInTheDocument();
    fail({ success: false, error: 'Network error' });
    const err = await screen.findByTestId('guide-outlet-values-error');
    expect(within(row).getByTestId('guide-pending-values')).toHaveTextContent('couldn’t be loaded');
    expect(screen.queryByText(/no outlets now/)).not.toBeInTheDocument();
    await user.click(within(err).getByRole('button', { name: 'Retry' }));
    expect(await within(row).findByLabelText(/Jharkhand \(12\)/)).toBeInTheDocument();
  });

  it('VGA6: with unsaved edits, an in-app link asks first and is cancelled on "no"; onDirtyChange reports it', async () => {
    const onDirty = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = userEvent.setup();
    render(<><a href="/admin/outlets">Outlets</a><VisibilityGuideEditor audience="gifsy" onDirtyChange={onDirty} /></>);
    await screen.findByTestId('guide-rules');
    // Clean → no question.
    expect(fireEvent.click(screen.getByText('Outlets'))).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Zone (optional)'), 'Z');
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(true));
    expect(fireEvent.click(screen.getByText('Outlets'))).toBe(false); // navigation prevented
    expect(confirmSpy).toHaveBeenCalledWith('You have unsaved guide changes — leave without saving?');
    confirmSpy.mockRestore();
  });

  it('VGE13: no versions yet → the create-first-version form', async () => {
    api.getOverview.mockResolvedValue({ success: true, data: overview({ versions: [], enabled: false }) });
    api.createVersion.mockResolvedValue({ success: true, data: detail('v-dec', '2026-12', false) });
    const user = userEvent.setup();
    render(<VisibilityGuideEditor audience="gifsy" />);
    expect(await screen.findByTestId('guide-no-versions')).toBeInTheDocument();
    const form = screen.getByTestId('guide-new-version');
    await user.click(within(form).getByRole('button', { name: 'Create version' }));
    await waitFor(() => expect(api.createVersion).toHaveBeenCalledWith({ validFromMonth: '2026-12' }));
  });

  it('VGE14 (owner 2026-11-29): client admin — no on/off switch, "Only Gifsy can switch the guide on or off"; off-state copy', async () => {
    api.getOverview.mockResolvedValue({ success: true, data: overview({ enabled: false }) });
    await renderLoaded('client');
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    const ro = screen.getByTestId('guide-switch-readonly');
    expect(ro).toHaveTextContent(GUIDE_SWITCH_GIFSY_ONLY);
    expect(ro).toHaveTextContent('Guide off');
    expect(screen.getByTestId('guide-off-note')).toHaveTextContent(GUIDE_OFF_CLIENT_NOTE);
    expect(api.setEnabled).not.toHaveBeenCalled();
  });

  it('VGE14b: Gifsy still gets the switch', async () => {
    await renderLoaded('gifsy');
    expect(screen.getByRole('switch', { name: /show the guide/i })).toBeInTheDocument();
    expect(screen.queryByTestId('guide-switch-readonly')).not.toBeInTheDocument();
  });

  it('VGE15 (D-F2): "New version" defaults the copy source to the LATEST version; a future month may start empty', async () => {
    api.createVersion.mockResolvedValue({ success: true, data: detail('v-jan', '2027-01', false) });
    const user = await renderLoaded();
    await user.click(screen.getByRole('button', { name: /new version/i }));
    const form = screen.getByTestId('guide-new-version');
    expect(within(form).getByLabelText('Applies from month')).toHaveValue('2027-01');
    expect(within(form).getByLabelText('Start from')).toHaveValue('v-dec'); // latest, not an empty guide
    expect(within(within(form).getByLabelText('Start from')).getByRole('option', { name: 'An empty guide' })).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Create version' }));
    await waitFor(() => expect(api.createVersion).toHaveBeenCalledWith({ validFromMonth: '2027-01', copyFromVersionId: 'v-dec' }));
  });

  it('VGE15b (D-F2): a version from THIS month must be a copy — no "An empty guide" option, the latest is sent', async () => {
    // Only a past version exists → the first free month is the current one (Dec 2026).
    api.getOverview.mockResolvedValue({ success: true, data: overview({ versions: [overview().versions[0]] }) });
    api.getVersion.mockResolvedValue({ success: true, data: detail('v-nov', '2026-11', true) });
    api.createVersion.mockResolvedValue({ success: true, data: detail('v-dec', '2026-12', false) });
    const user = userEvent.setup();
    render(<VisibilityGuideEditor audience="gifsy" />);
    await screen.findByTestId('guide-rules');
    await user.click(screen.getByRole('button', { name: 'New version' }));
    const form = screen.getByTestId('guide-new-version');
    expect(within(form).getByLabelText('Applies from month')).toHaveValue('2026-12');
    const copy = within(form).getByLabelText('Start from');
    expect(copy).toHaveValue('v-nov');
    expect(within(copy).queryByRole('option', { name: 'An empty guide' })).not.toBeInTheDocument();
    expect(within(form).getByText(/goes live straight away, so it starts as a copy/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Create version' }));
    await waitFor(() => expect(api.createVersion).toHaveBeenCalledWith({ validFromMonth: '2026-12', copyFromVersionId: 'v-nov' }));
    expect(GUIDE_CURRENT_MONTH_NEEDS_COPY).toMatch(/must copy an existing version/);
  });

  it('VGE15c (D-F2): the this-month version offers "Delete version"; the server refusal is shown', async () => {
    api.deleteVersion.mockResolvedValue({ success: false, status: 400, error: 'The version from Dec 2026 is already in use — only a future version (or a version from this month that is still an unchanged copy) can be deleted.' });
    const user = await renderLoaded();
    await user.click(screen.getByRole('button', { name: 'Delete version' }));
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(api.deleteVersion).toHaveBeenCalledWith('v-dec'));
    expect(await screen.findByText(/still an unchanged copy\) can be deleted/)).toBeInTheDocument();
  });

  it('VGE16 (U-F2): an open campaign form with edits feeds the unsaved guard (onDirtyChange + in-app link asks)', async () => {
    const onDirty = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = userEvent.setup();
    render(<><a href="/admin/outlets">Outlets</a><VisibilityGuideEditor audience="gifsy" onDirtyChange={onDirty} /></>);
    await screen.findByTestId('guide-rules');
    await user.click(within(screen.getByTestId('guide-campaigns')).getByRole('button', { name: /add campaign/i }));
    expect(onDirty).not.toHaveBeenLastCalledWith(true); // an untouched form loses nothing
    await user.type(screen.getByLabelText('Campaign name'), 'Winter');
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(true));
    expect(fireEvent.click(screen.getByText('Outlets'))).toBe(false);
    expect(confirmSpy).toHaveBeenCalledWith('You have unsaved guide changes — leave without saving?');
    await user.click(within(screen.getByTestId('guide-campaigns')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
    confirmSpy.mockRestore();
  });

  it('VGE17 (U-F9): "End now" is hidden for a running campaign that already ends this month', async () => {
    const camp: GuideCampaign = {
      id: 'c1', name: 'Winter', brandCode: null, brandLabel: 'ADHO', startMonth: '2026-11', endMonth: '2026-12',
      states: [], subPrograms: [], images: {}, replaceSlot: 1, archivedAt: null, started: true, updatedAt: T1,
    };
    api.getOverview.mockResolvedValue({ success: true, data: overview({ campaigns: [camp] }) });
    await renderLoaded();
    const card = await screen.findByTestId('guide-campaign-c1');
    expect(within(card).queryByRole('button', { name: 'End now' })).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Change end month or photo' })).toBeInTheDocument();
  });

  it('VGE18 (U-F9): history — a "Load more" reply that lands after a refresh is dropped; rows de-duplicated by id', async () => {
    const row = (id: string) => ({ id, at: T1, entityType: 'VISIBILITY_GUIDE_VERSION', entityId: 'v', action: 'UPDATE', actorName: `A-${id}`, role: null, gifsyAssumed: false, month: null, oldValue: null, newValue: null });
    let releasePage2!: (v: unknown) => void;
    api.getHistory.mockImplementation((page: number) =>
      page === 1
        ? Promise.resolve({ success: true, data: { rows: [row('r1'), row('r2')], page: 1, total: 3 } })
        : new Promise((res) => { releasePage2 = res; }));
    api.setEnabled.mockResolvedValue({ success: true, data: { enabled: false, updatedAt: T1 } });
    const user = await renderLoaded();
    const hist = screen.getByTestId('guide-history');
    await user.click(within(hist).getByRole('button', { name: /show history/i }));
    await user.click(await within(hist).findByRole('button', { name: /load more/i }));
    // A change elsewhere refreshes the history (page 1 reloaded) while page 2 is still in flight.
    await user.click(screen.getByRole('switch', { name: /show the guide/i }));
    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(api.getHistory.mock.calls.filter((c) => c[0] === 1).length).toBe(2));
    releasePage2({ success: true, data: { rows: [row('r2'), row('r3')], page: 2, total: 3 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(within(hist).queryByText(/A-r3/)).not.toBeInTheDocument(); // stale page-2 reply dropped
    expect(within(hist).getAllByText(/A-r2/)).toHaveLength(1);
  });

  it('VGE19 (a11y, staging 2026-11-30): state checkboxes, Test-by radios and photo-mapping dropdowns have real names', async () => {
    const user = await renderLoaded();
    const row = screen.getByTestId('guide-row-0');
    // State checkboxes — named per state AND row (never just "on").
    const bihar = await within(row).findByRole('checkbox', { name: 'Include Bihar (40) in Bihar + JH' });
    expect(bihar).toBeChecked();
    expect(within(row).getByRole('checkbox', { name: 'Include Jharkhand (12) in Bihar + JH' })).not.toBeChecked();
    // "Test an outlet" radios.
    const panel = screen.getByTestId('guide-preview');
    expect(within(panel).getByRole('radio', { name: 'Test by outlet code' })).toBeChecked();
    await user.click(within(panel).getByRole('radio', { name: 'Test by state and programme' }));
    expect(within(panel).getByRole('radio', { name: 'Test by state and programme' })).toBeChecked();
    // Photo-mapping dropdowns.
    const card = screen.getByTestId('guide-slot-mapping');
    await user.click(await within(card).findByLabelText('Pick the form photo for each guide photo'));
    expect(within(card).getByRole('combobox', { name: 'Photo 1 maps to form field' })).toBeInTheDocument();
    expect(within(card).getByRole('combobox', { name: 'Photo 2 maps to form field' })).toBeInTheDocument();
  });

  it('VGE19b (a11y): campaign state / sub-programme checkboxes are named too', async () => {
    const user = await renderLoaded();
    const camps = screen.getByTestId('guide-campaigns');
    await user.click(within(camps).getByRole('button', { name: /add campaign/i }));
    expect(await within(camps).findByRole('checkbox', { name: 'Include state Bihar (40) in the campaign' })).toBeInTheDocument();
    expect(within(camps).getByRole('checkbox', { name: 'Include sub-programme Privilege (30) in the campaign' })).toBeInTheDocument();
  });

  // ── D5a "Can replace" photo ────────────────────────────────────────────────
  it('VGE-R1 (D5a): Add campaign defaults "Can replace" to Photo 1 (options Photo 1, Photo 2, Any photo) and sends it', async () => {
    api.createCampaign.mockResolvedValue({ success: true, data: {} });
    const user = await renderLoaded();
    const card = screen.getByTestId('guide-campaigns');
    await user.click(within(card).getByRole('button', { name: /Add campaign/ }));
    const sel = within(card).getByLabelText('Can replace') as HTMLSelectElement;
    expect(sel.value).toBe('1');
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['Photo 1', 'Photo 2', 'Any photo']);
    expect(within(card).getByText(/alternative to Photo 1 only/)).toBeInTheDocument();
    await user.type(within(card).getByLabelText('Campaign name'), 'ADHO Abhyanga Snan');
    await user.type(within(card).getByLabelText('Brand shown'), 'ADHO');
    await user.click(within(card).getByRole('button', { name: 'Save campaign' }));
    await waitFor(() => expect(api.createCampaign).toHaveBeenCalled());
    expect(api.createCampaign.mock.calls[0][0]).toMatchObject({ name: 'ADHO Abhyanga Snan', replaceSlot: 1 });
  });

  it('VGE-R2 (D5a): "Any photo" → replaceSlot null; a 1-photo guide offers only Photo 1 + Any photo', async () => {
    api.createCampaign.mockResolvedValue({ success: true, data: {} });
    api.getOverview.mockResolvedValue({ success: true, data: overview({ photoSlots: 1 }) });
    const user = await renderLoaded();
    const card = screen.getByTestId('guide-campaigns');
    await user.click(within(card).getByRole('button', { name: /Add campaign/ }));
    const sel = within(card).getByLabelText('Can replace') as HTMLSelectElement;
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['Photo 1', 'Any photo']);
    await user.selectOptions(sel, 'any');
    await user.type(within(card).getByLabelText('Campaign name'), 'Festive');
    await user.type(within(card).getByLabelText('Brand shown'), 'ADHO');
    await user.click(within(card).getByRole('button', { name: 'Save campaign' }));
    await waitFor(() => expect(api.createCampaign).toHaveBeenCalled());
    expect(api.createCampaign.mock.calls[0][0].replaceSlot).toBeNull();
  });

  it('VGE-R3 (D5a): the list shows "Can replace"; a STARTED campaign can change it (sent with endMonth only)', async () => {
    const camp: GuideCampaign = {
      id: 'c1', name: 'ADHO Abhyanga Snan', brandCode: null, brandLabel: 'ADHO', startMonth: '2026-11', endMonth: '2027-01',
      states: [], subPrograms: [], images: {}, replaceSlot: null, archivedAt: null, started: true, updatedAt: T1,
    };
    api.getOverview.mockResolvedValue({ success: true, data: overview({ campaigns: [camp] }) });
    api.updateCampaign.mockResolvedValue({ success: true, data: { ...camp, replaceSlot: 1 } });
    const user = await renderLoaded();
    const row = await screen.findByTestId('guide-campaign-c1');
    expect(within(row).getByTestId('guide-campaign-c1-replace')).toHaveTextContent('Can replace: any photo');
    await user.click(within(row).getByRole('button', { name: 'Change end month or photo' }));
    const form = screen.getByRole('form', { name: 'Change campaign end month or photo' });
    expect(within(form).getByLabelText('Campaign name')).toBeDisabled();
    const sel = within(form).getByLabelText('Can replace');
    expect(sel).toBeEnabled();
    await user.selectOptions(sel, '1');
    await user.click(within(form).getByRole('button', { name: 'Save campaign' }));
    await waitFor(() => expect(api.updateCampaign).toHaveBeenCalled());
    expect(api.updateCampaign).toHaveBeenCalledWith('c1', { endMonth: '2027-01', replaceSlot: 1, expectedUpdatedAt: T1 });
  });

  it('VGE-R4 (audit 4): a stored "Can replace" photo the guide no longer has → amber warning, but an end-month save is NOT blocked; changing to it is', async () => {
    const camp: GuideCampaign = {
      id: 'c1', name: 'Diwali', brandCode: null, brandLabel: 'ADHO', startMonth: '2026-11', endMonth: '2027-01',
      states: [], subPrograms: [], images: {}, replaceSlot: 2, archivedAt: null, started: true, updatedAt: T1,
    };
    api.getOverview.mockResolvedValue({ success: true, data: overview({ campaigns: [camp], photoSlots: 1 }) });
    api.updateCampaign.mockResolvedValue({ success: true, data: camp });
    const user = await renderLoaded();
    await user.click(within(await screen.findByTestId('guide-campaign-c1')).getByRole('button', { name: 'Change end month or photo' }));
    const form = screen.getByRole('form', { name: 'Change campaign end month or photo' });
    expect(within(form).getByTestId('guide-campaign-slot-warning')).toHaveTextContent('This guide has 1 photo');
    // The stored value still shows as itself.
    expect((within(form).getByLabelText('Can replace') as HTMLSelectElement).value).toBe('2');
    fireEvent.change(within(form).getByLabelText('End month (included)'), { target: { value: '2027-02' } });
    await user.click(within(form).getByRole('button', { name: 'Save campaign' }));
    await waitFor(() => expect(api.updateCampaign).toHaveBeenCalledWith('c1', { endMonth: '2027-02', replaceSlot: 2, expectedUpdatedAt: T1 }));
  });

  it('VGE-R5 (audit 4): choosing a photo the guide does not have (new campaign) is blocked with the plain message', async () => {
    api.getOverview.mockResolvedValue({ success: true, data: overview({ photoSlots: 1 }) });
    const user = await renderLoaded();
    const card = screen.getByTestId('guide-campaigns');
    await user.click(within(card).getByRole('button', { name: /Add campaign/ }));
    // Only Photo 1 + Any photo are offered for a 1-photo guide, so the select itself prevents it.
    const sel = within(card).getByLabelText('Can replace') as HTMLSelectElement;
    expect(Array.from(sel.options).map((o) => o.value)).toEqual(['1', 'any']);
    expect(within(card).queryByTestId('guide-campaign-slot-warning')).not.toBeInTheDocument();
  });
});

