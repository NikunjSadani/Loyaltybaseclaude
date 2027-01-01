/// <reference types="vitest/globals" />
/**
 * VISQS — Gifsy capture queue: the capture STREAM label (visibility campaigns, two streams per outlet-month).
 *
 * VISQS1: rows carrying `campaignName` (campaigns tenant — switch on, or off with past campaign months) → a Campaign
 *         column: "Standing" for the standing capture, the campaign's name for the campaign capture of the same outlet
 * VISQS2: rows without the key (Bajaj) → no Campaign column (the table of before)
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const listCaptures = vi.fn();

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    listCaptures: (...a: unknown[]) => listCaptures(...a),
    getCapture: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({ success: true, data: { frequencyPerMonth: 1 } }),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
  rewriteMediaViewPath: (p: string) => p.replace(/^\/v1\//, '/api/'),
}));

import { VisibilityCaptureQueue } from '../VisibilityCaptureQueue';

const ROW = {
  id: 'cap-1', outletId: 'o1', outletCode: 'OUT-1', outletName: 'Sharma Store', windowKey: '2026-11-P1',
  status: 'SUBMITTED' as const, currentVersion: 1, geoFenceOk: true, distanceMeters: 10, captureAccuracy: 5,
  capturedAt: null, receivedAt: '2026-11-20T08:00:00.000Z', rejectionReasonCode: null,
  submittedBy: { id: 'u1', employeeCode: 'XSR-9' },
};
const page = (captures: unknown[]) => ({ success: true, data: { captures, pagination: { page: 1, limit: 25, total: captures.length, pages: 1 } } });

beforeEach(() => { listCaptures.mockReset(); });

describe('VISQS — capture queue stream label', () => {
  it('VISQS1: campaignName rows → a Campaign column with Standing / the campaign name', async () => {
    listCaptures.mockResolvedValue(page([
      { ...ROW, id: 'cap-s', campaignId: null, campaignName: 'Standing' },
      { ...ROW, id: 'cap-c', campaignId: 'cz', campaignName: 'Olive Nov push' },
    ]));
    render(<VisibilityCaptureQueue />);
    expect(await screen.findByTestId('row-stream-cap-s')).toHaveTextContent('Standing');
    expect(screen.getByTestId('row-stream-cap-c')).toHaveTextContent('Olive Nov push');
    expect(screen.getByRole('columnheader', { name: 'Campaign' })).toBeInTheDocument();
  });

  it('VISQS2: Bajaj rows (no campaignName key) → no Campaign column', async () => {
    listCaptures.mockResolvedValue(page([ROW]));
    render(<VisibilityCaptureQueue />);
    expect(await screen.findByText('Sharma Store')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Campaign' })).toBeNull();
    expect(screen.queryByTestId('row-stream-cap-1')).toBeNull();
  });
});
