/// <reference types="vitest/globals" />
/**
 * VCFG — VisibilityCaptureForm optional `guide` prop (Visibility Guide, display only — D1/D2).
 *
 * VCFG1: each CAMERA field mapped by fieldId shows its fixed-height guide box after the instruction / sample
 * VCFG2: no guide → no box, no notice (every other client unchanged)
 * VCFG3: partial re-capture — the flagged photo still shows its box
 * VCFG4 (D5a/D2a): a "Photo 1" campaign → "Or <campaign>" + its image in the Photo 1 box ONLY; "any photo" → both
 * VCFG5 (audit 1): a guide photo whose field is hidden for the outlet (visibleWhen) → in the notice above Submit
 * VCFG6 (audit 2): guideLoading → a same-height skeleton on EVERY camera field (nothing above the form); the guide
 *        then lands in the same box; guideFooter renders just above Submit
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

vi.mock('@/lib/visibility', () => ({
  visibilityApi: { uploadSalesMedia: vi.fn() },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${encodeURIComponent(k)}`,
}));

import { VisibilityCaptureForm } from '@/components/visibility/VisibilityCaptureForm';
import { GUIDE_PHOTO_BOX_CLASS } from '@/components/visibility/GuideExpectation';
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
    expect(b1).toHaveTextContent(/Expected\s*Self Talker — ADHO/);
    expect(b1.className).toContain(GUIDE_PHOTO_BOX_CLASS);
    expect(within(b1).getByRole('button', { name: /View reference image: Self Talker — ADHO/ })).toBeInTheDocument();
    expect(screen.getByTestId('camera-sample-wtk11hn').compareDocumentPosition(b1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('camera-instruction-wtk11hn').compareDocumentPosition(b1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const b2 = screen.getByTestId('guide-box-np9d0cc');
    expect(b2).toHaveTextContent('Self Talker — CNO Blue');
    expect(within(b2).getByTestId('guide-box-np9d0cc-expected-noimage')).toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
  });

  it('VCFG2: no guide → no box, no notice', () => {
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} />);
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-box-wtk11hn-skeleton')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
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
    // The carried-forward (not re-shot) photo shows no camera, so no box — and it is not listed as "missing" either.
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
  });

  it('VCFG4 (D5a/D2a): a Photo-1 campaign shows in the Photo 1 box only (text + image); "any photo" in both', () => {
    const camp = { campaignId: 'c1', name: 'ADHO Abhyanga Snan', posmLabel: 'Self Talker', brandName: 'ADHO', imageKey: 'visibility-media/c1/guide/2026-12/camp.jpg' };
    const photo1: GuideResolution = { ...GUIDE, slots: GUIDE.slots.map((s) => ({ ...s, alternatives: s.slot === 1 ? [{ ...camp, replaceSlot: 1 }] : [] })) };
    const { unmount } = render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={photo1} />);
    const b1 = screen.getByTestId('guide-box-wtk11hn');
    expect(within(b1).getByTestId('guide-box-wtk11hn-alt-c1')).toHaveTextContent(/Or ADHO Abhyanga Snan\s*Self Talker — ADHO/);
    expect(within(b1).getByRole('button', { name: 'View reference image: Self Talker — ADHO — reference' })).toBeInTheDocument();
    expect(within(b1).getByTestId('guide-box-wtk11hn-alt-c1-thumb')).toBeInTheDocument();
    expect(screen.getByTestId('guide-box-np9d0cc')).not.toHaveTextContent('Abhyanga');
    expect(screen.queryByText('What to photograph this month')).not.toBeInTheDocument();
    unmount();
    const any: GuideResolution = { ...GUIDE, slots: GUIDE.slots.map((s) => ({ ...s, alternatives: [{ ...camp, replaceSlot: null }] })) };
    render(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={any} />);
    expect(screen.getByTestId('guide-box-wtk11hn-alt-c1')).toBeInTheDocument();
    expect(screen.getByTestId('guide-box-np9d0cc-alt-c1')).toBeInTheDocument();
  });

  it('VCFG5 (audit 1): Photo 2 hidden for this outlet (visibleWhen) → its guide + campaign go to the notice above Submit', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        SCHEMA.fields[0],
        { ...SCHEMA.fields[1], visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
      ],
    } as VisibilityFormSchema;
    const camp = { campaignId: 'c2', name: 'Diwali', posmLabel: 'Self Talker', brandName: 'CNO', imageKey: null, replaceSlot: 2 };
    const g: GuideResolution = { ...GUIDE, slots: GUIDE.slots.map((s) => ({ ...s, alternatives: s.slot === 2 ? [camp] : [] })) };
    render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} guide={g} outletContext={{ subProgram: 'Elite' } as never} />);
    expect(screen.queryByTestId('guide-box-np9d0cc')).not.toBeInTheDocument();
    const hidden = screen.getByTestId('guide-hidden-slot-2');
    expect(hidden).toHaveTextContent('Photo 2 (not on this form for this outlet)');
    expect(hidden).toHaveTextContent(/Self Talker — CNO Blue.*OR:\s*Diwali: Self Talker — CNO/);
    const submit = screen.getByRole('button', { name: /submit/i });
    expect(screen.getByTestId('guide-rep-notice').compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('VCFG6 (audit 2): guideLoading → a same-height skeleton on every camera field, then the guide in the same box; footer above Submit', () => {
    const { rerender } = render(
      <VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={null} guideLoading guideFooter={<p data-testid="footer">F</p>} />,
    );
    for (const id of ['wtk11hn', 'np9d0cc']) {
      expect(screen.getByTestId(`guide-box-${id}-skeleton`).className).toContain(GUIDE_PHOTO_BOX_CLASS);
    }
    rerender(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={GUIDE} guideFooter={<p data-testid="footer">F</p>} />);
    expect(screen.queryByTestId('guide-box-wtk11hn-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('guide-box-wtk11hn').className).toContain(GUIDE_PHOTO_BOX_CLASS);
    const submit = screen.getByRole('button', { name: /submit/i });
    expect(screen.getByTestId('footer').compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Guide off / failed (not loading, no guide) → the boxes collapse.
    rerender(<VisibilityCaptureForm schema={SCHEMA} onSubmit={vi.fn()} guide={null} />);
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-box-wtk11hn-skeleton')).not.toBeInTheDocument();
  });
});
