// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * lib/visibility-guide — the API client's URLs / bodies / 409 detection and the editor's pure helpers
 * (VISIBILITY-GUIDE-DESIGN.md §2 / §3 / §4).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  brandCodeFromName,
  campaignOverlaps,
  cleanGuideGrid,
  duplicateGuideStates,
  guideSaveProblems,
  isGuideConflict,
  monthLabel,
  normGuideValue,
  unmappedGuideStates,
  validateGuideGrid,
  versionForMonth,
  visibilityGuideApi,
} from '@/lib/visibility-guide';
import { DEFAULT_GUIDE_POSM_TYPES, GUIDE_CONFLICT_MESSAGE, type VisibilityGuideGrid } from '@/lib/visibility-guide-types';

function grid(over: Partial<VisibilityGuideGrid> = {}): VisibilityGuideGrid {
  return {
    brands: [{ code: 'ADHO', name: 'ADHO' }, { code: 'CNO_BLUE', name: 'CNO Blue' }],
    posmTypes: DEFAULT_GUIDE_POSM_TYPES,
    images: {},
    programmeRules: [
      { id: 'priv', programName: 'SAMT', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 },
      { id: 'unn', subProgram: 'Unnati', label: 'Unnati', posmType: 'WINDOW', photoCount: 1 },
    ],
    stateRows: [
      { label: 'UP + UK', zone: 'North', outletStates: ['Uttar Pradesh', 'Uttarakhand'], brands: { priv: ['ADHO', 'CNO_BLUE'], unn: ['ADHO'] } },
    ],
    ...over,
  };
}

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    text: async () => JSON.stringify(body),
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('visibilityGuideApi', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('saveVersion PUTs the grid + expectedUpdatedAt to /api/visibility/guide/versions/:id', async () => {
    const f = mockFetch(200, { success: true, data: { id: 'v1' } });
    await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: '2026-11-29T00:00:00.000Z' });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/visibility/guide/versions/v1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body)).expectedUpdatedAt).toBe('2026-11-29T00:00:00.000Z');
  });

  it('a 409 is detected as a conflict', async () => {
    mockFetch(409, { success: false, error: GUIDE_CONFLICT_MESSAGE });
    const res = await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: 'x' });
    expect(isGuideConflict(res)).toBe(true);
    expect(isGuideConflict({ success: false, error: 'Bad', status: 400 })).toBe(false);
  });

  it('preview drops empty params; outlet-values passes versionId', async () => {
    const f = mockFetch(200, { success: true, data: {} });
    await visibilityGuideApi.preview({ state: 'Bihar', programName: '', subProgram: 'Elite', month: '2026-12' });
    expect(f.mock.calls[0][0]).toBe('/api/visibility/guide/preview?state=Bihar&subProgram=Elite&month=2026-12');
    await visibilityGuideApi.getOutletValues('v 1');
    expect(f.mock.calls[1][0]).toBe('/api/visibility/guide/outlet-values?versionId=v%201');
  });

  it('uploadMedia posts multipart `file` only', async () => {
    const f = vi.fn(async (_u: string, _i: RequestInit) => ({ ok: true, status: 200, json: async () => ({ success: true, data: { key: 'k' } }) }));
    vi.stubGlobal('fetch', f);
    const res = await visibilityGuideApi.uploadMedia(new Blob(['x'], { type: 'image/jpeg' }), 'a.jpg');
    expect(res.success).toBe(true);
    expect(f.mock.calls[0][0]).toBe('/api/visibility/guide/media');
    const body = f.mock.calls[0][1].body as FormData;
    expect([...body.keys()]).toEqual(['file']);
  });

  it('setEnabled always sends expectedUpdatedAt (null when no guide row existed)', async () => {
    const f = mockFetch(200, { success: true, data: { enabled: true, updatedAt: 'x' } });
    await visibilityGuideApi.setEnabled(true, null);
    expect(JSON.parse(String((f.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ enabled: true, expectedUpdatedAt: null });
  });

  it('endCampaign = PUT { endNow, expectedUpdatedAt }', async () => {
    const f = mockFetch(200, { success: true, data: {} });
    await visibilityGuideApi.endCampaign('c1', 'T');
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/visibility/guide/campaigns/c1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ endNow: true, expectedUpdatedAt: 'T' });
  });

  it('guideSaveProblems reads details.errors from a grid-validation 400 (preferred over the message)', async () => {
    mockFetch(400, {
      success: false,
      error: 'The guide has 2 problem(s): a | b',
      details: { errors: ['Row "WB": pick a brand for photo 2', 'Brand "X" is not in the brand list'] },
    });
    const res = await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: 'x' });
    expect(res.success).toBe(false);
    expect(!res.success && res.status).toBe(400);
    expect(guideSaveProblems(res)).toEqual(['Row "WB": pick a brand for photo 2', 'Brand "X" is not in the brand list']);
  });

  it('saveVersion success returns the envelope; a network drop is a failure with no status', async () => {
    mockFetch(200, { success: true, data: { id: 'v1' } });
    expect(await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: 'x' })).toEqual({ success: true, data: { id: 'v1' } });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const res = await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: 'x' });
    expect(res).toEqual({ success: false, error: 'offline' });
  });

  it('guideSaveProblems falls back to splitting the joined message', async () => {
    mockFetch(400, { success: false, error: 'The guide has 2 problem(s): Row "WB": pick a brand | Brand "X" unknown' });
    const res = await visibilityGuideApi.saveVersion('v1', { grid: grid(), expectedUpdatedAt: 'x' });
    expect(guideSaveProblems(res)).toEqual(['Row "WB": pick a brand', 'Brand "X" unknown']);
    expect(guideSaveProblems({ success: false, error: 'This version is locked — copy it to a new version' })).toEqual([]);
  });
});

