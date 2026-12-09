/// <reference types="vitest/globals" />
/**
 * GEX — GuideExpectation (Visibility Guide display, VISIBILITY-GUIDE-DESIGN.md §7 / §8; D1 display only).
 *
 * GEX1 (audit r2 #9): reviewer strip = a compact TEXT summary (no thumbnails — each review photo card has its own line)
 * GEX2: the summary names a campaign under the photo it can replace ("Photo 1 Self Talker — ADHO (or <campaign>)")
 * GEX3: status ≠ OK → amber banner with the API's plain message; no expected line when there are no slots
 * GEX4: imageKey null → "No reference image yet" (D7); BRAND_MISSING slot message shown once (not repeated)
 * GEX5: count-mismatch warnings render as warning lines
 * GEX6: thumbnail (review photo card line) → full-size viewer; Escape closes it (not bubbling), focus returns; Tab trapped
 * GEX7: per-photo line by fieldId (+ OR alternatives); unmapped field → nothing
 * GEX8 (D2a): rep view — no "What to photograph this month" card; a box per shown field, the campaign only on ITS photo
 * GEX15 (D2a): GuideRepNotice — only what no shown camera field carries; else nothing
 * GEX16 (audit 1/r2 #8): a guide photo whose field the outlet hides → listed in the notice with its expected + campaign;
 *        guideShownFieldIds hides ONLY outlet-context fields (not ones waiting on a rep answer)
 * GEX17 (audit 4): a campaign for a photo the outlet's guide doesn't have → "doesn't apply here" (rep notice + reviewer)
 * GEX18 (audit r2): GuidePhotoBox — vertical plain text ("Expected: …" / "or: <campaign>…"), thumbnails as buttons,
 *        wraps (no fixed height, no scroller); nothing without a guide photo for the field
 * GEX9: guideExtraRem — 0 without a guide; counts every rendered line
 * GEX10: top-level `campaignAlternatives` → "Also valid this month: …" (reviewer + rep); POSM unknown → both images
 * GEX10c: POSM known → one image; a campaign already shown as a slot alternative is not repeated
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

vi.mock('@/lib/visibility', () => ({
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${encodeURIComponent(k)}`,
}));

import {
  GuideExpectation, GuidePhotoExpectation, GuidePhotoBox, GuideRepNotice, guideExtraRem, NO_REFERENCE_IMAGE_TEXT,
  campaignReplaceTarget, unplaceableText, guideShownFieldIds, ALSO_VALID_LABEL, photoSlotHeading, REFERENCE_IMAGE_FAILED_TEXT,
} from '../GuideExpectation';
import type { GuideResolution, GuideSlot } from '@/lib/visibility-guide-types';
import type { VisibilityFormSchema } from '@/lib/visibility-types';

const slot = (n: number, fieldId: string | null, brandName: string | null, imageKey: string | null, extra: Partial<GuideSlot> = {}): GuideSlot => ({
  slot: n,
  fieldId,
  fieldLabel: fieldId ? `Photo ${n}` : null,
  expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: brandName ? brandName.toUpperCase() : null, brandName, imageKey },
  alternatives: [],
  message: null,
  ...extra,
});

export const OK_GUIDE: GuideResolution = {
  configured: true, month: '2026-12', versionId: 'v1', validFromMonth: '2026-12', status: 'OK', message: null,
  stateLabel: 'Delhi', programmeLabel: 'SAMT Privilege', posmType: 'SELF_TALKER',
  slots: [
    slot(1, 'wtk11hn', 'ADHO', 'visibility-media/c1/guide/2026-12/adho.jpg'),
    slot(2, 'np9d0cc', 'CNO Blue', 'visibility-media/c1/guide/2026-12/cno.jpg'),
  ],
  warnings: [],
};

const ALT = { campaignId: 'camp1', name: 'Abhyanga Snan', posmLabel: 'Self Talker', brandName: 'Almond', imageKey: null, replaceSlot: null };
/** D5a: the API puts a Photo-1 campaign on slot 1 only. */
const ALT1 = { ...ALT, replaceSlot: 1 };
const withPhoto1Alt = (g: GuideResolution): GuideResolution => ({
  ...g, slots: g.slots.map((s) => ({ ...s, alternatives: s.slot === 1 ? [ALT1] : [] })),
});

