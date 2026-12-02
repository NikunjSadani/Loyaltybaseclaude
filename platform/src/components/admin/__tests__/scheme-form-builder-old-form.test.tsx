/// <reference types="vitest/globals" />
/**
 * SchemeFormBuilder — an OLD form kept as-is by "Copy scheme" (owner decision C) must OPEN in
 * the editor and LIST its problems, never crash: an unknown field type, a missing label, a
 * dropdown with no options and a GPS-on-submit flag with no GPS field.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/schemes', () => ({
  schemeApi: {
    getPrefillSources: vi.fn().mockResolvedValue({ success: false }),
    enroll: vi.fn(),
    uploadMedia: vi.fn(),
    sendOtp: vi.fn(),
    verifyOtp: vi.fn(),
  },
}));

import { SchemeFormBuilder, validateSchemeFormSchema } from '../SchemeFormBuilder';
import type { EnrollmentFormSchema } from '@/lib/scheme-types';

const OLD_FORM = {
  captureGpsOnSubmit: true,
  requireOtp: false,
  fields: [
    { id: 'f1', type: 'LEGACY_WIDGET', label: 'Old widget', required: false, order: 0 },
    { id: 'f2', type: 'TEXT', required: true, order: 1 }, // label missing
    { id: 'f3', type: 'DROPDOWN', label: 'Kind', required: true, order: 2, options: [] },
  ],
} as unknown as EnrollmentFormSchema;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('SchemeFormBuilder — old copied form', () => {
  it('the validator lists every problem instead of throwing', () => {
    const errors = validateSchemeFormSchema(OLD_FORM);
    expect(errors).toEqual(
      expect.arrayContaining([
        'Field 1: "LEGACY_WIDGET" is not a supported field type — delete this field and add it again.',
        'Field 2: label cannot be empty.',
        'Field 3 ("Kind"): add at least one option.',
        'Capture GPS on submit is on but no GPS Location field exists — add one or turn it off.',
      ]),
    );
  });

  it('the editor opens and shows the problems', () => {
    render(
      <SchemeFormBuilder
        value={OLD_FORM}
        campaignType="MIXED"
        schemeId="copy1"
        onChange={() => {}}
        onCampaignTypeChange={() => {}}
        showPrefill={false}
      />,
    );
    expect(screen.getAllByText(/is not a supported field type/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/label cannot be empty/).length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue('Old widget')).toBeInTheDocument();
  });
});
