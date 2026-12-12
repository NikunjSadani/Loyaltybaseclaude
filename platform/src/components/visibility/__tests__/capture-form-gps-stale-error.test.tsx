/// <reference types="vitest/globals" />
/**
 * CFG-STALE — the geo-fence "Couldn't refresh your location — your earlier location is kept." line must never
 * outlive a later successful location fix.
 */

import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    uploadSalesMedia: vi.fn().mockResolvedValue({ success: true, data: { key: 'visibility-media/t1/x.jpg' } }),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

import { VisibilityCaptureForm, GPS_RECAPTURE_KEPT_MESSAGE } from '../VisibilityCaptureForm';
import type { VisibilityFormSchema } from '@/lib/visibility-types';
import type { PreciseFix } from '@/lib/geo-acquire';

const manual: VisibilityFormSchema = {
  captureGpsOnSubmit: false,
  fields: [{ id: 'gps', type: 'GPS_POINT', label: 'Location', required: false, order: 1 }],
};
const earlier = { gps: { lat: 11.1, lng: 76.6, accuracy: 20, capturedAt: new Date().toISOString() } };

/** A watch whose acquire results are queued per call; each call resolves when the test says so. */
function queuedWatch() {
  const resolvers: ((f: PreciseFix | null) => void)[] = [];
  const acquire = vi.fn(() => new Promise<PreciseFix | null>((r) => { resolvers.push(r); }));
  return { acquire, resolvers, gpsWatch: { acquire, getBest: vi.fn(() => null), stop: vi.fn() } };
}

describe('CFG-STALE — the kept-location error clears on a later successful fix', () => {
  it('STALE1: failed Re-capture → error; next Re-capture tap clears it at once; success keeps it cleared', async () => {
    const w = queuedWatch();
    const { getByTestId, findByText, queryByText } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={w.gpsWatch} initialValues={earlier} />,
    );
    fireEvent.click(getByTestId('gps-gps-recapture'));
    await waitFor(() => expect(w.resolvers).toHaveLength(1));
    w.resolvers[0](null);
    expect(await findByText(GPS_RECAPTURE_KEPT_MESSAGE)).toBeTruthy();

    // New attempt starts → the stale line goes away while it is working.
    await waitFor(() => expect((getByTestId('gps-gps-recapture') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(getByTestId('gps-gps-recapture'));
    await waitFor(() => expect(queryByText(GPS_RECAPTURE_KEPT_MESSAGE)).toBeNull());
    await waitFor(() => expect(w.resolvers).toHaveLength(2));
    w.resolvers[1]({ lat: 13.2, lng: 77.8, accuracy: 10, lockMs: 100 });
    expect(await findByText(/13\.200000, 77\.800000/)).toBeTruthy();
    expect(queryByText(GPS_RECAPTURE_KEPT_MESSAGE)).toBeNull();
  });

  it('STALE2: while a Re-capture is in flight a second tap is refused, so a late failure can never land after a success', async () => {
    const w = queuedWatch();
    const { getByTestId, findByText, queryByText } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={w.gpsWatch} initialValues={earlier} />,
    );
    const btn = getByTestId('gps-gps-recapture') as HTMLButtonElement;
    fireEvent.click(btn);
    await waitFor(() => expect(btn.disabled).toBe(true));
    fireEvent.click(btn);
    expect(w.acquire).toHaveBeenCalledTimes(1);
    w.resolvers[0]({ lat: 13.2, lng: 77.8, accuracy: 10, lockMs: 100 });
    expect(await findByText(/13\.200000, 77\.800000/)).toBeTruthy();
    expect(queryByText(GPS_RECAPTURE_KEPT_MESSAGE)).toBeNull();
  });
});