describe('GEX — GuideExpectation', () => {
  it('GEX1 (audit r2 #9): reviewer strip is a compact text summary — no thumbnails (the photo cards carry them)', () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="reviewer" />);
    expect(screen.getByTestId('guide-expected')).toHaveTextContent(/^Expected:\s*Photo 1 Self Talker — ADHO · Photo 2 Self Talker — CNO Blue$/);
    expect(within(screen.getByTestId('guide-strip')).queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByTestId('guide-banner')).not.toBeInTheDocument();
    // The full line + 40 px thumbnail is on the review photo card.
    render(<GuidePhotoExpectation guide={OK_GUIDE} fieldId="wtk11hn" />);
    const thumb = screen.getByTestId('guide-photo-wtk11hn-expected-thumb');
    expect(thumb.className).toMatch(/h-10 w-10/); // 40 px
    expect(thumb).toHaveAccessibleName('View reference image: Self Talker — ADHO — reference');
    const img = within(thumb).getByRole('img');
    expect(img).toHaveAttribute('alt', 'Self Talker — ADHO — reference');
    expect(img).toHaveAttribute('src', '/api/visibility/captures/media?key=visibility-media%2Fc1%2Fguide%2F2026-12%2Fadho.jpg');
  });
  it('GEX2: an "any photo" campaign is named under every photo in the summary', () => {
    const g: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    expect(screen.getByTestId('guide-expected-row-1')).toHaveTextContent('Photo 1 Self Talker — ADHO (or Abhyanga Snan)');
    expect(screen.getByTestId('guide-expected-row-2')).toHaveTextContent('Photo 2 Self Talker — CNO Blue (or Abhyanga Snan)');
    expect(screen.queryByText(/Either:/)).not.toBeInTheDocument();
  });
  it('GEX2b (audit 6): a Photo-1 campaign is named under Photo 1 only', () => {
    render(<GuideExpectation guide={withPhoto1Alt(OK_GUIDE)} variant="reviewer" />);
    expect(screen.getByTestId('guide-expected-row-1')).toHaveTextContent('Photo 1 Self Talker — ADHO (or Abhyanga Snan)');
    expect(screen.getByTestId('guide-expected-row-2')).not.toHaveTextContent('Abhyanga');
  });
  it('GEX3: a non-OK status shows the amber banner with the plain message', () => {
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'PROGRAMME_NOT_IN_GUIDE', message: 'No guide yet for West Bengal / TOT', slots: [],
    };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    const banner = screen.getByTestId('guide-banner');
    expect(banner).toHaveTextContent('No guide yet for West Bengal / TOT');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner.className).toMatch(/amber/);
    expect(screen.queryByTestId('guide-expected')).not.toBeInTheDocument();
  });

  it('GEX3b: a non-OK status with an empty message still says something (never blank) — reviewer and rep', () => {
    const { unmount } = render(<GuideExpectation guide={{ ...OK_GUIDE, status: 'NO_VERSION', message: null, slots: [] }} variant="rep" />);
    expect(screen.getByTestId('guide-banner')).toHaveTextContent(/No guide yet/);
    unmount();
    render(<GuideRepNotice guide={{ ...OK_GUIDE, status: 'NO_VERSION', message: null, slots: [] }} shownFieldIds={[]} />);
    expect(screen.getByTestId('guide-banner')).toHaveTextContent(/No guide yet/);
  });

  it('GEX4: no image → "No reference image yet" (photo card); BRAND_MISSING message not repeated in the strip', () => {
    const msg = 'No guide yet: no brand set for photo 2 (Delhi / SAMT Privilege)';
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'BRAND_MISSING', message: msg,
      slots: [slot(1, 'wtk11hn', 'CNO Green', null), slot(2, 'np9d0cc', null, null, { message: msg })],
    };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    expect(screen.getByTestId('guide-expected')).toHaveTextContent('Self Talker — brand not set');
    expect(screen.getAllByText(msg)).toHaveLength(1);
    render(<GuidePhotoExpectation guide={g} fieldId="wtk11hn" />);
    expect(screen.getByText(NO_REFERENCE_IMAGE_TEXT)).toBeInTheDocument();
  });
  it('GEX5: warnings render as warning lines', () => {
    render(<GuideExpectation guide={{ ...OK_GUIDE, warnings: ['Guide expects 2 photos; this capture has 1'] }} variant="reviewer" />);
    expect(screen.getByTestId('guide-warnings')).toHaveTextContent('Guide expects 2 photos; this capture has 1');
  });

  it('GEX6: thumbnail opens the full view; Escape closes (not bubbling) and focus returns; Tab is trapped', async () => {
    const outerKey = vi.fn();
    render(
      <div onKeyDown={(e) => outerKey(e.key)}>
        <GuidePhotoExpectation guide={OK_GUIDE} fieldId="wtk11hn" />
      </div>,
    );
    const thumb = screen.getByTestId('guide-photo-wtk11hn-expected-thumb');
    thumb.focus();
    fireEvent.click(thumb);
    const dialog = await screen.findByRole('dialog', { name: 'Reference image: Self Talker — ADHO — reference' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const close = within(dialog).getByRole('button', { name: /close/i });
    await waitFor(() => expect(close).toHaveFocus());
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('guide-image-viewer')).not.toBeInTheDocument());
    expect(outerKey).not.toHaveBeenCalledWith('Escape');
    expect(outerKey).not.toHaveBeenCalledWith('Tab');
    await waitFor(() => expect(screen.getByTestId('guide-photo-wtk11hn-expected-thumb')).toHaveFocus());
  });
  it('GEX6b: the backdrop closes the viewer', async () => {
    render(<GuidePhotoExpectation guide={OK_GUIDE} fieldId="np9d0cc" />);
    fireEvent.click(screen.getByTestId('guide-photo-np9d0cc-expected-thumb'));
    fireEvent.click(await screen.findByTestId('guide-image-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('guide-image-viewer')).not.toBeInTheDocument());
  });
  it('GEX7b (D5a): a Photo-1 campaign shows on the Photo 1 line only — image + text, not on Photo 2', () => {
    const g = withPhoto1Alt({ ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [] })) });
    const altWithImage = { ...g, slots: g.slots.map((s) => ({ ...s, alternatives: s.alternatives.map((a) => ({ ...a, imageKey: 'visibility-media/c1/guide/2026-12/camp.jpg' })) })) };
    render(
      <>
        <GuidePhotoExpectation guide={altWithImage} fieldId="wtk11hn" />
        <GuidePhotoExpectation guide={altWithImage} fieldId="np9d0cc" />
      </>,
    );
    const p1 = screen.getByTestId('guide-photo-wtk11hn');
    expect(p1).toHaveTextContent(/Expected:\s*Self Talker — ADHO\s*OR:\s*Abhyanga Snan: Self Talker — Almond/);
    expect(within(p1).getByTestId('guide-photo-wtk11hn-expected-thumb')).toBeInTheDocument();
    expect(within(p1).getByTestId('guide-photo-wtk11hn-alt-camp1-thumb')).toBeInTheDocument();
    const p2 = screen.getByTestId('guide-photo-np9d0cc');
    expect(p2).toHaveTextContent(/Expected:\s*Self Talker — CNO Blue/);
    expect(p2).not.toHaveTextContent('Abhyanga');
  });

  it('GEX7: per-photo line by fieldId (+ OR alternatives); an unmapped field renders nothing', () => {
    const g: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    const { container } = render(
      <>
        <GuidePhotoExpectation guide={g} fieldId="np9d0cc" />
        <GuidePhotoExpectation guide={g} fieldId="other" />
        <GuidePhotoExpectation guide={null} fieldId="np9d0cc" />
      </>,
    );
    const line = screen.getByTestId('guide-photo-np9d0cc');
    expect(line).toHaveTextContent(/Expected:\s*Self Talker — CNO Blue\s*OR:\s*Abhyanga Snan: Self Talker — Almond/);
    expect(container.querySelectorAll('[data-testid^="guide-photo-"][data-testid$="-expected"]')).toHaveLength(1);
  });

  it('GEX8 (D2a): rep view — no top card; a box per shown field; the Photo-1 campaign only in the Photo 1 box', () => {
    render(<GuideExpectation guide={withPhoto1Alt(OK_GUIDE)} variant="rep" />);
    expect(screen.queryByText('What to photograph this month')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card')).not.toBeInTheDocument();
    const view = screen.getByTestId('guide-rep-view');
    expect(within(view).getByText('Photo 1')).toBeInTheDocument(); // U-F4: never "Photo 1 · Photo 1"
    expect(within(view).getByTestId('guide-box-np9d0cc-expected')).toHaveTextContent('Expected: Self Talker — CNO Blue');
    expect(within(view).getByTestId('guide-box-wtk11hn-alt-camp1')).toHaveTextContent('or: Abhyanga Snan: Self Talker — Almond');
    expect(within(view).queryByTestId('guide-box-np9d0cc-alt-camp1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument(); // every photo has its field → nothing extra
  });
  it('GEX15 (D2a): GuideRepNotice — nothing when every photo has its field; banner / also-valid / warnings otherwise', () => {
    const { container, unmount } = render(<GuideRepNotice guide={withPhoto1Alt(OK_GUIDE)} shownFieldIds={['wtk11hn', 'np9d0cc']} />);
    expect(container).toBeEmptyDOMElement();
    unmount();
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'STATE_NOT_IN_GUIDE', message: 'No guide yet for Goa / SAMT Elite', slots: [],
      warnings: ['Guide expects 2 photos; this capture has 1'],
      campaignAlternatives: [
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: null, posmLabel: null, imageKey: null, images: {}, replaceSlot: 1 },
      ],
    };
    // No guide photos → the banner is always said here (the fields have no box to say it).
    render(<GuideRepNotice guide={g} shownFieldIds={['wtk11hn']} />);
    expect(screen.getByTestId('guide-banner')).toHaveTextContent('No guide yet for Goa / SAMT Elite');
    expect(screen.getByTestId('guide-also-camp1')).toHaveTextContent(/Abhyanga Snan — Almond\s*\(instead of Photo 1\)/);
    expect(screen.getByTestId('guide-warnings')).toHaveTextContent('Guide expects 2 photos');
  });

  it('GEX15b: BRAND_MISSING with both fields shown → each field box says it; nothing in the notice', () => {
    const bm: GuideResolution = { ...OK_GUIDE, status: 'BRAND_MISSING', message: 'No guide yet for photo 2 (Delhi / SAMT Privilege)' };
    const { container } = render(<GuideRepNotice guide={bm} shownFieldIds={['wtk11hn', 'np9d0cc']} />);
    expect(container).toBeEmptyDOMElement();
  });
  it('GEX16 (audit 1): a guide photo whose field the outlet hides → in the notice with expected POSM, image and its campaign', () => {
    render(<GuideRepNotice guide={withPhoto1Alt(OK_GUIDE)} shownFieldIds={['np9d0cc']} />);
    const hidden = screen.getByTestId('guide-hidden-slot-1');
    expect(hidden).toHaveTextContent('Photo 1 (not on this form for this outlet)');
    expect(hidden).toHaveTextContent(/Expected:\s*Self Talker — ADHO\s*OR:\s*Abhyanga Snan: Self Talker — Almond/);
    expect(within(hidden).getByTestId('guide-hidden-1-expected-thumb')).toBeInTheDocument();
    expect(screen.queryByTestId('guide-hidden-slot-2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-also-accepted')).not.toBeInTheDocument();
  });

  it('GEX16d (audit r2 #8): guideShownFieldIds hides ONLY fields the OUTLET context hides, not ones waiting on a rep answer', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 },
        { id: 'p2', type: 'CAMERA', label: 'Photo 2', required: false, order: 1, visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
        { id: 'p3', type: 'CAMERA', label: 'Shelf', required: false, order: 2, visibleWhen: { fieldId: 'hasShelf', op: 'eq', value: 'Yes' } },
        { id: 't', type: 'TEXT', label: 'Note', required: false, order: 3 },
      ],
    } as VisibilityFormSchema;
    expect(guideShownFieldIds(schema, { programCategory: 'Elite' })).toEqual(['p1', 'p3']);
    expect(guideShownFieldIds(schema, { programCategory: 'Privilege' })).toEqual(['p1', 'p2', 'p3']);
    expect(guideShownFieldIds(null, {})).toEqual([]);
  });
  it('GEX16b (audit 1): a slot with no field mapped (fieldId null) + its "No guide yet for photo n" message → in the notice', () => {
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'BRAND_MISSING', message: 'No guide yet for photo 2 (Delhi / SAMT Privilege)',
      slots: [OK_GUIDE.slots[0], slot(2, null, null, null, { message: 'No guide yet for photo 2 (Delhi / SAMT Privilege)' })],
    };
    render(<GuideRepNotice guide={g} shownFieldIds={['wtk11hn']} />);
    expect(screen.getByTestId('guide-hidden-slot-2')).toHaveTextContent('No guide yet for photo 2 (Delhi / SAMT Privilege)');
  });

  it('GEX16c (audit 7): the rep preview mirrors the form — only the given photo fields get a box, the rest go to the notice', () => {
    render(<GuideExpectation guide={withPhoto1Alt(OK_GUIDE)} variant="rep" photoFields={[{ id: 'np9d0cc', label: 'Photo 2' }]} />);
    expect(screen.getByTestId('guide-box-np9d0cc')).toBeInTheDocument();
    expect(screen.queryByTestId('guide-box-wtk11hn')).not.toBeInTheDocument();
    expect(screen.getByTestId('guide-hidden-slot-1')).toHaveTextContent('Abhyanga Snan');
  });

  it('GEX17 (audit 4): a campaign for a photo the outlet’s guide doesn’t have → said plainly (rep notice + reviewer), not "Also valid"', () => {
    const g: GuideResolution = {
      ...OK_GUIDE, slots: [OK_GUIDE.slots[0]],
      campaignAlternatives: [
        { campaignId: 'c2', name: 'Diwali', brandName: 'ADHO', posmType: 'SELF_TALKER', posmLabel: 'Self Talker', imageKey: null, images: {}, replaceSlot: 2 },
      ],
    };
    const text = "Diwali can replace Photo 2 — this outlet's guide has 1 photo, so it doesn't apply here.";
    expect(unplaceableText({ name: 'Diwali', replaceSlot: 2 }, 1)).toBe(text);
    const { unmount } = render(<GuideRepNotice guide={g} shownFieldIds={['wtk11hn']} />);
    expect(screen.getByTestId('guide-unplaceable-c2')).toHaveTextContent(text);
    expect(screen.queryByTestId('guide-also-accepted')).not.toBeInTheDocument();
    unmount();
    render(<GuideExpectation guide={g} variant="reviewer" />);
    expect(screen.getByTestId('guide-unplaceable-c2')).toBeInTheDocument();
    expect(screen.queryByTestId('guide-also-accepted')).not.toBeInTheDocument();
    // 0.5 + summary 1.25 + the "doesn't apply" line 1.25
    expect(guideExtraRem(g, [])).toBe(3);
  });
  it('GEX18 (audit r2): GuidePhotoBox — vertical plain text + thumbnail buttons; wraps; nothing without a guide photo', () => {
    const g: GuideResolution = { ...withPhoto1Alt(OK_GUIDE), slots: withPhoto1Alt(OK_GUIDE).slots.map((s) => ({
      ...s, alternatives: s.alternatives.map((a) => ({ ...a, imageKey: 'visibility-media/c1/guide/2026-12/camp.jpg' })) })) };
    const { rerender, container } = render(<GuidePhotoBox guide={g} fieldId="wtk11hn" />);
    const box = screen.getByTestId('guide-box-wtk11hn');
    expect(box.className).not.toMatch(/\bh-16\b|overflow-x-auto/); // natural height, no sideways scroller
    const l1 = within(box).getByTestId('guide-box-wtk11hn-expected');
    const l2 = within(box).getByTestId('guide-box-wtk11hn-alt-camp1');
    expect(l1).toHaveTextContent('Expected: Self Talker — ADHO');
    expect(l2).toHaveTextContent('or: Abhyanga Snan: Self Talker — Almond'); // alternativeText (audit r2 #10)
    expect(l1.compareDocumentPosition(l2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // line 2 under line 1
    expect(within(l1).getByRole('button', { name: 'View reference image: Self Talker — ADHO — reference' })).toBeInTheDocument();
    expect(within(l2).getByRole('button', { name: 'View reference image: Abhyanga Snan: Self Talker — Almond — reference' })).toBeInTheDocument();
    // Long text wraps (break-words), never clipped.
    expect(within(l1).getByText('Self Talker — ADHO').closest('p')!.className).toMatch(/break-words/);
    expect(within(l1).getByText('Self Talker — ADHO').closest('p')!.className).not.toMatch(/line-clamp|truncate/);
    // A field without a guide photo / no guide → nothing.
    rerender(<GuidePhotoBox guide={{ ...OK_GUIDE, status: 'NO_VERSION', message: 'x', slots: [] }} fieldId="wtk11hn" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<GuidePhotoBox guide={null} fieldId="wtk11hn" />);
    expect(container).toBeEmptyDOMElement();
  });
  it('GEX9: guideExtraRem is 0 without a guide and counts every rendered line (no cap)', () => {
    expect(guideExtraRem(null, ['wtk11hn'])).toBe(0);
    // strip margin 0.5 + one-line text summary 1.25
    expect(guideExtraRem(OK_GUIDE, [])).toBe(1.75);
    // + the per-photo line 3
    expect(guideExtraRem(OK_GUIDE, ['wtk11hn'])).toBe(4.75);
    // banner 2.5 + one warning 1.5 (no slots, no per-photo line)
    expect(guideExtraRem({ ...OK_GUIDE, status: 'NO_VERSION', message: 'x', slots: [], warnings: ['w'] }, ['wtk11hn'])).toBe(4.5);
  });

  it('GEX9b: a campaign makes the summary 2 lines; slot messages + per-photo alternative/message count', () => {
    const withAlt: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    // 0.5 + summary 2.5 + tallest photo line (3 + alt row 3) = 9
    expect(guideExtraRem(withAlt, ['wtk11hn', 'np9d0cc'])).toBe(9);
    const brandMissing: GuideResolution = {
      ...OK_GUIDE, status: 'BRAND_MISSING', message: 'No guide yet (banner)',
      slots: [slot(1, 'wtk11hn', 'ADHO', null), slot(2, 'np9d0cc', null, null, { message: 'Photo 2: no brand set' })],
      warnings: ['Guide expects 2 photos; this capture has 1'],
    };
    // 0.5 + banner 2.5 + summary 1.25 + slot message 1.25 + warning 1.5 + photo line (3 + message 1.25) = 11.25
    expect(guideExtraRem(brandMissing, ['wtk11hn', 'np9d0cc'])).toBe(11.25);
    // A slot message identical to the banner is not rendered twice → not counted twice.
    const same: GuideResolution = { ...brandMissing, slots: [slot(1, null, null, null, { message: 'No guide yet (banner)' })], warnings: [] };
    // 0.5 + banner 2.5 + summary 1.25
    expect(guideExtraRem(same, [])).toBe(4.25);
  });

  it('GEX10: campaignAlternatives → "Also valid this month:"; POSM unknown → both images labelled', () => {
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'PROGRAMME_NOT_IN_GUIDE', message: 'No guide yet for Delhi / TOT', slots: [],
      campaignAlternatives: [
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: null, posmLabel: null, imageKey: null,
          images: { WINDOW: 'visibility-media/c1/guide/2026-12/w.jpg', SELF_TALKER: 'visibility-media/c1/guide/2026-12/s.jpg' }, replaceSlot: null },
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: null, posmLabel: null, imageKey: null, images: {}, replaceSlot: null },
        { campaignId: 'camp2', name: 'Diwali', brandName: 'ADHO', posmType: null, posmLabel: null, imageKey: null, images: {}, replaceSlot: 2 },
      ],
    };
    const { unmount } = render(<GuideExpectation guide={g} variant="reviewer" />);
    const row = screen.getByTestId('guide-also-accepted');
    expect(row).toHaveTextContent(ALSO_VALID_LABEL);
    expect(within(row).getAllByTestId('guide-also-camp1')).toHaveLength(1); // deduped
    expect(within(row).getByTestId('guide-also-camp1')).toHaveTextContent(/Abhyanga Snan — Almond\s*\(instead of any photo\)\s*Window\s*Self Talker/);
    expect(within(row).getByTestId('guide-also-camp2')).toHaveTextContent('(instead of Photo 2)');
    expect(within(row).getByRole('button', { name: 'View reference image: Abhyanga Snan — Almond — Window — reference' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'View reference image: Abhyanga Snan — Almond — Self Talker — reference' })).toBeInTheDocument();
    // No images at all → "No reference image yet".
    expect(within(within(row).getByTestId('guide-also-camp2')).getByText(NO_REFERENCE_IMAGE_TEXT)).toBeInTheDocument();
    expect(screen.getByTestId('guide-banner')).toHaveTextContent('No guide yet for Delhi / TOT');
    // 0.5 + banner 2.5 + also-accepted row 3 + wrap (two images) 3
    expect(guideExtraRem(g, [])).toBe(9);
    unmount();
    render(<GuideExpectation guide={g} variant="rep" photoFields={[]} />);
    expect(screen.getByTestId('guide-also-accepted')).toHaveTextContent('Diwali — ADHO');
  });

  it('GEX10c: POSM known → "Name: Window — Brand" + its one image; a campaign already shown as a slot OR is not repeated', () => {
    const g: GuideResolution = {
      ...OK_GUIDE,
      slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })),
      campaignAlternatives: [
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: 'SELF_TALKER', posmLabel: 'Self Talker', imageKey: null, images: {}, replaceSlot: null },
        { campaignId: 'camp3', name: 'Holi', brandName: 'CNO', posmType: 'SELF_TALKER', posmLabel: 'Self Talker',
          imageKey: 'visibility-media/c1/guide/2026-12/h.jpg', images: { SELF_TALKER: 'visibility-media/c1/guide/2026-12/h.jpg' }, replaceSlot: null },
      ],
    };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    const row = screen.getByTestId('guide-also-accepted');
    expect(within(row).queryByTestId('guide-also-camp1')).not.toBeInTheDocument();
    expect(within(row).getByTestId('guide-also-camp3')).toHaveTextContent(/Holi: Self Talker — CNO\s*\(instead of any photo\)/);
    expect(within(row).getAllByRole('button')).toHaveLength(1);
  });

  it('GEX10b: without campaignAlternatives nothing extra renders', () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="reviewer" />);
    expect(screen.queryByTestId('guide-also-accepted')).not.toBeInTheDocument();
  });

  it('GEX11 (U-F4): rep card heading — "Photo n" alone when the field is called "Photo n" (trim / case), else "Photo n · label"', () => {
    expect(photoSlotHeading(1, 'Photo 1')).toBe('Photo 1');
    expect(photoSlotHeading(2, '  photo   2 ')).toBe('Photo 2');
    expect(photoSlotHeading(1, 'Window 1')).toBe('Photo 1 · Window 1');
    expect(photoSlotHeading(2, 'Photo 1')).toBe('Photo 2 · Photo 1');
    expect(photoSlotHeading(1, null)).toBe('Photo 1');
    const g: GuideResolution = { ...OK_GUIDE, slots: [OK_GUIDE.slots[0], { ...OK_GUIDE.slots[1], fieldLabel: 'Shelf' }] };
    render(<GuideExpectation guide={g} variant="rep" />);
    const list = screen.getByTestId('guide-rep-fields');
    expect(within(list).getByText('Photo 1')).toBeInTheDocument();
    expect(within(list).queryByText('Photo 1 · Photo 1')).not.toBeInTheDocument();
    expect(within(list).getByText('Photo 2 · Shelf')).toBeInTheDocument();
  });

  it('GEX12 (U-F6): thumbnails load lazily; a failed one says so with Tap to retry → re-requested with a cache-buster', () => {
    render(<GuidePhotoExpectation guide={OK_GUIDE} fieldId="wtk11hn" />);
    const img = within(screen.getByTestId('guide-photo-wtk11hn-expected-thumb')).getByRole('img');
    expect(img).toHaveAttribute('loading', 'lazy');
    fireEvent.error(img);
    const failed = screen.getByTestId('guide-photo-wtk11hn-expected-thumb-failed');
    expect(failed).toHaveTextContent(REFERENCE_IMAGE_FAILED_TEXT);
    expect(failed).toHaveTextContent('Tap to retry');
    fireEvent.click(failed);
    const again = within(screen.getByTestId('guide-photo-wtk11hn-expected-thumb')).getByRole('img');
    expect(again.getAttribute('src')).toBe('/api/visibility/captures/media?key=visibility-media%2Fc1%2Fguide%2F2026-12%2Fadho.jpg&r=1');
    fireEvent.error(again);
    fireEvent.click(screen.getByTestId('guide-photo-wtk11hn-expected-thumb-failed'));
    expect(within(screen.getByTestId('guide-photo-wtk11hn-expected-thumb')).getByRole('img').getAttribute('src')).toMatch(/&r=2$/);
  });

  it('GEX13 (U-F7): the full-size image failing says "Reference image couldn’t load" inside the viewer', async () => {
    render(<GuidePhotoExpectation guide={OK_GUIDE} fieldId="wtk11hn" />);
    fireEvent.click(screen.getByTestId('guide-photo-wtk11hn-expected-thumb'));
    const dialog = await screen.findByRole('dialog', { name: /Reference image/ });
    fireEvent.error(within(dialog).getByRole('img'));
    expect(within(dialog).getByTestId('guide-image-viewer-error')).toHaveTextContent(REFERENCE_IMAGE_FAILED_TEXT);
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /close/i })).toBeInTheDocument();
  });

  it('GEX14 (copy, D5a): the campaign note names the chosen photo and never implies an automatic check', () => {
    expect(campaignReplaceTarget(1)).toBe('Photo 1');
    expect(campaignReplaceTarget(2)).toBe('Photo 2');
    expect(campaignReplaceTarget(null)).toBe('any photo');
    expect(campaignReplaceTarget(undefined)).toBe('any photo');
    expect(unplaceableText({ name: 'X', replaceSlot: 2 }, 1)).not.toMatch(/accepted/i);
    expect(ALSO_VALID_LABEL).toBe('Also valid this month:');
  });
});
