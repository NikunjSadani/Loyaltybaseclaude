/// <reference types="vitest/globals" />
/**
 * VCC — VisibilityCaptureSheet on a visibility CAMPAIGNS tenant (VISIBILITY-CAMPAIGNS-DESIGN.md "Scope + capture").
 *
 * VCC1: a campaign outlet asks for ITS form (getSalesForm(outletId)) and renders the CAMPAIGN form + the campaign card
 * VCC2: switch off, no campaign key (Bajaj) → the tenant form request of before (no outlet), no card, Gifsy copy
 * VCC3: a REJECTED campaign capture shows the reason and re-takes through resubmit (never a fresh submit)
 * VCC4: a server refusal on submit (the server's own words) is shown, not swallowed
 * VCC5: the campaign form refused at load (not published) → the error state with the server's words + Retry
 * VCC6: the settings switch alone (row loaded before it went on) still asks for the outlet's form
 * VCC7: a STANDING outlet (campaign null) still passes outletId; the server answers with the tenant form; no card
 * VCC8–10: TWO CAPTURE STREAMS (owner 2027-01-01) — a campaign stream row passes its campaignId to the form + submit and
 *          reports its rowKey; the standing stream row of the same outlet sends none; a re-take resubmits by captureId
 */

import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('@/lib/visibility-sales-guide', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/visibility-sales-guide')>()),
  fetchSalesOutletGuide: () => Promise.resolve({ kind: 'none' }),
}));

const settings = vi.hoisted(() => ({
  current: { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: undefined as undefined | { campaigns?: boolean } },
}));
vi.mock('@/lib/gifsy-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gifsy-settings')>()),
  useGifsySettings: () => settings.current,
  useGifsySettingsReady: () => true,
}));

const getSalesForm = vi.fn();
const submitCapture = vi.fn();
const resubmitCapture = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getFenceDistance: vi.fn(),
    getSalesCapturePhotos: vi.fn(),
    getSalesForm: (...a: unknown[]) => getSalesForm(...a),
    submitCapture: (i: unknown) => submitCapture(i),
    resubmitCapture: (id: string, i: unknown) => resubmitCapture(id, i),
    uploadMedia: vi.fn(),
    getSalesEligible: vi.fn(),
    getOutletStatus: vi.fn(),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

// The shared form, mocked: lists the schema's field labels (which form was rendered) + forwards onSubmit.
vi.mock('@/components/visibility/VisibilityCaptureForm', () => ({
  VisibilityCaptureForm: ({ schema, onSubmit }: {
    schema: { fields: Array<{ id: string; label: string }> };
    onSubmit: (v: Record<string, unknown>) => Promise<void> | void;
  }) => {
    const [err, setErr] = useState<string | null>(null);
    return (
      <div>
        <ul data-testid="form-fields">{schema.fields.map((f) => <li key={f.id}>{f.label}</li>)}</ul>
        <button onClick={async () => {
          try { await onSubmit({ photo: 'k1' }); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
        }}>mock-submit</button>
        {err && <p role="alert">{err}</p>}
      </div>
    );
  },
}));

import { VisibilityCaptureSheet } from '../VisibilityCaptureSheet';
import type { CampaignAwareOutlet } from '@/lib/visibility-campaign-capture';

const formOf = (label: string, campaignId?: string) => ({
  success: true,
  data: {
    id: 'f1', clientId: 'c1', version: 3, createdAt: '', updatedAt: '',
    ...(campaignId ? { campaignId } : {}),
    formSchema: { captureGpsOnSubmit: false, fields: [{ id: 'photo', type: 'CAMERA', label, required: true, order: 0 }] },
  },
});

const CAMPAIGN = {
  id: 'camp-1', name: 'Summer end-caps', startMonth: '2027-01', endMonth: '2027-03',
  instructions: 'Photograph the end-cap from the front.',
  sampleImages: [{ key: 'visibility-media/c1/ref1.jpg', url: '/v1/visibility/captures/media?key=visibility-media%2Fc1%2Fref1.jpg' }],
};

const base: CampaignAwareOutlet = {
  outletId: 'o1', outletCode: 'C1', outletName: 'Test Store', zone: null, state: null,
  outletType: null, captureId: null, status: null, currentVersion: null, rejectionReason: null,
  windowState: 'due', canCapture: true,
};
const campaignOutlet: CampaignAwareOutlet = { ...base, campaign: CAMPAIGN };

const OK_SUBMIT = {
  success: true,
  data: { capture: {}, version: 1, geoFenceOk: null, distanceMeters: null, fenceRadiusMeters: null, fenceDecisionDistanceMeters: null, flags: [], duplicatePhoto: false },
};

beforeEach(() => {
  getSalesForm.mockReset(); submitCapture.mockReset(); resubmitCapture.mockReset();
  settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { campaigns: true } };
});

