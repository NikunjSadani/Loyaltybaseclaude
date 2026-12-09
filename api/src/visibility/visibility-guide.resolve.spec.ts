/**
 * Visibility Guide resolver + grid validator (VISIBILITY-GUIDE-DESIGN.md §3 / §2 / §9 "Helper" + "Validation").
 * Fixture = the Bajaj seed (§6): Unnati → Window×1, SAMT Elite → Self Talker×1, SAMT Privilege → Self Talker×2.
 * Months are computed relative to now (never a hard-coded future date).
 */
import {
  activeGuideCampaigns,
  campaignAppliesToSlot,
  campaignReplaceSlot,
  formatGuideMonth,
  guideImageKey,
  isGuideMediaKey,
  normalizeGuideText,
  outletProgrammeText,
  pickGuideVersion,
  resolveExpectedPosm,
  validateGuideGrid,
} from './visibility-guide.resolve';
import type {
  GuideCampaignInput,
  GuidePhotoFieldInput,
  GuideVersionInput,
  VisibilityGuideGrid,
} from './visibility-guide.types';
import { GUIDE_STATUSES } from './visibility-guide.types';

function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const NOW = new Date();
const M0 = `${NOW.getUTCFullYear()}-${String(NOW.getUTCMonth() + 1).padStart(2, '0')}`;
const M1 = addMonths(M0, 1);
const M2 = addMonths(M0, 2);
const M3 = addMonths(M0, 3);
const PREV = addMonths(M0, -1);

const CLIENT = 'bajaj';
const img = (n: string) => `visibility-media/${CLIENT}/guide/${M0}/${n}`;

function bajajGrid(): VisibilityGuideGrid {
  return {
    brands: [
      { code: 'ADHO', name: 'ADHO' },
      { code: 'CNO_BLUE', name: 'CNO Blue' },
      { code: 'CNO_GREEN', name: 'CNO Green' },
    ],
    posmTypes: [
      { code: 'WINDOW', label: 'Window' },
      { code: 'SELF_TALKER', label: 'Self Talker' },
    ],
    images: {
      'ADHO|WINDOW': img('image1'),
      'ADHO|SELF_TALKER': img('image2'),
      'CNO_BLUE|WINDOW': img('image5'),
      'CNO_BLUE|SELF_TALKER': img('image6'),
      'CNO_GREEN|WINDOW': img('image7'),
      // CNO_GREEN|SELF_TALKER deliberately absent (D7)
    },
    programmeRules: [
      { id: 'unnati', programName: 'Unnati', subProgram: 'Unnati', label: 'Unnati', posmType: 'WINDOW', photoCount: 1 },
      { id: 'elite', programName: 'SAMT', subProgram: 'Elite', label: 'SAMT Elite', posmType: 'SELF_TALKER', photoCount: 1 },
      { id: 'priv', programName: 'SAMT', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 },
    ],
    stateRows: [
      {
        label: 'UP + UK',
        zone: 'North',
        outletStates: ['Uttar Pradesh', 'Uttarakhand'],
        brands: { unnati: ['ADHO'], elite: ['ADHO'], priv: ['ADHO', 'CNO_BLUE'] },
      },
      {
        label: 'HP + JK',
        zone: 'North',
        outletStates: ['Himachal Pradesh', 'Jammu & Kashmir'],
        brands: { unnati: ['ADHO'], elite: ['ADHO'], priv: ['ADHO', 'CNO_BLUE'] },
      },
      {
        label: 'WB',
        zone: 'East',
        outletStates: ['West Bengal'],
        brands: { unnati: ['CNO_GREEN'], elite: ['CNO_GREEN'], priv: ['ADHO', 'CNO_GREEN'] },
      },
      {
        label: 'MH',
        zone: 'West',
        outletStates: ['Maharashtra'],
        brands: { unnati: ['CNO_BLUE'] }, // elite + priv not configured for this row
      },
    ],
    slotFieldIds: ['wtk11hn', 'np9d0cc'],
  };
}

const V1: GuideVersionInput = { id: 'v1', validFromMonth: M0, grid: bajajGrid() };
const P1: GuidePhotoFieldInput = { id: 'wtk11hn', label: 'Photo 1' };
const P2: GuidePhotoFieldInput = { id: 'np9d0cc', label: 'Photo 2' };
const priv = { state: 'Uttar Pradesh', programName: 'SAMT', programCategory: 'Privilege' };
const elite = { state: 'Uttar Pradesh', programName: 'SAMT', programCategory: 'Elite' };
const unnati = { state: 'West Bengal', programName: 'Unnati', programCategory: 'Unnati' };

function campaign(over: Partial<GuideCampaignInput> = {}): GuideCampaignInput {
  return {
    id: 'c1',
    name: 'Festive',
    brandCode: 'FEST',
    brandLabel: 'Festive Pack',
    startMonth: M0,
    endMonth: M1,
    states: [],
    subPrograms: [],
    images: { WINDOW: img('festw'), SELF_TALKER: img('fests') },
    archivedAt: null,
    ...over,
  };
}

