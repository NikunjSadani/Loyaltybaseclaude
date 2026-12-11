/// <reference types="vitest/globals" />
/**
 * CFG — VisibilityCaptureForm per-photo GPS gating at capture time.
 *
 * CFG1: preciseGps (geo-fence tenant) → a geotag photo capture uses the TIMED acquire
 *       (watchPosition), NOT the single getCurrentPosition call.
 * CFG2: preciseGps off (Deoleo / non-gated) → the capture uses the EXACT existing
 *       getCurrentPosition call, and never a watch (byte-identical).
 */

import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    uploadSalesMedia: vi.fn().mockResolvedValue({ success: true, data: { key: 'visibility-media/t1/x.jpg' } }),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

import { VisibilityCaptureForm } from '../VisibilityCaptureForm';
import type { VisibilityFormSchema } from '@/lib/visibility-types';
import type { PreciseFix } from '@/lib/geo-acquire';

const schema: VisibilityFormSchema = {
  captureGpsOnSubmit: false,
  // noGallery:false → the gallery <input type=file> renders so we can fire a capture.
  // geotag:true → the capture path fetches a per-photo GPS fix via captureGps.
  fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: false, order: 1, geotag: true, noGallery: false }],
};

const realGeo = navigator.geolocation;
const watchPosition = vi.fn();
const clearWatch = vi.fn();
const getCurrentPosition = vi.fn();

function goodPos() {
  return {
    coords: { latitude: 12.9, longitude: 77.5, accuracy: 10, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
    timestamp: Date.now(),
  } as GeolocationPosition;
}

beforeEach(() => {
  vi.clearAllMocks();
  // watchPosition delivers a good fix synchronously → the timed acquire early-accepts.
  watchPosition.mockImplementation((success: (p: GeolocationPosition) => void) => { success(goodPos()); return 1; });
  getCurrentPosition.mockImplementation((success: (p: GeolocationPosition) => void) => success(goodPos()));
  Object.defineProperty(navigator, 'geolocation', {
    value: { watchPosition, clearWatch, getCurrentPosition },
    configurable: true,
  });
});
afterEach(() => {
  Object.defineProperty(navigator, 'geolocation', { value: realGeo, configurable: true });
});

function fireCapture(container: HTMLElement) {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(['x'], 'p.jpg', { type: '' }); // empty type → compression returns it as-is
  fireEvent.change(input, { target: { files: [file] } });
}

describe('CFG — VisibilityCaptureForm GPS gating', () => {
  it('CFG1: preciseGps → capture uses the timed acquire (watchPosition), not getCurrentPosition', async () => {
    const { container } = render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} preciseGps />);
    fireCapture(container);
    await waitFor(() => expect(watchPosition).toHaveBeenCalled());
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it('CFG2: non-gated → capture uses getCurrentPosition, never a watch (byte-identical)', async () => {
    const { container } = render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} preciseGps={false} />);
    fireCapture(container);
    await waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(1));
    expect(watchPosition).not.toHaveBeenCalled();
  });
});

/**
 * CFG-LG — location gate (features.requireLocation; docs/plans/LOCATION-GATE.md).
 * LG-F1: requireLocation + a geotag photo whose fix FAILS → the photo is NOT kept and the rep is told why.
 * LG-F2: requireLocation OFF (Deoleo) + the same failed fix → photo kept "without location" exactly as before.
 * LG-F3: requireLocation + submit-time GPS fill with no fix → nothing is submitted.
 */
