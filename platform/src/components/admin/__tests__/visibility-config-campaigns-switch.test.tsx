/// <reference types="vitest/globals" />
/**
 * VCS — the `visibilityConfig.campaigns` switch in VisibilityConfigEditor (VISIBILITY-CAMPAIGNS-DESIGN.md "Switch").
 *
 * VCS1: untouched → the key is NOT sent (the server keeps the stored value) — Bajaj saves stay byte-identical.
 * VCS2: Gifsy Admin turns it on at frequency 1 → `campaigns: true` sent; settings refreshed so the tab appears.
 * VCS3: on at frequency ≠ 1 → warning shown, and the server's refusal is shown in its own words.
 * VCS4: not the owner → toggle disabled with the reason.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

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
    v.setConfig.mockResolvedValue({ success: false, error: 'Turn off campaigns before changing the capture frequency.' });
    expect(await toggle()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Captures per month'), { target: { value: '2' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Turn off campaigns before changing the capture frequency.');
    expect(v.setConfig.mock.calls[0][0]).not.toHaveProperty('campaigns');
  });

  it('VCS4: not a Gifsy Admin → disabled with the reason', async () => {
    isOwner = false;
    expect(await toggle()).toBeDisabled();
    expect(screen.getByTestId('campaigns-owner-only')).toHaveTextContent('Only a Gifsy Admin can turn this on or off.');
  });
});
