/**
 * visibility-guide.read.ts — the Lane B read-path helpers: the enabled-guide loader (dormant switch), the photo-field
 * order used for slot mapping, the guide-folder key test, and the D10 "Expected POSM" cell words.
 *
 * Run: npx jest src/visibility/visibility-guide.read.spec.ts
 */
import {
  EXPECTED_POSM_NOT_APPLICABLE,
  EXPECTED_POSM_NOT_IN_GUIDE,
  expectedPosmCellText,
  guidePhotoFields,
  isGuideFolderKey,
  loadEnabledGuide,
} from './visibility-guide.read';
import type { GuideResolution, GuideSlot } from './visibility-guide.types';

const slot = (fieldId: string, brandName: string | null, alts: string[] = [], message: string | null = null): GuideSlot => ({
  slot: 1,
  fieldId,
  fieldLabel: fieldId,
  expected: { posmType: 'SELF_TALKER', posmLabel: 'Self Talker', brandCode: brandName, brandName, imageKey: null },
  alternatives: alts.map((name, i) => ({ campaignId: `c${i}`, name, posmLabel: 'Self Talker', brandName: name, imageKey: null })),
  message,
});
const res = (over: Partial<GuideResolution>): GuideResolution => ({
  configured: true, month: '2026-12', versionId: 'v1', validFromMonth: '2026-12', status: 'OK', message: null,
  stateLabel: 'Delhi', programmeLabel: 'SAMT Privilege', posmType: 'SELF_TALKER', slots: [], warnings: [], ...over,
});

describe('expectedPosmCellText', () => {
  it('slot → "<POSM> — <brand>", campaigns as " (or: a / b)"', () => {
    const r = res({ slots: [slot('p1', 'ADHO', ['Diwali', 'Holi'])] });
    expect(expectedPosmCellText(r, 'p1', true)).toBe('Self Talker — ADHO (or: Diwali / Holi)');
    expect(expectedPosmCellText(res({ slots: [slot('p1', 'CNO Blue')] }), 'p1', true)).toBe('Self Talker — CNO Blue');
  });

  it('BRAND_MISSING slot → its own message; other photo of a BRAND_MISSING outlet → "Not expected by the guide"', () => {
    const r = res({ status: 'BRAND_MISSING', message: 'No guide yet for photo 2 (Delhi / SAMT Privilege)', slots: [slot('p1', 'ADHO'), slot('p2', null, [], 'No guide yet for photo 2 (Delhi / SAMT Privilege)')] });
    expect(expectedPosmCellText(r, 'p2', true)).toBe('No guide yet for photo 2 (Delhi / SAMT Privilege)');
    expect(expectedPosmCellText(r, 'p3', true)).toBe(EXPECTED_POSM_NOT_IN_GUIDE);
  });

  it('not OK → the plain-words message; a photo that does not apply → "Not applicable"', () => {
    const r = res({ status: 'STATE_NOT_IN_GUIDE', message: 'No guide yet for Goa / SAMT Privilege', slots: [] });
    expect(expectedPosmCellText(r, 'p1', true)).toBe('No guide yet for Goa / SAMT Privilege');
    expect(expectedPosmCellText(r, 'p2', false)).toBe(EXPECTED_POSM_NOT_APPLICABLE);
  });
});

describe('guidePhotoFields', () => {
  it('applicable CAMERA fields in FORM ORDER (order, then position); conditional-required follows the outlet context', () => {
    const schema = {
      fields: [
        { id: 'p2', type: 'CAMERA', label: 'Photo 2', required: false, order: 2, requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
        { id: 't', type: 'TEXT', label: 'Note', required: true, order: 0 },
        { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
      ],
    } as never;
    expect(guidePhotoFields(schema, { __subProgram__: 'Privilege' }, {})).toEqual([
      { id: 'p1', label: 'Photo 1' },
      { id: 'p2', label: 'Photo 2' },
    ]);
    expect(guidePhotoFields(schema, { __subProgram__: 'Elite' }, {})).toEqual([{ id: 'p1', label: 'Photo 1' }]);
    // A present optional photo counts (review side).
    expect(guidePhotoFields(schema, { __subProgram__: 'Elite' }, { p2: 'k' })).toEqual([
      { id: 'p1', label: 'Photo 1' },
      { id: 'p2', label: 'Photo 2' },
    ]);
    expect(guidePhotoFields(null, {}, {})).toEqual([]);
  });
});

describe('isGuideFolderKey', () => {
  it('true only for well-formed visibility-media/<client>/guide/… keys', () => {
    expect(isGuideFolderKey('visibility-media/t1/guide/2026-12/a.jpg')).toBe(true);
    expect(isGuideFolderKey('visibility-media/t1/guide/../a.jpg')).toBe(false);
    expect(isGuideFolderKey('visibility-media/t1/guidex/a.jpg')).toBe(false);
    expect(isGuideFolderKey('visibility-media/t1/2026-12/a.jpg')).toBe(false);
    expect(isGuideFolderKey('visibility-media//guide/a.jpg')).toBe(false);
    expect(isGuideFolderKey(undefined)).toBe(false);
  });
});

describe('loadEnabledGuide', () => {
  const prisma = (guide: unknown) => ({
    visibilityGuide: { findUnique: jest.fn().mockResolvedValue(guide) },
    visibilityGuideVersion: { findMany: jest.fn().mockResolvedValue([{ id: 'v1', validFromMonth: '2026-12', grid: { brands: [] } }]) },
    visibilityGuideCampaign: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'c1', name: 'Diwali', brandCode: null, brandLabel: 'D', startMonth: '2026-12', endMonth: '2026-12', states: ['Delhi', 3], subPrograms: null, images: [], archivedAt: null },
      ]),
    },
  });

  it('no row / disabled → null without reading versions or campaigns (dormant)', async () => {
    for (const g of [null, { enabled: false }]) {
      const p = prisma(g);
      expect(await loadEnabledGuide(p as never, 't1')).toBeNull();
      expect(p.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(p.visibilityGuideCampaign.findMany).not.toHaveBeenCalled();
    }
  });

  it('enabled → versions + non-archived campaigns of THIS client, JSON columns normalised', async () => {
    const p = prisma({ enabled: true });
    const g = await loadEnabledGuide(p as never, 't1');
    expect(p.visibilityGuideVersion.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1' });
    expect(p.visibilityGuideCampaign.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1', archivedAt: null });
    expect(g!.versions).toEqual([{ id: 'v1', validFromMonth: '2026-12', grid: { brands: [] } }]);
    expect(g!.campaigns[0]).toMatchObject({ states: ['Delhi'], subPrograms: [], images: {} });
  });
});
