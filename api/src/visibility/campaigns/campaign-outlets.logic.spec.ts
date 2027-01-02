/**
 * Pure add-outlets logic (upload parsing + classification edge cases) and the campaign controller's route / role table.
 * Run: npx jest src/visibility/campaigns/campaign-outlets.logic.spec.ts
 */
import * as XLSX from 'xlsx';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { classifyOutletRows, parseOutletCodeUpload, type ClassifyOutlet } from './campaign-outlets.logic';
import { VisibilityCampaignController } from './visibility-campaign.controller';
import { CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE, currentIstMonth, shiftCampaignMonth } from './campaigns.contract';
import { CAMPAIGN_UPLOAD_EMPTY_MESSAGE } from './campaign-messages';

const buf = (rows: unknown[][]): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};

describe('parseOutletCodeUpload', () => {
  it('finds the "Outlet code" header in any column / below blank rows, ignoring case + spacing; keeps row numbers', () => {
    const r = parseOutletCodeUpload(buf([[], ['Name', '  OUTLET   code '], ['x', 'D1'], [], ['y', 12345]]));
    expect(r).toEqual({ rows: [{ rowNumber: 3, outletCode: 'D1' }, { rowNumber: 5, outletCode: '12345' }] });
  });

  it('a row with other cells but no code is kept (classified as "no outlet code")', () => {
    const r = parseOutletCodeUpload(buf([['Outlet code', 'Note'], ['D1', ''], ['', 'note only']]));
    expect(r).toEqual({ rows: [{ rowNumber: 2, outletCode: 'D1' }, { rowNumber: 3, outletCode: '' }] });
  });

  it('refuses a file without the column, with no codes, or that is not Excel', () => {
    expect(parseOutletCodeUpload(buf([['Code'], ['D1']]))).toEqual({ error: CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE });
    expect(parseOutletCodeUpload(buf([['Outlet code']]))).toEqual({ error: CAMPAIGN_UPLOAD_EMPTY_MESSAGE });
    expect(parseOutletCodeUpload(Buffer.from('PK\u0003\u0004 not really a zip'))).toHaveProperty('error');
  });
});

describe('classifyOutletRows', () => {
  const CUR = currentIstMonth();
  const o = (id: string, over: Partial<ClassifyOutlet> = {}): ClassifyOutlet => ({
    id,
    outletCode: id.toUpperCase(),
    name: id,
    state: 'S',
    zone: 'Z',
    deletedAt: null,
    deactivatedAt: null,
    isActive: true,
    kycIntent: null,
    programName: null,
    programCategory: null,
    outletType: { code: 'SSS' },
    ...over,
  });
  const base = {
    cfg: { outletScope: ['SSS'], campaigns: true },
    fromMonth: CUR,
    toMonth: shiftCampaignMonth(CUR, 2),
    othersByOutlet: new Map(),
  };

  it('re-adding an outlet ended last month EXTENDS that membership; after a gap it is refused in plain words', () => {
    const rows = classifyOutletRows({
      ...base,
      requested: [
        { rowNumber: 2, outletCode: 'a' },
        { rowNumber: 3, outletCode: 'b' },
      ],
      outletsByCode: new Map([
        ['A', o('a')],
        ['B', o('b')],
      ]),
      ownByOutlet: new Map([
        ['a', { id: 'm-a', fromMonth: shiftCampaignMonth(CUR, -3), toMonth: shiftCampaignMonth(CUR, -1) }],
        ['b', { id: 'm-b', fromMonth: shiftCampaignMonth(CUR, -3), toMonth: shiftCampaignMonth(CUR, -2) }],
      ]),
    });
    expect(rows[0]).toMatchObject({ status: 'WILL_ADD', action: { kind: 'EXTEND', membershipId: 'm-a' } });
    expect(rows[1].status).toBe('ALREADY_IN');
    expect(rows[1].message).toContain('can only be put back in the month it was taken out');
  });

  it('a removed (soft-deleted) outlet is not applicable with the existing reason', () => {
    const [r] = classifyOutletRows({
      ...base,
      requested: [{ rowNumber: null, outletCode: 'z' }],
      outletsByCode: new Map([['Z', o('z', { deletedAt: new Date() })]]),
      ownByOutlet: new Map(),
    });
    expect(r).toMatchObject({ status: 'NOT_APPLICABLE', message: 'This outlet has been removed, so visibility cannot be captured for it.' });
  });
});

describe('VisibilityCampaignController route table', () => {
  it('class roles = GIFSY_ADMIN + CLIENT_ADMIN; every contract route is present', () => {
    expect(Reflect.getMetadata(ROLES_KEY, VisibilityCampaignController)).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
    expect(Reflect.getMetadata(PATH_METADATA, VisibilityCampaignController)).toBe('visibility/campaigns');
    const proto = VisibilityCampaignController.prototype as unknown as Record<string, unknown>;
    const routes = Object.getOwnPropertyNames(proto)
      .filter((k) => k !== 'constructor' && Reflect.getMetadata(PATH_METADATA, proto[k] as object) !== undefined)
      .map((k) => `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, proto[k] as object)]} ${Reflect.getMetadata(PATH_METADATA, proto[k] as object)}`)
      .sort();
    expect(routes).toEqual(
      [
        'GET /',
        'POST /',
        'POST sample-images',
        'GET :id',
        'PATCH :id',
        'POST :id/end',
        'POST :id/archive',
        'POST :id/unarchive',
        'POST :id/outlets/preview',
        'POST :id/outlets/confirm',
        'GET :id/outlets/preview/:previewId/refused.xlsx',
        'GET :id/outlets',
        'POST :id/outlets/remove',
        'GET :id/history',
        'GET :id/form',
        'PUT :id/form/draft',
        'POST :id/form/publish',
        // U7 (audit fix 2027-01-01): the switch confirm-dialog numbers.
        'GET switch-summary',
      ].sort(),
    );
    // The static `switch-summary` must be declared BEFORE `GET :id`, or Nest would read it as a campaign id.
    const names = Object.getOwnPropertyNames(proto);
    expect(names.indexOf('switchSummary')).toBeLessThan(names.indexOf('get'));
  });
});
