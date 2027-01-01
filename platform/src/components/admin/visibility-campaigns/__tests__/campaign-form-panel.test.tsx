/// <reference types="vitest/globals" />
/**
 * VCF — per-campaign photo form, edited in the EXISTING VisibilityFormBuilder (source prop; not a fork).
 *
 * VCF1: loads the campaign DRAFT into the builder (copied-from-tenant note + published version shown); the tenant form
 *       routes are never called.
 * VCF2: edit → Publish disabled until the draft is saved; Save draft → saveFormDraft(schema); Publish → new version.
 * VCF3: publish refusal shown in the server words; load error shown with Retry.
 * VCF4: ended campaign → read-only (Save draft disabled, reason shown, no Publish); U6: every editing control disabled.
 * VCF6: unsaved edits reported up (and cleared on unmount) for the leave guard.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const env = vi.hoisted(() => ({ fence: false, role: 'CLIENT_ADMIN' }));
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({ outletCategories: [], visibilityConfig: { geoFence: { enabled: env.fence, radiusMeters: 50 } } }),
  useGifsySettingsReady: () => true,
}));
vi.mock('@/lib/admin-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-session')>('@/lib/admin-session');
  return { ...actual, useAdminSession: () => ({ ...actual.getAdminSession(), role: env.role }) };
});
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), put: vi.fn(), post: vi.fn() } }));

const tenantForm = vi.hoisted(() => ({ getForm: vi.fn(), upsertForm: vi.fn(), getConfig: vi.fn(), uploadMedia: vi.fn() }));
vi.mock('@/lib/visibility', async () => {
  const actual = await vi.importActual<typeof import('@/lib/visibility')>('@/lib/visibility');
  return { ...actual, visibilityApi: tenantForm };
});

const m = vi.hoisted(() => ({ getForm: vi.fn(), saveFormDraft: vi.fn(), publishForm: vi.fn(), uploadSampleImage: vi.fn() }));
vi.mock('@/lib/visibility-campaigns', async () => {
  const actual = await vi.importActual<typeof import('@/lib/visibility-campaigns')>('@/lib/visibility-campaigns');
  return { ...actual, visibilityCampaignsApi: m };
});

import { CampaignFormPanel } from '../CampaignFormPanel';

const SCHEMA = { captureGpsOnSubmit: false, fields: [{ id: 'p1', type: 'CAMERA', label: 'Cooler photo', required: true, order: 0 }] };
const FORM = {
  campaignId: 'c1',
  published: { formSchema: SCHEMA, version: 1, publishedAt: '2027-01-01T00:00:00Z', publishedBy: { id: 'u', name: 'HO', role: 'CLIENT_ADMIN' } },
  draft: { formSchema: SCHEMA, savedAt: '2027-01-01T00:00:00Z', savedBy: null },
  copiedFromTenantVersion: 4,
};
const campaign = (over: Record<string, unknown> = {}) => ({
  id: 'c1', name: 'Summer', startMonth: '2027-01', endMonth: '2027-03', instructions: null, sampleImageKeys: [], sampleImageUrls: [],
  status: 'LIVE', statusLabel: 'Live', archivedAt: null, outletCount: 1, formVersion: 1, createdAt: '', updatedAt: '',
  createdBy: { id: 'u', name: 'HO', role: 'CLIENT_ADMIN' }, updatedBy: null, ...over,
}) as never;

beforeEach(() => {
  env.fence = false;
  env.role = 'CLIENT_ADMIN';
  Object.values(m).forEach((f) => f.mockReset());
  Object.values(tenantForm).forEach((f) => f.mockReset());
  apiGet.mockReset();
  apiGet.mockResolvedValue({ success: true, data: { outletTypes: [], programs: [], subPrograms: [] } });
  m.getForm.mockResolvedValue({ success: true, data: FORM });
});

describe('VCF — campaign photo form', () => {
  it('VCF1: loads the campaign draft into the shared builder; never touches the tenant form', async () => {
    render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    expect(await screen.findByDisplayValue('Cooler photo')).toBeInTheDocument();
    expect(screen.getByTestId('campaign-form-published')).toHaveTextContent('Published: version 1 by HO');
    expect(screen.getByText(/Started as a copy of the client's photo form \(version 4\)/)).toBeInTheDocument();
    expect(tenantForm.getForm).not.toHaveBeenCalled();
    expect(tenantForm.getConfig).not.toHaveBeenCalled();
  });

  it('VCF2: edit → Publish waits for Save draft; save sends the schema; publish records a new version', async () => {
    const onPublished = vi.fn();
    m.saveFormDraft.mockResolvedValue({ success: true, data: FORM });
    m.publishForm.mockResolvedValue({ success: true, data: { ...FORM, published: { ...FORM.published, version: 2 } } });
    render(<CampaignFormPanel campaign={campaign()} onPublished={onPublished} />);
    const label = await screen.findByDisplayValue('Cooler photo');
    fireEvent.change(label, { target: { value: 'Full cooler photo' } });
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(screen.getByText(/Save the draft first/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText(/Draft saved\. Reps still use the published version/)).toBeInTheDocument();
    expect(m.saveFormDraft).toHaveBeenCalledWith('c1', expect.objectContaining({
      fields: [expect.objectContaining({ label: 'Full cooler photo' })],
    }));
    expect(tenantForm.upsertForm).not.toHaveBeenCalled();

    const publish = screen.getByRole('button', { name: 'Publish' });
    // The parent hears "no unsaved edits" one effect later — wait for it (suite-load flake otherwise).
    await waitFor(() => expect(publish).toBeEnabled());
    fireEvent.click(publish);
    expect(await screen.findByText(/Published as version 2/)).toBeInTheDocument();
    expect(m.publishForm).toHaveBeenCalledTimes(1);
    expect(onPublished).toHaveBeenCalled();
  });

  it('VCF3: publish refusal in the server words; load error with Retry', async () => {
    m.publishForm.mockResolvedValue({ success: false, status: 400, error: 'The draft is the same as the published form — there is nothing new to publish.' });
    const { unmount } = render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    await screen.findByDisplayValue('Cooler photo');
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
    expect(await screen.findByTestId('publish-refusal')).toHaveTextContent('nothing new to publish');
    unmount();

    m.getForm.mockResolvedValueOnce({ success: false, status: 403, error: 'Visibility campaigns are not turned on for this client.' });
    render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    expect(await screen.findByText('Visibility campaigns are not turned on for this client.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('Cooler photo')).toBeInTheDocument();
  });

  it('VCF4: ended campaign → read-only with the reason, no Publish', async () => {
    render(<CampaignFormPanel campaign={campaign({ status: 'ENDED', statusLabel: 'Ended' })} onPublished={vi.fn()} />);
    await screen.findByDisplayValue('Cooler photo');
    expect(screen.getByTestId('form-builder-read-only')).toHaveTextContent('This campaign has ended');
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
  });

  it('VCF4b (U6): read-only → every editing control is disabled; a field can still be opened to read it', async () => {
    render(<CampaignFormPanel campaign={campaign({ status: 'ARCHIVED', statusLabel: 'Archived' })} onPublished={vi.fn()} />);
    const label = await screen.findByDisplayValue('Cooler photo');
    expect(label).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Capture GPS on submit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Required' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /add field/i })).toBeDisabled();
    const row = label.closest('div')!;
    const rowButtons = Array.from(row.querySelectorAll('button'));
    // move up / move down / required / expand / remove — only expand stays usable.
    const enabled = rowButtons.filter((b) => !b.disabled);
    expect(enabled).toHaveLength(1);
    fireEvent.click(enabled[0]);
    const fields = await screen.findByTestId('form-builder-read-only-fields');
    expect(fields.tagName).toBe('FIELDSET');
    expect(fields).toBeDisabled();
    expect(screen.getByLabelText('Camera instruction')).toBeDisabled();
  });

  it('VCF4c (U6): editable campaign → no read-only fieldset, controls enabled', async () => {
    render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    const label = await screen.findByDisplayValue('Cooler photo');
    expect(label).toBeEnabled();
    expect(screen.getByRole('button', { name: /add field/i })).toBeEnabled();
    expect(screen.queryByTestId('form-builder-read-only-fields')).not.toBeInTheDocument();
  });

  it('VCF6 (U4): unsaved edits are reported to the caller, and "nothing unsaved" again on unmount', async () => {
    const onDirty = vi.fn();
    const { unmount } = render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} onDirtyChange={onDirty} />);
    fireEvent.change(await screen.findByDisplayValue('Cooler photo'), { target: { value: 'Changed' } });
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(true));
    unmount();
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('VCF5: geo-fence on + a form with no location → the way out is worded for the role (client admin cannot reach Config)', async () => {
    env.fence = true;
    const { unmount } = render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    const warning = await screen.findByTestId('geo-fence-no-gps-warning');
    expect(warning).toHaveTextContent('ask Gifsy to turn the geo-fence off for this client');
    expect(warning).not.toHaveTextContent('Config tab');
    unmount();

    env.role = 'GIFSY_ADMIN';
    render(<CampaignFormPanel campaign={campaign()} onPublished={vi.fn()} />);
    expect(await screen.findByTestId('geo-fence-no-gps-warning')).toHaveTextContent('Visibility Config tab');
  });
});