describe('helpers', () => {
  it('normalizeGuideText: trim, case, collapse spaces, & ≡ and', () => {
    expect(normalizeGuideText('  Jammu  &  Kashmir ')).toBe('jammu and kashmir');
    expect(normalizeGuideText('JAMMU AND KASHMIR')).toBe('jammu and kashmir');
    expect(normalizeGuideText('Jammu&Kashmir')).toBe('jammu and kashmir');
    expect(normalizeGuideText(null)).toBe('');
    expect(normalizeGuideText(undefined)).toBe('');
  });

  it('formatGuideMonth', () => {
    expect(formatGuideMonth('2026-12')).toBe('Dec 2026');
    expect(formatGuideMonth('2027-01')).toBe('Jan 2027');
    expect(formatGuideMonth('bad')).toBe('bad');
  });

  it('guideImageKey', () => {
    expect(guideImageKey('ADHO', 'WINDOW')).toBe('ADHO|WINDOW');
  });

  it('isGuideMediaKey: only this client’s guide folder, safe segments', () => {
    expect(isGuideMediaKey(`visibility-media/bajaj/guide/${M0}/abc-123.jpg`, 'bajaj')).toBe(true);
    expect(isGuideMediaKey(`visibility-media/deoleo/guide/${M0}/abc`, 'bajaj')).toBe(false);
    expect(isGuideMediaKey(`visibility-media/bajaj/${M0}/abc`, 'bajaj')).toBe(false); // a capture photo
    expect(isGuideMediaKey('visibility-media/bajaj/guide/', 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media/bajaj/guide/../2026-11/x', 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media/bajaj/guide/a//b', 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media/bajaj/guide/a\\b', 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media/bajajX/guide/a', 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media/b.j/guide/a', 'bxj')).toBe(false); // clientId is not a regex
    expect(isGuideMediaKey(42, 'bajaj')).toBe(false);
    expect(isGuideMediaKey('visibility-media//guide/a', '')).toBe(false);
  });

  it('pickGuideVersion: greatest validFromMonth <= month, ignores malformed', () => {
    const vs = [
      { id: 'a', validFromMonth: M0 },
      { id: 'c', validFromMonth: M2 },
      { id: 'b', validFromMonth: M1 },
      { id: 'x', validFromMonth: 'garbage' },
    ];
    expect(pickGuideVersion(vs, PREV)).toBeNull();
    expect(pickGuideVersion(vs, M0)?.id).toBe('a');
    expect(pickGuideVersion(vs, M1)?.id).toBe('b');
    expect(pickGuideVersion(vs, M2)?.id).toBe('c');
    expect(pickGuideVersion(vs, M3)?.id).toBe('c');
    expect(pickGuideVersion([], M0)).toBeNull();
  });
});

describe('resolveExpectedPosm — OK paths (Bajaj seed)', () => {
  it('SAMT Privilege → Self Talker × 2: slot 1 ADHO / slot 2 CNO Blue, mapped by slotFieldIds', () => {
    const r = resolveExpectedPosm([V1], [], priv, M0, [P1, P2]);
    expect(r).toEqual({
      configured: true,
      month: M0,
      versionId: 'v1',
      validFromMonth: M0,
      status: 'OK',
      message: null,
      stateLabel: 'UP + UK',
      programmeLabel: 'SAMT Privilege',
      posmType: 'SELF_TALKER',
      slots: [
        {
          slot: 1,
          fieldId: 'wtk11hn',
          fieldLabel: 'Photo 1',
          expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'ADHO', brandName: 'ADHO', imageKey: img('image2') },
          alternatives: [],
          message: null,
        },
        {
          slot: 2,
          fieldId: 'np9d0cc',
          fieldLabel: 'Photo 2',
          expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: 'CNO_BLUE', brandName: 'CNO Blue', imageKey: img('image6') },
          alternatives: [],
          message: null,
        },
      ],
      warnings: [],
      campaignAlternatives: [],
    });
  });

  it('SAMT Elite → Self Talker × 1', () => {
    const r = resolveExpectedPosm([V1], [], elite, M0, [P1]);
    expect(r.status).toBe('OK');
    expect(r.programmeLabel).toBe('SAMT Elite');
    expect(r.slots).toHaveLength(1);
    expect(r.slots[0]).toMatchObject({ fieldId: 'wtk11hn', expected: { posmLabel: 'Self Talker', brandName: 'ADHO' } });
    expect(r.warnings).toEqual([]);
  });

  it('Unnati → Window × 1 (CNO Green in WB, with its Window image)', () => {
    const r = resolveExpectedPosm([V1], [], unnati, M0, [P1]);
    expect(r.status).toBe('OK');
    expect(r.posmType).toBe('WINDOW');
    expect(r.slots[0].expected).toEqual({
      posmType: 'WINDOW',
      posmLabel: 'Window',
      brandCode: 'CNO_GREEN',
      brandName: 'CNO Green',
      imageKey: img('image7'),
    });
  });

  it('D7: missing reference image → imageKey null, still OK', () => {
    const r = resolveExpectedPosm([V1], [], { ...priv, state: 'West Bengal' }, M0, [P1, P2]);
    expect(r.status).toBe('OK');
    expect(r.slots[0].expected).toMatchObject({ brandCode: 'ADHO', imageKey: img('image2') });
    expect(r.slots[1].expected).toMatchObject({ brandCode: 'CNO_GREEN', brandName: 'CNO Green', imageKey: null });
  });

  it('D7: empty-string image value is treated as missing', () => {
    const grid = { ...bajajGrid(), images: { 'ADHO|SELF_TALKER': '' } };
    const r = resolveExpectedPosm([{ id: 'v', validFromMonth: M0, grid }], [], elite, M0, [P1]);
    expect(r.slots[0].expected.imageKey).toBeNull();
  });

  it('state normalisation: case, spaces, & ≡ and', () => {
    for (const state of ['  uttar   PRADESH ', 'Jammu and Kashmir', 'JAMMU & KASHMIR', 'jammu&kashmir']) {
      const r = resolveExpectedPosm([V1], [], { ...elite, state }, M0, [P1]);
      expect(r.status).toBe('OK');
    }
    expect(resolveExpectedPosm([V1], [], { ...elite, state: 'Jammu and Kashmir' }, M0, [P1]).stateLabel).toBe('HP + JK');
  });

  it('programme normalisation: sub-programme + programme name are case/space-insensitive', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'Uttar Pradesh', programName: ' samt ', programCategory: 'PRIVILEGE' }, M0, [P1, P2]);
    expect(r.status).toBe('OK');
    expect(r.programmeLabel).toBe('SAMT Privilege');
  });
});

