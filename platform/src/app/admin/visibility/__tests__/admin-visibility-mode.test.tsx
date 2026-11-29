/// <reference types="vitest/globals" />
/**
 * AVM — Admin Visibility page mode branch (VISIBILITY-POSM-DESIGN.md D3 / M2).
 *
 * AVM1: visibilityEnabled=false → the whole surface is the "disabled" note.
 * AVM2: PHOTO_APPROVAL → the config/form/captures/report tab surface (NOT the upload panel).
 * AVM3: AMOUNT_UPLOAD → the Excel bulk-upload panel (NOT the photo tabs).
 * AVM4: PHOTO_APPROVAL → the 5th "Guide" tab (VISIBILITY-GUIDE-DESIGN.md §7).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

let mockSettings: { visibilityEnabled?: boolean; visibilityCaptureMode?: string } = {
  visibilityEnabled: true,
  visibilityCaptureMode: 'PHOTO_APPROVAL',
};
const mockSettingsReady = { current: true };
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => mockSettings,
  useGifsySettingsReady: () => mockSettingsReady.current,
}));

// Stub the heavy child components so the test isolates the page's mode branch.
vi.mock('@/components/admin/VisibilityConfigEditor', () => ({
  VisibilityConfigEditor: () => <div data-testid="stub-config" />,
}));
vi.mock('@/components/admin/VisibilityFormBuilder', () => ({
  VisibilityFormBuilder: () => <div data-testid="stub-form" />,
}));
vi.mock('@/components/admin/VisibilityCaptureQueue', () => ({
  VisibilityCaptureQueue: () => <div data-testid="stub-captures" />,
}));
vi.mock('@/components/admin/VisibilityReportView', () => ({
  VisibilityReportView: () => <div data-testid="stub-report" />,
}));
vi.mock('@/components/admin/VisibilityAmountUploadPanel', () => ({
  VisibilityAmountUploadPanel: () => <div data-testid="stub-amount-upload" />,
}));
vi.mock('@/components/admin/VisibilityGuideEditor', () => ({
  VisibilityGuideEditor: ({ audience, onDirtyChange }: { audience: string; onDirtyChange?(d: boolean): void }) => (
    <div data-testid="stub-guide">
      {audience}
      <button type="button" onClick={() => onDirtyChange?.(true)}>make dirty</button>
    </div>
  ),
}));

import VisibilityAdminPage from '../page';

describe('AVM — Admin Visibility page mode branch', () => {
  beforeEach(() => { mockSettingsReady.current = true; });

  it('AVM0: settings not applied yet (hydration) → neutral skeleton, NOT the disabled note', () => {
    mockSettingsReady.current = false;
    mockSettings = { visibilityEnabled: false, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    render(<VisibilityAdminPage />);
    expect(screen.getByTestId('visibility-settings-loading')).toBeInTheDocument();
    expect(screen.queryByText(/visibility is disabled for this tenant/i)).not.toBeInTheDocument();
  });

  it('AVM1: visibility disabled → the disabled note, no panels', () => {
    mockSettings = { visibilityEnabled: false, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    render(<VisibilityAdminPage />);
    expect(screen.getByText(/visibility is disabled for this tenant/i)).toBeInTheDocument();
    expect(screen.queryByTestId('stub-config')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-amount-upload')).not.toBeInTheDocument();
  });

  it('AVM2: PHOTO_APPROVAL → the photo tabs (config first), NOT the upload panel', () => {
    mockSettings = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    render(<VisibilityAdminPage />);
    expect(screen.getByTestId('stub-config')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /captures/i })).toBeInTheDocument();
    expect(screen.queryByTestId('stub-amount-upload')).not.toBeInTheDocument();
  });

  it('AVM4: PHOTO_APPROVAL → a 5th "Guide" tab opens the guide editor (Gifsy audience)', () => {
    mockSettings = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    render(<VisibilityAdminPage />);
    expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Config', 'Form', 'Captures', 'Report', 'Guide']);
    fireEvent.click(screen.getByRole('button', { name: /guide/i }));
    expect(screen.getByTestId('stub-guide')).toHaveTextContent('gifsy');
    expect(screen.queryByTestId('stub-config')).not.toBeInTheDocument();
  });

  it('AVM5: unsaved guide edits → leaving the Guide tab asks first; "no" stays', () => {
    mockSettings = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<VisibilityAdminPage />);
    fireEvent.click(screen.getByRole('button', { name: /guide/i }));
    // Clean → no question.
    fireEvent.click(screen.getByRole('button', { name: /^config$/i }));
    expect(confirmSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /guide/i }));
    fireEvent.click(screen.getByRole('button', { name: 'make dirty' }));
    fireEvent.click(screen.getByRole('button', { name: /^config$/i }));
    expect(confirmSpy).toHaveBeenCalledWith('You have unsaved guide changes — leave without saving?');
    expect(screen.getByTestId('stub-guide')).toBeInTheDocument();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /^config$/i }));
    expect(screen.getByTestId('stub-config')).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('AVM3: AMOUNT_UPLOAD → the Excel bulk-upload panel, NOT the photo tabs', () => {
    mockSettings = { visibilityEnabled: true, visibilityCaptureMode: 'AMOUNT_UPLOAD' };
    render(<VisibilityAdminPage />);
    expect(screen.getByTestId('stub-amount-upload')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-config')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /captures/i })).not.toBeInTheDocument();
  });
});
