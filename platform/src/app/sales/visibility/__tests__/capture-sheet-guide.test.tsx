/// <reference types="vitest/globals" />
/**
 * VCSG — the rep's guide in VisibilityCaptureSheet (VISIBILITY-GUIDE-DESIGN.md §7; D1 display only, D2 shown to the rep,
 * D2a no top card; audit r2: the form shows only once the guide SETTLED — nothing appears / disappears around the
 * camera buttons afterwards).
 *
 * VCSG1: OK guide → one "Loading…" state, then the form + the guide; no notice when every guide photo has its field
 * VCSG1b (audit r2 #8): a guide photo whose field the OUTLET hides + a campaign for no photo → in the notice ABOVE the form
 * VCSG2: "none" → nothing guide-related; the form gets no guide
 * VCSG3 (audit r2 #3): failure → "Couldn't load the guide · Retry" ABOVE the form, no boxes; Retry recovers
 * VCSG4 (audit r2 #4): while settling → role=status aria-live=polite "Loading…", NO form yet; then the whole form
 * VCSG4b: the ~4 s cap → the form shows even if the guide never answers
 * VCSG5: outlet switch mid-fetch → the old outlet's late answer is discarded
 * VCSG6: a non-OK guide → the amber "No guide yet …" banner ABOVE the form
 * VCSG7: readSalesGuide / fetch mapping; VCSG7b: the error shows the server reason
 * VCSG8: /sales/me says off → NO guide request, NO loading wait, form at once (no flash)
 * VCSG9: true / null / failed read → fetched; key ABSENT → treated as off (not fetched)
 * VCSG10: readGuideEnabledFlag; VCSG10b: readGuideEnabledState
 * VCSG11: once shown, the form is never hidden again (a Retry keeps it on screen)
 * VCSG12: D-F6 month rollover → silent re-fetch on focus + "Guide updated for <month>" above the form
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

import { VisibilityCaptureSheet, GUIDE_WAIT_CAP_MS } from '../VisibilityCaptureSheet';
import { istMonthKey } from '@/lib/ist-date';
import { readSalesGuide } from '@/lib/visibility-sales-guide';
import type { SalesEligibleOutlet } from '@/lib/visibility-types';
import type { GuideResolution } from '@/lib/visibility-guide-types';

const SCHEMA = {
  success: true,
  data: { id: 'f1', clientId: 'c1', version: 1, createdAt: '', updatedAt: '',
    formSchema: { captureGpsOnSubmit: false, fields: [{ id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 }] } },
};

const outlet = (id: string, programCategory: string | null = null): SalesEligibleOutlet => ({
  outletId: id, outletCode: `C-${id}`, outletName: `Store ${id}`, zone: null, state: null,
  outletType: null, captureId: null, status: null, currentVersion: null, rejectionReason: null,
  windowState: 'due', canCapture: true, programCategory,
} as SalesEligibleOutlet);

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
  getSalesMe.mockResolvedValue({ success: true, data: { visibilityGuideEnabled: true } });
  getSalesForm.mockResolvedValue(SCHEMA);
});
afterEach(() => { vi.useRealTimers(); });

/** The brand of photo 1 in the guide most recently handed to the (mocked) capture form. */
const formBrand = () => (formGuides.at(-1) as GuideResolution | null | undefined)?.slots?.[0]?.expected.brandName ?? null;
const expectFormBrand = (brand: string) => waitFor(() => expect(formBrand()).toBe(brand));
const useSteppableClock = () => vi.useFakeTimers({ shouldAdvanceTime: true });