describe('resolveExpectedPosm — version by month', () => {
  const v2grid = bajajGrid();
  v2grid.stateRows[0].brands.elite = ['CNO_BLUE'];
  const V2: GuideVersionInput = { id: 'v2', validFromMonth: M2, grid: v2grid };

  it('uses the latest version starting on or before the month; future versions do not leak back', () => {
    expect(resolveExpectedPosm([V2, V1], [], elite, M0, [P1]).versionId).toBe('v1');
    expect(resolveExpectedPosm([V2, V1], [], elite, M1, [P1]).slots[0].expected.brandCode).toBe('ADHO');
    const r = resolveExpectedPosm([V1, V2], [], elite, M3, [P1]);
    expect(r.versionId).toBe('v2');
    expect(r.validFromMonth).toBe(M2);
    expect(r.slots[0].expected.brandCode).toBe('CNO_BLUE');
  });

  it('NO_VERSION before the first version, naming when the guide starts', () => {
    const r = resolveExpectedPosm([V2, V1], [], elite, PREV, [P1]);
    expect(r.status).toBe('NO_VERSION');
    expect(r.message).toBe(`No guide yet for ${formatGuideMonth(PREV)} (guide starts ${formatGuideMonth(M0)})`);
    expect(r).toMatchObject({ versionId: null, validFromMonth: null, slots: [], warnings: [], stateLabel: null });
  });

  it('NO_VERSION with no versions at all', () => {
    const r = resolveExpectedPosm([], [], elite, M0, [P1]);
    expect(r.status).toBe('NO_VERSION');
    expect(r.message).toBe(`No guide yet for ${formatGuideMonth(M0)}`);
  });

  it('literal Dec 2026 example from the spec (D8)', () => {
    const r = resolveExpectedPosm([{ id: 'd', validFromMonth: '2026-12', grid: bajajGrid() }], [], elite, '2026-11', [P1]);
    expect(r.message).toBe('No guide yet for Nov 2026 (guide starts Dec 2026)');
  });

  it('throws on a malformed month (programmer error)', () => {
    expect(() => resolveExpectedPosm([V1], [], elite, '2026-13', [P1])).toThrow(/Invalid guide month/);
    expect(() => resolveExpectedPosm([V1], [], elite, '2026-11-P1', [P1])).toThrow(/Invalid guide month/);
  });
});

