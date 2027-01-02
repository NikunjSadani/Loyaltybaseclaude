/// <reference types="vitest/globals" />
/**
 * VCS — the `visibilityConfig.campaigns` switch in VisibilityConfigEditor (VISIBILITY-CAMPAIGNS-DESIGN.md "Switch").
 *
 * VCS1: untouched → the key is NOT sent (the server keeps the stored value) — Bajaj saves stay byte-identical.
 * VCS2: Gifsy Admin turns it on at frequency 1 → `campaigns: true` sent; settings refreshed so the tab appears.
 * VCS3: on at frequency ≠ 1 → warning shown, and the server's refusal is shown in its own words.
 * VCS4: not the owner → toggle disabled with the reason.
 * VCS5–9 (U7): a save that changes the switch asks first, with the live numbers from /campaigns/switch-summary (or says
 *   they could not be loaded); Cancel saves nothing; a save that leaves the switch alone asks nothing.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const v = vi.hoisted(() => ({ getConfig: vi.fn(), setConfig: vi.fn(), getForm: vi.fn(), getSalesLevels: vi.fn() }));
vi.mock('@/lib/visibility', () => ({
  visibilityApi: v,
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p,
}));
let isOwner = true;
vi.mock('@/lib/use-is-gifsy-admin', () => ({ useIsGifsyAdmin: () => isOwner }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/lib/gifsy-settings', () => ({ refreshGifsySettings: refresh }));
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);

import { VisibilityConfigEditor } from '../VisibilityConfigEditor';

const BASE = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } };

beforeEach(() => {
  isOwner = true;
  Object.values(v).forEach((f) => f.mockReset());
  refresh.mockReset();
  apiGet.mockReset();
  apiGet.mockImplementation(async (url: string) =>
    url === '/api/admin/kpis/scope-options'
      ? { success: true, data: { outletTypes: [], programs: [], subPrograms: [] } }
      : { success: true, data: { count: 1 } });
  v.getConfig.mockResolvedValue({ success: true, data: BASE });
  v.getForm.mockResolvedValue({ success: true, data: null });
  v.getSalesLevels.mockResolvedValue({ success: true, data: { levels: [] } });
  v.setConfig.mockResolvedValue({ success: true, data: {} });
});

/** Render the editor and wait for the switch (each test calls this once). */
const toggle = () => {
  render(<VisibilityConfigEditor />);
  return screen.findByRole('button', { name: 'Turn on visibility campaigns' });
};
const save = () => fireEvent.click(screen.getByRole('button', { name: /save configuration/i }));

