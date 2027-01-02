/// <reference types="vitest/globals" />
/**
 * VISQ — VisibilityCaptureQueue (the real approve/reject queue)
 *
 * VISQ1: renders a capture row + its geo-fence badge ("Outside" for geoFenceOk=false).
 * VISQ2: opening a capture shows duplicate-photo matches + the media grid.
 * VISQ3: Approve calls visibilityApi.approveCapture.
 * VISQ4: Reject-with-reason calls rejectCapture with the controlled reason code.
 * VISQ5: a CHANGES_REQUESTED row renders the "Changes requested" label.
 * VISQ6: a multi-photo capture renders per-photo Approve/Reject → calls reviewPhoto.
 * VISQ7: the whole-capture Approve is disabled while any photo is rejected.
 * VISQ8–16 (review layout, 2026-11-19): list Program/Sub-Program column; centred modal with
 *   Program/Sub-Program header; two photos side by side / one large + centred; decision area
 *   below the photos; Escape + focus restore; Tab trap; explicit "Next capture".
 * VISQ17–29 (audit fix round): 3-photo layout; per-photo reject keeps the review open +
 *   focus to the next pending photo; decided only when no photo pending; in-place list
 *   refresh + focus restore (row button / heading); "no more" state; Next when the row
 *   drops out; Approve-all / Reject-all payloads; no concurrent decisions; Escape/backdrop
 *   with a typed note; sticky decision bar + height caps; chip contrast.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const listCaptures = vi.fn();
const getCapture = vi.fn();
const approveCapture = vi.fn();
const rejectCapture = vi.fn();
const reviewPhoto = vi.fn();
const getConfig = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    listCaptures: (...a: unknown[]) => listCaptures(...a),
    getCapture: (...a: unknown[]) => getCapture(...a),
    approveCapture: (...a: unknown[]) => approveCapture(...a),
    rejectCapture: (...a: unknown[]) => rejectCapture(...a),
    reviewPhoto: (...a: unknown[]) => reviewPhoto(...a),
    getConfig: (...a: unknown[]) => getConfig(...a),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureQueue } from '../VisibilityCaptureQueue';
import { currentWindowKey } from '@/lib/visibility-window';

const ROW = {
  id: 'cap-1',
  outletId: 'o1',
  outletCode: 'OUT-1',
  outletName: 'Sharma Store',
  windowKey: '2026-07-P2',
  status: 'SUBMITTED' as const,
  currentVersion: 1,
  geoFenceOk: false,
  distanceMeters: 1200,
  captureAccuracy: 12,
  capturedAt: null,
  receivedAt: '2026-07-20T08:00:00.000Z',
  rejectionReasonCode: null,
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
};

const DETAIL = {
  ...ROW,
  clientId: 'c1',
  formVersion: 1,
  formValues: { notes: 'cooler branded' },
  captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12,
  media: [{ fieldId: 'ph', label: 'Cooler photo', type: 'CAMERA', key: 'visibility-media/c1/x.jpg', viewPath: '/v1/visibility/captures/media?key=visibility-media/c1/x.jpg' }],
  geo: [{ fieldId: 'gps', label: 'Location', value: { lat: 19.1, lng: 72.8, accuracy: 12 } }],
  geoFence: { geoFenceOk: false, distanceMeters: 1200, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12 },
  duplicateMatches: [{ hash: 'h1', captureId: 'cap-9', outletCode: 'OUT-2', windowKey: '2026-07-P1' }],
  submissions: [{ id: 's1', clientId: 'c1', captureId: 'cap-1', outletId: 'o1', windowKey: '2026-07-P2', version: 1, status: 'SUBMITTED', formValues: {}, formVersion: 1, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12, distanceMeters: 1200, geoFenceOk: false, createdAt: '2026-07-20T08:00:00.000Z' }],
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
  approvedBy: null,
};

// A multi-photo capture in CHANGES_REQUESTED: one photo approved, one rejected.
const MULTI_DETAIL = {
  ...DETAIL,
  status: 'CHANGES_REQUESTED' as const,
  photoReviews: {
    ph1: { status: 'APPROVED', reviewedAt: '2026-07-20T09:00:00.000Z', reviewedByUserId: 'g1' },
    ph2: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: '2026-07-20T09:00:00.000Z', reviewedByUserId: 'g1' },
  },
  media: [
    { fieldId: 'ph1', label: 'Front photo', type: 'CAMERA', key: 'visibility-media/c1/a.jpg', viewPath: '/v1/visibility/captures/media?key=a', review: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g1' } },
    { fieldId: 'ph2', label: 'Shelf photo', type: 'CAMERA', key: 'visibility-media/c1/b.jpg', viewPath: '/v1/visibility/captures/media?key=b', review: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'g1' } },
  ],
};

beforeEach(() => {
  listCaptures.mockReset();
  getCapture.mockReset();
  approveCapture.mockReset();
  rejectCapture.mockReset();
  reviewPhoto.mockReset();
  getConfig.mockReset();
  getConfig.mockResolvedValue({ success: true, data: { frequencyPerMonth: 2 } });
  document.querySelectorAll('[data-operator-banner]').forEach((n) => n.remove());
  listCaptures.mockResolvedValue({ success: true, data: { captures: [ROW], pagination: { page: 1, limit: 25, total: 1, pages: 1 } } });
  getCapture.mockResolvedValue({ success: true, data: { capture: DETAIL } });
  approveCapture.mockResolvedValue({ success: true, data: { capture: { ...ROW, status: 'APPROVED' } } });
  rejectCapture.mockResolvedValue({ success: true, data: { capture: { ...ROW, status: 'REJECTED' } } });
  reviewPhoto.mockResolvedValue({ success: true, data: { capture: { ...ROW, status: 'CHANGES_REQUESTED' } } });
});

describe('VISQ — VisibilityCaptureQueue', () => {
  it('VISQ1: renders a row + the Outside geo-fence badge', async () => {
    render(<VisibilityCaptureQueue />);
    expect(await screen.findByText('Sharma Store')).toBeInTheDocument();
    expect(await screen.findByText(/Outside/)).toBeInTheDocument();
  });

  it('VISQ2: the drawer shows duplicate matches + media grid', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect(await screen.findByText(/Duplicate photo matches/i)).toBeInTheDocument();
    expect(await screen.findByText(/Same photo also on outlet/i)).toBeInTheDocument();
    expect(await screen.findByText(/Photos \(1\)/i)).toBeInTheDocument();
  });

  it('VISQ2b: without a stream (Bajaj payload) the duplicate line keeps today\'s exact wording', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const line = await screen.findByText(/Same photo also on outlet/i);
    expect(line.textContent).toBe('Same photo also on outlet OUT-2 · window 2026-07-P1');
    expect(screen.queryByTestId('duplicate-match-where')).not.toBeInTheDocument();
  });

  it('VISQ2c: with a stream (campaign tenant) the line says WHERE — outlet · stream · month (window)', async () => {
    getCapture.mockResolvedValue({
      success: true,
      data: {
        capture: {
          ...DETAIL,
          duplicateMatches: [
            { hash: 'h1', captureId: 'cap-9', outletCode: 'OUT-2', windowKey: '2027-01', campaignId: 'camp-1', stream: 'Diwali Display' },
            { hash: 'h2', captureId: 'cap-8', outletCode: 'OUT-3', windowKey: '2026-12', campaignId: null, stream: 'Standing' },
          ],
        },
      },
    });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const lines = await screen.findAllByTestId('duplicate-match-where');
    expect(lines.map((l) => l.textContent)).toEqual([
      'Same photo as OUT-2 · Diwali Display · January 2027 (2027-01)',
      'Same photo as OUT-3 · Standing · December 2026 (2026-12)',
    ]);
    expect(screen.queryByText(/Same photo also on outlet/i)).not.toBeInTheDocument();
  });

  it('VISQ2b: Captured values show the field LABEL from the API fieldLabels; a key with no label falls back to its id', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      formValues: { '3l2xwhc': 'yes', orphan: 'kept' },
      fieldLabels: { '3l2xwhc': 'Test new field' },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const row = await screen.findByTestId('captured-3l2xwhc');
    expect(within(row).getByText('Test new field')).toBeInTheDocument();
    expect(within(row).queryByText('3l2xwhc')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('captured-orphan')).getByText('orphan')).toBeInTheDocument();
  });

  it('VISQ3: Approve calls approveCapture', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/i }));
    await waitFor(() => expect(approveCapture).toHaveBeenCalledWith('cap-1'));
  });

  it('VISQ4: Reject-with-reason calls rejectCapture with the controlled code', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Reject$/i }));
    // Pick a controlled reason code, then confirm.
    fireEvent.change(screen.getByLabelText('Rejection reason code'), { target: { value: 'GEO_MISMATCH' } });
    fireEvent.click(screen.getByRole('button', { name: /Reject capture/i }));
    await waitFor(() => expect(rejectCapture).toHaveBeenCalledWith('cap-1', expect.objectContaining({ reasonCode: 'GEO_MISMATCH' })));
  });

  it('VISQ5: a CHANGES_REQUESTED row renders the plain "Needs re-take" label (and SUBMITTED reads "Waiting for review")', async () => {
    listCaptures.mockResolvedValue({
      success: true,
      data: {
        captures: [{ ...ROW, status: 'CHANGES_REQUESTED' }, { ...ROW, id: 'cap-2', status: 'SUBMITTED' }],
        pagination: { page: 1, limit: 25, total: 2, pages: 1 },
      },
    });
    render(<VisibilityCaptureQueue />);
    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Needs re-take')).toBeInTheDocument();
    expect(within(table).getByText('Waiting for review')).toBeInTheDocument();
    // The status filter uses the same words (codes stay as the option values).
    expect(screen.getByRole('option', { name: 'Needs re-take' })).toHaveAttribute('value', 'CHANGES_REQUESTED');
  });

  it('VISQ5b: a re-take / rejection whose window has CLOSED reads "Not approved — window closed" (report + Excel words)', async () => {
    listCaptures.mockResolvedValue({
      success: true,
      data: {
        captures: [
          { ...ROW, status: 'CHANGES_REQUESTED', windowClosed: true },
          { ...ROW, id: 'cap-2', status: 'REJECTED', windowClosed: true },
          { ...ROW, id: 'cap-3', status: 'APPROVED', windowClosed: true },
        ],
        pagination: { page: 1, limit: 25, total: 3, pages: 1 },
      },
    });
    render(<VisibilityCaptureQueue />);
    const table = await screen.findByRole('table');
    expect(await within(table).findAllByText('Not approved — window closed')).toHaveLength(2);
    expect(within(table).getByText('Approved')).toBeInTheDocument();
    expect(within(table).queryByText('Needs re-take')).not.toBeInTheDocument();
  });

  // ── Permanent review history (2026-11-20) ─────────────────────────────────────
  const HISTORY = [
    { id: 'e3', version: 2, action: 'PHOTO_REJECTED', statusAfter: 'CHANGES_REQUESTED', fieldId: 'ph2', fieldLabel: 'Shelf photo', reasonCode: 'BLURRY', reason: 'out of focus', actorUserId: 'g1', actorName: 'Asha Reviewer', backfilled: false, createdAt: '2026-07-20T09:00:00.000Z' },
    { id: 'e2', version: 2, action: 'RESUBMITTED', statusAfter: 'SUBMITTED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: 'r1', actorName: 'Ravi Rep', backfilled: false, createdAt: '2026-07-19T09:00:00.000Z' },
    { id: 'e1', version: 1, action: 'CAPTURE_REJECTED_ALL', statusAfter: 'REJECTED', fieldId: null, fieldLabel: null, reasonCode: 'WRONG_OUTLET', reason: null, actorUserId: null, actorName: null, backfilled: true, createdAt: '2026-07-18T09:00:00.000Z' },
  ];

  it('VISQ30: the dialog shows the review timeline with names, photo, reason and IST time', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_DETAIL, reviewHistory: HISTORY, lastReview: { actorName: 'Asha Reviewer', actorUserId: 'g1', at: '2026-07-20T09:00:00.000Z', action: 'PHOTO_REJECTED' } } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const list = await screen.findByTestId('capture-review-history');
    const e3 = within(list).getByTestId('history-e3');
    expect(e3).toHaveTextContent('Asha Reviewer');
    expect(e3).toHaveTextContent('Asked for a re-take of a photo');
    expect(e3).toHaveTextContent('Shelf photo');
    expect(e3).toHaveTextContent('Photo is blurry / unclear — out of focus');
    expect(e3).toHaveTextContent('IST');
    expect(within(list).getByTestId('history-e2')).toHaveTextContent('Ravi Rep');
    // Unknown actor is never blank; a backfilled row says it came from earlier records.
    expect(within(list).getByTestId('history-e1')).toHaveTextContent('Unknown user');
    expect(within(list).getByTestId('history-e1')).toHaveTextContent('from earlier records');
    // Newest first.
    expect(within(list).getAllByTestId(/^history-/).map((n) => n.dataset.testid)).toEqual(['history-e3', 'history-e2', 'history-e1']);
  });

  it('VISQ31: header shows "Reviewed by <name> on <date time IST>" and Needs re-take shows per-photo remarks', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_DETAIL, reviewHistory: HISTORY, lastReview: { actorName: 'Asha Reviewer', actorUserId: 'g1', at: '2026-07-20T09:00:00.000Z', action: 'PHOTO_REJECTED' } } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const by = await screen.findByTestId('capture-reviewed-by');
    expect(by.textContent).toMatch(/^Reviewed by Asha Reviewer on .+ IST$/);
    const remarks = screen.getByTestId('capture-retake-remarks');
    expect(remarks).toHaveTextContent('Needs re-take');
    expect(remarks).toHaveTextContent('Shelf photo — Photo is blurry / unclear');
    // The approved photo is not listed as a re-take.
    expect(remarks).not.toHaveTextContent('Front photo');
  });

  it('VISQ33: an IMPORTED old-app capture shows "Imported — old app approval", never the importing admin', async () => {
    const at = '2025-06-20T06:30:00.000Z';
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL, status: 'APPROVED', imported: true, reviewedAt: at,
      // The API nulls approvedBy for an imported capture; even if an old API sent it, it must not show.
      approvedBy: { id: 'admin1', name: 'Gifsy Admin' },
      reviewHistory: [{ id: 'e1', version: 1, action: 'CAPTURE_APPROVED_ALL', statusAfter: 'APPROVED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: null, actorName: 'Imported — old app approval', backfilled: true, createdAt: at }],
      lastReview: { actorName: 'Imported — old app approval', actorUserId: null, at, action: 'CAPTURE_APPROVED_ALL' },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const by = await screen.findByTestId('capture-reviewed-by');
    expect(by.textContent).toMatch(/^Imported — old app approval on .+ IST$/);
    expect(by).not.toHaveTextContent('Reviewed by');
    const e1 = within(screen.getByTestId('capture-review-history')).getByTestId('history-e1');
    expect(e1).toHaveTextContent('Imported — old app approval');
    // A backfilled summary reads as the outcome ("Approved"), marked as from earlier records — not "Approved all photos".
    expect(e1).toHaveTextContent('Approved');
    expect(e1).not.toHaveTextContent('Approved all photos');
    expect(e1).toHaveTextContent('from earlier records');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Gifsy Admin');
  });

  it('VISQ34: when the WHOLE capture was rejected, each photo chip says "Rejected" (not "Needs re-take")', async () => {
    const rej = { status: 'REJECTED', reasonCode: 'WRONG_OUTLET', reviewedAt: 'x', reviewedByUserId: 'g1' };
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...MULTI_DETAIL, status: 'REJECTED', rejectionReasonCode: 'WRONG_OUTLET',
      photoReviews: { ph1: rej, ph2: rej },
      media: MULTI_DETAIL.media.map((m) => ({ ...m, review: rej })),
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const chip = await screen.findByTestId('photo-review-ph2');
    expect(chip).toHaveTextContent('Rejected');
    expect(chip).not.toHaveTextContent('Needs re-take');
  });

  it('VISQ32: an unreviewed capture shows no "Reviewed by" line and falls back to submission history without events', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect(await screen.findByText(/Submission history \(1\)/)).toBeInTheDocument();
    expect(screen.queryByTestId('capture-reviewed-by')).toBeNull();
    expect(screen.queryByTestId('capture-retake-remarks')).toBeNull();
  });

  it('VISQ6: per-photo Reject calls reviewPhoto; a rejected photo has no Approve (switch OFF)', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: MULTI_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));

    // Owner 2026-12-23 (switch OFF — the default): a REJECTED photo can no longer be approved, so its card has NO
    // Approve control (it used to flip the decision on every tenant).
    const rejectedCard = await screen.findByTestId('photo-card-ph2');
    expect(within(rejectedCard).queryByRole('button', { name: /Approve/i })).toBeNull();

    // The approved photo card (ph1) exposes a Reject control → reason picker → confirm.
    const approvedCard = await screen.findByTestId('photo-card-ph1');
    fireEvent.click(within(approvedCard).getByRole('button', { name: /^Reject$/i }));
    fireEvent.change(within(approvedCard).getByLabelText(/Reject reason for ph1/i), { target: { value: 'POSM_NOT_VISIBLE' } });
    fireEvent.click(within(approvedCard).getByRole('button', { name: /Reject photo/i }));
    await waitFor(() =>
      expect(reviewPhoto).toHaveBeenCalledWith('cap-1', expect.objectContaining({ fieldId: 'ph1', decision: 'REJECTED', reasonCode: 'POSM_NOT_VISIBLE' })),
    );
  });

  it('VISQ7: whole-capture Approve is disabled while any photo is rejected', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: MULTI_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    // Multi-photo → the whole-capture button is labelled "Approve all" and is disabled.
    const approveAll = await screen.findByRole('button', { name: /Approve all/i });
    expect(approveAll).toBeDisabled();
  });

  // ── Review layout (owner request 2026-11-19) ─────────────────────────────────
  const PROG = { programName: 'Unnati', programCategory: 'Elite', outletState: 'Maharashtra', outletZone: 'West' };
  const TWO_PHOTO_DETAIL = {
    ...DETAIL,
    ...PROG,
    duplicateMatches: [],
    media: [
      { fieldId: 'w1', label: 'Window 1', type: 'CAMERA', key: 'k1', viewPath: '/v1/visibility/captures/media?key=k1', geo: { lat: 12.9, lng: 77.5, accuracy: 10 }, fenceStatus: 'inside' },
      { fieldId: 'w2', label: 'Window 2', type: 'CAMERA', key: 'k2', viewPath: '/v1/visibility/captures/media?key=k2', geo: { lat: 12.95, lng: 77.5, accuracy: 10 }, fenceStatus: 'outside' },
    ],
  };

  it('VISQ8: the list shows Program / Sub-Program per row', async () => {
    listCaptures.mockResolvedValue({ success: true, data: { captures: [{ ...ROW, ...PROG }], pagination: { page: 1, limit: 25, total: 1, pages: 1 } } });
    render(<VisibilityCaptureQueue />);
    expect(await screen.findByRole('columnheader', { name: 'Program' })).toBeInTheDocument();
    const cell = await screen.findByTestId('row-program-cap-1');
    expect(within(cell).getByText('Unnati')).toBeInTheDocument();
    expect(within(cell).getByText('Elite')).toBeInTheDocument();
    // State / Zone (owner 2026-11-23): own column, State over Zone.
    expect(screen.getByRole('columnheader', { name: 'State / Zone' })).toBeInTheDocument();
    const sz = screen.getByTestId('row-state-zone-cap-1');
    expect(within(sz).getByText('Maharashtra')).toBeInTheDocument();
    expect(within(sz).getByText('West')).toBeInTheDocument();
  });

  it('VISQ9: review opens a centred modal dialog with Program + Sub-Program in the header', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, ...PROG } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Capture review' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Centred overlay (not a right-hand side panel) + ~90% viewport on desktop.
    expect(dialog.parentElement!.className).toMatch(/items-center/);
    expect(dialog.parentElement!.className).toMatch(/justify-center/);
    expect(dialog.className).toMatch(/sm:w-\[90vw\]/);
    expect(dialog.className).toMatch(/sm:h-\[90vh\]/);
    expect(dialog.className).not.toMatch(/max-w-lg/);
    const header = await within(dialog).findByTestId('capture-review-header');
    const prog = within(header).getByTestId('capture-review-program');
    expect(within(prog).getByText('Program')).toBeInTheDocument();
    expect(within(prog).getByText('Unnati')).toBeInTheDocument();
    expect(within(prog).getByText('Sub-Program')).toBeInTheDocument();
    expect(within(prog).getByText('Elite')).toBeInTheDocument();
    expect(within(within(prog).getByTestId('capture-review-state')).getByText('Maharashtra')).toBeInTheDocument();
    expect(within(within(prog).getByTestId('capture-review-zone')).getByText('West')).toBeInTheDocument();
    // Outlet + code + window + rep in the header too.
    expect(within(header).getByText('Sharma Store')).toBeInTheDocument();
    expect(within(header).getByText('OUT-1')).toBeInTheDocument();
    expect(within(header).getByText('2026-07-P2')).toBeInTheDocument();
    expect(within(header).getByText('XSR-9')).toBeInTheDocument();
  });

  it('VISQ10: missing programme fields render as a dash (no crash)', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const prog = await screen.findByTestId('capture-review-program');
    // Program, Sub-Program, State, Zone all unset → four dashes.
    expect(within(prog).getAllByText('—')).toHaveLength(4);
  });

  it('VISQ11: two photos render side by side, each large with its label + per-photo fence badge', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const grid = await screen.findByTestId('capture-review-photos');
    expect(grid.className).toMatch(/md:grid-cols-2/); // side by side on desktop
    expect(grid.className).toMatch(/grid-cols-1/);    // stacked on narrow screens
    const c1 = within(grid).getByTestId('photo-card-w1');
    const c2 = within(grid).getByTestId('photo-card-w2');
    expect(within(c1).getByText('Window 1')).toBeInTheDocument();
    expect(within(c2).getByText('Window 2')).toBeInTheDocument();
    expect(within(within(c1).getByTestId('photo-fence-w1')).getByText('In fence')).toBeInTheDocument();
    expect(within(within(c2).getByTestId('photo-fence-w2')).getByText('Outside')).toBeInTheDocument();
    for (const id of ['w1', 'w2']) {
      const img = screen.getByTestId(`photo-img-${id}`);
      expect(img.className).toMatch(/object-contain/);
      // Capped so header + photos + per-photo controls + decision bar fit the 90vh dialog.
      expect(img.className).toMatch(/sm:h-\[calc\(90vh-23rem\)\]/);
      expect(img).toHaveAttribute('alt', expect.stringContaining(id === 'w1' ? 'Window 1' : 'Window 2'));
      // Click still opens the full-size photo (auth-gated /api path) in a new tab.
      const link = img.closest('a')!;
      expect(link).toHaveAttribute('href', `/api/visibility/captures/media?key=k${id.slice(1)}`);
      expect(link).toHaveAttribute('target', '_blank');
    }
    // Label + badge sit UNDER the image.
    expect(screen.getByTestId('photo-img-w1').compareDocumentPosition(within(c1).getByText('Window 1')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('VISQ12: a single photo renders large and centred', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const wrap = await screen.findByTestId('capture-review-photos');
    expect(wrap.className).toMatch(/justify-center/);
    const card = within(wrap).getByTestId('photo-card-ph');
    expect(card.className).toMatch(/mx-auto/);
    const img = within(card).getByTestId('photo-img-ph');
    // The fixture has duplicate matches above the photos → the "tight" cap.
    expect(img.className).toMatch(/sm:h-\[calc\(90vh-24rem\)\]/);
    expect(img.className).toMatch(/object-contain/);
    expect(img).toHaveAttribute('alt', 'Cooler photo — Sharma Store');
  });

  it('VISQ13: the decision controls sit BELOW the photos and still call the same endpoints', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const photos = await screen.findByTestId('capture-review-photos');
    const decision = screen.getByTestId('capture-review-decision');
    expect(photos.compareDocumentPosition(decision) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Per-photo controls (multi-photo) remain, under each photo.
    expect(within(screen.getByTestId('photo-card-w2')).getByRole('button', { name: /^Reject$/i })).toBeInTheDocument();
    fireEvent.click(within(decision).getByRole('button', { name: /Approve all/i }));
    await waitFor(() => expect(approveCapture).toHaveBeenCalledWith('cap-1'));
    fireEvent.click(within(decision).getByRole('button', { name: /Reject all/i }));
    fireEvent.click(within(decision).getByRole('button', { name: /Reject capture/i }));
    await waitFor(() => expect(rejectCapture).toHaveBeenCalledWith('cap-1', expect.objectContaining({ reasonCode: 'BLURRY' })));
  });

  it('VISQ14: Escape closes the dialog and focus returns to the Review button', async () => {
    render(<VisibilityCaptureQueue />);
    const reviewBtn = await screen.findByRole('button', { name: /review/i });
    reviewBtn.focus();
    fireEvent.click(reviewBtn);
    const dialog = await screen.findByRole('dialog');
    await screen.findByTestId('capture-review-header');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(reviewBtn);
  });

  it('VISQ15: Tab is trapped inside the dialog (wraps last → first)', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const dialog = await screen.findByRole('dialog');
    await screen.findByTestId('capture-review-header');
    const close = within(dialog).getByRole('button', { name: 'Close' });
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter((n) => n.getAttribute('aria-hidden') !== 'true');
    const last = focusables[focusables.length - 1];
    last.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    expect(close).toBeInTheDocument();
  });

  it('VISQ16: after a decision, an explicit "Next capture" button opens the next submitted capture', async () => {
    const ROW2 = { ...ROW, id: 'cap-2', outletCode: 'OUT-2', outletName: 'Gupta Mart' };
    listCaptures.mockResolvedValue({ success: true, data: { captures: [ROW, ROW2], pagination: { page: 1, limit: 25, total: 2, pages: 1 } } });
    getCapture.mockImplementation((id: string) => Promise.resolve({
      success: true,
      data: { capture: id === 'cap-2' ? { ...DETAIL, ...ROW2 } : DETAIL },
    }));
    render(<VisibilityCaptureQueue />);
    fireEvent.click((await screen.findAllByRole('button', { name: /review/i }))[0]);
    await screen.findByTestId('capture-review-header');
    // Not automatic — no Next button before a decision.
    expect(screen.queryByRole('button', { name: /Next capture/i })).not.toBeInTheDocument();
    getCapture.mockImplementation((id: string) => Promise.resolve({
      success: true,
      data: { capture: id === 'cap-2' ? { ...DETAIL, ...ROW2 } : { ...DETAIL, status: 'APPROVED' } },
    }));
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    const next = await screen.findByRole('button', { name: /Next capture/i });
    expect(getCapture).not.toHaveBeenCalledWith('cap-2');
    fireEvent.click(next);
    await waitFor(() => expect(getCapture).toHaveBeenCalledWith('cap-2'));
    const header = await screen.findByTestId('capture-review-header');
    await waitFor(() => expect(within(header).getByText('Gupta Mart')).toBeInTheDocument());
  });

  // ── Audit fix round (2026-11-19) ─────────────────────────────────────────────
  const photo = (id: string, label: string, review: unknown = null) => ({
    fieldId: id, label, type: 'CAMERA', key: `k-${id}`, viewPath: `/v1/visibility/captures/media?key=k-${id}`, fenceStatus: 'inside', review,
  });
  const THREE_PHOTO_DETAIL = {
    ...DETAIL, ...PROG, duplicateMatches: [],
    media: [photo('p1', 'Window 1'), photo('p2', 'Window 2'), photo('p3', 'Counter')],
  };
  const ROW2 = { ...ROW, id: 'cap-2', outletCode: 'OUT-2', outletName: 'Gupta Mart' };
  const list = (captures: unknown[]) => ({ success: true, data: { captures, pagination: { page: 1, limit: 25, total: captures.length, pages: 1 } } });

  it('VISQ17: three photos lay out in three columns on desktop (stacked on narrow)', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: THREE_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const grid = await screen.findByTestId('capture-review-photos');
    expect(grid.className).toMatch(/md:grid-cols-3/);
    expect(grid.className).toMatch(/grid-cols-1/);
    for (const id of ['p1', 'p2', 'p3']) expect(within(grid).getByTestId(`photo-card-${id}`)).toBeInTheDocument();
  });

  it('VISQ18: rejecting photo 1 of 3 keeps the review open and moves focus to photo 2\'s controls', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: THREE_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const card1 = await screen.findByTestId('photo-card-p1');
    // After the call the server derives CHANGES_REQUESTED (photo 1 rejected, 2 + 3 pending).
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...THREE_PHOTO_DETAIL, status: 'CHANGES_REQUESTED',
      media: [photo('p1', 'Window 1', { status: 'REJECTED', reasonCode: 'BLURRY' }), photo('p2', 'Window 2'), photo('p3', 'Counter')],
    } } });
    fireEvent.click(within(card1).getByRole('button', { name: /^Reject$/i }));
    fireEvent.click(within(card1).getByRole('button', { name: /Reject photo/i }));
    await waitFor(() => expect(reviewPhoto).toHaveBeenCalledWith('cap-1', expect.objectContaining({ fieldId: 'p1', decision: 'REJECTED' })));
    await waitFor(() => expect(within(screen.getByTestId('photo-card-p1')).getByText(/Needs re-take/)).toBeInTheDocument());
    // Still reviewing: no "Decision saved / Next capture"; focus is on photo 2's first control.
    expect(screen.queryByTestId('capture-review-next')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const card2 = screen.getByTestId('photo-card-p2');
    await waitFor(() => expect(within(card2).getByRole('button', { name: /^Approve$/i })).toHaveFocus());
  });

  it('VISQ19: once the LAST pending photo is decided, the review counts as decided', async () => {
    const twoDone = {
      ...THREE_PHOTO_DETAIL, status: 'CHANGES_REQUESTED',
      media: [photo('p1', 'Window 1', { status: 'REJECTED' }), photo('p2', 'Window 2', { status: 'APPROVED' }), photo('p3', 'Counter')],
    };
    getCapture.mockResolvedValue({ success: true, data: { capture: twoDone } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const card3 = await screen.findByTestId('photo-card-p3');
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...twoDone, media: [twoDone.media[0], twoDone.media[1], photo('p3', 'Counter', { status: 'APPROVED' })],
    } } });
    fireEvent.click(within(card3).getByRole('button', { name: /^Approve$/i }));
    expect(await screen.findByTestId('capture-review-next')).toBeInTheDocument();
  });

  it('VISQ20: a decision refreshes the list in place (rows stay mounted) and Escape returns focus to that row\'s Review button', async () => {
    render(<VisibilityCaptureQueue />);
    const reviewBtn = await screen.findByRole('button', { name: /review/i });
    reviewBtn.focus();
    fireEvent.click(reviewBtn);
    await screen.findByTestId('capture-review-header');
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, status: 'APPROVED' } } });
    listCaptures.mockResolvedValue(list([{ ...ROW, status: 'APPROVED' }])); // row stays (e.g. "All" filter)
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    await screen.findByTestId('capture-review-next');
    await waitFor(() => expect(listCaptures).toHaveBeenCalledTimes(2));
    expect(reviewBtn.isConnected).toBe(true); // never swapped for the full-list spinner
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(reviewBtn);
  });

  it('VISQ21: when the decided row drops out of the list, Escape returns focus to the list heading', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    await screen.findByTestId('capture-review-header');
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, status: 'APPROVED' } } });
    listCaptures.mockResolvedValue(list([])); // Submitted filter → the approved row is gone
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    await screen.findByTestId('capture-review-next');
    await waitFor(() => expect(screen.queryByRole('button', { name: /review/i })).not.toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: /^Captures/ }));
  });

  it('VISQ22: "No more submitted captures on this page" when nothing is left to review', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    await screen.findByTestId('capture-review-header');
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, status: 'APPROVED' } } });
    listCaptures.mockResolvedValue(list([]));
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    const box = await screen.findByTestId('capture-review-next');
    await waitFor(() => expect(within(box).getByText(/No more submitted captures on this page/i)).toBeInTheDocument());
    expect(within(box).queryByRole('button', { name: /Next capture/i })).not.toBeInTheDocument();
  });

  it('VISQ23: "Next capture" still works when the decided row drops out of the Submitted list', async () => {
    listCaptures.mockResolvedValue(list([ROW, ROW2]));
    getCapture.mockImplementation((id: string) => Promise.resolve({ success: true, data: { capture: id === 'cap-2' ? { ...DETAIL, ...ROW2 } : DETAIL } }));
    render(<VisibilityCaptureQueue />);
    fireEvent.click((await screen.findAllByRole('button', { name: /review/i }))[0]);
    await screen.findByTestId('capture-review-header');
    getCapture.mockImplementation((id: string) => Promise.resolve({ success: true, data: { capture: id === 'cap-2' ? { ...DETAIL, ...ROW2 } : { ...DETAIL, status: 'APPROVED' } } }));
    listCaptures.mockResolvedValue(list([ROW2])); // cap-1 is no longer in the list (idx < 0)
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /review/i })).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: /Next capture/i }));
    await waitFor(() => expect(getCapture).toHaveBeenCalledWith('cap-2'));
    await waitFor(() => expect(within(screen.getByTestId('capture-review-header')).getByText('Gupta Mart')).toBeInTheDocument());
  });

  it('VISQ24: "Approve all" / "Reject all" on a multi-photo capture send the whole-capture payloads', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const decision = await screen.findByTestId('capture-review-decision');
    fireEvent.click(within(decision).getByRole('button', { name: /Approve all/i }));
    await waitFor(() => expect(approveCapture).toHaveBeenCalledWith('cap-1'));
    expect(approveCapture).toHaveBeenCalledTimes(1);
    fireEvent.click(within(decision).getByRole('button', { name: /Reject all/i }));
    fireEvent.change(within(decision).getByLabelText('Rejection reason code'), { target: { value: 'WRONG_OUTLET' } });
    fireEvent.change(within(decision).getByLabelText('Rejection detail (optional)'), { target: { value: '  not this shop  ' } });
    fireEvent.click(within(decision).getByRole('button', { name: /Reject capture/i }));
    await waitFor(() => expect(rejectCapture).toHaveBeenCalledWith('cap-1', { reasonCode: 'WRONG_OUTLET', reason: 'not this shop' }));
    expect(reviewPhoto).not.toHaveBeenCalled();
  });

  it('VISQ25: whole-capture and per-photo decisions cannot run at the same time', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    let release!: (v: unknown) => void;
    reviewPhoto.mockReturnValue(new Promise((r) => { release = r; }));
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const decision = await screen.findByTestId('capture-review-decision');
    fireEvent.click(within(screen.getByTestId('photo-card-w1')).getByRole('button', { name: /^Approve$/i }));
    await waitFor(() => expect(within(decision).getByRole('button', { name: /Approve all/i })).toBeDisabled());
    expect(within(decision).getByRole('button', { name: /Reject all/i })).toBeDisabled();
    release({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    await waitFor(() => expect(within(decision).getByRole('button', { name: /Approve all/i })).not.toBeDisabled());

    // And the reverse: a whole-capture call in flight locks every per-photo control.
    approveCapture.mockReturnValue(new Promise(() => {}));
    fireEvent.click(within(decision).getByRole('button', { name: /Approve all/i }));
    await waitFor(() => {
      for (const id of ['w1', 'w2']) {
        for (const b of within(screen.getByTestId(`photo-card-${id}`)).getAllByRole('button')) expect(b).toBeDisabled();
      }
    });
  });

  it('VISQ26: Escape inside a typed reject note closes only the form; the backdrop asks before discarding', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    await screen.findByTestId('capture-review-header');
    fireEvent.click(screen.getByRole('button', { name: /^Reject$/i }));
    const note = screen.getByLabelText('Rejection detail (optional)');
    fireEvent.change(note, { target: { value: 'board missing' } });
    fireEvent.keyDown(note, { key: 'Escape' });
    // The dialog stays; only the reject form closed; focus back on "Reject".
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reject capture/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Reject$/i })).toHaveFocus();
    expect(confirmSpy).not.toHaveBeenCalled();

    // Re-open: the note was kept. Backdrop click with a typed note asks first.
    fireEvent.click(screen.getByRole('button', { name: /^Reject$/i }));
    expect(screen.getByLabelText('Rejection detail (optional)')).toHaveValue('board missing');
    confirmSpy.mockReturnValueOnce(false);
    fireEvent.click(screen.getByTestId('capture-review-backdrop'));
    expect(confirmSpy).toHaveBeenCalledWith('Discard the rejection note?');
    expect(screen.getByRole('dialog')).toBeInTheDocument(); // declined → stays open
    confirmSpy.mockReturnValueOnce(true);
    fireEvent.click(screen.getByTestId('capture-review-backdrop'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    confirmSpy.mockRestore();
  });

  it('VISQ27: the decision bar is a real footer — outside the scroll area, after it, with the details above it', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const decision = await screen.findByTestId('capture-review-decision');
    const scroll = screen.getByTestId('capture-review-scroll');
    expect(decision.tagName).toBe('FOOTER');
    expect(decision.className).toMatch(/shrink-0/);
    expect(scroll.contains(decision)).toBe(false);
    expect(scroll.className).toMatch(/flex-1/);
    expect(scroll.className).toMatch(/overflow-y-auto/);
    // The footer is the dialog's last child (pinned to the bottom of the flex column).
    expect(screen.getByRole('dialog').lastElementChild).toBe(decision);
    // Geo-fence / Captured values / History live INSIDE the scroll area, above the footer.
    for (const t of ['Geo-fence', 'Captured values', /Submission history/]) {
      const el = within(scroll).getByText(t);
      expect(el.compareDocumentPosition(decision) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('VISQ28: with duplicate matches shown, two-photo heights use the tighter cap', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...TWO_PHOTO_DETAIL, duplicateMatches: DETAIL.duplicateMatches } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect((await screen.findByTestId('photo-img-w1')).className).toMatch(/sm:h-\[calc\(90vh-28rem\)\]/);
  });

  // ── Staging polish (2026-11-19) ─────────────────────────────────────────────
  it('VISQ30: the dialog starts BELOW the Gifsy operator banner (header + X never covered)', async () => {
    const banner = document.createElement('div');
    banner.setAttribute('data-operator-banner', '');
    banner.getBoundingClientRect = () => ({ top: 0, bottom: 64, left: 0, right: 390, width: 390, height: 64, x: 0, y: 0, toJSON: () => ({}) });
    document.body.prepend(banner);
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    await screen.findByTestId('capture-review-header');
    expect(screen.getByTestId('capture-review-overlay').style.top).toBe('64px');
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' })).toBeVisible();
    banner.remove();
  });

  it('VISQ31: without an operator banner the overlay starts at the top', async () => {
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    await screen.findByTestId('capture-review-header');
    expect(screen.getByTestId('capture-review-overlay').style.top).toBe('0px');
  });

  it('VISQ32: footer actions — Approve is the right-aligned primary with Reject beside it (not half-width)', async () => {
    for (const cap of [DETAIL, TWO_PHOTO_DETAIL]) {
      getCapture.mockResolvedValue({ success: true, data: { capture: cap } });
      const { unmount } = render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const actions = await screen.findByTestId('capture-review-actions');
      expect(actions.className).toMatch(/sm:justify-end/);
      expect(actions.className).toMatch(/flex-col-reverse/); // phone: Approve on top
      const [first, second] = Array.from(actions.querySelectorAll('button'));
      expect(first.textContent).toMatch(cap === DETAIL ? /Reject$/ : /Reject all/);
      expect(second.textContent).toMatch(cap === DETAIL ? /Approve$/ : /Approve all/); // rightmost on sm+
      for (const btn of [first, second]) expect(btn.className).not.toMatch(/flex-1/);
      unmount();
    }
  });

  it('VISQ33: contrast — geo-fence gloss, "this photo" and "±m" labels are gray-600', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: TWO_PHOTO_DETAIL } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect((await screen.findByTestId('geo-fence-gloss')).className).toMatch(/text-gray-600/);
    expect(within(screen.getByTestId('photo-fence-w1')).getByText('this photo').className).toMatch(/text-gray-600/);
    expect(within(screen.getByTestId('capture-review-header')).getByText(/±12 m/).className).toMatch(/text-gray-600/);
    expect(screen.getByText(/±12 m accuracy/).className).toMatch(/text-gray-600/);
  });

  it("VISQ34: the Window filter placeholder is TODAY's window for the tenant frequency (not hardcoded)", async () => {
    render(<VisibilityCaptureQueue />);
    const input = screen.getByLabelText('Window');
    await waitFor(() => expect(getConfig).toHaveBeenCalled());
    await waitFor(() => expect(input).toHaveAttribute('placeholder', currentWindowKey(new Date(), 2)));
    expect(input.getAttribute('placeholder')).toMatch(/^\d{4}-\d{2}-P[1-4]$/);
  });

  it('VISQ35: the Window placeholder falls back to frequency 1 when the config cannot load', async () => {
    getConfig.mockResolvedValue({ success: false, error: 'nope' });
    render(<VisibilityCaptureQueue />);
    await waitFor(() => expect(getConfig).toHaveBeenCalled());
    expect(screen.getByLabelText('Window')).toHaveAttribute('placeholder', currentWindowKey(new Date(), 1));
  });

  it('VISQ36: the geo-tag dot is green in fence, red outside, grey unverifiable', async () => {
    const cases: Array<[boolean | null, RegExp]> = [[true, /bg-green-500/], [false, /bg-red-500/], [null, /bg-gray-400/]];
    for (const [ok, cls] of cases) {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, geoFence: { ...DETAIL.geoFence, geoFenceOk: ok } } } });
      const { unmount } = render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect((await screen.findByTestId('geo-pin-dot-gps')).className).toMatch(cls);
      unmount();
    }
  });

  it('VISQ37: a GPS field NOT used for the fence is labelled plainly, has no verdict dot, and shows only its OWN distance', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      geo: [{ fieldId: 'gt1', label: 'Geo tag 1', value: { lat: 19.2, lng: 72.9, accuracy: 8 }, usedForFence: false, ownDistanceMeters: 2500 }],
      // The photos' (per-photo path) verdict + distance — must NOT be shown on the Geo tag pin.
      geoFence: { geoFenceOk: true, distanceMeters: 40, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 12 },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect(await screen.findByText('Geo tag 1 (not used for the geo-fence check)')).toBeInTheDocument();
    expect(screen.queryByTestId('geo-pin-dot-gt1')).toBeNull();
    expect(screen.getByText(/2\.5 km from the outlet/)).toBeInTheDocument();
    // The capture-level location (the photos' fix) still renders as its own verdict-coloured pin.
    expect(screen.getByText('Capture location')).toBeInTheDocument();
    expect(screen.getByTestId('geo-pin-dot-submit').className).toMatch(/bg-green-500/);
    expect(screen.getByText(/40 m from the outlet/)).toBeInTheDocument();
  });

  it('VISQ38: an informational GPS field with no measurable distance shows no distance line', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      geo: [{ fieldId: 'gt1', label: 'Geo tag 1', value: { lat: 19.2, lng: 72.9 }, usedForFence: false, ownDistanceMeters: null }],
      geoFence: { geoFenceOk: null, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect(await screen.findByText('Geo tag 1 (not used for the geo-fence check)')).toBeInTheDocument();
    expect(screen.queryByText(/from the outlet's registered location/)).toBeNull();
    expect(screen.queryByText('Capture location')).toBeNull();
  });

  it('VISQ39: a form with NO GPS field falls back to the capture-location pin (verdict + distance of the photos)', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      geo: [],
      geoFence: { geoFenceOk: true, distanceMeters: 35, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 9 },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect(await screen.findByText('Capture location')).toBeInTheDocument();
    expect(screen.getByTestId('geo-pin-dot-submit').className).toMatch(/bg-green-500/);
    expect(screen.getByText(/35 m from the outlet/)).toBeInTheDocument();
  });

  it('VISQ40: legacy GPS form, location gate on, stored submit-time fix differs from the field → field pin keeps the verdict with its OWN distance; the stored location gets its own pin', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      geo: [{ fieldId: 'gps', label: 'Location', value: { lat: 19.1, lng: 72.8, accuracy: 6 }, usedForFence: true, ownDistanceMeters: 11 }],
      // Stored representative fix = the submit-time captureGeo (Decimal columns arrive as JSON strings).
      geoFence: { geoFenceOk: true, distanceMeters: '5559.75', captureLat: '19.15000000', captureLng: '72.80000000', captureAccuracy: '9.00' },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    // The verdict IS the field's → its dot stays; the distance is the field's own, not the stored 5.6 km.
    expect((await screen.findByTestId('geo-pin-dot-gps')).className).toMatch(/bg-green-500/);
    expect(screen.getByText(/^11 m from the outlet/)).toBeInTheDocument();
    // The different stored location renders separately, with its own distance and no verdict dot.
    expect(screen.getByText('Capture location (saved with the capture; not used for the geo-fence check)')).toBeInTheDocument();
    expect(screen.queryByTestId('geo-pin-dot-submit')).toBeNull();
    expect(screen.getByText(/19\.150000, 72\.800000/)).toBeInTheDocument();
    expect(screen.getByText(/5\.6 km from the outlet/)).toBeInTheDocument();
  });

  it('VISQ41: the fenced GPS field IS the stored location → one pin, its own distance, no extra capture-location pin', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: {
      ...DETAIL,
      geo: [{ fieldId: 'gps', label: 'Location', value: { lat: 19.1, lng: 72.8, accuracy: 12 }, usedForFence: true, ownDistanceMeters: 1200 }],
      geoFence: { geoFenceOk: false, distanceMeters: '1200.00', captureLat: '19.10000000', captureLng: '72.80000000', captureAccuracy: '12.00' },
    } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    expect((await screen.findByTestId('geo-pin-dot-gps')).className).toMatch(/bg-red-500/);
    expect(screen.getByText(/1\.2 km from the outlet/)).toBeInTheDocument();
    expect(screen.queryByText(/^Capture location/)).toBeNull();
  });

  it('VISQ29: Program / Sub-Program chip labels use the -700 shades (contrast)', async () => {
    getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, ...PROG } } });
    render(<VisibilityCaptureQueue />);
    fireEvent.click(await screen.findByRole('button', { name: /review/i }));
    const prog = await screen.findByTestId('capture-review-program');
    expect(within(prog).getByText('Program').className).toMatch(/text-indigo-700/);
    expect(within(prog).getByText('Sub-Program').className).toMatch(/text-violet-700/);
  });

  // ── Approve-override (tenant switch visibilityConfig.allowApproveOverride — Bajaj) ─────────────────────────────
  describe('approve-override', () => {
    const rej = { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'g1' };
    const UPDATED_AT = '2026-07-21T10:00:00.000Z';
    // Single-photo capture in Needs re-take (the staging ZZDEMO05 shape), version 2.
    const SINGLE_REJECTED = {
      ...DETAIL, status: 'CHANGES_REQUESTED' as const, currentVersion: 2, duplicateMatches: [], updatedAt: UPDATED_AT,
      photoReviews: { ph: rej },
      media: DETAIL.media.map((m) => ({ ...m, review: rej })),
    };
    const MULTI_ON = { ...MULTI_DETAIL, currentVersion: 2, updatedAt: UPDATED_AT, allowApproveOverride: true };
    const CLOSED_TEXT = 'This window has closed — a rejected photo can no longer be approved by override.';

    it('switch OFF (no allowApproveOverride on the detail) → no override button; Approve stays disabled', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: SINGLE_REJECTED } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect(await screen.findByRole('button', { name: /^Approve$/i })).toBeDisabled();
      expect(screen.queryByTestId('capture-approve-override')).toBeNull();
      expect(screen.queryByText(/Approve anyway/i)).toBeNull();
    });

    it('switch ON but NO rejected photo → no override button', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...DETAIL, allowApproveOverride: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect(await screen.findByRole('button', { name: /^Approve$/i })).not.toBeDisabled();
      expect(screen.queryByTestId('capture-approve-override')).toBeNull();
    });

    it('switch ON + rejected photo → "Approve anyway"; the confirm NAMES the photo; confirm sends the full view', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Approve anyway \(override rejection\)/i }));
      const confirm = await screen.findByTestId('capture-override-confirm');
      expect(confirm).toHaveTextContent(
        '"Cooler photo" was rejected. Approving it now overrides that rejection and counts the visibility (payout follows as normal). Continue?',
      );
      expect(approveCapture).not.toHaveBeenCalled();
      fireEvent.click(within(confirm).getByRole('button', { name: /Confirm/i }));
      await waitFor(() => expect(approveCapture).toHaveBeenCalledWith('cap-1', {
        expectedVersion: 2, expectedUpdatedAt: UPDATED_AT, expectedRejectedFieldIds: ['ph'],
      }));
      expect(approveCapture).toHaveBeenCalledTimes(1);
    });

    it('whole-capture confirm with 2 rejected photos says "2 photos were rejected"', async () => {
      const both = { ...MULTI_ON, photoReviews: { ph1: rej, ph2: rej }, media: MULTI_DETAIL.media.map((m) => ({ ...m, review: rej })) };
      getCapture.mockResolvedValue({ success: true, data: { capture: both } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('capture-approve-override'));
      expect(await screen.findByTestId('capture-override-confirm')).toHaveTextContent(
        '2 photos were rejected (Front photo, Shelf photo). Approving now overrides those rejections',
      );
    });

    it('Cancel closes the confirm step without calling the API', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('capture-approve-override'));
      fireEvent.click(within(await screen.findByTestId('capture-override-confirm')).getByRole('button', { name: /Cancel/i }));
      expect(screen.queryByTestId('capture-override-confirm')).toBeNull();
      expect(await screen.findByTestId('capture-approve-override')).toBeInTheDocument();
      expect(approveCapture).not.toHaveBeenCalled();
    });

    it('a refused (non-409) override shows the error and keeps the confirm open; no double submit while in flight', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true } } });
      let resolve!: (v: unknown) => void;
      approveCapture.mockReturnValue(new Promise((r) => { resolve = r; }));
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('capture-approve-override'));
      const confirmBtn = within(await screen.findByTestId('capture-override-confirm')).getByRole('button', { name: /Confirm/i });
      fireEvent.click(confirmBtn);
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(confirmBtn).toBeDisabled());
      expect(approveCapture).toHaveBeenCalledTimes(1);
      resolve({ success: false, error: 'A required photo is missing — the rep must add it before this can be approved.', status: 400 });
      expect(await screen.findByRole('alert')).toHaveTextContent('A required photo is missing');
      expect(screen.getByTestId('capture-override-confirm')).toBeInTheDocument();
    });

    it('audit #7: a 409 closes the confirm, RELOADS the detail and shows the message', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true } } });
      approveCapture.mockResolvedValue({ success: false, error: 'This capture changed — reload and review again', status: 409 });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('capture-approve-override'));
      const loadsBefore = getCapture.mock.calls.length;
      fireEvent.click(within(await screen.findByTestId('capture-override-confirm')).getByRole('button', { name: /Confirm/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent('This capture changed — reload and review again');
      expect(screen.queryByTestId('capture-override-confirm')).toBeNull();
      expect(getCapture.mock.calls.length).toBeGreaterThan(loadsBefore);
    });

    it('multi-photo footer also offers it (switch ON); a whole-capture REJECTED capture too', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: MULTI_ON } });
      const { unmount } = render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect(await screen.findByTestId('capture-approve-override')).toBeInTheDocument();
      unmount();
      getCapture.mockResolvedValue({ success: true, data: { capture: {
        ...MULTI_ON, status: 'REJECTED', photoReviews: { ph1: rej, ph2: rej },
        media: MULTI_DETAIL.media.map((m) => ({ ...m, review: rej })),
      } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect(await screen.findByTestId('capture-approve-override')).toBeInTheDocument();
    });

    // ── Finding 1 (owner 2026-12-23): per-photo approve of a REJECTED photo ─────────────────────────────────────
    it('switch OFF (Deoleo-like default): a rejected photo has NO per-photo Approve — badge + reason only', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: MULTI_DETAIL } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const card = await screen.findByTestId('photo-card-ph2');
      expect(within(card).queryByRole('button', { name: /Approve/i })).toBeNull();
      expect(within(card).getByTestId('photo-review-ph2')).toHaveTextContent('Needs re-take');
      // The approved photo still has its Reject; the pending/approved flow is unchanged.
      expect(within(await screen.findByTestId('photo-card-ph1')).getByRole('button', { name: /^Reject$/i })).toBeInTheDocument();
    });

    it('switch ON, window open: the rejected photo\'s "Approve anyway" opens the confirm and sends reviewPhoto with the view', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_ON, windowClosed: false } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('photo-approve-override-ph2'));
      const confirm = await screen.findByTestId('capture-override-confirm');
      expect(confirm).toHaveTextContent('"Shelf photo" was rejected.');
      expect(reviewPhoto).not.toHaveBeenCalled();
      fireEvent.click(within(confirm).getByRole('button', { name: /Confirm/i }));
      await waitFor(() => expect(reviewPhoto).toHaveBeenCalledWith('cap-1', {
        fieldId: 'ph2', decision: 'APPROVED', expectedVersion: 2, expectedUpdatedAt: UPDATED_AT, expectedRejectedFieldIds: ['ph2'],
      }));
    });

    // ── Owner 2026-12-23: override only while the window is open ────────────────────────────────────────────────
    it('open window (windowClosed false) → "Approve anyway" enabled, no closed reason', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true, windowClosed: false } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      expect(await screen.findByTestId('capture-approve-override')).not.toBeDisabled();
      expect(screen.queryByTestId('capture-override-closed')).toBeNull();
    });

    it('closed window → "Approve anyway" disabled with the reason; clicking never opens the confirm or calls the API', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true, windowClosed: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const btn = await screen.findByTestId('capture-approve-override');
      expect(btn).toBeDisabled();
      expect(screen.getByTestId('capture-override-closed')).toHaveTextContent(CLOSED_TEXT);
      expect(btn).toHaveAttribute('title', CLOSED_TEXT);
      fireEvent.click(btn);
      expect(screen.queryByTestId('capture-override-confirm')).toBeNull();
      expect(approveCapture).not.toHaveBeenCalled();
    });

    // ── Owner 2027-01-01: not allowed → VISIBLY disabled; grace period keeps it allowed with a dated message ───────
    it('closed window (no grace) → the button is visibly disabled: aria-disabled, described by the reason, grey, no hover', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...SINGLE_REJECTED, allowApproveOverride: true, windowClosed: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const btn = await screen.findByTestId('capture-approve-override');
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(btn).toHaveAttribute('aria-describedby', 'override-window-closed');
      expect(btn.className).toContain('cursor-not-allowed');
      expect(btn.className).toContain('text-gray-400');
      expect(btn.className).not.toContain('hover:bg-green-50');
      expect(screen.queryByTestId('capture-override-grace')).toBeNull();
    });

    it('closed window INSIDE the grace → enabled, grace message with the dates, confirm works', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: {
        ...SINGLE_REJECTED, allowApproveOverride: true, windowClosed: true,
        overrideGrace: { windowClosedOn: '2026-12-31', allowedUntil: '2027-01-03' },
      } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const btn = await screen.findByTestId('capture-approve-override');
      expect(btn).not.toBeDisabled();
      expect(btn).not.toHaveAttribute('aria-disabled');
      expect(screen.getByTestId('capture-override-grace')).toHaveTextContent(
        'This window closed on 31 Dec — override allowed until 3 Jan, 11:59 pm IST (grace period).',
      );
      expect(screen.queryByTestId('capture-override-closed')).toBeNull();
      fireEvent.click(btn);
      fireEvent.click(within(await screen.findByTestId('capture-override-confirm')).getByRole('button', { name: /Confirm/i }));
      await waitFor(() => expect(approveCapture).toHaveBeenCalledTimes(1));
    });

    it('multi-photo inside the grace → the rejected photo\'s per-photo "Approve anyway" is enabled (confirm step)', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: {
        ...MULTI_ON, windowClosed: true, overrideGrace: { windowClosedOn: '2026-12-31', allowedUntil: '2027-01-03' },
      } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      fireEvent.click(await screen.findByTestId('photo-approve-override-ph2'));
      expect(await screen.findByTestId('capture-override-confirm')).toBeInTheDocument();
    });

    it('multi-photo, switch ON + closed window → per-photo Approve anyway is visibly disabled (aria + grey)', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_ON, windowClosed: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const card = await screen.findByTestId('photo-card-ph2');
      const btn = within(card).getByRole('button', { name: /Approve anyway/i });
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(btn).toHaveAttribute('aria-describedby', 'photo-override-closed-ph2');
      expect(btn.className).toContain('cursor-not-allowed');
      expect(btn.className).not.toContain('bg-green-600');
    });

    it('multi-photo, switch ON + closed window → the rejected photo\'s per-photo Approve is disabled with the reason', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_ON, windowClosed: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const card = await screen.findByTestId('photo-card-ph2');
      expect(within(card).getByRole('button', { name: /Approve anyway/i })).toBeDisabled();
      expect(within(card).getByTestId('photo-override-closed-ph2')).toHaveTextContent(CLOSED_TEXT);
    });

    it('switch OFF + closed window → still no per-photo Approve on the rejected photo, no override anywhere', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: { ...MULTI_DETAIL, windowClosed: true } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const card = await screen.findByTestId('photo-card-ph2');
      expect(within(card).queryByRole('button', { name: /Approve/i })).toBeNull();
      expect(screen.queryByTestId('photo-override-closed-ph2')).toBeNull();
      expect(screen.queryByTestId('capture-approve-override')).toBeNull();
    });

    it('review history shows the override event in plain words (no raw marker code)', async () => {
      getCapture.mockResolvedValue({ success: true, data: { capture: {
        ...DETAIL, status: 'APPROVED',
        reviewHistory: [{ id: 'o1', version: 2, action: 'CAPTURE_APPROVED_ALL', statusAfter: 'APPROVED', fieldId: null, fieldLabel: null,
          reasonCode: 'APPROVE_OVERRIDE', reason: 'Approved over an earlier rejection of: Cooler photo', actorUserId: 'g1', actorName: 'Asha Reviewer', backfilled: false, createdAt: '2026-07-21T09:00:00.000Z' }],
      } } });
      render(<VisibilityCaptureQueue />);
      fireEvent.click(await screen.findByRole('button', { name: /review/i }));
      const ev = within(await screen.findByTestId('capture-review-history')).getByTestId('history-o1');
      expect(ev).toHaveTextContent('Approved (overriding an earlier rejection)');
      expect(ev).toHaveTextContent('Approved over an earlier rejection of: Cooler photo');
      expect(ev).not.toHaveTextContent('APPROVE_OVERRIDE');
    });
  });
});