describe('resolveExpectedPosm — every non-OK status, plain words', () => {
  it('OUTLET_STATE_MISSING (null / blank)', () => {
    for (const state of [null, undefined, '   ']) {
      const r = resolveExpectedPosm([V1], [], { ...elite, state }, M0, [P1]);
      expect(r.status).toBe('OUTLET_STATE_MISSING');
      expect(r.message).toBe('No guide yet — this outlet has no state set');
      expect(r.slots).toEqual([]);
      expect(r.versionId).toBe('v1');
    }
  });

  it('STATE_NOT_IN_GUIDE names the outlet state + programme', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'Kerala', programName: 'TOT', programCategory: 'TOT' }, M0, [P1]);
    expect(r.status).toBe('STATE_NOT_IN_GUIDE');
    expect(r.message).toBe('No guide yet for Kerala / TOT');
    expect(r.stateLabel).toBeNull();
    const r2 = resolveExpectedPosm([V1], [], { state: 'Kerala', programName: null, programCategory: null }, M0, [P1]);
    expect(r2.message).toBe('No guide yet for Kerala');
  });

  it('OUTLET_PROGRAMME_MISSING (no sub-programme)', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'West Bengal', programName: 'TOT', programCategory: ' ' }, M0, [P1]);
    expect(r.status).toBe('OUTLET_PROGRAMME_MISSING');
    expect(r.message).toBe('No guide yet for West Bengal — this outlet has no sub-programme set');
    expect(r.stateLabel).toBe('WB');
  });

  it('staging 2026-11-30: a sub-programme that already names the programme reads once ("Unnati Lite", never "Unnati Unnati Lite")', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'Maharashtra', programName: 'Unnati', programCategory: 'Unnati Lite' }, M0, [P1]);
    expect(r.status).toBe('PROGRAMME_NOT_IN_GUIDE');
    expect(r.message).toBe('No guide yet for Maharashtra / Unnati Lite');
    expect(outletProgrammeText('Unnati', 'Unnati Lite')).toBe('Unnati Lite');
    expect(outletProgrammeText('unnati', 'UNNATI Lite')).toBe('UNNATI Lite'); // case-insensitive
    expect(outletProgrammeText('SAMT', 'Privilege')).toBe('SAMT Privilege'); // a bare sub-programme keeps its programme
    expect(outletProgrammeText('TOT', 'TOT')).toBe('TOT');
    expect(outletProgrammeText('Unnati', 'Lite')).toBe('Unnati Lite');
    expect(outletProgrammeText('', 'Lite')).toBe('Lite');
    expect(outletProgrammeText('Unnati', '')).toBe('Unnati');
    expect(outletProgrammeText('Uni', 'Unnati Lite')).toBe('Uni Unnati Lite'); // word match, not a substring
  });

  it('PROGRAMME_NOT_IN_GUIDE — spec example "No guide yet for West Bengal / TOT" (D6)', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'West Bengal', programName: 'TOT', programCategory: 'TOT' }, M0, [P1]);
    expect(r.status).toBe('PROGRAMME_NOT_IN_GUIDE');
    expect(r.message).toBe('No guide yet for West Bengal / TOT');
    expect(r.stateLabel).toBe('WB');
    expect(r.programmeLabel).toBeNull();
    expect(r.slots).toEqual([]);
  });

  it('PROGRAMME_NOT_IN_GUIDE — Unnati Lite reads as one name', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'West Bengal', programName: 'Unnati', programCategory: 'Lite' }, M0, [P1]);
    expect(r.message).toBe('No guide yet for West Bengal / Unnati Lite');
  });

  it('programme-name guard: right sub-programme under the wrong programme does not match', () => {
    const r = resolveExpectedPosm([V1], [], { state: 'Uttar Pradesh', programName: 'Unnati', programCategory: 'Privilege' }, M0, [P1]);
    expect(r.status).toBe('PROGRAMME_NOT_IN_GUIDE');
  });

  it('BRAND_MISSING — whole rule absent from the row', () => {
    const r = resolveExpectedPosm([V1], [], { ...priv, state: 'Maharashtra' }, M0, [P1, P2]);
    expect(r.status).toBe('BRAND_MISSING');
    expect(r.message).toBe('No guide yet for MH / SAMT Privilege');
    expect(r.slots).toHaveLength(2);
    expect(r.slots.map((s) => s.message)).toEqual([
      'No guide yet for photo 1 (MH / SAMT Privilege)',
      'No guide yet for photo 2 (MH / SAMT Privilege)',
    ]);
    expect(r.slots[0].expected).toEqual({ posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: null, brandName: null, imageKey: null });
  });

  it('BRAND_MISSING — one slot short / unknown brand code (defensive; save would reject)', () => {
    const grid = bajajGrid();
    grid.stateRows[0].brands.priv = ['ADHO'];
    let r = resolveExpectedPosm([{ id: 'v', validFromMonth: M0, grid }], [], priv, M0, [P1, P2]);
    expect(r.status).toBe('BRAND_MISSING');
    expect(r.message).toBe('No guide yet for photo 2 (UP + UK / SAMT Privilege)');
    expect(r.slots[0]).toMatchObject({ message: null, expected: { brandCode: 'ADHO' } });
    expect(r.slots[1]).toMatchObject({ expected: { brandCode: null } });

    grid.stateRows[0].brands.priv = ['NOPE', 'CNO_BLUE'];
    r = resolveExpectedPosm([{ id: 'v', validFromMonth: M0, grid }], [], priv, M0, [P1, P2]);
    expect(r.message).toBe('No guide yet for photo 1 (UP + UK / SAMT Privilege)');
  });

  it('every non-OK message starts "No guide yet" and every status is reachable', () => {
    const seen = new Set<string>();
    const cases = [
      resolveExpectedPosm([V1], [], priv, M0, [P1, P2]),
      resolveExpectedPosm([], [], priv, M0, [P1]),
      resolveExpectedPosm([V1], [], { ...priv, state: '' }, M0, [P1]),
      resolveExpectedPosm([V1], [], { ...priv, state: 'Goa' }, M0, [P1]),
      resolveExpectedPosm([V1], [], { ...priv, programCategory: '' }, M0, [P1]),
      resolveExpectedPosm([V1], [], { ...priv, programCategory: 'TOT' }, M0, [P1]),
      resolveExpectedPosm([V1], [], { ...priv, state: 'Maharashtra' }, M0, [P1, P2]),
    ];
    for (const r of cases) {
      seen.add(r.status);
      if (r.status === 'OK') expect(r.message).toBeNull();
      else expect(r.message).toMatch(/^No guide yet/);
    }
    expect([...seen].sort()).toEqual([...GUIDE_STATUSES].sort());
  });

  it('tolerates a malformed grid JSON from the DB (no throw → "No guide yet")', () => {
    const r = resolveExpectedPosm(
      [{ id: 'v', validFromMonth: M0, grid: {} as unknown as VisibilityGuideGrid }],
      [],
      priv,
      M0,
      [P1],
    );
    expect(r.status).toBe('STATE_NOT_IN_GUIDE');
  });
});

describe('resolveExpectedPosm — slot → field mapping + count warning', () => {
  it('default mapping (no slotFieldIds) = applicable photo fields in form order', () => {
    const grid = bajajGrid();
    delete grid.slotFieldIds;
    const r = resolveExpectedPosm([{ id: 'v', validFromMonth: M0, grid }], [], priv, M0, [
      { id: 'a', label: 'Front' },
      { id: 'b', label: 'Side' },
    ]);
    expect(r.slots.map((s) => [s.fieldId, s.fieldLabel])).toEqual([
      ['a', 'Front'],
      ['b', 'Side'],
    ]);
  });

  it('default mapping with too few fields → null field + count warning', () => {
    const grid = bajajGrid();
    delete grid.slotFieldIds;
    const r = resolveExpectedPosm([{ id: 'v', validFromMonth: M0, grid }], [], priv, M0, [P1]);
    expect(r.status).toBe('OK');
    expect(r.slots[1]).toMatchObject({ fieldId: null, fieldLabel: null });
    expect(r.warnings).toEqual(['Guide expects 2 photos; this capture has 1']);
  });

  it('slotFieldIds mapping: a slot whose field does not apply keeps its id but has no label', () => {
    const r = resolveExpectedPosm([V1], [], priv, M0, [P1]);
    expect(r.slots.map((s) => [s.fieldId, s.fieldLabel])).toEqual([
      ['wtk11hn', 'Photo 1'],
      ['np9d0cc', null],
    ]);
    expect(r.warnings).toEqual(['Guide expects 2 photos; this capture has 1']);
  });

  it('more photos than the rule → singular warning', () => {
    const r = resolveExpectedPosm([V1], [], elite, M0, [P1, P2]);
    expect(r.slots).toHaveLength(1);
    expect(r.warnings).toEqual(['Guide expects 1 photo; this capture has 2']);
  });

  it('no count warning on non-OK statuses that have no slots', () => {
    expect(resolveExpectedPosm([V1], [], { ...priv, state: 'Goa' }, M0, []).warnings).toEqual([]);
  });
});

