/// <reference types="vitest/globals" />
/**
 * VCSG — the rep's guide in VisibilityCaptureSheet (VISIBILITY-GUIDE-DESIGN.md §7; D1 display only, D2 shown to the
 * rep, D2a no top "What to photograph this month" card — the guide lives on each camera field).
 *
 * VCSG1 (D2a): a resolved OK guide → NO top card / notice; the guide is handed to the form (per-photo lines)
 * VCSG2: "none" (client without a guide) → nothing rendered, form unchanged (guide null)
 * VCSG3: a failed read → "Couldn't load the guide · Retry" (never blank); Retry re-fetches + recovers; the form
 *        stays usable throughout (never blocks capture)
 * VCSG4: loading → a loading line (after the short delay) while the form is already usable
 * VCSG5: outlet switch mid-fetch → the old outlet's late answer is discarded
 * VCSG6: a non-OK guide → the amber "No guide yet …" banner in the notice above the form (nothing else carries it)
 * VCSG7: readSalesGuide — accepted shapes + contract break → error; ONLY the feature-off 403s → none; any other
 *        403 / 404 → error with the server's message
 * VCSG7b: the error card shows the server's reason (never swallowed)
 * VCSG8: /sales/me visibilityGuideEnabled=false → NO guide request, no loading line, nothing rendered
 * VCSG9: visibilityGuideEnabled=true → fetched; null / key absent (older API) / failed sales-me read → fetched (old behaviour)
 * VCSG11 (D2a): loading / error reserve NO height any more (the reserved block was for the removed card)
 * VCSG12: D-F6 month rollover → silent re-fetch on focus / visibilitychange + "Guide updated for <month>"
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));

const fetchGuide = vi.fn();
vi.mock('@/lib/visibility-sales-guide', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/visibility-sales-guide')>()),
  fetchSalesOutletGuide: (id: string) => fetchGuide(id),
}));

const getSalesMe = vi.fn();
vi.mock('@/lib/cached-reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cached-reads')>()),
  getSalesMe: () => getSalesMe(),
}));

const getSalesForm = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getFenceDistance: vi.fn(),
    getSalesForm: () => getSalesForm(),
    submitCapture: vi.fn(),
    resubmitCapture: vi.fn(),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

const formGuides: unknown[] = [];
vi.mock('@/components/visibility/VisibilityCaptureForm', () => ({
  VisibilityCaptureForm: ({ guide }: { guide?: unknown }) => {
    formGuides.push(guide);
    return <button type="button">mock-capture</button>;
  },
}));

import { VisibilityCaptureSheet, GUIDE_LOADING_DELAY_MS } from '../VisibilityCaptureSheet';
import { istMonthKey } from '@/lib/ist-date';
import { readSalesGuide } from '@/lib/visibility-sales-guide';
import type { SalesEligibleOutlet } from '@/lib/visibility-types';
import type { GuideResolution } from '@/lib/visibility-guide-types';

const SCHEMA = {
  success: true,
  data: { id: 'f1', clientId: 'c1', version: 1, createdAt: '', updatedAt: '',
    formSchema: { captureGpsOnSubmit: false, fields: [{ id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 }] } },
};

const outlet = (id: string): SalesEligibleOutlet => ({
  outletId: id, outletCode: `C-${id}`, outletName: `Store ${id}`, zone: null, state: null,
  outletType: null, captureId: null, status: null, currentVersion: null, rejectionReason: null,
  windowState: 'due', canCapture: true,
});

const GUIDE = (brand: string): GuideResolution => ({
  configured: true, month: '2026-12', versionId: 'v1', validFromMonth: '2026-12', status: 'OK', message: null,
  stateLabel: 'Delhi', programmeLabel: 'Unnati', posmType: 'WINDOW',
  slots: [{ slot: 1, fieldId: 'wtk11hn', fieldLabel: 'Photo 1', message: null, alternatives: [],
    expected: { posmType: 'WINDOW', posmLabel: 'Window', brandCode: brand, brandName: brand, imageKey: 'visibility-media/c1/guide/2026-12/w.jpg' } }],
  warnings: [],
});

beforeEach(() => {
  fetchGuide.mockReset();
  getSalesForm.mockReset();
  formGuides.length = 0;
  getSalesMe.mockReset();
  getSalesMe.mockResolvedValue({ success: true, data: {} }); // older API: no visibilityGuideEnabled key
  getSalesForm.mockResolvedValue(SCHEMA);
});
afterEach(() => { vi.useRealTimers(); });

// A fake clock that still ticks in real time (so findBy/waitFor keep working) and lets a test jump past
// the loading-line delay at once instead of sleeping for it.
/** The brand of photo 1 in the guide most recently handed to the (mocked) capture form. */
const formBrand = () => (formGuides.at(-1) as GuideResolution | null | undefined)?.slots?.[0]?.expected.brandName ?? null;
const expectFormBrand = (brand: string) => waitFor(() => expect(formBrand()).toBe(brand));

