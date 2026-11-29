/// <reference types="vitest/globals" />
/**
 * Tenant Visibility Reports page: the backend report/tenant routes are CLIENT_ADMIN-only, so any other role that reaches
 * the page directly gets a plain message (never a generic 403); a client admin gets the report view.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const role = { current: 'CLIENT_ADMIN' as string };
const settings = { current: { visibilityCaptureMode: 'PHOTO_APPROVAL' } as { visibilityCaptureMode?: string; visibilityEnabled?: boolean } };
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: role.current }) }));
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => settings.current }));
vi.mock('@/components/admin/VisibilityReportView', () => ({
  VisibilityReportView: ({ variant }: { variant: string }) => <div data-testid="report-view">{variant}</div>,
}));
const guideOverview = vi.hoisted(() => vi.fn());
vi.mock('@/lib/visibility-guide', () => ({ visibilityGuideApi: { getOverview: guideOverview } }));
vi.mock('@/components/admin/VisibilityGuideEditor', () => ({
  VisibilityGuideEditor: ({ audience, onDirtyChange }: { audience: string; onDirtyChange?(d: boolean): void }) => (
    <div data-testid="guide-editor">
      {audience}
      <button type="button" onClick={() => onDirtyChange?.(true)}>make dirty</button>
    </div>
  ),
}));

import VisibilityReportsPage from '../page';

/** `rowExists` = Gifsy has created the guide row (overview updatedAt ≠ null) — on or off. */
const enabledOverview = (enabled: boolean, rowExists = enabled) => ({
  success: true,
  data: { enabled, currentMonth: '2026-12', updatedAt: rowExists ? '2026-11-29T10:00:00.000Z' : null, versions: [], campaigns: [] },
});

describe('Visibility Reports page — Reports | Guide tabs (VISIBILITY-GUIDE-DESIGN §7)', () => {
  beforeEach(() => {
    role.current = 'CLIENT_ADMIN';
    guideOverview.mockReset();
    guideOverview.mockResolvedValue(enabledOverview(true));
  });

  it('guide ON for this client → Reports first, Guide tab opens the editor for the client admin', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    render(<VisibilityReportsPage />);
    expect(screen.getByTestId('report-view')).toHaveTextContent('tenant');
    fireEvent.click(await screen.findByRole('button', { name: /guide/i }));
    expect(screen.getByTestId('guide-editor')).toHaveTextContent('client');
    expect(screen.queryByTestId('report-view')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^reports$/i }));
    expect(screen.getByTestId('report-view')).toBeInTheDocument();
  });

  it('owner 2026-11-29: a guide row that is switched OFF → the Guide tab still shows (the client admin can prepare it)', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    guideOverview.mockResolvedValue(enabledOverview(false, true));
    render(<VisibilityReportsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /guide/i }));
    expect(screen.getByTestId('guide-editor')).toHaveTextContent('client');
  });

  it('no guide row (e.g. Deoleo) → no tabs at all, page unchanged', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    guideOverview.mockResolvedValue(enabledOverview(false, false));
    render(<VisibilityReportsPage />);
    await waitFor(() => expect(guideOverview).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole('button', { name: /guide/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-check-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('report-view')).toBeInTheDocument();
  });

  it('U-F8: a guide check that fails → "Couldn’t check the guide · Retry" (never a silently missing tab); Retry recovers', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    guideOverview.mockResolvedValueOnce({ success: false, error: 'Server error', status: 500 });
    render(<VisibilityReportsPage />);
    const note = await screen.findByTestId('guide-check-error');
    expect(note).toHaveTextContent("Couldn't check the guide");
    expect(screen.queryByRole('button', { name: /^guide$/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('report-view')).toBeInTheDocument(); // the report is unaffected
    guideOverview.mockResolvedValueOnce(enabledOverview(true));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(await screen.findByRole('button', { name: /^guide$/i }));
    expect(screen.getByTestId('guide-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('guide-check-error')).not.toBeInTheDocument();
  });

  it('unsaved guide edits → switching to Reports asks first; "no" stays on the Guide', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<VisibilityReportsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /guide/i }));
    fireEvent.click(screen.getByRole('button', { name: 'make dirty' }));
    fireEvent.click(screen.getByRole('button', { name: /^reports$/i }));
    expect(confirmSpy).toHaveBeenCalledWith('You have unsaved guide changes — leave without saving?');
    expect(screen.getByTestId('guide-editor')).toBeInTheDocument();
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /^reports$/i }));
    expect(screen.getByTestId('report-view')).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('AMOUNT_UPLOAD mode → no Guide tab and no guide read (the guide routes need photo approval)', () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'AMOUNT_UPLOAD' };
    render(<VisibilityReportsPage />);
    expect(screen.queryByRole('button', { name: /guide/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('visibility-reports-amount-upload')).toBeInTheDocument();
    expect(guideOverview).not.toHaveBeenCalled();
  });
});

describe('Visibility Reports page — role', () => {
  beforeEach(() => {
    role.current = 'CLIENT_ADMIN';
    settings.current = { visibilityCaptureMode: 'PHOTO_APPROVAL' };
  });

  it('CLIENT_ADMIN sees the tenant report', () => {
    render(<VisibilityReportsPage />);
    expect(screen.getByTestId('report-view')).toHaveTextContent('tenant');
  });

  it('MIS_USER reaching the page directly gets a plain message, not a 403', () => {
    role.current = 'MIS_USER';
    render(<VisibilityReportsPage />);
    expect(screen.getByText('Visibility reports are available to client admins.')).toBeInTheDocument();
    expect(screen.queryByTestId('report-view')).not.toBeInTheDocument();
  });
});