describe('resolveExpectedPosm — campaigns (D5)', () => {
  it('an "any photo" campaign (replaceSlot null / absent) is an alternative on EVERY slot, image by the outlet’s POSM type', () => {
    const r = resolveExpectedPosm([V1], [campaign()], priv, M0, [P1, P2]);
    expect(r.status).toBe('OK');
    const alt = { campaignId: 'c1', name: 'Festive', posmLabel: 'Self Talker', brandName: 'Festive Pack', imageKey: img('fests'), replaceSlot: null };
    expect(r.slots[0].alternatives).toEqual([alt]);
    expect(r.slots[1].alternatives).toEqual([alt]);
    expect(r.slots[0].alternatives).not.toBe(r.slots[1].alternatives); // independent copies
    const w = resolveExpectedPosm([V1], [campaign()], unnati, M0, [P1]);
    expect(w.slots[0].alternatives[0]).toMatchObject({ posmLabel: 'Window', imageKey: img('festw') });
  });

  it('campaign missing the image for that POSM type → imageKey null', () => {
    const r = resolveExpectedPosm([V1], [campaign({ images: { WINDOW: img('w') } })], elite, M0, [P1]);
    expect(r.slots[0].alternatives[0].imageKey).toBeNull();
  });

  it('month span is inclusive; before start / after end / archived → not applied', () => {
    const c = campaign({ startMonth: M1, endMonth: M2 });
    expect(resolveExpectedPosm([V1], [c], elite, M0, [P1]).slots[0].alternatives).toEqual([]);
    expect(resolveExpectedPosm([V1], [c], elite, M1, [P1]).slots[0].alternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [c], elite, M2, [P1]).slots[0].alternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [c], elite, M3, [P1]).slots[0].alternatives).toEqual([]);
    const archived = campaign({ archivedAt: new Date() });
    expect(resolveExpectedPosm([V1], [archived], elite, M0, [P1]).slots[0].alternatives).toEqual([]);
    const archivedIso = campaign({ archivedAt: new Date().toISOString() });
    expect(resolveExpectedPosm([V1], [archivedIso], elite, M0, [P1]).slots[0].alternatives).toEqual([]);
  });

  it('state filter (normalised) and sub-programme filter; empty = all', () => {
    const byState = campaign({ states: ['uttar  pradesh'] });
    expect(resolveExpectedPosm([V1], [byState], elite, M0, [P1]).slots[0].alternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [byState], unnati, M0, [P1]).slots[0].alternatives).toEqual([]);
    const bySub = campaign({ subPrograms: ['privilege'] });
    expect(resolveExpectedPosm([V1], [bySub], priv, M0, [P1, P2]).slots[1].alternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [bySub], elite, M0, [P1]).slots[0].alternatives).toEqual([]);
    const both = campaign({ states: ['Jammu & Kashmir'], subPrograms: ['Elite'] });
    expect(resolveExpectedPosm([V1], [both], { ...elite, state: 'Jammu and Kashmir' }, M0, [P1]).slots[0].alternatives).toHaveLength(1);
  });

  it('overlapping campaigns are all listed, ordered by start month then name', () => {
    const cs = [
      campaign({ id: 'z', name: 'Zeta', startMonth: M0 }),
      campaign({ id: 'a', name: 'Alpha', startMonth: M0 }),
      campaign({ id: 'e', name: 'Early', startMonth: PREV }),
    ];
    const r = resolveExpectedPosm([V1], cs, elite, M0, [P1]);
    expect(r.slots[0].alternatives.map((a) => a.campaignId)).toEqual(['e', 'a', 'z']);
  });

  it('campaigns also ride on BRAND_MISSING slots; never on statuses without slots', () => {
    expect(resolveExpectedPosm([V1], [campaign()], { ...priv, state: 'Maharashtra' }, M0, [P1, P2]).slots[1].alternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [campaign()], { ...priv, state: 'Goa' }, M0, [P1]).slots).toEqual([]);
    expect(resolveExpectedPosm([], [campaign()], priv, M0, [P1]).slots).toEqual([]);
  });

  it('activeGuideCampaigns ignores malformed month strings', () => {
    expect(activeGuideCampaigns([campaign({ startMonth: 'x' })], M0, 'Uttar Pradesh', 'Elite')).toEqual([]);
  });
});

describe('resolveExpectedPosm — programme rule precedence', () => {
  it('a programme-name-guarded rule beats an unguarded rule on the same sub-programme', () => {
    const grid = bajajGrid();
    grid.programmeRules.push({ id: 'anyPriv', subProgram: 'Privilege', label: 'Any Privilege', posmType: 'WINDOW', photoCount: 1 });
    grid.stateRows[0].brands.anyPriv = ['CNO_BLUE'];
    const v = [{ id: 'v', validFromMonth: M0, grid }];
    expect(resolveExpectedPosm(v, [], priv, M0, [P1, P2]).programmeLabel).toBe('SAMT Privilege');
    const other = resolveExpectedPosm(v, [], { ...priv, programName: 'Other' }, M0, [P1]);
    expect(other.programmeLabel).toBe('Any Privilege');
    expect(other.slots[0].expected.brandCode).toBe('CNO_BLUE');
  });

  it('display only: the result never carries an approval / eligibility field', () => {
    const r = resolveExpectedPosm([V1], [campaign()], priv, M0, [P1, P2]);
    expect(Object.keys(r).sort()).toEqual(
      ['campaignAlternatives', 'configured', 'message', 'month', 'posmType', 'programmeLabel', 'slots', 'stateLabel', 'status', 'validFromMonth', 'versionId', 'warnings'].sort(),
    );
  });
});

