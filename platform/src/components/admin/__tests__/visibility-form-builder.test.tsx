/// <reference types="vitest/globals" />
/**
 * VISFORM — VisibilityFormBuilder
 *
 * VISFORM1: validateVisibilityFormSchema flags an empty form + missing camera.
 * VISFORM2: captureGpsOnSubmit with no GPS_POINT field is an error (gps-required).
 * VISFORM3: adding a CAMERA field exposes the instruction input + sample-image uploader (D9/D16).
 * VISFORM4: geo-fence on (config) + a form with no location → red warning + save blocked (M4).
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const getForm = vi.fn();
const upsertForm = vi.fn();
const uploadMedia = vi.fn();
const getConfig = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getForm: (...a: unknown[]) => getForm(...a),
    upsertForm: (...a: unknown[]) => upsertForm(...a),
    uploadMedia: (...a: unknown[]) => uploadMedia(...a),
    getConfig: (...a: unknown[]) => getConfig(...a),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

// The builder reads tenant Sub-Program values (outletCategories) from settings for the
// Outlet Sub-Program condition source — stub it deterministically (no network on mount).
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({ outletCategories: ['Premium', 'Standard'] }),
}));

// Live programme / sub-programme values (the scope options the Visibility config uses) — deterministic, no network.
vi.mock('@/lib/kpi-scope', () => ({
  useScopeOptions: () => ({
    data: {
      outletTypes: [],
      programs: [{ value: 'Unnati', inSettings: true }, { value: 'TOT', inSettings: true }],
      subPrograms: [{ value: 'Privilege', inSettings: true }, { value: 'Elite', inSettings: true }],
    },
    loading: false,
    error: null,
    retry: () => {},
  }),
  valueOptions: (rows: Array<{ value: string }>) => rows.map((r) => ({ value: r.value, label: r.value })),
}));

import { VisibilityFormBuilder, validateVisibilityFormSchema, singleValueChoices } from '../VisibilityFormBuilder';
import type { VisibilityFormSchema } from '@/lib/visibility-types';

beforeEach(() => {
  getForm.mockReset();
  upsertForm.mockReset();
  uploadMedia.mockReset();
  getConfig.mockReset();
  getForm.mockResolvedValue({ success: true, data: null });
  // Default: geo-fence OFF → no geo-fence cross-check warning.
  getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: false, radiusMeters: 50 } } });
});

describe('VISFORM — VisibilityFormBuilder', () => {
  it('VISFORM1: flags an empty form + missing camera field', () => {
    const errs = validateVisibilityFormSchema({ captureGpsOnSubmit: false, fields: [] });
    expect(errs).toContain('Add at least one field.');
    expect(errs.some((e) => /Camera field/i.test(e))).toBe(true);
  });

  it('VISFORM2: captureGpsOnSubmit with no GPS field is an error', () => {
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: true,
      fields: [{ id: 'c1', type: 'CAMERA', label: 'Cooler', required: true, order: 0 }],
    };
    const errs = validateVisibilityFormSchema(schema);
    expect(errs.some((e) => /Capture GPS on submit/i.test(e))).toBe(true);
    // Camera present → no camera-required error.
    expect(errs.some((e) => /Camera field/i.test(e))).toBe(false);
  });

  it('VISFORM3: adding a Camera field exposes instruction + sample uploader', async () => {
    render(<VisibilityFormBuilder />);

    // Wait for the (empty) form to load, then open the field picker.
    fireEvent.click(await screen.findByRole('button', { name: /add field/i }));
    // Choose the Camera field type.
    fireEvent.click(screen.getByRole('button', { name: /Camera Rear-camera capture/i }));

    // The new CAMERA field auto-expands: instruction input + sample uploader visible.
    expect(await screen.findByLabelText('Camera instruction')).toBeInTheDocument();
    expect(await screen.findByLabelText('Upload sample image')).toBeInTheDocument();
  });

  it('VISFORM3b: the tenant Form tab (no campaign source) never gets the read-only fieldset — every control editable', async () => {
    render(<VisibilityFormBuilder />);
    fireEvent.click(await screen.findByRole('button', { name: /add field/i }));
    fireEvent.click(screen.getByRole('button', { name: /Camera Rear-camera capture/i }));
    expect(await screen.findByLabelText('Camera instruction')).toBeEnabled();
    expect(screen.queryByTestId('form-builder-read-only-fields')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Capture GPS on submit' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /add field/i })).toBeEnabled();
  });

  it('VISFORM5: the local validator accepts a clause keyed on the reserved Outlet Sub-Program source', () => {
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 },
        {
          id: 'p2', type: 'CAMERA', label: 'Photo 2', required: false, order: 1,
          requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Premium' },
          visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Premium' },
        },
      ],
    };
    const errs = validateVisibilityFormSchema(schema);
    // The reserved source is whitelisted → no "unknown field" error.
    expect(errs.some((e) => /references an unknown field/i.test(e))).toBe(false);
  });

  it('VISFORM6: Outlet Sub-Program is a selectable condition source that round-trips into the schema', async () => {
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    render(<VisibilityFormBuilder />);

    // Add a Camera field (auto-expands; optional by default → "Required only when…" shows).
    fireEvent.click(await screen.findByRole('button', { name: /add field/i }));
    fireEvent.click(screen.getByRole('button', { name: /Camera Rear-camera capture/i }));

    // Give it a label so the form is valid to save.
    fireEvent.change(await screen.findByPlaceholderText(/Camera label/i), { target: { value: 'POSM photo' } });

    // Enable "Required only when…" — with no other form field, it defaults to the
    // Outlet Sub-Program source.
    fireEvent.click(screen.getByText('Required only when…'));
    // An outlet source starts on the forgiving "is one of"; switch to "is" for the exact single-value path.
    expect((screen.getByLabelText('Required only when… operator') as HTMLSelectElement).value).toBe('in');
    fireEvent.change(screen.getByLabelText('Required only when… operator'), { target: { value: 'eq' } });

    // The source dropdown offers "Outlet Sub-Program"; the value dropdown offers the
    // tenant's configured Sub-Program values (from settings.outletCategories).
    expect(screen.getByRole('option', { name: 'Outlet Sub-Program' })).toBeInTheDocument();
    const premium = screen.getByRole('option', { name: 'Premium' }) as HTMLOptionElement;
    expect(premium).toBeInTheDocument();

    // Pick the value "Premium".
    fireEvent.change(premium.closest('select') as HTMLSelectElement, { target: { value: 'Premium' } });

    // Save → the reserved clause round-trips into the saved schema and the validator accepts it.
    fireEvent.click(screen.getByRole('button', { name: /save form/i }));
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
    const saved = upsertForm.mock.calls[0][0].formSchema as VisibilityFormSchema;
    expect(saved.fields[0].requiredWhen).toEqual({ fieldId: '__subProgram__', op: 'eq', value: 'Premium' });
  });

  it('VISFORM11: "is one of" on Outlet Sub-Program → multi-select of live + configured values → saves {op:in, values}', async () => {
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    render(<VisibilityFormBuilder />);
    fireEvent.click(await screen.findByRole('button', { name: /add field/i }));
    fireEvent.click(screen.getByRole('button', { name: /Camera Rear-camera capture/i }));
    fireEvent.change(await screen.findByPlaceholderText(/Camera label/i), { target: { value: 'Photo 2' } });
    fireEvent.click(screen.getByText('Show only when…'));

    fireEvent.change(screen.getByLabelText('Show only when… operator'), { target: { value: 'in' } });
    // Live sub-programmes (Privilege, Elite) + the configured-only values (Premium, Standard).
    for (const v of ['Privilege', 'Elite', 'Premium', 'Standard']) expect(screen.getByLabelText(v)).toBeInTheDocument();
    // Empty list → the validator blocks save with a clear message.
    expect(await screen.findByText(/"is one of" needs at least one value/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Privilege'));
    fireEvent.click(screen.getByLabelText('Premium'));

    fireEvent.click(screen.getByRole('button', { name: /save form/i }));
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
    const saved = upsertForm.mock.calls[0][0].formSchema as VisibilityFormSchema;
    expect(saved.fields[0].visibleWhen).toEqual({ fieldId: '__subProgram__', op: 'in', value: '', values: ['Privilege', 'Premium'] });
  });

  it('VISFORM12: picking "Programme (outlet)" starts on "is one of" (live programmes); back to "is" keeps the first value with a notice', async () => {
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    render(<VisibilityFormBuilder />);
    fireEvent.click(await screen.findByRole('button', { name: /add field/i }));
    fireEvent.click(screen.getByRole('button', { name: /Camera Rear-camera capture/i }));
    fireEvent.change(await screen.findByPlaceholderText(/Camera label/i), { target: { value: 'Photo 2' } });
    fireEvent.click(screen.getByText('Show only when…'));
    fireEvent.change(screen.getByLabelText('Show only when… source'), { target: { value: '__program__' } });
    expect(screen.getByRole('option', { name: 'Programme (outlet)' })).toBeInTheDocument();
    // Steered to "is one of" — a checkbox list of the live programmes.
    expect((screen.getByLabelText('Show only when… operator') as HTMLSelectElement).value).toBe('in');
    fireEvent.click(screen.getByLabelText('TOT'));
    fireEvent.click(screen.getByLabelText('Unnati'));
    fireEvent.click(screen.getByRole('button', { name: /save form/i }));
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
    expect((upsertForm.mock.calls[0][0].formSchema as VisibilityFormSchema).fields[0].visibleWhen)
      .toEqual({ fieldId: '__program__', op: 'in', value: '', values: ['TOT', 'Unnati'] });

    // Switching back to "is" keeps the FIRST value, drops `values`, and SAYS which values were removed.
    expect(screen.queryByTestId('condition-values-dropped')).toBeNull();
    fireEvent.change(screen.getByLabelText('Show only when… operator'), { target: { value: 'eq' } });
    expect(screen.getByTestId('condition-values-dropped')).toHaveTextContent('Only "TOT" was kept — "Unnati" was removed.');
    // "is" on the programme source offers the live programmes as a dropdown.
    expect(screen.getByRole('option', { name: 'Unnati' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save form/i }));
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(2));
    expect((upsertForm.mock.calls[1][0].formSchema as VisibilityFormSchema).fields[0].visibleWhen)
      .toEqual({ fieldId: '__program__', op: 'eq', value: 'TOT' });
  });

  it('VISFORM13: "is one of" on an ordinary text field → a comma list', async () => {
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'note', type: 'TEXT', label: 'Shop kind', required: false, order: 0 },
          { id: 'p', type: 'CAMERA', label: 'Photo', required: true, order: 1,
            visibleWhen: { fieldId: 'note', op: 'eq', value: 'x' } },
        ] } },
    });
    render(<VisibilityFormBuilder />);
    // Expand the Photo field (2nd expand toggle) and switch its condition to "is one of".
    await screen.findByRole('button', { name: /save form/i });
    const photoRow = screen.getByDisplayValue('Photo').closest('div')!;
    fireEvent.click(photoRow.querySelectorAll('button')[3]);
    fireEvent.change(screen.getByLabelText('Show only when… operator'), { target: { value: 'in' } });
    const list = screen.getByLabelText('Values (comma separated)') as HTMLInputElement;
    expect(list.value).toBe('x'); // seeded from the old single value
    fireEvent.change(list, { target: { value: 'kirana, chemist ,' } });
    expect(list.value).toBe('kirana, chemist ,'); // raw text kept while typing
    fireEvent.click(screen.getByRole('button', { name: /save form/i }));
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
    expect((upsertForm.mock.calls[0][0].formSchema as VisibilityFormSchema).fields[1].visibleWhen)
      .toEqual({ fieldId: 'note', op: 'in', value: '', values: ['kirana', 'chemist'] });
  });

  it('VISFORM15: a saved Sub-Program "is" value is never shown as "Select…" — live + settings + saved, saved marked if not live', async () => {
    const formWith = (value: string) => ({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'p', type: 'CAMERA', label: 'Photo', required: true, order: 0,
            visibleWhen: { fieldId: '__subProgram__', op: 'eq', value } },
        ] } },
    });
    const openValue = async () => {
      await screen.findByRole('button', { name: /save form/i });
      const row = screen.getByDisplayValue('Photo').closest('div')!;
      fireEvent.click(row.querySelectorAll('button')[3]);
      return screen.getByLabelText('Show only when… value') as HTMLSelectElement;
    };

    // Staging 2026-12-16: settings say "Premium"/"Standard" only; the saved value is the LIVE "Privilege".
    getForm.mockResolvedValue(formWith('Privilege'));
    const { unmount } = render(<VisibilityFormBuilder />);
    let sel = await openValue();
    expect(sel.value).toBe('Privilege');
    const labels = Array.from(sel.options).map((o) => o.textContent);
    expect(labels).toEqual(['Select…', 'Privilege', 'Elite', 'Premium', 'Standard']); // live first, then settings-only
    unmount();

    // A saved SETTINGS-ONLY value ("Premium" — configured, not live) is offered → selected, NOT marked.
    getForm.mockResolvedValue(formWith('Premium'));
    const second = render(<VisibilityFormBuilder />);
    sel = await openValue();
    expect(sel.value).toBe('Premium');
    expect(sel.selectedOptions[0].textContent).toBe('Premium');
    expect(Array.from(sel.options).some((o) => o.textContent?.includes('not offered now'))).toBe(false);
    second.unmount();

    // A saved value that is neither live nor configured is still shown — marked.
    getForm.mockResolvedValue(formWith('Gold'));
    render(<VisibilityFormBuilder />);
    sel = await openValue();
    expect(sel.value).toBe('Gold');
    expect(sel.selectedOptions[0].textContent).toBe('Gold (not offered now)');
  });

  it('VISFORM16: singleValueChoices — case-insensitive de-dup prefers live; exact vs normalised sources; never hides the saved value', () => {
    const live = [{ value: 'Privilege', label: 'Privilege' }, { value: 'Elite', label: 'Elite' }];
    const opts = [...live, { value: 'Privelege', label: 'Privelege' }]; // settings typo kept (a different word)
    const liveValues = ['Privilege', 'Elite'];
    // Saved = a live value → selected as-is, unmarked.
    expect(singleValueChoices(opts, liveValues, 'Privilege', { normalised: false, loading: false }))
      .toMatchObject({ selected: 'Privilege' });
    // Saved = a SETTINGS-ONLY value (picked from this list) → selected, NOT marked: judged against live ∪ settings.
    const settingsOnly = singleValueChoices(opts, liveValues, 'Privelege', { normalised: false, loading: false });
    expect(settingsOnly.selected).toBe('Privelege');
    expect(settingsOnly.choices.find((c) => c.value === 'Privelege')?.label).toBe('Privelege');
    expect(settingsOnly.choices.some((c) => c.label.includes('not offered now'))).toBe(false);
    // Saved = in NEITHER live nor settings → appended + marked.
    const gone = singleValueChoices(opts, liveValues, 'Gold', { normalised: false, loading: false });
    expect(gone.selected).toBe('Gold');
    expect(gone.choices.find((c) => c.value === 'Gold')?.label).toBe('Gold (not offered now)');
    // Sub-Program "is" is EXACT: a case variant is shown as itself (marked), not silently swapped to the live spelling.
    const exact = singleValueChoices(opts, liveValues, 'privilege', { normalised: false, loading: false });
    expect(exact.selected).toBe('privilege');
    expect(exact.choices.map((c) => c.label)).toContain('privilege (not offered now)');
    // Programme matches normalised: the case variant IS the live option.
    const norm = singleValueChoices(live, liveValues, 'privilege', { normalised: true, loading: false });
    expect(norm.selected).toBe('Privilege');
    expect(norm.choices).toHaveLength(2);
    // While the live list loads nothing is marked.
    expect(singleValueChoices([], [], 'Gold', { normalised: false, loading: true }).choices).toEqual([{ value: 'Gold', label: 'Gold' }]);
  });

  it('VISFORM14: validator — an existing eq clause is untouched; a bad `in` list is flagged', () => {
    const base = { id: 'p1', type: 'CAMERA' as const, label: 'Photo 1', required: true, order: 0 };
    const withClause = (visibleWhen: VisibilityFormSchema['fields'][number]['visibleWhen']) =>
      validateVisibilityFormSchema({ captureGpsOnSubmit: false, fields: [base, { ...base, id: 'p2', label: 'Photo 2', visibleWhen }] });
    expect(withClause({ fieldId: '__program__', op: 'eq', value: 'TOT' })).toEqual([]);
    expect(withClause({ fieldId: '__program__', op: 'in', value: '', values: ['TOT', 'Privilege'] })).toEqual([]);
    expect(withClause({ fieldId: '__program__', op: 'in', value: '', values: [] })[0]).toMatch(/needs at least one value/);
    expect(withClause({ fieldId: '__program__', op: 'in', value: '', values: ['TOT', ' tot'] })[0]).toMatch(/more than once/);
  });

  it('VISFORM4: geo-fence on + a location-less form → warning + save blocked (M4)', async () => {
    // Geo-fence enabled in config; the saved form is camera-only (no GPS, no captureGpsOnSubmit).
    getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: true, radiusMeters: 50 } } });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'p', type: 'CAMERA', label: 'Photo', required: true, order: 0 },
        ] } },
    });
    render(<VisibilityFormBuilder />);

    // The tenant Form tab (Gifsy) keeps its wording exactly (campaign forms word the way out per role instead).
    expect(await screen.findByTestId('geo-fence-no-gps-warning')).toHaveTextContent('(or disable the geo-fence on the Config tab)');
    const saveBtn = await screen.findByRole('button', { name: /save form/i });
    expect(saveBtn).toBeDisabled();
    fireEvent.click(saveBtn);
    expect(upsertForm).not.toHaveBeenCalled();
  });

  it('VISFORM7: geo-fence on + NO GPS field but geotagged fence-required photos → no warning, save allowed', async () => {
    getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: true, radiusMeters: 50 } } });
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 0, geotag: true, geoFenceRequired: true },
          { id: 'w2', type: 'CAMERA', label: 'Window 2', required: false, order: 1, geotag: true, geoFenceRequired: true },
        ] } },
    });
    render(<VisibilityFormBuilder />);

    const saveBtn = await screen.findByRole('button', { name: /save form/i });
    expect(screen.queryByTestId('geo-fence-no-gps-warning')).not.toBeInTheDocument();
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
    const saved = upsertForm.mock.calls[0][0].formSchema as VisibilityFormSchema;
    expect(saved.fields.some((f) => f.type === 'GPS_POINT')).toBe(false);
  });

  it('VISFORM8: geo-fence on + a geotag-only photo (not fence-required) and no GPS field → still blocked', async () => {
    getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: true, radiusMeters: 50 } } });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 0, geotag: true },
        ] } },
    });
    render(<VisibilityFormBuilder />);
    expect(await screen.findByTestId('geo-fence-no-gps-warning')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /save form/i })).toBeDisabled();
  });

  it('VISFORM9: every fence-required photo optional/conditional + no GPS field → NON-blocking "may have no location" warning; save allowed', async () => {
    getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: true, radiusMeters: 50 } } });
    upsertForm.mockResolvedValue({ success: true, data: { version: 2 } });
    getForm.mockResolvedValue({
      success: true,
      data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '',
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: false, order: 0, geotag: true, geoFenceRequired: true },
          { id: 'w2', type: 'CAMERA', label: 'Window 2', required: true, order: 1, geotag: true, geoFenceRequired: true,
            visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Premium' } },
        ] } },
    });
    render(<VisibilityFormBuilder />);

    const warn = await screen.findByTestId('geo-location-may-be-missing-warning');
    expect(warn).toHaveTextContent(/no location/i);
    expect(warn).toHaveTextContent(/unverifiable/i);
    expect(screen.queryByTestId('geo-fence-no-gps-warning')).not.toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: /save form/i });
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(upsertForm).toHaveBeenCalledTimes(1));
  });

  it('VISFORM10: one unconditional REQUIRED fence-required photo, or a GPS field → no "may have no location" warning', async () => {
    getConfig.mockResolvedValue({ success: true, data: { geoFence: { enabled: true, radiusMeters: 50 } } });
    for (const fields of [
      [
        { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 0, geotag: true, geoFenceRequired: true },
        { id: 'w2', type: 'CAMERA', label: 'Window 2', required: false, order: 1, geotag: true, geoFenceRequired: true },
      ],
      [
        { id: 'w1', type: 'CAMERA', label: 'Window 1', required: false, order: 0, geotag: true, geoFenceRequired: true },
        { id: 'g', type: 'GPS_POINT', label: 'Location', required: false, order: 1 },
      ],
    ]) {
      getForm.mockResolvedValue({
        success: true,
        data: { id: 'f', clientId: 'c', version: 1, createdAt: '', updatedAt: '', formSchema: { captureGpsOnSubmit: false, fields } },
      });
      const { unmount } = render(<VisibilityFormBuilder />);
      await screen.findByRole('button', { name: /save form/i });
      expect(screen.queryByTestId('geo-location-may-be-missing-warning')).not.toBeInTheDocument();
      unmount();
    }
  });
});