describe('VCSG — rep guide in the capture sheet', () => {
  it('VCSG1: OK guide → the form with the guide; no notice when every guide photo has its field', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    expect(formBrand()).toBe('ADHO'); // the FIRST render of the form already has the guide
    expect(formGuides.every((g) => g != null)).toBe(true);
    expect(screen.queryByText('What to photograph this month')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('capture-form-loading')).not.toBeInTheDocument();
    expect(fetchGuide).toHaveBeenCalledWith('o1');
  });

  it('VCSG1b (audit r2 #8): a photo the OUTLET hides + an unplaced campaign → in the notice ABOVE the form', async () => {
    getSalesForm.mockResolvedValue({ ...SCHEMA, data: { ...SCHEMA.data, formSchema: { captureGpsOnSubmit: false, fields: [
      { id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 },
      { id: 'np9d0cc', type: 'CAMERA', label: 'Photo 2', required: false, order: 1, visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
    ] } } });
    const g = GUIDE('ADHO');
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: {
      ...g,
      slots: [...g.slots, { ...g.slots[0], slot: 2, fieldId: 'np9d0cc', fieldLabel: null,
        expected: { ...g.slots[0].expected, brandCode: 'CNO', brandName: 'CNO Blue' } }],
      campaignAlternatives: [{ campaignId: 'c9', name: 'Holi', brandName: 'ADHO', posmType: 'WINDOW', posmLabel: 'Window', imageKey: null, images: {}, replaceSlot: 3 }],
    } });
    render(<VisibilityCaptureSheet outlet={outlet('o1', 'Elite')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const notice = await screen.findByTestId('guide-rep-notice');
    expect(within(notice).getByTestId('guide-hidden-slot-2')).toHaveTextContent('Photo 2 (not on this form for this outlet)');
    expect(within(notice).getByTestId('guide-hidden-slot-2')).toHaveTextContent('Window — CNO Blue');
    expect(within(notice).getByTestId('guide-unplaceable-c9')).toHaveTextContent("Holi can replace Photo 3 — this outlet's guide has 2 photos, so it doesn't apply here.");
    const formBtn = screen.getByRole('button', { name: 'mock-capture' });
    expect(notice.compareDocumentPosition(formBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('VCSG1c (audit r2 #8): the same photo is NOT listed when the outlet shows it (Privilege)', async () => {
    getSalesForm.mockResolvedValue({ ...SCHEMA, data: { ...SCHEMA.data, formSchema: { captureGpsOnSubmit: false, fields: [
      { id: 'wtk11hn', type: 'CAMERA', label: 'Photo 1', required: true, order: 0 },
      { id: 'np9d0cc', type: 'CAMERA', label: 'Photo 2', required: false, order: 1, visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
    ] } } });
    const g = GUIDE('ADHO');
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: { ...g, slots: [...g.slots, { ...g.slots[0], slot: 2, fieldId: 'np9d0cc' }] } });
    render(<VisibilityCaptureSheet outlet={outlet('o1', 'Privilege')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
  });

  it('VCSG2: "none" → nothing guide-related; the form gets no guide', async () => {
    fetchGuide.mockResolvedValue({ kind: 'none' });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guide-card-error')).not.toBeInTheDocument();
    expect(formGuides.every((g) => g == null)).toBe(true);
  });

  it('VCSG3 (audit r2 #3): failure → "Couldn\'t load the guide · Retry" above the form, no guide boxes; Retry recovers', async () => {
    fetchGuide.mockResolvedValueOnce({ kind: 'error', error: 'Network error' });
    fetchGuide.mockResolvedValueOnce({ kind: 'ok', guide: GUIDE('CNO Blue') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const err = await screen.findByTestId('guide-card-error');
    expect(err).toHaveTextContent("Couldn't load the guide");
    const formBtn = screen.getByRole('button', { name: 'mock-capture' });
    expect(err.compareDocumentPosition(formBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(formBtn).toBeEnabled();
    expect(formGuides.at(-1)).toBeNull(); // no boxes
    fireEvent.click(within(err).getByRole('button', { name: 'Retry loading the guide' }));
    await expectFormBrand('CNO Blue');
    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('guide-card-error')).not.toBeInTheDocument();
  });

  it('VCSG4 (audit r2 #4): while the guide settles → one "Loading…" status (polite), no form; then the whole form', async () => {
    let release!: (v: unknown) => void;
    fetchGuide.mockImplementation(() => new Promise((r) => { release = r; }));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(fetchGuide).toHaveBeenCalled());
    const loading = await screen.findByTestId('capture-form-loading');
    expect(loading).toHaveAttribute('role', 'status');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveTextContent('Loading…');
    expect(screen.queryByRole('button', { name: 'mock-capture' })).not.toBeInTheDocument();
    release({ kind: 'ok', guide: GUIDE('ADHO') });
    await screen.findByRole('button', { name: 'mock-capture' });
    expect(formGuides.every((g) => g != null)).toBe(true); // never rendered without its guide
    expect(screen.queryByTestId('capture-form-loading')).not.toBeInTheDocument();
  });

  it('VCSG4b: the guide never answers → after the ~4 s cap the form shows anyway', async () => {
    useSteppableClock();
    fetchGuide.mockReturnValue(new Promise(() => {}));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByTestId('capture-form-loading');
    expect(GUIDE_WAIT_CAP_MS).toBe(4000);
    await act(async () => { vi.advanceTimersByTime(GUIDE_WAIT_CAP_MS + 50); });
    expect(await screen.findByRole('button', { name: 'mock-capture' })).toBeInTheDocument();
    expect(formGuides.at(-1)).toBeNull();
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

  it('VCSG6: a non-OK guide → the amber "No guide yet" banner ABOVE the form', async () => {
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: { ...GUIDE('X'), status: 'OUTLET_PROGRAMME_MISSING', message: 'No guide yet — this outlet has no programme set', slots: [] } });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const banner = await screen.findByTestId('guide-banner');
    expect(banner).toHaveTextContent('No guide yet — this outlet has no programme set');
    const formBtn = screen.getByRole('button', { name: 'mock-capture' });
    expect(banner.compareDocumentPosition(formBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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


  it('VCSG8: /sales/me says off → no guide request, no loading wait, the form at once', async () => {
    getSalesMe.mockResolvedValue({ success: true, data: { visibilityGuideEnabled: false } });
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchGuide).not.toHaveBeenCalled();
    expect(screen.queryByTestId('guide-rep-notice')).not.toBeInTheDocument();
    expect(formGuides.every((g) => g == null)).toBe(true);
  });

  it.each([
    ['true', () => Promise.resolve({ success: true, data: { visibilityGuideEnabled: true } })],
    ['null (server could not tell)', () => Promise.resolve({ success: true, data: { visibilityGuideEnabled: null } })],
    ['failed read', () => Promise.resolve(null)],
  ])('VCSG9: flag %s → the guide is fetched', async (_label, me) => {
    getSalesMe.mockImplementation(me);
    fetchGuide.mockResolvedValue({ kind: 'ok', guide: GUIDE('ADHO') });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await expectFormBrand('ADHO');
    expect(fetchGuide).toHaveBeenCalledWith('o1');
  });

  it('VCSG9b (audit r2): key ABSENT (older API / non-guide client) → treated as off: not fetched, no wait', async () => {
    getSalesMe.mockResolvedValue({ success: true, data: {} });
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'mock-capture' });
    expect(fetchGuide).not.toHaveBeenCalled();
  });

  it('VCSG10: readGuideEnabledFlag reads the key (top level or under features); anything else → undefined', async () => {
    const { readGuideEnabledFlag } = await vi.importActual<typeof import('@/lib/visibility-sales-guide')>('@/lib/visibility-sales-guide');
    expect(readGuideEnabledFlag({ data: { visibilityGuideEnabled: false } })).toBe(false);
    expect(readGuideEnabledFlag({ data: { features: { visibilityGuideEnabled: true } } })).toBe(true);
    expect(readGuideEnabledFlag({ data: {} })).toBeUndefined();
    expect(readGuideEnabledFlag(null)).toBeUndefined();
    expect(readGuideEnabledFlag({ data: { visibilityGuideEnabled: 'no' } })).toBeUndefined();
  });


  it('VCSG10b: readGuideEnabledState — true → on; false / absent / non-boolean → off; null / failed read → unknown', async () => {
    const { readGuideEnabledState } = await vi.importActual<typeof import('@/lib/visibility-sales-guide')>('@/lib/visibility-sales-guide');
    expect(readGuideEnabledState({ success: true, data: { visibilityGuideEnabled: true } })).toBe('on');
    expect(readGuideEnabledState({ success: true, data: { features: { visibilityGuideEnabled: true } } })).toBe('on');
    expect(readGuideEnabledState({ success: true, data: { visibilityGuideEnabled: false } })).toBe('off');
    expect(readGuideEnabledState({ success: true, data: {} })).toBe('off');
    expect(readGuideEnabledState({ success: true, data: { visibilityGuideEnabled: 'no' } })).toBe('off');
    expect(readGuideEnabledState({ success: true, data: { visibilityGuideEnabled: null } })).toBe('unknown');
    expect(readGuideEnabledState(null)).toBe('unknown');
    expect(readGuideEnabledState({ success: false, error: 'x' })).toBe('unknown');
  });

  it('VCSG11: once shown, the form stays — a Retry after a failure never hides it again', async () => {
    let release!: (v: unknown) => void;
    fetchGuide.mockResolvedValueOnce({ kind: 'error', error: 'Network error' });
    fetchGuide.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    render(<VisibilityCaptureSheet outlet={outlet('o1')} onCaptured={vi.fn()} onClose={vi.fn()} />);
    const err = await screen.findByTestId('guide-card-error');
    fireEvent.click(within(err).getByRole('button', { name: 'Retry loading the guide' }));
    await waitFor(() => expect(fetchGuide).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'mock-capture' })).toBeInTheDocument();
    expect(screen.queryByTestId('capture-form-loading')).not.toBeInTheDocument();
    release({ kind: 'ok', guide: GUIDE('ADHO') });
    await expectFormBrand('ADHO');
  });

  it('VCSG12 (D-F6): last month\'s guide → on focus it re-fetches silently and says "Guide updated for <month>" above the form', async () => {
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
    // Silent: the old guide and the form stay while the new answer is on its way.
    expect(formBrand()).toBe('OLD');
    expect(screen.queryByTestId('capture-form-loading')).not.toBeInTheDocument();
    release({ kind: 'ok', guide: { ...GUIDE('NEW'), month: now } });
    const updated = await screen.findByTestId('guide-card-updated');
    expect(updated).toHaveTextContent(`Guide updated for ${MONTHS[m - 1]} ${y}`);
    expect(updated.compareDocumentPosition(screen.getByRole('button', { name: 'mock-capture' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(formBrand()).toBe('NEW');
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