describe('validateGuideGrid', () => {
  const opts = { clientId: CLIENT };

  it('the Bajaj seed grid is valid', () => {
    expect(validateGuideGrid(bajajGrid(), opts)).toEqual([]);
    expect(validateGuideGrid(bajajGrid(), { ...opts, photoFieldIds: ['wtk11hn', 'np9d0cc', 'other'] })).toEqual([]);
  });

  it('rejects a non-object grid and unknown top-level keys', () => {
    expect(validateGuideGrid(null, opts)).toEqual(['The guide must be an object']);
    expect(validateGuideGrid([], opts)).toEqual(['The guide must be an object']);
    expect(validateGuideGrid({ ...bajajGrid(), extra: 1 }, opts)).toEqual(['Unknown guide setting "extra"']);
  });

  it('rejects missing lists', () => {
    const errs = validateGuideGrid({}, opts);
    expect(errs).toEqual(
      expect.arrayContaining([
        'Brands must be a list',
        'POSM types must be a list',
        'Programme rules must be a list',
        'State rows must be a list',
        'Images must be an object',
      ]),
    );
  });

  it('duplicate state across rows (normalised) and within a row', () => {
    const g = bajajGrid();
    g.stateRows[2].outletStates.push('  uttar pradesh ');
    expect(validateGuideGrid(g, opts)).toEqual([
      'State "  uttar pradesh " is in both "UP + UK" and "WB" — a state may be in only one row',
    ]);
    const g2 = bajajGrid();
    g2.stateRows[1].outletStates.push('Jammu and Kashmir'); // ≡ 'Jammu & Kashmir'
    expect(validateGuideGrid(g2, opts)).toEqual(['State "Jammu and Kashmir" is listed twice in row "HP + JK"']);
  });

  it('empty state value / missing label / bad zone', () => {
    const g = bajajGrid();
    g.stateRows[0].outletStates.push(' ');
    g.stateRows[1].label = '';
    (g.stateRows[2] as unknown as Record<string, unknown>).zone = 5;
    expect(validateGuideGrid(g, opts)).toEqual([
      'State row "UP + UK": a state value is empty',
      'State row 2: label is required',
      'State row "WB": zone must be text',
    ]);
  });

  it('unknown brand / rule / POSM ids', () => {
    const g = bajajGrid();
    g.stateRows[0].brands.priv = ['ADHO', 'NOPE'];
    g.stateRows[0].brands.ghost = ['ADHO'];
    g.programmeRules[0].posmType = 'BANNER';
    expect(validateGuideGrid(g, opts)).toEqual([
      'Programme rule "Unnati": unknown POSM type "BANNER"',
      'State row "UP + UK": photo 2 of rule "priv" has unknown brand "NOPE"',
      'State row "UP + UK": unknown programme rule "ghost"',
    ]);
  });

  it('brand count must equal the rule photo count (a rule may be omitted from a row)', () => {
    const g = bajajGrid();
    g.stateRows[0].brands.priv = ['ADHO'];
    g.stateRows[1].brands.elite = ['ADHO', 'CNO_BLUE'];
    expect(validateGuideGrid(g, opts)).toEqual([
      'State row "UP + UK": rule "priv" expects 2 brands (one per photo), got 1',
      'State row "HP + JK": rule "elite" expects 1 brand (one per photo), got 2',
    ]);
    const g2 = bajajGrid();
    delete g2.stateRows[0].brands.priv; // not configured → allowed (shows "No guide yet")
    expect(validateGuideGrid(g2, opts)).toEqual([]);
    const g3 = bajajGrid();
    (g3.stateRows[0] as unknown as Record<string, unknown>).brands = [];
    (g3.stateRows[1].brands as unknown as Record<string, unknown>).elite = 'ADHO';
    expect(validateGuideGrid(g3, opts)).toEqual([
      'State row "UP + UK": brands must be an object',
      'State row "HP + JK": brands for rule "elite" must be a list',
    ]);
  });

  it('image keys must be in THIS client’s guide folder and reference known brand|POSM', () => {
    const g = bajajGrid();
    g.images['ADHO|WINDOW'] = `visibility-media/deoleo/guide/${M0}/x`;
    g.images['ADHO|SELF_TALKER'] = `visibility-media/${CLIENT}/${M0}/capture-photo`;
    g.images['CNO_BLUE|WINDOW'] = `visibility-media/${CLIENT}/guide/../../etc`;
    g.images['NOPE|WINDOW'] = img('a');
    g.images['ADHO|BANNER'] = img('b');
    g.images['ADHO'] = img('c');
    g.images['ADHO|WINDOW|X'] = img('d');
    expect(validateGuideGrid(g, opts)).toEqual([
      `Image "ADHO|WINDOW": must be an image uploaded to this client's guide`,
      `Image "ADHO|SELF_TALKER": must be an image uploaded to this client's guide`,
      `Image "CNO_BLUE|WINDOW": must be an image uploaded to this client's guide`,
      'Image "NOPE|WINDOW": must be "<brand>|<POSM type>" with a known brand and POSM type',
      'Image "ADHO|BANNER": must be "<brand>|<POSM type>" with a known brand and POSM type',
      'Image "ADHO": must be "<brand>|<POSM type>" with a known brand and POSM type',
      'Image "ADHO|WINDOW|X": must be "<brand>|<POSM type>" with a known brand and POSM type',
    ]);
    const g2 = bajajGrid();
    (g2.images as Record<string, unknown>)['ADHO|WINDOW'] = 7;
    expect(validateGuideGrid(g2, opts)).toEqual([`Image "ADHO|WINDOW": must be an image uploaded to this client's guide`]);
  });

  it('brand / POSM codes: required, safe charset (no "|"), unique, named', () => {
    const g = bajajGrid();
    g.brands.push({ code: 'ADHO', name: 'Dup' }, { code: 'A|B', name: 'Pipe' }, { code: 'NEW', name: ' ' });
    g.posmTypes.push({ code: 'WINDOW', label: 'Again' }, { code: '', label: 'x' });
    expect(validateGuideGrid(g, opts)).toEqual([
      'Brand "ADHO" is listed twice',
      'Brand 5: code must use only letters, numbers, "_" or "-"',
      'Brand "NEW": name is required',
      'POSM type "WINDOW" is listed twice',
      'POSM type 4: code must use only letters, numbers, "_" or "-"',
    ]);
  });

  it('programme rules: id/label/sub-programme required, photo count 1|2, no duplicate ids or matches', () => {
    const g = bajajGrid();
    const rules = g.programmeRules as unknown as Record<string, unknown>[];
    rules.push({ id: 'priv', programName: 'X', subProgram: 'Y', label: 'Dup id', posmType: 'WINDOW', photoCount: 1 });
    rules.push({ id: 'priv2', programName: ' samt ', subProgram: 'PRIVILEGE', label: 'Same match', posmType: 'WINDOW', photoCount: 1 });
    rules.push({ id: 'r3', subProgram: '', label: '', posmType: 'WINDOW', photoCount: 3 });
    rules.push({ id: 'r4', programName: 5, subProgram: 'Z', label: 'Bad name', posmType: 'WINDOW', photoCount: 1 });
    rules.push({ subProgram: 'Q', label: 'No id', posmType: 'WINDOW', photoCount: 1 });
    expect(validateGuideGrid(g, opts)).toEqual([
      'Programme rule id "priv" is used twice',
      'Programme rule "Same match": another rule already covers the same programme / sub-programme',
      'Programme rule "r3": label is required',
      'Programme rule "r3": sub-programme is required',
      'Programme rule "r3": photo count must be 1 or 2',
      'Programme rule "Bad name": programme name must be text',
      'Programme rule 8: id is required',
    ]);
  });

  it('a guarded and an unguarded rule on the same sub-programme may coexist', () => {
    const g = bajajGrid();
    g.programmeRules.push({ id: 'anyPriv', subProgram: 'Privilege', label: 'Any Privilege', posmType: 'WINDOW', photoCount: 1 });
    expect(validateGuideGrid(g, opts)).toEqual([]);
  });

  it('slotFieldIds: list, non-empty, unique, known photo fields, enough for the largest rule', () => {
    const g = bajajGrid();
    g.slotFieldIds = ['wtk11hn'];
    expect(validateGuideGrid(g, opts)).toEqual(['Photo slot fields: 2 slots needed, 1 given']);
    g.slotFieldIds = ['wtk11hn', 'wtk11hn'];
    expect(validateGuideGrid(g, opts)).toEqual(['Photo slot 2: field "wtk11hn" is used for two slots']);
    g.slotFieldIds = ['wtk11hn', ''];
    expect(validateGuideGrid(g, opts)).toEqual(['Photo slot 2: field id is empty']);
    g.slotFieldIds = ['wtk11hn', 'zzz'];
    expect(validateGuideGrid(g, { ...opts, photoFieldIds: ['wtk11hn', 'np9d0cc'] })).toEqual([
      'Photo slot 2: "zzz" is not a photo field of the capture form',
    ]);
    (g as unknown as Record<string, unknown>).slotFieldIds = 'wtk11hn';
    expect(validateGuideGrid(g, opts)).toEqual(['Photo slot fields must be a list']);
    const g2 = bajajGrid();
    delete g2.slotFieldIds;
    expect(validateGuideGrid(g2, opts)).toEqual([]);
  });

  it('an empty new grid (defaults) is valid', () => {
    expect(
      validateGuideGrid(
        { brands: [], posmTypes: [{ code: 'WINDOW', label: 'Window' }], images: {}, programmeRules: [], stateRows: [] },
        opts,
      ),
    ).toEqual([]);
  });
});

