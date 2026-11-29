/// <reference types="vitest/globals" />
/**
 * GEX — GuideExpectation (Visibility Guide display, VISIBILITY-GUIDE-DESIGN.md §7 / §8; D1 display only).
 *
 * GEX1: reviewer strip — "Expected: Self Talker — ADHO + Self Talker — CNO Blue" with 40 px thumbnails + alt text
 * GEX2: campaigns (D5) → "Either: … OR: <campaign>" + the any-photo note; campaign listed once (deduped)
 * GEX3: status ≠ OK → amber banner with the API's plain message; no expected line when there are no slots
 * GEX4: imageKey null → "No reference image yet" (D7); BRAND_MISSING slot message shown once (not repeated)
 * GEX5: count-mismatch warnings render as warning lines
 * GEX6: thumbnail → full-size viewer; Escape closes it (without bubbling), focus returns to the thumbnail; Tab trapped
 * GEX7: per-photo line by fieldId (+ OR alternatives); unmapped field → nothing
 * GEX8: rep card — title, one row per photo, alternatives block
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
  GuideExpectation, GuidePhotoExpectation, guideExtraRem, NO_REFERENCE_IMAGE_TEXT, CAMPAIGN_ANY_PHOTO_NOTE,
  ALSO_VALID_LABEL, photoSlotHeading, REFERENCE_IMAGE_FAILED_TEXT,
} from '../GuideExpectation';
import type { GuideResolution, GuideSlot } from '@/lib/visibility-guide-types';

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

const ALT = { campaignId: 'camp1', name: 'Abhyanga Snan', posmLabel: 'Self Talker', brandName: 'Almond', imageKey: null };

describe('GEX — GuideExpectation', () => {
  it('GEX1: reviewer strip reads "Expected: A + B" with 40 px thumbnails + alt text', () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="reviewer" />);
    const line = screen.getByTestId('guide-expected');
    expect(line).toHaveTextContent(/Expected:\s*Self Talker — ADHO\s*\+\s*and\s*Self Talker — CNO Blue/);
    const thumb = screen.getByTestId('guide-expected-1-thumb');
    expect(thumb.className).toMatch(/h-10 w-10/); // 40 px
    expect(thumb).toHaveAccessibleName('View reference image: Self Talker — ADHO — reference');
    const img = within(thumb).getByRole('img');
    expect(img).toHaveAttribute('alt', 'Self Talker — ADHO — reference');
    expect(img).toHaveAttribute('src', '/api/visibility/captures/media?key=visibility-media%2Fc1%2Fguide%2F2026-12%2Fadho.jpg');
    expect(screen.queryByTestId('guide-banner')).not.toBeInTheDocument();
  });

  it('GEX2: campaigns → "Either: … OR: campaign", listed once, with the any-photo note', () => {
    const g: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    const line = screen.getByTestId('guide-expected');
    expect(line).toHaveTextContent(/^Either:/);
    expect(line).toHaveTextContent(/OR:\s*Abhyanga Snan: Self Talker — Almond/);
    expect(screen.getAllByTestId('guide-alt-camp1')).toHaveLength(1);
    expect(screen.getByText(CAMPAIGN_ANY_PHOTO_NOTE)).toBeInTheDocument();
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

  it('GEX3b: a non-OK status with an empty message still says something (never blank)', () => {
    render(<GuideExpectation guide={{ ...OK_GUIDE, status: 'NO_VERSION', message: null, slots: [] }} variant="rep" />);
    expect(screen.getByTestId('guide-banner')).toHaveTextContent(/No guide yet/);
  });

  it('GEX4: no image → "No reference image yet"; BRAND_MISSING message not repeated', () => {
    const msg = 'No guide yet: no brand set for photo 2 (Delhi / SAMT Privilege)';
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'BRAND_MISSING', message: msg,
      slots: [slot(1, 'wtk11hn', 'CNO Green', null), slot(2, 'np9d0cc', null, null, { message: msg })],
    };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    expect(screen.getAllByText(NO_REFERENCE_IMAGE_TEXT)).toHaveLength(2);
    expect(screen.getByTestId('guide-expected')).toHaveTextContent('Self Talker — brand not set');
    expect(screen.getAllByText(msg)).toHaveLength(1);
  });

  it('GEX5: warnings render as warning lines', () => {
    render(<GuideExpectation guide={{ ...OK_GUIDE, warnings: ['Guide expects 2 photos; this capture has 1'] }} variant="reviewer" />);
    expect(screen.getByTestId('guide-warnings')).toHaveTextContent('Guide expects 2 photos; this capture has 1');
  });

  it('GEX6: thumbnail opens the full view; Escape closes (not bubbling) and focus returns; Tab is trapped', async () => {
    const outerKey = vi.fn();
    render(
      <div onKeyDown={(e) => outerKey(e.key)}>
        <GuideExpectation guide={OK_GUIDE} variant="reviewer" />
      </div>,
    );
    const thumb = screen.getByTestId('guide-expected-1-thumb');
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
    await waitFor(() => expect(screen.getByTestId('guide-expected-1-thumb')).toHaveFocus());
  });

  it('GEX6b: the backdrop closes the viewer', async () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="reviewer" />);
    fireEvent.click(screen.getByTestId('guide-expected-2-thumb'));
    fireEvent.click(await screen.findByTestId('guide-image-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('guide-image-viewer')).not.toBeInTheDocument());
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

  it('GEX8: rep card — title, one row per photo with its field label, alternatives block', () => {
    const g: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    render(<GuideExpectation guide={g} variant="rep" />);
    const card = screen.getByRole('region', { name: 'What to photograph this month' });
    expect(within(card).getByText('Photo 1')).toBeInTheDocument(); // U-F4: never "Photo 1 · Photo 1"
    expect(within(card).getByTestId('guide-expected-2')).toHaveTextContent('Self Talker — CNO Blue');
    expect(within(card).getByTestId('guide-alternatives')).toHaveTextContent('Abhyanga Snan: Self Talker — Almond');
  });

  it('GEX9: guideExtraRem is 0 without a guide and counts every rendered line (no cap)', () => {
    expect(guideExtraRem(null, ['wtk11hn'])).toBe(0);
    // strip margin 0.5 + expected row 3
    expect(guideExtraRem(OK_GUIDE, [])).toBe(3.5);
    // + the per-photo line 3
    expect(guideExtraRem(OK_GUIDE, ['wtk11hn'])).toBe(6.5);
    // banner 2.5 + one warning 1.5 (no slots, no per-photo line)
    expect(guideExtraRem({ ...OK_GUIDE, status: 'NO_VERSION', message: 'x', slots: [], warnings: ['w'] }, ['wtk11hn'])).toBe(4.5);
  });

  it('GEX9b: campaigns wrap the expected row + add the note; slot messages + per-photo alternative/message count', () => {
    const withAlt: GuideResolution = { ...OK_GUIDE, slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })) };
    // 0.5 + expected 2 rows (6) + note 1.25 + tallest photo line (3 + alt row 3) = 13.75
    expect(guideExtraRem(withAlt, ['wtk11hn', 'np9d0cc'])).toBe(13.75);
    const brandMissing: GuideResolution = {
      ...OK_GUIDE, status: 'BRAND_MISSING', message: 'No guide yet (banner)',
      slots: [slot(1, 'wtk11hn', 'ADHO', null), slot(2, 'np9d0cc', null, null, { message: 'Photo 2: no brand set' })],
      warnings: ['Guide expects 2 photos; this capture has 1'],
    };
    // 0.5 + banner 2.5 + expected 3 + slot message 1.25 + warning 1.5 + photo line (3 + message 1.25) = 13
    expect(guideExtraRem(brandMissing, ['wtk11hn', 'np9d0cc'])).toBe(13);
    // A slot message identical to the banner is not rendered twice → not counted twice.
    const same: GuideResolution = { ...brandMissing, slots: [slot(1, null, null, null, { message: 'No guide yet (banner)' })], warnings: [] };
    expect(guideExtraRem(same, [])).toBe(6);
  });

  it('GEX10: campaignAlternatives → "Also valid this month:"; POSM unknown → both images labelled', () => {
    const g: GuideResolution = {
      ...OK_GUIDE, status: 'PROGRAMME_NOT_IN_GUIDE', message: 'No guide yet for Delhi / TOT', slots: [],
      campaignAlternatives: [
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: null, posmLabel: null, imageKey: null,
          images: { WINDOW: 'visibility-media/c1/guide/2026-12/w.jpg', SELF_TALKER: 'visibility-media/c1/guide/2026-12/s.jpg' } },
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: null, posmLabel: null, imageKey: null, images: {} },
        { campaignId: 'camp2', name: 'Diwali', brandName: 'ADHO', posmType: null, posmLabel: null, imageKey: null, images: {} },
      ],
    };
    const { unmount } = render(<GuideExpectation guide={g} variant="reviewer" />);
    const row = screen.getByTestId('guide-also-accepted');
    expect(row).toHaveTextContent(ALSO_VALID_LABEL);
    expect(within(row).getAllByTestId('guide-also-camp1')).toHaveLength(1); // deduped
    expect(within(row).getByTestId('guide-also-camp1')).toHaveTextContent(/Abhyanga Snan — Almond\s*Window\s*Self Talker/);
    expect(within(row).getByRole('button', { name: 'View reference image: Abhyanga Snan — Almond — Window — reference' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'View reference image: Abhyanga Snan — Almond — Self Talker — reference' })).toBeInTheDocument();
    // No images at all → "No reference image yet".
    expect(within(within(row).getByTestId('guide-also-camp2')).getByText(NO_REFERENCE_IMAGE_TEXT)).toBeInTheDocument();
    expect(screen.getByTestId('guide-banner')).toHaveTextContent('No guide yet for Delhi / TOT');
    // 0.5 + banner 2.5 + also-accepted row 3 + wrap (two images) 3
    expect(guideExtraRem(g, [])).toBe(9);
    unmount();
    render(<GuideExpectation guide={g} variant="rep" />);
    expect(screen.getByTestId('guide-also-accepted')).toHaveTextContent('Diwali — ADHO');
  });

  it('GEX10c: POSM known → "Name: Window — Brand" + its one image; a campaign already shown as a slot OR is not repeated', () => {
    const g: GuideResolution = {
      ...OK_GUIDE,
      slots: OK_GUIDE.slots.map((s) => ({ ...s, alternatives: [ALT] })),
      campaignAlternatives: [
        { campaignId: 'camp1', name: 'Abhyanga Snan', brandName: 'Almond', posmType: 'SELF_TALKER', posmLabel: 'Self Talker', imageKey: null, images: {} },
        { campaignId: 'camp3', name: 'Holi', brandName: 'CNO', posmType: 'SELF_TALKER', posmLabel: 'Self Talker',
          imageKey: 'visibility-media/c1/guide/2026-12/h.jpg', images: { SELF_TALKER: 'visibility-media/c1/guide/2026-12/h.jpg' } },
      ],
    };
    render(<GuideExpectation guide={g} variant="reviewer" />);
    const row = screen.getByTestId('guide-also-accepted');
    expect(within(row).queryByTestId('guide-also-camp1')).not.toBeInTheDocument();
    expect(within(row).getByTestId('guide-also-camp3')).toHaveTextContent('Holi: Self Talker — CNO');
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
    const list = screen.getByTestId('guide-expected');
    expect(within(list).getByText('Photo 1')).toBeInTheDocument();
    expect(within(list).queryByText('Photo 1 · Photo 1')).not.toBeInTheDocument();
    expect(within(list).getByText('Photo 2 · Shelf')).toBeInTheDocument();
  });

  it('GEX12 (U-F6): thumbnails load lazily; a failed one says so with Tap to retry → re-requested with a cache-buster', () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="rep" />);
    const img = within(screen.getByTestId('guide-expected-1-thumb')).getByRole('img');
    expect(img).toHaveAttribute('loading', 'lazy');
    fireEvent.error(img);
    const failed = screen.getByTestId('guide-expected-1-thumb-failed');
    expect(failed).toHaveTextContent(REFERENCE_IMAGE_FAILED_TEXT);
    expect(failed).toHaveTextContent('Tap to retry');
    fireEvent.click(failed);
    const again = within(screen.getByTestId('guide-expected-1-thumb')).getByRole('img');
    expect(again.getAttribute('src')).toBe('/api/visibility/captures/media?key=visibility-media%2Fc1%2Fguide%2F2026-12%2Fadho.jpg&r=1');
    fireEvent.error(again);
    fireEvent.click(screen.getByTestId('guide-expected-1-thumb-failed'));
    expect(within(screen.getByTestId('guide-expected-1-thumb')).getByRole('img').getAttribute('src')).toMatch(/&r=2$/);
  });

  it('GEX13 (U-F7): the full-size image failing says "Reference image couldn’t load" inside the viewer', async () => {
    render(<GuideExpectation guide={OK_GUIDE} variant="reviewer" />);
    fireEvent.click(screen.getByTestId('guide-expected-1-thumb'));
    const dialog = await screen.findByRole('dialog', { name: /Reference image/ });
    fireEvent.error(within(dialog).getByRole('img'));
    expect(within(dialog).getByTestId('guide-image-viewer-error')).toHaveTextContent(REFERENCE_IMAGE_FAILED_TEXT);
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /close/i })).toBeInTheDocument();
  });

  it('GEX14 (copy): the campaign note never implies an automatic check', () => {
    expect(CAMPAIGN_ANY_PHOTO_NOTE).toBe('A campaign POSM can be photographed in place of any photo.');
    expect(CAMPAIGN_ANY_PHOTO_NOTE).not.toMatch(/accepted/i);
    expect(ALSO_VALID_LABEL).toBe('Also valid this month:');
  });
});