describe('VCS — campaigns switch', () => {
  it('VCS1: untouched → campaigns key omitted; off shows pressed=false', async () => {
    expect(await toggle()).toHaveAttribute('aria-pressed', 'false');
    save();
    await screen.findByText('Visibility configuration saved.');
    expect(v.setConfig.mock.calls[0][0]).not.toHaveProperty('campaigns');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('VCS2: turning it on sends campaigns: true and refreshes the settings', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(await toggle());
    save();
    await screen.findByText('Visibility configuration saved.');
    expect(v.setConfig.mock.calls[0][0].campaigns).toBe(true);
    expect(refresh).toHaveBeenCalledWith({ force: true });
    // A second save without touching it omits the key again.
    save();
    await waitFor(() => expect(v.setConfig).toHaveBeenCalledTimes(2));
    await screen.findByText('Visibility configuration saved.');
    expect(v.setConfig.mock.calls[1][0]).not.toHaveProperty('campaigns');
  });

  it('VCS3: on at 2× a month → warning + the server refusal shown', async () => {
    v.getConfig.mockResolvedValue({ success: true, data: { ...BASE, frequencyPerMonth: 2 } });
    v.setConfig.mockResolvedValue({ success: false, error: 'Campaigns need one capture a month. Set Capture frequency to 1 first.' });
    fireEvent.click(await toggle());
    expect(screen.getByTestId('campaigns-frequency-warning')).toHaveTextContent('saving with 2× will be refused');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Campaigns need one capture a month. Set Capture frequency to 1 first.');
  });

  it('VCS3b: stored on → loads pressed; changing frequency surfaces the lock refusal', async () => {
    v.getConfig.mockResolvedValue({ success: true, data: { ...BASE, campaigns: true } });
    v.setConfig.mockResolvedValue({ success: false, error: 'This client runs visibility campaigns, so the capture frequency stays at once a month. Nothing was changed.' });
    expect(await toggle()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Captures per month'), { target: { value: '2' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('This client runs visibility campaigns, so the capture frequency stays at once a month. Nothing was changed.');
    expect(v.setConfig.mock.calls[0][0]).not.toHaveProperty('campaigns');
  });

  it('VCS4: not a Gifsy Admin → disabled with the reason', async () => {
    isOwner = false;
    expect(await toggle()).toBeDisabled();
    expect(screen.getByTestId('campaigns-owner-only')).toHaveTextContent('Only a Gifsy Admin can turn this on or off.');
  });
});

describe('VCS — confirm before the switch changes (U7)', () => {
  const summary = (s: Record<string, unknown>) => {
    apiGet.mockImplementation(async (url: string) =>
      url === '/api/visibility/campaigns/switch-summary'
        ? { success: true, data: s }
        : url === '/api/admin/kpis/scope-options'
          ? { success: true, data: { outletTypes: [], programs: [], subPrograms: [] } }
          : { success: true, data: { count: 1 } });
  };
  const summaryCalls = () => apiGet.mock.calls.filter((c) => c[0] === '/api/visibility/campaigns/switch-summary').length;
  afterEach(() => { vi.restoreAllMocks(); });

  it('VCS5: turning ON with live campaigns → the numbers (en-IN), the switch-on month note; Cancel saves nothing', async () => {
    summary({ campaignsOn: false, liveCampaigns: 3, liveOutlets: 12345, heldCaptures: 0 });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(await toggle());
    save();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    const q = confirmSpy.mock.calls[0][0] as string;
    expect(q).toContain('Turn ON visibility campaigns');
    // Campaigns are ADDITIVE (owner 2027-01-01): never "reps only see campaign outlets".
    expect(q).toContain('Reps keep seeing their standing outlets.');
    expect(q).toContain('the outlets in each live campaign are added to reps’ visibility lists for that campaign’s months');
    expect(q).not.toMatch(/only see/i);
    expect(q).toContain('3 live campaigns have 12,345 outlets');
    // TWO CAPTURE STREAMS (owner 2027-01-01): standing + campaign = captured twice that month.
    expect(q).toContain(
      'An outlet that is already a standing outlet and is added to a campaign is captured twice that month: once for standing and once for the campaign.',
    );
    expect(q).toContain('months before it stay exactly as they were');
    await waitFor(() => expect(screen.getByRole('button', { name: /save configuration/i })).toBeEnabled());
    expect(v.setConfig).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Turn on visibility campaigns' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('VCS6: turning ON with no live campaign → reps keep their standing outlets; campaign outlets come once added', async () => {
    summary({ campaignsOn: false, liveCampaigns: 0, liveOutlets: 0, heldCaptures: 0 });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(await toggle());
    save();
    await screen.findByText('Visibility configuration saved.');
    expect(confirmSpy.mock.calls[0][0]).toContain(
      'There are no live campaigns yet — reps keep seeing their standing outlets; campaign outlets appear once you add them.',
    );
    expect(confirmSpy.mock.calls[0][0]).not.toMatch(/see no outlets/);
    expect(v.setConfig.mock.calls[0][0].campaigns).toBe(true);
  });

  it('VCS7: turning OFF (owner 2027-01-02) → campaign outlets stop being added; Deoleo keeps reviewing; held count; past months kept', async () => {
    v.getConfig.mockResolvedValue({ success: true, data: { ...BASE, campaigns: true } });
    summary({ campaignsOn: true, liveCampaigns: 2, liveOutlets: 40, heldCaptures: 1500 });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(await toggle());
    save();
    await screen.findByText('Visibility configuration saved.');
    const q = confirmSpy.mock.calls[0][0] as string;
    expect(q).toContain('Turn OFF visibility campaigns');
    expect(q).toContain(
      "Campaign outlets stop being added from this month; standing outlets are unchanged. Deoleo's Visibility Auditor and head office keep reviewing all photos (Gifsy stays view-only). Past campaign months keep their campaign outlets in reports, Excel and points.",
    );
    expect(q).toContain('1,500 captures are on hold — still waiting for head office.');
    expect(q).not.toMatch(/will be hidden/);
    expect(q).toContain('Captures already taken stay recorded.');
    expect(q).not.toMatch(/captured twice/);
    expect(q).not.toMatch(/see every outlet/);
    expect(v.setConfig.mock.calls[0][0].campaigns).toBe(false);
  });

  it('VCS8: the numbers fail to load → still asked, and says they could not be loaded', async () => {
    apiGet.mockImplementation(async (url: string) =>
      url === '/api/visibility/campaigns/switch-summary'
        ? { success: false, error: 'Server error' }
        : { success: true, data: { outletTypes: [], programs: [], subPrograms: [], count: 1 } });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(await toggle());
    save();
    await screen.findByText('Visibility configuration saved.');
    const q = confirmSpy.mock.calls[0][0] as string;
    expect(q).toContain('The current numbers could not be loaded.');
    expect(q).not.toMatch(/\b0 live campaigns/);
  });

  it('VCS9: switch untouched (every other tenant) or refused anyway (2×) → no question, no summary request', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    await toggle();
    save();
    await screen.findByText('Visibility configuration saved.');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(summaryCalls()).toBe(0);
  });
});