describe('resolveExpectedPosm — top-level campaignAlternatives (shown for every status)', () => {
  it('state not in the guide but a campaign is active for it → status/message unchanged, campaign listed with BOTH images', () => {
    const goa = { state: 'Goa', programName: 'SAMT', programCategory: 'Elite' };
    const r = resolveExpectedPosm([V1], [campaign({ states: ['goa'] })], goa, M0, [P1]);
    expect(r.status).toBe('STATE_NOT_IN_GUIDE');
    expect(r.message).toBe('No guide yet for Goa / SAMT Elite');
    expect(r.slots).toEqual([]);
    expect(r.campaignAlternatives).toEqual([
      {
        campaignId: 'c1', name: 'Festive', brandName: 'Festive Pack',
        posmType: null, posmLabel: null, imageKey: null,
        images: { WINDOW: img('festw'), SELF_TALKER: img('fests') },
        replaceSlot: null,
      },
    ]);
  });

  it('programme not in the guide / outlet missing data / no version → campaigns still listed', () => {
    const tot = { state: 'Uttar Pradesh', programName: 'TOT', programCategory: 'TOT' };
    expect(resolveExpectedPosm([V1], [campaign()], tot, M0, [P1]).campaignAlternatives).toHaveLength(1);
    expect(resolveExpectedPosm([V1], [campaign()], { state: '', programName: null, programCategory: null }, M0, [P1])
      .campaignAlternatives).toHaveLength(1);
    const noVersion = resolveExpectedPosm([{ ...V1, validFromMonth: M1 }], [campaign()], priv, M0, [P1, P2]);
    expect(noVersion.status).toBe('NO_VERSION');
    expect(noVersion.campaignAlternatives!.map((a) => a.campaignId)).toEqual(['c1']);
  });

  it('filters still apply: a campaign for another state / sub-programme / month is not listed', () => {
    const goa = { state: 'Goa', programName: 'SAMT', programCategory: 'Elite' };
    expect(resolveExpectedPosm([V1], [campaign({ states: ['Kerala'] })], goa, M0, [P1]).campaignAlternatives).toEqual([]);
    expect(resolveExpectedPosm([V1], [campaign({ subPrograms: ['Privilege'] })], goa, M0, [P1]).campaignAlternatives).toEqual([]);
    expect(resolveExpectedPosm([V1], [campaign({ startMonth: M1, endMonth: M2 })], goa, M0, [P1]).campaignAlternatives).toEqual([]);
    expect(resolveExpectedPosm([V1], [], goa, M0, [P1]).campaignAlternatives).toEqual([]);
  });

  it('OK → campaign carries the rule POSM type, label and matching image (same campaigns as the slot alternatives)', () => {
    const r = resolveExpectedPosm([V1], [campaign()], elite, M0, [P1]);
    expect(r.status).toBe('OK');
    expect(r.campaignAlternatives).toEqual([
      {
        campaignId: 'c1', name: 'Festive', brandName: 'Festive Pack',
        posmType: 'SELF_TALKER', posmLabel: 'Self Talker', imageKey: img('fests'),
        images: { WINDOW: img('festw'), SELF_TALKER: img('fests') },
        replaceSlot: null,
      },
    ]);
    expect(r.slots[0].alternatives.map((a) => a.campaignId)).toEqual(['c1']);
  });
});

