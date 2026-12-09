/// <reference types="vitest/globals" />
/**
 * VCFG — VisibilityCaptureForm optional `guide` prop (Visibility Guide, display only — D1/D2).
 *
 * VCFG1: each CAMERA field mapped by fieldId shows its guide box after the instruction / sample (plain text + thumbnail)
 * VCFG2: no guide → no box (every other client unchanged)
 * VCFG3: partial re-capture — the flagged photo still shows its box
 * VCFG4 (D5a/D2a): a "Photo 1" campaign → "or: <campaign>" line + image in the Photo 1 box ONLY; "any photo" → both
 * VCFG5 (audit r2): the form itself renders no guide notice / loading / skeleton (the sheet owns those, above the form)
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

vi.mock('@/lib/visibility', () => ({
  visibilityApi: { uploadSalesMedia: vi.fn() },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${encodeURIComponent(k)}`,
}));

import { VisibilityCaptureForm } from '@/components/visibility/VisibilityCaptureForm';
import type { VisibilityFormSchema } from '@/lib/visibility-types';
import type { GuideResolution } from '@/lib/visibility-guide-types';

const SCHEMA: VisibilityFormSchema = {
  captureGpsOnSubmit: false,
  fields: [
    { id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 0, instruction: 'Shoot the window', sampleImageKey: 'visibility-media/c1/s.jpg' },
    { id: 'np9d0cc', type: 'CAMERA', label: 'Photo 2', required: false, order: 1 },
  ],
} as VisibilityFormSchema;

const GUIDE: GuideResolution = {
  configured: true, month: '2026-12', versionId: 'v1', validFromMonth: '2026-12', status: 'OK', message: null,
  stateLabel: 'Delhi', programmeLabel: 'SAMT Privilege', posmType: 'SELF_TALKER',
  slots: [
    { slot: 1, fieldId: 'wtk11hn', fieldLabel: 'Photo 1', message: null, alternatives: [],
      expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'ADHO', brandName: 'ADHO', imageKey: 'visibility-media/c1/guide/2026-12/a.jpg' } },
    { slot: 2, fieldId: 'np9d0cc', fieldLabel: 'Photo 2', message: null, alternatives: [],
      expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'CNO_BLUE', brandName: 'CNO Blue', imageKey: null } },
  ],
  warnings: [],
};

describe('VCFG — capture form guide boxes', () => {
  it('VCFG1: each mapped photo shows its guide box after the instruction + sample', () => {
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={GUIDE} />);
    const b1 = screen.getByTestId('guide-box-wtk11hn');
    expect(b1).toHaveTextContent('Expected: Self Talker — ADHO');
    expect(within(b1).getByRole('button', { name: 'View reference image: Self Talker — ADHO — reference' })).toBeInTheDocument();
    expect(screen.getByTestId('camera-sample-wtk11hn').compareDocumentPosition(b1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('camera-instruction-wtk11hn').compareDocumentPosition(b1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const b2 = screen.getByTestId('guide-box-np9d0cc');
    expect(b2).toHaveTextContent('Self Talker — CNO Blue');
    expect(within(b2).getByText('No reference image yet')).toBeInTheDocument();
  });

  it('VCFG2: no guide → no box', () => {
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} />);
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
    expect(screen.queryByText(/Expected:/)).not.toBeInTheDocument();
  });

  it('VCFG3: partial re-capture — the flagged photo keeps its box', () => {
    render(
      <VisibilityCaptureForm
        schema={SCHEMA}
        onSubmit={vi.fn()}
        guide={GUIDE}
        partialRecapture
        photoReviews={{ np9d0cc: { status: 'REJECTED', reasonCode: 'INCORRECT_POSM' } } as never}
      />,
    );
    expect(screen.getByTestId('guide-box-np9d0cc')).toHaveTextContent('Self Talker — CNO Blue');
    // The carried-forward (not re-shot) photo shows no camera, so no box either.
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
  });

  it('VCFG4 (D5a/D2a): a Photo-1 campaign → "or:" line + image in the Photo 1 box only; "any photo" in both', () => {
    const camp = { campaignId: 'c1', name: 'ADHO Abhyanga Snan', posmLabel: 'Self Talker', brandName: 'ADHO', imageKey: 'visibility-media/c1/guide/2026-12/camp.jpg' };
    const photo1: GuideResolution = { ...GUIDE, slots: GUIDE.slots.map((s) => ({ ...s, alternatives: s.slot === 1 ? [{ ...camp, replaceSlot: 1 }] : [] })) };
    const { unmount } = render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={photo1} />);
    const alt = screen.getByTestId('guide-box-wtk11hn-alt-c1');
    expect(alt).toHaveTextContent('or: ADHO Abhyanga Snan: Self Talker — ADHO');
    expect(within(alt).getByRole('button', { name: 'View reference image: ADHO Abhyanga Snan: Self Talker — ADHO — reference' })).toBeInTheDocument();
    expect(screen.getByTestId('guide-box-np9d0cc')).not.toHaveTextContent('Abhyanga');
    expect(screen.queryByText('What to photograph this month')).not.toBeInTheDocument();
    unmount();
    const any: GuideResolution = { ...GUIDE, slots: GUIDE.slots.map((s) => ({ ...s, alternatives: [{ ...camp, replaceSlot: null }] })) };
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={any} />);
    expect(screen.getByTestId('guide-box-wtk11hn-alt-c1')).toBeInTheDocument();
    expect(screen.getByTestId('guide-box-np9d0cc-alt-c1')).toBeInTheDocument();
  });

  it('VCFG5 (audit r2): the form renders no guide notice, loading line or skeleton of its own', () => {
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={{ ...GUIDE, warnings: ['Guide expects 2 photos; this capture has 1'] }} />);
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading what to photograph/)).not.toBeInTheDocument();
    expect(screen.queryByTestId(/skeleton/)).not.toBeInTheDocument();
  });
});
