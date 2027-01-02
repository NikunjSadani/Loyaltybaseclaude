/// <reference types="vitest/globals" />
/**
 * AVC — the Gifsy "Campaigns" tab in /admin/visibility (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens").
 *
 * AVC1: switch OFF / absent (Bajaj) → exactly the existing five tabs, no Campaigns tab.
 * AVC2: switch ON → a 6th "Campaigns" tab that opens the campaigns manager.
 * AVC3: the switch goes off while the tab is open → back to Config (never a blank panel).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

let mockSettings: Record<string, unknown> = {};
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => mockSettings,
  useGifsySettingsReady: () => true,
}));
vi.mock('@/components/admin/VisibilityConfigEditor', () => ({ VisibilityConfigEditor: () => <div data-testid="stub-config" /> }));
vi.mock('@/components/admin/VisibilityFormBuilder', () => ({ VisibilityFormBuilder: () => <div data-testid="stub-form" /> }));
vi.mock('@/components/admin/VisibilityCaptureQueue', () => ({ VisibilityCaptureQueue: () => <div data-testid="stub-captures" /> }));
vi.mock('@/components/admin/VisibilityReportView', () => ({ VisibilityReportView: () => <div data-testid="stub-report" /> }));
vi.mock('@/components/admin/VisibilityAmountUploadPanel', () => ({ VisibilityAmountUploadPanel: () => <div /> }));
vi.mock('@/components/admin/VisibilityGuideEditor', () => ({ VisibilityGuideEditor: () => <div data-testid="stub-guide" /> }));
vi.mock('@/components/admin/visibility-campaigns/CampaignsManager', () => ({
  UNSAVED_CAMPAIGN_TEXT: 'You have unsaved campaign changes — leave without saving?',
  // The stub reports unsaved edits through the real prop, like the manager does.
  CampaignsManager: ({ onDirtyChange }: { onDirtyChange?: (d: boolean) => void }) => (
    <div data-testid="stub-campaigns">
      <input aria-label="stub make dirty" type="checkbox" onChange={(e) => onDirtyChange?.(e.target.checked)} />
    </div>
  ),
}));

import VisibilityAdminPage from '../page';

const BASE = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
const CFG = { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 } };

describe('AVC — Campaigns tab', () => {
  it('AVC1: switch absent or false → the five existing tabs only', () => {
    for (const visibilityConfig of [undefined, CFG, { ...CFG, campaigns: false }]) {
      mockSettings = { ...BASE, visibilityConfig };
      const { unmount } = render(<VisibilityAdminPage />);
      expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Config', 'Form', 'Captures', 'Report', 'Guide']);
      unmount();
    }
  });

  it('AVC2: switch on → Campaigns tab opens the manager', () => {
    mockSettings = { ...BASE, visibilityConfig: { ...CFG, campaigns: true } };
    render(<VisibilityAdminPage />);
    fireEvent.click(screen.getByRole('button', { name: /campaigns/i }));
    expect(screen.getByTestId('stub-campaigns')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-config')).not.toBeInTheDocument();
  });

  it('AVC3: switch turned off while on the tab → Config shows', () => {
    mockSettings = { ...BASE, visibilityConfig: { ...CFG, campaigns: true } };
    const { rerender } = render(<VisibilityAdminPage />);
    fireEvent.click(screen.getByRole('button', { name: /campaigns/i }));
    mockSettings = { ...BASE, visibilityConfig: CFG };
    rerender(<VisibilityAdminPage />);
    expect(screen.queryByTestId('stub-campaigns')).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-config')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /campaigns/i })).not.toBeInTheDocument();
  });

  it('AVC4 (U5): unsaved campaign edits → leaving the Campaigns tab asks; Cancel stays, OK leaves; clean → no question', () => {
    mockSettings = { ...BASE, visibilityConfig: { ...CFG, campaigns: true } };
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<VisibilityAdminPage />);
    fireEvent.click(screen.getByRole('button', { name: /campaigns/i }));
    fireEvent.click(screen.getByLabelText('stub make dirty'));
    fireEvent.click(screen.getByRole('button', { name: 'Form' }));
    expect(confirmSpy).toHaveBeenCalledWith('You have unsaved campaign changes — leave without saving?');
    expect(screen.getByTestId('stub-campaigns')).toBeInTheDocument();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Form' }));
    expect(screen.getByTestId('stub-form')).toBeInTheDocument();
    // Back on Campaigns with nothing unsaved → leaving asks nothing.
    confirmSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /campaigns/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Config' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
