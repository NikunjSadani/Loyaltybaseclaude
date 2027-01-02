/// <reference types="vitest/globals" />
/**
 * VISCFG — VisibilityConfigEditor
 *
 * VISCFG1: hydrates the per-tenant config and round-trips a whole-block save (setConfig).
 * VISCFG2: toggling an outlet type + a sales level is reflected in the saved block.
 * VISCFG3: describeWindows renders the D6 window preview per frequency.
 * VISCFG4: geo-fence on + a form with NO location → red warning + save blocked (M4).
 * VISCFG5: APPLIES-TO programs / subPrograms hydrate, round-trip, and drive the in-scope count.
 * VISCFG6: an older config without the keys saves explicit [] (unscoped = every program); options error is shown.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const getConfig = vi.fn();
const setConfig = vi.fn();
const getForm = vi.fn();
const getSalesLevels = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getConfig: (...a: unknown[]) => getConfig(...a),
    setConfig: (...a: unknown[]) => setConfig(...a),
    getForm: (...a: unknown[]) => getForm(...a),
    getSalesLevels: (...a: unknown[]) => getSalesLevels(...a),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

// Owner gate for the approve-override toggle (the API enforces; the UI only disables). Default: the owner.
let isOwner = true;
vi.mock('@/lib/use-is-gifsy-admin', () => ({ useIsGifsyAdmin: () => isOwner }));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));

const SCOPE_OPTIONS = {
  outletTypes: [{ code: 'SSS', label: 'RLP' }],
  programs: [{ value: 'Unnati', inSettings: true }, { value: 'Pragati', inSettings: true }],
  subPrograms: [{ value: 'Lite', inSettings: true }, { value: 'Legacy', inSettings: false }],
};

// Outlet-type display labels: test double (empty map = no overrides ⇒ every existing case stays Deoleo-identical).
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);
import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';
import { VisibilityConfigEditor, describeWindows } from '../VisibilityConfigEditor';

beforeEach(() => {
  isOwner = true;
  resetOutletTypeOverrides();
  apiGet.mockReset();
  apiGet.mockImplementation(async (url: string) => {
    if (url === '/api/admin/kpis/scope-options') return { success: true, data: SCOPE_OPTIONS };
    if (url.startsWith('/api/admin/kpis/scope-count')) return { success: true, data: { count: url.includes('programs=') ? 7 : 40 } };
    return { success: false, error: 'unexpected' };
  });
  getConfig.mockReset();
  setConfig.mockReset();
  getForm.mockReset();
  setConfig.mockResolvedValue({ success: true, data: {} });
  getSalesLevels.mockReset();
  getSalesLevels.mockResolvedValue({
    success: true,
    data: { levels: [{ code: 'XSR', name: 'ISR' }, { code: 'SO', name: 'SO' }, { code: 'ASM', name: 'ASM' }] },
  });
  // Default: a form that DOES capture location (a GPS field present) — no geo-fence warning.
  getForm.mockResolvedValue({
    success: true,
    data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
      formSchema: { captureGpsOnSubmit: false, fields: [
        { id: 'p', type: 'CAMERA', label: 'Photo', required: true, order: 0 },
        { id: 'g', type: 'GPS_POINT', label: 'Loc', required: false, order: 1 },
      ] } },
  });
});

describe('VISCFG — VisibilityConfigEditor', () => {
  it('VISCFG1: hydrates config and saves the whole block via setConfig', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 2, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } },
    });
    render(<VisibilityConfigEditor />);

    // SSS checkbox is checked after hydration.
    const sss = await screen.findByLabelText('SSS');
    expect((sss as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));

    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        outletScope: ['SSS'],
        frequencyPerMonth: 2,
        allowedSalesLevels: ['SO'],
        geoFence: { enabled: false, radiusMeters: 50 },
      }),
    );
  });

  it('VISCFG2: toggling an outlet type + sales level is included in the saved block', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['XSR'], geoFence: { enabled: false, radiusMeters: 50 } },
    });
    render(<VisibilityConfigEditor />);

    fireEvent.click(await screen.findByLabelText('SSS_TOT')); // add outlet type
    fireEvent.click(screen.getByLabelText('ASM'));            // add sales level
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));

    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    const block = setConfig.mock.calls[0][0];
    expect(block.outletScope).toEqual(expect.arrayContaining(['SSS', 'SSS_TOT']));
    expect(block.allowedSalesLevels).toEqual(expect.arrayContaining(['XSR', 'ASM']));
  });

  it('VISCFG7: sales photo view levels hydrate, toggle and save; none ticked saves [] (OFF)', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 },
        salesPhotoViewLevels: ['SO'] },
    });
    render(<VisibilityConfigEditor />);
    const so = await screen.findByLabelText('View photos: SO');
    expect((so as HTMLInputElement).checked).toBe(true);
    fireEvent.click(await screen.findByLabelText('View photos: ASM'));
    fireEvent.click(screen.getByLabelText('View photos: XSR'));
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].salesPhotoViewLevels).toEqual(['SO', 'ASM', 'XSR']);
    // Untick all → [] (OFF).
    setConfig.mockClear();
    for (const c of ['SO', 'ASM', 'XSR']) fireEvent.click(screen.getByLabelText(`View photos: ${c}`));
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].salesPhotoViewLevels).toEqual([]);
  });

  it('VISCFG9: approve-override hydrates OFF; untouched → the key is OMITTED (stale tab never flips it); flipped → sent', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } },
    });
    render(<VisibilityConfigEditor />);
    const toggle = await screen.findByRole('button', { name: 'Allow reviewers to approve a rejected photo (override)' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('allowApproveOverride');
    setConfig.mockClear();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].allowApproveOverride).toBe(true);
    // After a successful save the saved value is the baseline → the next untouched save omits it again.
    setConfig.mockClear();
    await screen.findByText('Visibility configuration saved.');
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('allowApproveOverride');
  });

  it('VISCFG11: a stored ON switch, untouched, is omitted on save (never sent back stale); turning it OFF sends false', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, allowApproveOverride: true },
    });
    render(<VisibilityConfigEditor />);
    const toggle = await screen.findByRole('button', { name: 'Allow reviewers to approve a rejected photo (override)' });
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('allowApproveOverride');
    setConfig.mockClear();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].allowApproveOverride).toBe(false);
  });

  it('VISCFG12: a non-owner sees the toggle DISABLED with the explanation; their save omits the key', async () => {
    isOwner = false;
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, allowApproveOverride: true },
    });
    render(<VisibilityConfigEditor />);
    const toggle = await screen.findByRole('button', { name: 'Allow reviewers to approve a rejected photo (override)' });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('approve-override-owner-only')).toHaveTextContent('Only a Gifsy Admin can turn this on or off.');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('allowApproveOverride');
  });

  it('VISCFG13: override grace hydrates (0 default / stored 3), is omitted when untouched, sent when changed; help text', async () => {
    const base = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } };
    getConfig.mockResolvedValue({ success: true, data: base });
    const { unmount } = render(<VisibilityConfigEditor />);
    const sel = (await screen.findByLabelText('Override grace period (days after the window closes)')) as HTMLSelectElement;
    expect(sel.value).toBe('0');
    expect(sel.options).toHaveLength(11); // 0–10
    expect(screen.getByTestId('visibility-override-grace')).toHaveTextContent(
      "Compute the month's points only after the grace period ends.",
    );
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('overrideGraceDays');
    setConfig.mockClear();
    fireEvent.change(sel, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].overrideGraceDays).toBe(3);
    // Saved value is the new baseline → the next untouched save omits it.
    await screen.findByText('Visibility configuration saved.');
    setConfig.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('overrideGraceDays');
    unmount();
    // A stored 3 hydrates as 3; setting 0 sends 0 (clears it).
    setConfig.mockClear();
    getConfig.mockResolvedValue({ success: true, data: { ...base, overrideGraceDays: 3 } });
    render(<VisibilityConfigEditor />);
    const sel2 = (await screen.findByLabelText('Override grace period (days after the window closes)')) as HTMLSelectElement;
    await waitFor(() => expect(sel2.value).toBe('3'));
    fireEvent.change(sel2, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].overrideGraceDays).toBe(0);
  });

  it('VISCFG14: a non-owner sees the grace select DISABLED; their save omits the key', async () => {
    isOwner = false;
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, overrideGraceDays: 3 },
    });
    render(<VisibilityConfigEditor />);
    const sel = await screen.findByLabelText('Override grace period (days after the window closes)');
    expect(sel).toBeDisabled();
    expect(screen.getByTestId('visibility-override-grace')).toHaveTextContent('Only a Gifsy Admin can change this.');
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).not.toHaveProperty('overrideGraceDays');
  });

  it('VISCFG10: a stored ON switch hydrates as ON', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 }, allowApproveOverride: true },
    });
    render(<VisibilityConfigEditor />);
    expect(await screen.findByRole('button', { name: 'Allow reviewers to approve a rejected photo (override)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('VISCFG8: only the client REAL levels are offered; a stored code that is no longer a level shows flagged', async () => {
    getSalesLevels.mockResolvedValue({ success: true, data: { levels: [{ code: 'XSR', name: 'ISR' }, { code: 'SO', name: 'SO' }] } });
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 },
        salesPhotoViewLevels: ['OLD'] },
    });
    render(<VisibilityConfigEditor />);
    const section = await screen.findByTestId('visibility-photo-view-levels');
    await within(section).findByLabelText('View photos: XSR');
    expect(within(section).queryByLabelText('View photos: NSM')).toBeNull();
    expect(within(section).getByLabelText('View photos: OLD')).toBeChecked();
    expect(section).toHaveTextContent('not a sales level now');
  });

  it('VISCFG9: the levels list failing shows a plain error with Retry', async () => {
    getSalesLevels.mockResolvedValueOnce({ success: false, error: 'Network down' });
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } },
    });
    render(<VisibilityConfigEditor />);
    expect(await screen.findByTestId('photo-levels-error')).toHaveTextContent('Network down');
    fireEvent.click(within(screen.getByTestId('photo-levels-error')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('View photos: XSR')).toBeInTheDocument();
  });

  it('VISCFG3: describeWindows renders the D6 window preview', () => {
    expect(describeWindows(1)).toBe('[1–end]');
    expect(describeWindows(2)).toBe('[1–15] [16–end]');
    expect(describeWindows(4)).toBe('[1–8] [9–15] [16–23] [24–end]');
  });

  it('VISCFG4: geo-fence on + a location-less form → warning + save blocked (M4)', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: true, radiusMeters: 50 } },
    });
    // A camera-only form → captures NO device location.
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'p', type: 'CAMERA', label: 'Photo', required: true, order: 0 },
        ] } },
    });
    render(<VisibilityConfigEditor />);

    // The warning appears and the Save button is disabled → no setConfig even on click.
    expect(await screen.findByTestId('geo-fence-no-gps-warning')).toBeInTheDocument();
    const saveBtn = await screen.findByRole('button', { name: /save configuration/i });
    expect(saveBtn).toBeDisabled();
    fireEvent.click(saveBtn);
    expect(setConfig).not.toHaveBeenCalled();
  });

  it('VISCFG4b: geo-fence on + a form with NO GPS field but geotagged fence-required photos → no warning, save allowed', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: true, radiusMeters: 50 } },
    });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 2, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 0, geotag: true, geoFenceRequired: true },
        ] } },
    });
    render(<VisibilityConfigEditor />);

    const saveBtn = await screen.findByRole('button', { name: /save configuration/i });
    expect(screen.queryByTestId('geo-fence-no-gps-warning')).not.toBeInTheDocument();
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0].geoFence).toEqual({ enabled: true, radiusMeters: 50 });
  });

  it('VISCFG5: programs / subPrograms hydrate, round-trip on save, and drive the in-scope count', async () => {
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 },
        programs: ['Unnati'], subPrograms: [] },
    });
    render(<VisibilityConfigEditor />);
    // The config and the scope OPTIONS load via separate requests — wait for each (CI-runner flake 2026-11-15:
    // a sync getBy on the sub-program options ran before the options request resolved).
    const progs = await screen.findByRole('group', { name: 'Programs (optional)' }, { timeout: 15000 });
    expect(await within(progs).findByRole('checkbox', { name: 'Unnati' }, { timeout: 15000 })).toBeChecked();
    const subs = await screen.findByRole('group', { name: 'Sub-Programs (optional)' }, { timeout: 15000 });
    expect(await within(subs).findByRole('checkbox', { name: /Legacy.*not in settings list/ }, { timeout: 15000 })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('visibility-scope-count')).toHaveTextContent('7 matching outlets right now.'), { timeout: 15000 });
    expect(apiGet).toHaveBeenCalledWith('/api/admin/kpis/scope-count?outletTypes=SSS&programs=Unnati');

    fireEvent.click(await within(subs).findByRole('checkbox', { name: 'Lite' }, { timeout: 15000 }));
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).toMatchObject({ outletScope: ['SSS'], programs: ['Unnati'], subPrograms: ['Lite'] });
  }, 30000);

  it('VISCFG6: an older config (no keys) saves [] for both; no count without an outlet type; options error shown', async () => {
    apiGet.mockImplementation(async () => ({ success: false, error: 'Nope' }));
    getConfig.mockResolvedValue({
      success: true,
      data: { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } },
    });
    render(<VisibilityConfigEditor />);
    expect(await screen.findByTestId('scope-options-error')).toHaveTextContent('Nope');
    expect(screen.queryByTestId('visibility-scope-count')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('SSS'));
    fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(setConfig.mock.calls[0][0]).toMatchObject({ programs: [], subPrograms: [] });
  });
});

describe('VISCFG-OTL — Outlet scope checkboxes show the tenant outlet-type label (owner 2026-12-16)', () => {
  const cfg = { success: true, data: { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } } };
  const scopeLabel = (code: string) => screen.getByLabelText(code).closest('label')!;

  it('Bajaj: SSS reads "RLP" with the code as secondary text; WHOLESALER reads "BSC"', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    getConfig.mockResolvedValue(cfg);
    render(<VisibilityConfigEditor />);
    await screen.findByLabelText('SSS');
    expect(scopeLabel('SSS')).toHaveTextContent(/^RLPSSS$/);
    expect(scopeLabel('WHOLESALER')).toHaveTextContent(/^BSCWHOLESALER$/);
  });

  it('no overrides: the master names, unchanged', async () => {
    getConfig.mockResolvedValue(cfg);
    render(<VisibilityConfigEditor />);
    await screen.findByLabelText('SSS');
    expect(scopeLabel('SSS')).toHaveTextContent(/^SSS$/);
    expect(scopeLabel('WHOLESALER')).toHaveTextContent(/^WholesalerWHOLESALER$/);
  });
});