describe('CFG-LG — requireLocation', () => {
  const failGps = () => getCurrentPosition.mockImplementation((_s: unknown, err: (e: { code: number }) => void) => err({ code: 2 }));

  it('LG-F1: no fix → the photo is not kept; the location message shows', async () => {
    failGps();
    const { container, findByText, queryByText } = render(
      <VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} requireLocation />,
    );
    fireCapture(container);
    expect(await findByText(/Couldn't get a location for this photo — move to open sky and retake/)).toBeTruthy();
    expect(queryByText('Photo captured')).toBeNull();
  });

  it('LG-F2: requireLocation OFF (Deoleo) → saved without location, as today', async () => {
    failGps();
    const { container, findByText } = render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} />);
    fireCapture(container);
    expect(await findByText(/saved without location/)).toBeTruthy();
  });

  it('LG-F3: submit-time GPS fill with no fix → onSubmit is never called', async () => {
    failGps();
    const gpsSchema: VisibilityFormSchema = {
      captureGpsOnSubmit: true,
      fields: [{ id: 'gps', type: 'GPS_POINT', label: 'Location', required: false, order: 1 }],
    };
    const onSubmit = vi.fn();
    const { getByRole, findByText } = render(
      <VisibilityCaptureForm schema={gpsSchema} onSubmit={onSubmit} requireLocation />,
    );
    fireEvent.click(getByRole('button', { name: /submit/i }));
    expect(await findByText(/Couldn't get your location — move to open sky and submit again/)).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

/**
 * CFG-HID — prod 2026-12-05 (Bajaj): "Geo Tag 2" is shown only for a Privilege outlet. On a non-Privilege outlet it
 * is hidden + empty, and a failed submit-time fix used to block the submit with LOCATION_REQUIRED_SUBMIT_MESSAGE even
 * though the visible "Geo tag 1" already had coordinates. Only VISIBLE GPS fields count (mirrors the server).
 * HID1: visible GPS filled + hidden GPS empty + no fix → submits (and no fix is even requested).
 * HID2: visible GPS EMPTY (hidden one also empty) + no fix → still blocked.
 * HID3: Privilege outlet (Geo Tag 2 visible) + empty + no fix → blocked, as before.
 * HID4: location working + every visible GPS field filled → no submit-time location request at all.
 */
describe('CFG-HID — GPS fields hidden for this outlet never block the submit', () => {
  const failGps = () => getCurrentPosition.mockImplementation((_s: unknown, err: (e: { code: number }) => void) => err({ code: 2 }));
  const privilegeOnly = { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } as const;
  const bajajSchema: VisibilityFormSchema = {
    captureGpsOnSubmit: true,
    fields: [
      { id: 'geo1', type: 'GPS_POINT', label: 'Geo tag 1', required: true, order: 1, captureTrigger: 'ON_SUBMIT' },
      {
        id: 'geo2', type: 'GPS_POINT', label: 'Geo Tag 2', required: false, order: 2, captureTrigger: 'ON_SUBMIT',
        visibleWhen: privilegeOnly, requiredWhen: privilegeOnly,
      },
    ],
  } as VisibilityFormSchema;
  const filledGeo1 = { geo1: { lat: 12.9, lng: 77.5, accuracy: 20, capturedAt: new Date().toISOString() } };
  const submitBtn = (c: HTMLElement) => { const all = c.querySelectorAll('button'); return all[all.length - 1] as HTMLButtonElement; };

  it('HID1: visible GPS filled, hidden GPS empty, no fix → submitted without the hidden field; no fix requested', async () => {
    failGps();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container, queryByText } = render(
      <VisibilityCaptureForm
        schema={bajajSchema} onSubmit={onSubmit} requireLocation
        initialValues={filledGeo1} outletContext={{ subProgram: 'Classic' }}
      />,
    );
    fireEvent.click(submitBtn(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toEqual(filledGeo1);
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(queryByText(/move to open sky and submit again/)).toBeNull();
  });

  it('HID2: visible GPS EMPTY + no fix → still blocked (unchanged)', async () => {
    failGps();
    const onSubmit = vi.fn();
    const { container, findByText } = render(
      <VisibilityCaptureForm schema={bajajSchema} onSubmit={onSubmit} requireLocation outletContext={{ subProgram: 'Classic' }} />,
    );
    fireEvent.click(submitBtn(container));
    expect(await findByText(/Couldn't get your location — move to open sky and submit again/)).toBeTruthy();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('HID3: Privilege outlet → Geo Tag 2 is visible; empty + no fix → blocked', async () => {
    failGps();
    const onSubmit = vi.fn();
    const { container, findByText } = render(
      <VisibilityCaptureForm
        schema={bajajSchema} onSubmit={onSubmit} requireLocation
        initialValues={filledGeo1} outletContext={{ subProgram: 'Privilege' }}
      />,
    );
    fireEvent.click(submitBtn(container));
    expect(await findByText(/Couldn't get your location — move to open sky and submit again/)).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('HID4: location WORKING + every visible GPS field filled → no location request at all (no needless wait)', async () => {
    // getCurrentPosition succeeds here (default mock) — before the fix the hidden empty Geo Tag 2 still triggered
    // one submit-time request; now nothing is requested and the stored Geo tag 1 is submitted as-is.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <VisibilityCaptureForm
        schema={bajajSchema} onSubmit={onSubmit} requireLocation
        initialValues={filledGeo1} outletContext={{ subProgram: 'Classic' }}
      />,
    );
    fireEvent.click(submitBtn(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(onSubmit.mock.calls[0][0]).toEqual(filledGeo1);
  });
});

/**
 * CFG-CAP — on a geo-fence tenant (preciseGps) every capture of a location — the PHOTO's shutter-time fix, the manual
 * "Capture location" / "Re-capture", and the submit-time fill — asks for the longer GEO_ACQUIRE_PHOTO_MAX_MS (15 s) cap
 * (indoor GPS; owner 2026-12-10). Non-gated tenants (Deoleo) keep the exact single getCurrentPosition call + copy.
 * CAP8–CAP11: during that wait the Re-capture button is busy (disabled, aria-busy, spinner) and Submit reads
 * "Getting location…" on geo-fence tenants; Deoleo keeps the plain link and "Submitting…".
 */
describe('CFG-CAP — location captures use the 15 s cap on geo-fence tenants', () => {
  const manual: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [{ id: 'gps', type: 'GPS_POINT', label: 'Location', required: false, order: 1 }],
  };
  const earlier = { gps: { lat: 11.1, lng: 76.6, accuracy: 20, capturedAt: new Date().toISOString() } };
  const watchWith = (fix: unknown) => {
    const acquire = vi.fn().mockResolvedValue(fix);
    return { acquire, gpsWatch: { acquire, getBest: vi.fn(() => null), stop: vi.fn() } };
  };

  it('CAP1: geotag photo → gpsWatch.acquire({ maxMs: 15000 })', async () => {
    const { acquire, gpsWatch } = watchWith({ lat: 12.9, lng: 77.5, accuracy: 10, lockMs: 100 });
    const { container, findByText } = render(
      <VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} preciseGps gpsWatch={gpsWatch} />,
    );
    fireCapture(container);
    expect(await findByText(/location captured/)).toBeTruthy();
    expect(acquire).toHaveBeenCalledWith({ maxMs: 15000 });
  });

  it('CAP2: manual "Capture location" on a GPS field → the 15 s cap too', async () => {
    const { acquire, gpsWatch } = watchWith({ lat: 12.9, lng: 77.5, accuracy: 10, lockMs: 100 });
    const { getByRole, findByText } = render(<VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={gpsWatch} />);
    fireEvent.click(getByRole('button', { name: /capture location/i }));
    expect(await findByText(/12\.900000, 77\.500000/)).toBeTruthy();
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith({ maxMs: 15000 });
  });

  it('CAP3: manual "Re-capture" fails with an earlier location stored → says the earlier one is kept (and it is)', async () => {
    const { acquire, gpsWatch } = watchWith(null);
    const { getByRole, findByText, getByText, queryByText } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={gpsWatch} initialValues={earlier} />,
    );
    fireEvent.click(getByRole('button', { name: /re-capture/i }));
    expect(await findByText("Couldn't refresh your location — your earlier location is kept.")).toBeTruthy();
    expect(acquire).toHaveBeenCalledWith({ maxMs: 15000 });
    expect(getByText(/11\.100000, 76\.600000/)).toBeTruthy(); // the earlier value is still shown + stored
    expect(queryByText('Could not get location. Please try again.')).toBeNull();
  });

  it('CAP4: manual first capture fails (no earlier value) → the existing "try again" message', async () => {
    const { gpsWatch } = watchWith(null);
    const { getByRole, findByText, queryByText } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={gpsWatch} />,
    );
    fireEvent.click(getByRole('button', { name: /capture location/i }));
    expect(await findByText('Could not get location. Please try again.')).toBeTruthy();
    expect(queryByText(/earlier location is kept/)).toBeNull();
  });

  it('CAP5: non-gated (Deoleo) Re-capture failure → exact existing getCurrentPosition call + existing copy', async () => {
    getCurrentPosition.mockImplementation((_s: unknown, err: (e: { code: number }) => void) => err({ code: 2 }));
    const { getByRole, findByText, queryByText } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} initialValues={earlier} />,
    );
    fireEvent.click(getByRole('button', { name: /re-capture/i }));
    expect(await findByText('Could not get location. Please try again.')).toBeTruthy();
    expect(queryByText(/earlier location is kept/)).toBeNull();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(getCurrentPosition.mock.calls[0][2]).toEqual({ enableHighAccuracy: true, timeout: 10_000 });
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it('CAP6: submit-time GPS fill on a geo-fence tenant → acquire({ maxMs: 15000 }) and the fix is submitted', async () => {
    const { acquire, gpsWatch } = watchWith({ lat: 12.9, lng: 77.5, accuracy: 10, lockMs: 100 });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onSubmitSchema: VisibilityFormSchema = { ...manual, captureGpsOnSubmit: true };
    const { getByRole } = render(
      <VisibilityCaptureForm schema={onSubmitSchema} onSubmit={onSubmit} preciseGps gpsWatch={gpsWatch} />,
    );
    fireEvent.click(getByRole('button', { name: /submit/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(acquire).toHaveBeenCalledWith({ maxMs: 15000 });
    expect(onSubmit.mock.calls[0][0].gps).toMatchObject({ lat: 12.9, lng: 77.5 });
  });

  it('CAP7: submit-time GPS fill on a non-gated tenant → exact existing getCurrentPosition call (no cap override)', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onSubmitSchema: VisibilityFormSchema = { ...manual, captureGpsOnSubmit: true };
    const { getByRole } = render(<VisibilityCaptureForm schema={onSubmitSchema} onSubmit={onSubmit} />);
    fireEvent.click(getByRole('button', { name: /submit/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(getCurrentPosition.mock.calls[0][2]).toEqual({ enableHighAccuracy: true, timeout: 10_000 });
    expect(watchPosition).not.toHaveBeenCalled();
  });

  /** A watch whose acquire stays pending until the test resolves it (the up-to-15 s wait). */
  const pendingWatch = () => {
    let resolve!: (f: PreciseFix | null) => void;
    const acquire = vi.fn(() => new Promise<PreciseFix | null>((r) => { resolve = r; }));
    return { acquire, resolve: (f: PreciseFix | null) => resolve(f), gpsWatch: { acquire, getBest: vi.fn(() => null), stop: vi.fn() } };
  };

  it('CAP8: geo-fence Re-capture while waiting → disabled, aria-busy, spinner + "Getting location…"; a 2nd tap does nothing', async () => {
    const w = pendingWatch();
    const { getByTestId } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} preciseGps gpsWatch={w.gpsWatch} initialValues={earlier} />,
    );
    const btn = getByTestId('gps-gps-recapture') as HTMLButtonElement;
    expect(btn.textContent).toBe('Re-capture');
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(btn.textContent).toBe('Getting location…'));
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(btn.querySelector('.animate-spin')).not.toBeNull();
    fireEvent.click(btn);
    expect(w.acquire).toHaveBeenCalledTimes(1);
    w.resolve({ lat: 13.2, lng: 77.8, accuracy: 10, lockMs: 100 });
    await waitFor(() => expect(getByTestId('gps-gps-recapture').textContent).toBe('Re-capture'));
    expect((getByTestId('gps-gps-recapture') as HTMLButtonElement).disabled).toBe(false);
    expect(getByTestId('gps-gps-recapture').getAttribute('aria-busy')).toBe('false');
  });

  it('CAP9: non-gated (Deoleo) Re-capture → the exact existing plain link (no busy state, no test id)', () => {
    const { getByRole, queryByTestId } = render(
      <VisibilityCaptureForm schema={manual} onSubmit={vi.fn()} initialValues={earlier} />,
    );
    const btn = getByRole('button', { name: 'Re-capture' }) as HTMLButtonElement;
    expect(btn.className).toBe('ml-auto text-[10px] text-green-600 underline');
    expect(btn.hasAttribute('aria-busy')).toBe(false);
    expect(btn.disabled).toBe(false);
    expect(queryByTestId('gps-gps-recapture')).toBeNull();
  });

  it('CAP10: geo-fence submit-time fill → Submit reads "Getting location…" (not "Submitting…") while the fix is pending', async () => {
    const w = pendingWatch();
    let finishSubmit!: () => void;
    const onSubmit = vi.fn(() => new Promise<void>((r) => { finishSubmit = r; }));
    const onSubmitSchema: VisibilityFormSchema = { ...manual, captureGpsOnSubmit: true };
    const { getByTestId } = render(
      <VisibilityCaptureForm schema={onSubmitSchema} onSubmit={onSubmit} preciseGps gpsWatch={w.gpsWatch} />,
    );
    const submitBtn = () => getByTestId('visibility-submit') as HTMLButtonElement;
    fireEvent.click(submitBtn());
    await waitFor(() => expect(submitBtn().textContent).toMatch(/getting location…/i));
    expect(submitBtn().textContent).not.toMatch(/submitting/i);
    expect(submitBtn().disabled).toBe(true);
    w.resolve({ lat: 12.9, lng: 77.5, accuracy: 10, lockMs: 100 });
    // Fix in → the actual submit runs and the label switches to "Submitting…".
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submitBtn().textContent).toMatch(/submitting…/i));
    finishSubmit();
    await waitFor(() => expect(submitBtn().textContent).toMatch(/submit capture/i));
  });

  it('CAP11: non-gated (Deoleo) submit-time fill → "Submitting…" during the fix, as before', async () => {
    let deliver: ((p: GeolocationPosition) => void) | null = null;
    getCurrentPosition.mockImplementation((success: (p: GeolocationPosition) => void) => { deliver = success; });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onSubmitSchema: VisibilityFormSchema = { ...manual, captureGpsOnSubmit: true };
    const { container } = render(<VisibilityCaptureForm schema={onSubmitSchema} onSubmit={onSubmit} />);
    const submitBtn = () => { const all = container.querySelectorAll('button'); return all[all.length - 1] as HTMLButtonElement; };
    expect(submitBtn().hasAttribute('data-testid')).toBe(false); // Deoleo DOM unchanged (no test id)
    fireEvent.click(submitBtn());
    await waitFor(() => expect(submitBtn().textContent).toMatch(/submitting…/i));
    expect(submitBtn().textContent).not.toMatch(/getting location/i);
    deliver!(goodPos());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });
});

/**
 * Audit fixes (LOCATION-GATE.md): #2 a geoFenceRequired photo without `geotag` records a fix on switch-on tenants
 * only; #8 the photo fix uses the gate's budget (20 s, cached ≤ 30 s) on switch-on tenants only; #6 the shutter is
 * held while the programme settings load.
 */
describe('CFG-AUDIT', () => {
  const fenceOnly: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: false, order: 1, geoFenceRequired: true, noGallery: false }],
  };

  it('AUDIT #2 + #8: switch ON → a fence-required photo (no geotag) gets a fix, with the 20 s / 30 s-cache options', async () => {
    const { container, findByText } = render(<VisibilityCaptureForm schema={fenceOnly} onSubmit={vi.fn()} requireLocation />);
    fireCapture(container);
    await waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(1));
    expect(getCurrentPosition.mock.calls[0][2]).toEqual({ enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 });
    expect(await findByText(/location captured/)).toBeTruthy();
  });

  it('AUDIT #2 + #8: switch OFF (Deoleo) → unchanged: no fix for a fence-only photo; geotag photos keep the 10 s options', async () => {
    const { container } = render(<VisibilityCaptureForm schema={fenceOnly} onSubmit={vi.fn()} />);
    fireCapture(container);
    await new Promise((r) => setTimeout(r, 20));
    expect(getCurrentPosition).not.toHaveBeenCalled();
    const second = render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} />);
    fireCapture(second.container);
    await waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(1));
    expect(getCurrentPosition.mock.calls[0][2]).toEqual({ enableHighAccuracy: true, timeout: 10_000 });
  });

  it('AUDIT #6: captureHold → the capture button is disabled (no shutter while settings load)', () => {
    const { getByRole } = render(<VisibilityCaptureForm schema={schema} onSubmit={vi.fn()} captureHold />);
    expect((getByRole('button', { name: /capture photo/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

/**
 * CFG-RACE — owner 2026-11-20: tapping Submit while a geotag photo's GPS fix is still pending showed
 * '"Window 1" is required.' for a second, then went through on the next tap.
 * RACE1: while the photo's fix is pending (upload already done) Submit is disabled and reads "Getting location…".
 * RACE2: once the fix lands, Submit is enabled and submits the photo with no "is required" error.
 */
describe('CFG-RACE — no false "is required" while a photo is getting its location', () => {
  const raceSchema: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [{ id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, noGallery: false }],
  };

  it('RACE1 + RACE2: Submit blocked during the fix, then submits cleanly', async () => {
    let deliver: ((p: GeolocationPosition) => void) | null = null;
    getCurrentPosition.mockImplementation((success: (p: GeolocationPosition) => void) => { deliver = success; });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container, getByRole, queryByText } = render(<VisibilityCaptureForm schema={raceSchema} onSubmit={onSubmit} />);
    fireCapture(container);

    // Upload resolves, GPS still pending → button disabled + "Getting location…"
    // The form's submit button is the LAST button (the camera's own button also reads "Getting location…").
    const submitBtn = () => { const all = container.querySelectorAll('button'); return all[all.length - 1] as HTMLButtonElement; };
    await waitFor(() => expect(submitBtn().textContent).toMatch(/getting location/i));
    const btn = submitBtn();
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(queryByText(/is required/)).toBeNull();

    // Fix lands → photo stored → Submit enabled → submits with the photo, no error
    deliver!(goodPos());
    const submit = await waitFor(() => {
      const b = submitBtn();
      expect(b.textContent).toMatch(/submit capture/i);
      expect(b.disabled).toBe(false);
      return b;
    });
    fireEvent.click(submit);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].w1).toMatchObject({ key: 'visibility-media/t1/x.jpg' });
    expect(queryByText(/is required/)).toBeNull();
  });
});