const useSteppableClock = () => vi.useFakeTimers({ shouldAdvanceTime: true });
const passLoadingDelay = () => act(async () => { vi.advanceTimersByTime(GUIDE_LOADING_DELAY_MS + 100); });

describe('VCSG — rep guide card', () => {
  it('VCSG1 (D2a): an OK guide → no top card / notice above the form; the guide goes to the form (per-photo lines)', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    await waitFor(() => expect(formGuides.at(-1)).toMatchObject({ status: 'OK' }));
    expect(formBrand()).toBe('ADHO');
    expect(screen.queryByText('What to photograph this month')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-expected')).not.toBeInTheDocument();
    expect(fetchGuide).toHaveBeenCalledWith('o1');
  });

  it('VCSG1b (D2a): campaigns active but not on any photo (no rule for the outlet) → "Also valid this month" notice with its photo', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: {
      ...GUIDE('X'), status: 'STATE_NOT_IN_GUIDE', message: 'No guide yet for Goa / TOT', slots: [],
      campaignAlternatives: [{ campaignId: 'c1', name: 'ADHO Abhyanga Snan', brandName: 'ADHO', posmType: null, posmLabel: null, imageKey: null, images: {}, replaceSlot: 1 }],
    } });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const notice = await screen.findByTestId('guide-rep-notice');
    expect(within(notice).getByTestId('guide-banner')).toHaveTextContent('No guide yet for Goa / TOT');
    expect(within(notice).getByTestId('guide-also-c1')).toHaveTextContent(/ADHO Abhyanga Snan — ADHO\s*\(instead of Photo 1\)/);
    const formBtn = await screen.findByRole('button', { name: 'mock-capture' });
    expect(notice.compareDocumentPosition(formBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('VCSG2: "none" → nothing rendered and the form gets no guide', async () => {
    fetchGuide.mockResolvedValue({ kind: 'none' });
    useSteppableClock();
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    await waitFor(() => expect(fetchGuide).toHaveBeenCalled());
    await passLoadingDelay();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card-error')).not.toBeInTheDocument();
    expect(formGuides.every((g) => g == null)).toBe(true);
  });

  it('VCSG3: failure → "Couldn\'t load the guide · Retry"; Retry recovers; the form stays usable', async () => {
    fetchGuide.mockResolvedValueOnce({ kind: 'error', error: 'Network error' });
    fetchGuide.mockResolvedValueOnce({ kind: 'ok', guide: GUIDE('CNO Blue') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const err = await screen.findByTestId('guide-card-error');
    expect(err).toHaveTextContent("Couldn't load the guide");
    expect(screen.getByRole('button', { name: 'mock-capture' })).toBeEnabled();
    fireEvent.click(within(err).getByRole('button', { name: 'Retry loading the guide' }));
    await expectFormBrand('CNO Blue');
    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('guide-card-error')).not.toBeInTheDocument();
  });

  it('VCSG4: loading → a loading line (after the delay) while the form is already usable', async () => {
    fetchGuide.mockReturnValue(new Promise(() => {}));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'mock-capture' })).toBeInTheDocument();
    expect(await screen.findByTestId('guide-card-loading')).toHaveTextContent(/Loading what to photograph/);
  });

  it('VCSG5: outlet switch mid-fetch → the old outlet\'s late answer is discarded', async () => {
    let resolveOld: (v: unknown) => void = () => {};
    fetchGuide.mockImplementation((id: string) => (id === 'o1'
      ? new Promise((r) => { resolveOld = r; })
      : Promise.resolve({ kind: 'ok', guide: GUIDE('NEW') })));
    const { rerender } = render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(fetchGuide).toHaveBeenCalledWith('o1'));
    rerender(<VisibilityCaptureSheet outlet={outlet('o2')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await expectFormBrand('NEW');
    resolveOld({ kind: 'ok', guide: GUIDE('OLD') });
    await new Promise((r) => setTimeout(r, 20));
    expect(formBrand()).toBe('NEW');
  });

  it('VCSG6: a non-OK guide → the amber "No guide yet" banner in the notice above the form', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: { ...GUIDE('X'), status: 'OUTLET_PROGRAMME_MISSING', message: 'No guide yet — this outlet has no programme set', slots: [] } });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const notice = await screen.findByTestId('guide-rep-notice');
    expect(within(notice).getByTestId('guide-banner')).toHaveTextContent('No guide yet — this outlet has no programme set');
  });

  it('VCSG7: readSalesGuide shapes; fetch maps 403/404 → none, 5xx → error', async () => {
    expect(readSalesGuide({ guide: GUIDE('A') })).toMatchObject({ kind: 'ok' });
    expect(readSalesGuide(GUIDE('A'))).toMatchObject({ kind: 'ok' });
    expect(readSalesGuide({ guide: null })).toEqual({ kind: 'none' });
    expect(readSalesGuide(null)).toEqual({ kind: 'none' });
    expect(readSalesGuide({ configured: false })).toEqual({ kind: 'none' });
    expect(readSalesGuide({ something: 1 })).toMatchObject({ kind: 'error' });
    const { fetchSalesOutletGuide: realFetch } = await vi.importActual<typeof import('@/lib/visibility-sales-guide')>('@/lib/visibility-sales-guide');
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      fetchSpy.mockResolvedValueOnce(reply(403, { success: false, error: 'Visibility is not enabled for this tenant.' }));
      expect(await realFetch('o 1')).toEqual({ kind: 'none' });
      expect(String(fetchSpy.mock.calls[0][0])).toBe('/api/visibility/sales/outlets/o%201/guide');
      fetchSpy.mockResolvedValueOnce(reply(403, { success: false, error: 'Visibility photo-approval mode is not active for this tenant.' }));
      expect(await realFetch('o1')).toEqual({ kind: 'none' });
      fetchSpy.mockResolvedValueOnce(reply(403, { success: false, error: 'This outlet is not within your team.' }));
      expect(await realFetch('o1')).toEqual({ kind: 'error', error: 'This outlet is not within your team.' });
      fetchSpy.mockResolvedValueOnce(reply(403, {}));
      expect(await realFetch('o1')).toMatchObject({ kind: 'error' });
      fetchSpy.mockResolvedValueOnce(reply(404, { success: false, error: 'Outlet not found.' }));
      expect(await realFetch('o1')).toEqual({ kind: 'error', error: 'Outlet not found.' });
      fetchSpy.mockResolvedValueOnce(reply(502, { success: false, error: 'Bad gateway' }));
      expect(await realFetch('o1')).toEqual({ kind: 'error', error: 'Bad gateway' });
      fetchSpy.mockResolvedValueOnce(reply(200, { success: true, data: { guide: GUIDE('A') } }));
      expect(await realFetch('o1')).toMatchObject({ kind: 'ok' });
      fetchSpy.mockRejectedValueOnce(new TypeError('offline'));
      expect(await realFetch('o1')).toMatchObject({ kind: 'error' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('VCSG7b: the error card shows the server reason', async () => {
    fetchGuide.mockResolvedValue({ kind: 'error', error: 'This outlet is not within your team.' });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const err = await screen.findByTestId('guide-card-error');
    expect(err).toHaveTextContent("Couldn't load the guide — This outlet is not within your team.");
    expect(within(err).getByRole('button', { name: 'Retry loading the guide' })).toBeInTheDocument();
  });

  it('VCSG8: visibilityGuideEnabled=false → no guide request, no loading line, nothing rendered', async () => {
    getSalesMe.mockResolvedValue({ success: true, data: { visibilityGuideEnabled: false } });
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    useSteppableClock();
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    await waitFor(() => expect(getSalesMe).toHaveBeenCalled());
    await passLoadingDelay();
    expect(fetchGuide).not.toHaveBeenCalled();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card-loading')).not.toBeInTheDocument();
    expect(formGuides.every((g) => g == null)).toBe(true);
  });

  it.each([
    ['true', () => Promise.resolve({ success: true, data: { visibilityGuideEnabled: true } })],
    ['absent', () => Promise.resolve({ success: true, data: {} })],
    ['null', () => Promise.resolve({ success: true, data: { visibilityGuideEnabled: null } })],
    ['failed read', () => Promise.resolve(null)],
  ])('VCSG9: flag %s → the guide is fetched', async (_label, me) => {
    getSalesMe.mockImplementation(me);
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await expectFormBrand('ADHO');
    expect(fetchGuide).toHaveBeenCalledWith('o1');
  });

  it('VCSG10: readGuideEnabledFlag reads the key (top level or under features); anything else → undefined', async () => {
    const { readGuideEnabledFlag } = await vi.importActual<typeof import('@/lib/visibility-sales-guide')>('@/lib/visibility-sales-guide');
    expect(readGuideEnabledFlag({ data: { visibilityGuideEnabled: false } })).toBe(false);
    expect(readGuideEnabledFlag({ data: { features: { visibilityGuideEnabled: true } } })).toBe(true);
    expect(readGuideEnabledFlag({ data: {} })).toBeUndefined();
    expect(readGuideEnabledFlag(null)).toBeUndefined();
    expect(readGuideEnabledFlag({ data: { visibilityGuideEnabled: 'no' } })).toBeUndefined();
  });

  it('VCSG11 (D2a): while the guide loads nothing is reserved (empty, no min-height); the words come after the delay', async () => {
    fetchGuide.mockReturnValue(new Promise(() => {}));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const ph = await screen.findByTestId('guide-card-placeholder');
    expect(ph.className).not.toMatch(/min-h/);
    expect(ph).toBeEmptyDOMElement(); // words only after the delay
    const formBtn = await screen.findByRole('button', { name: 'mock-capture' });
    expect(ph.compareDocumentPosition(formBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByTestId('guide-card-loading')).toBeInTheDocument();
  });

  it('VCSG11b (D2a): the error line reserves no height; a guide-off client renders no placeholder', async () => {
    fetchGuide.mockResolvedValue({ kind: 'error', error: 'Network error' });
    const { unmount } = render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    expect((await screen.findByTestId('guide-card-error')).className).not.toMatch(/min-h/);
    unmount();
    getSalesMe.mockResolvedValue({ success: true, data: { visibilityGuideEnabled: false } });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    await waitFor(() => expect(getSalesMe).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('guide-card-placeholder')).not.toBeInTheDocument();
  });

  it('VCSG12 (D-F6): the shown guide is for last month → on focus it re-fetches silently and says "Guide updated for <month>"', async () => {
    const now = istMonthKey(new Date());
    const [y, m] = now.split('-').map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    fetchGuide.mockResolvedValueOnce({ kind: 'ok', guide: { ...GUIDE('OLD'), month: prev } });
    let release!: (v: unknown) => void;
    fetchGuide.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await expectFormBrand('OLD');
    fireEvent.focus(window);
    await waitFor(() => expect(fetchGuide).toHaveBeenCalledTimes(2));
    // Silent: the old guide stays while the new answer is on its way (no loading flash).
    expect(formBrand()).toBe('OLD');
    expect(screen.queryByTestId('guide-card-loading')).not.toBeInTheDocument();
    release({ kind: 'ok', guide: { ...GUIDE('NEW'), month: now } });
    expect(await screen.findByTestId('guide-card-updated')).toHaveTextContent(`Guide updated for ${MONTHS[m - 1]} ${y}`);
    expect(formBrand()).toBe('NEW');
    // Now current → another focus does not re-fetch.
    fireEvent.focus(window);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchGuide).toHaveBeenCalledTimes(2);
  });

  it('VCSG12b (D-F6): a guide for the current month → focus / visibilitychange never re-fetch', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: { ...GUIDE('ADHO'), month: istMonthKey(new Date()) } });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await expectFormBrand('ADHO');
    fireEvent.focus(window);
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('guide-card-updated')).not.toBeInTheDocument();
  });
});