describe('pure helpers', () => {
  it('monthLabel / normGuideValue', () => {
    expect(monthLabel('2026-12')).toBe('Dec 2026');
    expect(monthLabel('bad')).toBe('bad');
    expect(normGuideValue('  Jammu &  Kashmir ')).toBe(normGuideValue('jammu and kashmir'));
  });

  it('versionForMonth picks the greatest validFromMonth <= month', () => {
    const vs = [{ validFromMonth: '2026-12' }, { validFromMonth: '2027-03' }];
    expect(versionForMonth(vs, '2026-11')).toBeNull();
    expect(versionForMonth(vs, '2027-02')?.validFromMonth).toBe('2026-12');
    expect(versionForMonth(vs, '2027-03')?.validFromMonth).toBe('2027-03');
  });

  it('brandCodeFromName is stable + unique', () => {
    expect(brandCodeFromName('CNO Blue', [])).toBe('CNO_BLUE');
    expect(brandCodeFromName('CNO Blue', ['CNO_BLUE'])).toBe('CNO_BLUE_2');
  });

  it('a valid grid has no errors', () => {
    expect(validateGuideGrid(grid())).toEqual([]);
  });

  it('duplicate states across rows (normalised) block the save', () => {
    const g = grid({
      stateRows: [
        { label: 'HP + JK', outletStates: ['Jammu & Kashmir'], brands: {} },
        { label: 'JK', outletStates: ['jammu and kashmir'], brands: {} },
      ],
    });
    expect(duplicateGuideStates(g).size).toBe(1);
    expect(validateGuideGrid(g).join(' ')).toMatch(/more than one row \(HP \+ JK, JK\)/);
  });

  it('a partially-set rule, a removed brand, an empty row and a duplicate rule are reported', () => {
    const g = grid({
      programmeRules: [
        ...grid().programmeRules,
        { id: 'dup', programName: 'samt', subProgram: ' privilege ', label: 'Dup', posmType: 'SELF_TALKER', photoCount: 1 },
      ],
      stateRows: [
        { label: 'Bihar', outletStates: ['Bihar'], brands: { priv: ['ADHO', ''], unn: ['GONE'] } },
        { label: '', outletStates: [], brands: {} },
      ],
    });
    const errs = validateGuideGrid(g).join('\n');
    expect(errs).toMatch(/Bihar · SAMT Privilege: pick a brand for photo 2/);
    expect(errs).toMatch(/Bihar · Unnati: photo 1 uses a brand that was removed/);
    expect(errs).toMatch(/Row 2: give the row a name/);
    expect(errs).toMatch(/pick at least one outlet state/);
    expect(errs).toMatch(/Dup matches the same outlets as SAMT Privilege/);
  });

  it('cleanGuideGrid drops all-"Not set" rules from a row (= not configured) and empty slot mapping', () => {
    const g = cleanGuideGrid(grid({
      stateRows: [{ label: ' WB ', zone: ' ', outletStates: ['West Bengal'], brands: { priv: ['', ''], unn: ['ADHO'] } }],
      slotFieldIds: ['', ''],
    }));
    expect(g.stateRows[0].brands).toEqual({ unn: ['ADHO'] });
    expect(g.stateRows[0].label).toBe('WB');
    expect(g.stateRows[0].zone).toBeUndefined();
    expect(g.slotFieldIds).toBeUndefined();
  });

  it('unmappedGuideStates lists in-scope states no row covers', () => {
    const states = [{ value: 'Uttar Pradesh', outlets: 10 }, { value: 'Ladakh', outlets: 2 }];
    expect(unmappedGuideStates(states, grid())).toEqual([{ value: 'Ladakh', outlets: 2 }]);
  });

  it('campaignOverlaps: month ∩ state ∩ sub-programme (empty = all); archived ignored', () => {
    const base = { states: [] as string[], subPrograms: [] as string[], archivedAt: null as string | null };
    const out = campaignOverlaps([
      { ...base, id: 'a', name: 'A', startMonth: '2026-12', endMonth: '2027-01' },
      { ...base, id: 'b', name: 'B', startMonth: '2027-01', endMonth: '2027-02', states: ['Bihar'] },
      { ...base, id: 'c', name: 'C', startMonth: '2027-03', endMonth: '2027-03' },
      { ...base, id: 'd', name: 'D', startMonth: '2026-12', endMonth: '2027-12', archivedAt: '2026-11-01' },
    ]);
    expect(out.get('a')).toEqual(['B']);
    expect(out.get('b')).toEqual(['A']);
    expect(out.has('c')).toBe(false);
    expect(out.has('d')).toBe(false);
  });
});

describe('isGuideConflict — expected-identity refusal is not a guide conflict', () => {
  it('a 409 SESSION_IDENTITY_CHANGED (another sign-in) is NOT "someone else saved first"', () => {
    expect(isGuideConflict({ success: false, error: 'x', status: 409, identityChanged: true, code: 'SESSION_IDENTITY_CHANGED' })).toBe(false);
    expect(isGuideConflict({ success: false, error: 'x', status: 409 })).toBe(true);
  });
});