describe('VCC — capture sheet on a campaigns tenant', () => {
  it('VCC1: a campaign outlet renders the campaign form, name and instructions card', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    render(<VisibilityCaptureSheet outlet={campaignOutlet} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('End-cap (campaign)')).toBeInTheDocument();
    expect(getSalesForm).toHaveBeenCalledWith('o1');
    expect(screen.getByTestId('sheet-campaign-name').textContent).toBe('Campaign: Summer end-caps');
    const card = screen.getByTestId('sheet-campaign-card');
    expect(card.textContent).toContain('January 2027 – March 2027');
    expect(card.textContent).toContain('Photograph the end-cap from the front.');
    const img = screen.getByAltText('Reference image 1 for Summer end-caps') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/visibility/captures/media?key=visibility-media%2Fc1%2Fref1.jpg');

    submitCapture.mockResolvedValue(OK_SUBMIT);
    fireEvent.click(screen.getByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(submitCapture).toHaveBeenCalledWith({ outletId: 'o1', formValues: { photo: 'k1' } });
    expect(screen.getByText(/waiting for review for this month \(Summer end-caps\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Gifsy approval/)).toBeNull();
  });

  it('VCC2: switch off, no campaign key (Bajaj parity) → tenant form, no outlet in the request, no card', async () => {
    settings.current = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: undefined };
    getSalesForm.mockResolvedValue(formOf('Shelf photo (tenant)'));
    render(<VisibilityCaptureSheet outlet={base} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('Shelf photo (tenant)')).toBeInTheDocument();
    expect(getSalesForm).toHaveBeenCalledTimes(1);
    expect(getSalesForm.mock.calls[0]).toEqual([]);
    expect(screen.queryByTestId('sheet-campaign-card')).toBeNull();
    expect(screen.queryByTestId('sheet-campaign-name')).toBeNull();

    submitCapture.mockResolvedValue(OK_SUBMIT);
    fireEvent.click(screen.getByText('mock-submit'));
    expect(await screen.findByText(/awaiting Gifsy approval for this window/)).toBeInTheDocument();
    // Bajaj body unchanged: never a campaignId key.
    expect(submitCapture).toHaveBeenCalledWith({ outletId: 'o1', formValues: { photo: 'k1' } });
    expect(submitCapture.mock.calls[0][0]).not.toHaveProperty('campaignId');
  });

  it('VCC3: a rejected campaign capture shows the reason and re-takes via resubmit', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    resubmitCapture.mockResolvedValue(OK_SUBMIT);
    const rejected: CampaignAwareOutlet = {
      ...campaignOutlet, windowState: 'rejected', status: 'REJECTED', captureId: 'cap-9',
      rejectionReason: 'Blurry', rejectionReasonText: 'The photo is blurry',
    };
    const onCaptured = vi.fn();
    render(<VisibilityCaptureSheet outlet={rejected} onCaptured={onCaptured} onClose={vi.fn()} />);
    expect((await screen.findByTestId('sheet-rejection-reason')).textContent).toContain('The photo is blurry');
    fireEvent.click(await screen.findByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(resubmitCapture).toHaveBeenCalledWith('cap-9', { formValues: { photo: 'k1' } });
    expect(submitCapture).not.toHaveBeenCalled();
    expect(onCaptured).toHaveBeenCalledWith('o1', 'awaiting');
  });

  it('VCC4: a refusal on submit is shown in words', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    submitCapture.mockResolvedValue({ success: false, error: 'This outlet is no longer in your visibility list for January 2027.' });
    render(<VisibilityCaptureSheet outlet={campaignOutlet} onCaptured={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByText('mock-submit'));
    expect((await screen.findByRole('alert')).textContent).toBe('This outlet is no longer in your visibility list for January 2027.');
    expect(screen.queryByText(/capture submitted/i)).toBeNull();
  });

  it('VCC5: the campaign form refused at load → error state with the server words + Retry', async () => {
    getSalesForm.mockResolvedValueOnce({
      success: false, status: 400,
      error: 'This campaign has no published photo form yet. Publish the campaign form before reps can capture.',
    });
    render(<VisibilityCaptureSheet outlet={campaignOutlet} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const err = await screen.findByTestId('visibility-form-error');
    expect(err.textContent).toContain('This campaign has no published photo form yet.');
    getSalesForm.mockResolvedValueOnce(formOf('End-cap (campaign)', 'camp-1'));
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('End-cap (campaign)')).toBeInTheDocument();
    expect(getSalesForm).toHaveBeenLastCalledWith('o1');
  });

  it('VCC7: a STANDING outlet on a campaigns tenant (campaign null) → outlet form request, tenant form, no card', async () => {
    getSalesForm.mockResolvedValue(formOf('Shelf photo (tenant)'));
    render(<VisibilityCaptureSheet outlet={{ ...base, campaign: null }} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('Shelf photo (tenant)')).toBeInTheDocument();
    expect(getSalesForm).toHaveBeenCalledWith('o1');
    expect(screen.queryByTestId('sheet-campaign-card')).toBeNull();
    expect(screen.queryByTestId('sheet-campaign-name')).toBeNull();
    submitCapture.mockResolvedValue(OK_SUBMIT);
    fireEvent.click(screen.getByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(screen.getByText(/waiting for review for this month\.$/)).toBeInTheDocument();
  });

  it('VCC8: TWO STREAMS — a CAMPAIGN stream row asks for that campaign\'s form and submits with its campaignId', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    submitCapture.mockResolvedValue(OK_SUBMIT);
    const onCaptured = vi.fn();
    const row: CampaignAwareOutlet = { ...campaignOutlet, campaignId: 'camp-1', rowKey: 'o1:camp-1' };
    render(<VisibilityCaptureSheet outlet={row} onCaptured={onCaptured} onClose={vi.fn()} />);
    expect(await screen.findByText('End-cap (campaign)')).toBeInTheDocument();
    expect(getSalesForm.mock.calls[0]).toEqual(['o1', 'camp-1']);
    fireEvent.click(screen.getByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(submitCapture).toHaveBeenCalledWith({ outletId: 'o1', campaignId: 'camp-1', formValues: { photo: 'k1' } });
    // The list marks THIS stream's row, never the outlet's standing row.
    expect(onCaptured).toHaveBeenCalledWith('o1:camp-1', 'awaiting');
  });

  it('VCC9: TWO STREAMS — the STANDING stream row of the same outlet sends no campaignId anywhere', async () => {
    getSalesForm.mockResolvedValue(formOf('Shelf photo (tenant)'));
    submitCapture.mockResolvedValue(OK_SUBMIT);
    const onCaptured = vi.fn();
    const row: CampaignAwareOutlet = { ...base, campaign: null, campaignId: null, rowKey: 'o1' };
    render(<VisibilityCaptureSheet outlet={row} onCaptured={onCaptured} onClose={vi.fn()} />);
    expect(await screen.findByText('Shelf photo (tenant)')).toBeInTheDocument();
    expect(getSalesForm.mock.calls[0]).toEqual(['o1']);
    fireEvent.click(screen.getByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(submitCapture.mock.calls[0][0]).toEqual({ outletId: 'o1', formValues: { photo: 'k1' } });
    expect(submitCapture.mock.calls[0][0]).not.toHaveProperty('campaignId');
    expect(onCaptured).toHaveBeenCalledWith('o1', 'awaiting');
  });

  it('VCC10: a re-take of a campaign stream capture still resubmits by captureId (no campaignId in the body)', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    resubmitCapture.mockResolvedValue(OK_SUBMIT);
    const onCaptured = vi.fn();
    const row: CampaignAwareOutlet = {
      ...campaignOutlet, campaignId: 'camp-1', rowKey: 'o1:camp-1',
      windowState: 'rejected', status: 'REJECTED', captureId: 'cap-c', rejectionReason: 'Blurry',
    };
    render(<VisibilityCaptureSheet outlet={row} onCaptured={onCaptured} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByText('mock-submit'));
    expect(await screen.findByText(/capture submitted/i)).toBeInTheDocument();
    expect(resubmitCapture).toHaveBeenCalledWith('cap-c', { formValues: { photo: 'k1' } });
    expect(submitCapture).not.toHaveBeenCalled();
    expect(onCaptured).toHaveBeenCalledWith('o1:camp-1', 'awaiting');
  });

  it('VCC6: switch on but the row has no campaign key → still asks for the outlet form', async () => {
    getSalesForm.mockResolvedValue(formOf('End-cap (campaign)', 'camp-1'));
    render(<VisibilityCaptureSheet outlet={base} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('End-cap (campaign)')).toBeInTheDocument();
    expect(getSalesForm).toHaveBeenCalledWith('o1');
  });
});