describe('resolveExpectedPosm — campaign "Can replace" photo (D5a)', () => {
  it('replaceSlot 1 → alternative on Photo 1 only (a 2-photo Privilege outlet)', () => {
    const r = resolveExpectedPosm([V1], [campaign({ replaceSlot: 1 })], priv, M0, [P1, P2]);
    expect(r.slots[0].alternatives.map((a) => [a.campaignId, a.replaceSlot])).toEqual([['c1', 1]]);
    expect(r.slots[1].alternatives).toEqual([]);
    expect(r.campaignAlternatives!.map((a) => [a.campaignId, a.replaceSlot])).toEqual([['c1', 1]]);
  });

  it('replaceSlot 2 → alternative on Photo 2 only', () => {
    const r = resolveExpectedPosm([V1], [campaign({ replaceSlot: 2 })], priv, M0, [P1, P2]);
    expect(r.slots[0].alternatives).toEqual([]);
    expect(r.slots[1].alternatives.map((a) => a.campaignId)).toEqual(['c1']);
  });

  it('replaceSlot null → every slot (any photo)', () => {
    const r = resolveExpectedPosm([V1], [campaign({ replaceSlot: null })], priv, M0, [P1, P2]);
    expect(r.slots.map((s) => s.alternatives.length)).toEqual([1, 1]);
    expect(r.slots[0].alternatives[0].replaceSlot).toBeNull();
  });

  it('replaceSlot beyond the outlet’s photo count → on no slot, but KEPT in the top-level list (UI says "doesn’t apply")', () => {
    const r = resolveExpectedPosm([V1], [campaign({ replaceSlot: 2 })], elite, M0, [P1]);
    expect(r.status).toBe('OK');
    expect(r.slots).toHaveLength(1);
    expect(r.slots[0].alternatives).toEqual([]);
    expect(r.campaignAlternatives!.map((a) => [a.campaignId, a.replaceSlot])).toEqual([['c1', 2]]);
  });

  it('mixed campaigns: each lands only on its own slot', () => {
    const cs = [campaign({ id: 'p1', name: 'A', replaceSlot: 1 }), campaign({ id: 'p2', name: 'B', replaceSlot: 2 }), campaign({ id: 'any', name: 'C', replaceSlot: null })];
    const r = resolveExpectedPosm([V1], cs, priv, M0, [P1, P2]);
    expect(r.slots[0].alternatives.map((a) => a.campaignId)).toEqual(['p1', 'any']);
    expect(r.slots[1].alternatives.map((a) => a.campaignId)).toEqual(['p2', 'any']);
  });

  it('no rule resolved (photo count unknown) → every active campaign stays in the top-level list with its replaceSlot', () => {
    const goa = { state: 'Goa', programName: 'SAMT', programCategory: 'Elite' };
    const r = resolveExpectedPosm([V1], [campaign({ replaceSlot: 2 })], goa, M0, [P1]);
    expect(r.status).toBe('STATE_NOT_IN_GUIDE');
    expect(r.campaignAlternatives!.map((a) => [a.campaignId, a.replaceSlot])).toEqual([['c1', 2]]);
  });

  it('campaignReplaceSlot: positive integers kept; absent / 0 / fractional / junk → null (any photo)', () => {
    expect(campaignReplaceSlot({ replaceSlot: 1 })).toBe(1);
    expect(campaignReplaceSlot({ replaceSlot: 2 })).toBe(2);
    expect(campaignReplaceSlot({})).toBeNull();
    expect(campaignReplaceSlot({ replaceSlot: null })).toBeNull();
    expect(campaignReplaceSlot({ replaceSlot: 0 })).toBeNull();
    expect(campaignReplaceSlot({ replaceSlot: 1.5 })).toBeNull();
    expect(campaignReplaceSlot(null)).toBeNull();
    expect(campaignAppliesToSlot(null, 2)).toBe(true);
    expect(campaignAppliesToSlot(1, 1)).toBe(true);
    expect(campaignAppliesToSlot(1, 2)).toBe(false);
  });
});
