/**
 * Visibility campaigns — the Visibility Excel (`visibility-captures` export kind), Lane D.
 *
 * 1. PARITY (Bajaj-shaped tenant, switch absent / false / malformed): the workbook is EXACTLY the pre-campaigns one.
 *    The golden headers, About items and rows below were RECORDED from the pre-change code (HEAD 2ae1ba7e) run on this
 *    same fixture — whose database already holds campaign rows, held captures and actorRole events, all ignored.
 *    No campaign table is read and no campaign column is selected.
 * 2. Switch ON: Campaign column, "On hold" status + count, Held by / on / reason, Reviewed by role (event actorRole,
 *    else the reviewer's role), the campaign's own photo form, Not captured per (outlet, window, STREAM) — standing
 *    visits ("Standing") + live memberships (campaign name), an outlet in both can be listed twice — About paragraphs.
 * 3. Campaign filter (switch on): one campaign's stream, or 'STANDING' = the standing stream; unknown id → 400.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { clearVisibilityGoLiveCache } from '../visibility-portal-go-live';
import {
  NO_CAMPAIGN_CELL,
  VISIBILITY_CAMPAIGN_HEADER,
  duplicateCellWithSources,
  VISIBILITY_CAPTURES_KIND,
  VISIBILITY_NOT_CAPTURED_HEADERS,
  VISIBILITY_ON_HOLD_STATUS,
  VISIBILITY_REPORT_BASE_HEADERS,
  reviewerRoleWords,
  withCampaignCells,
} from '../../exports/kinds/batch1/visibility-captures';
import { expectSameWorkbook, fakeModuleRef, readBack, runKindToBuffer } from '../../exports/kinds/batch1/parity-testkit-spec';
import { CAMPAIGN_NOT_FOUND_MESSAGE } from './campaigns.contract';
import { CAMPAIGN_TABLE_CALLS, NOW, T, campaignDb, campaignPrisma, visibilityConfig } from './campaigns-export-testkit-spec';

async function run(
  campaigns: unknown,
  params: Record<string, unknown> = { month: '2026-11' },
  extra: Record<string, unknown> = {},
  db = campaignDb(),
) {
  clearVisibilityGoLiveCache();
  const prisma = campaignPrisma(db);
  const res = await runKindToBuffer(VISIBILITY_CAPTURES_KIND, params, {
    prisma,
    moduleRef: fakeModuleRef([
      [TenantService, { resolveVisibilityEnabled: async () => true, resolveVisibilityCaptureMode: async () => 'PHOTO_APPROVAL' }],
      [TenantSettingsService, { getEffectiveSettings: async () => ({ visibilityConfig: visibilityConfig(campaigns, extra) }) }],
    ]),
    user: { sub: 'a', role: 'CLIENT_ADMIN', clientId: T, phone: '', name: '' } as any,
    now: NOW,
  });
  const back = readBack(res.buffer);
  const sheet = (n: string) => back.rows[n] as unknown[][];
  const header = sheet('Visibility')[0] as string[];
  const rowOf = (code: string) => {
    const r = sheet('Visibility').find((x) => x[0] === code) as unknown[];
    if (!r) throw new Error(`no row ${code}`);
    return (h: string) => {
      const i = header.indexOf(h);
      if (i < 0) throw new Error(`no column ${h}`);
      return r[i];
    };
  };
  const about = new Map(sheet('About').slice(1).map((r) => [r[0] as string, r[1]]));
  return { res, back, sheet, header, rowOf, about, prisma };
}

// ── Golden (recorded from the pre-change code on this fixture) ──
const GOLDEN_VIS_HEADERS = [
  'Outlet Code', 'Outlet Name', 'Outlet Type', 'Programme', 'Sub-programme', 'City', 'State', 'Window', 'Source',
  'Status', 'Captured by', 'Rep code', 'Rep designation', 'Manager', 'Captured on', 'Submitted on', 'Re-takes',
  'Location check', 'Duplicate photo', 'Reviewed by', 'Reviewed on', 'Overall remark',
  'Window 1 – Photo', 'Window 1 – Decision', 'Window 1 – Reason', 'Window 1 – Reviewed by', 'Window 1 – Reviewed on', 'Window 1 – Location',
];
const GOLDEN_NC_HEADERS = [
  'Outlet Code', 'Outlet Name', 'Outlet Type', 'Programme', 'Sub-programme', 'City', 'State', 'Assigned rep', 'Rep code',
  'Manager', 'Window', 'Status',
];
const GOLDEN_ABOUT_ITEMS = [
  'Item', 'Report', 'Covers', 'Generated on', 'Visits in the Visibility sheet', '  Approved', '  Waiting for review',
  '  Needs re-take', '  Rejected', '  Not approved — window closed', '  of which imported from the old app',
  'Rows in the Review history sheet', 'Not captured yet (window still open)', 'Missed (window closed, no capture)',
  'No approved record (window partly on the old app)', 'Not started (window has not begun)', '', 'STATUS',
  'Waiting for review', 'Approved', 'Needs re-take', 'Rejected', 'Not approved — window closed',
  'Not captured yet / Missed / Not started', 'No approved record — part of this window was on the old app', '', 'COLUMNS',
  'Source', 'Captured by / Rep code / Rep designation', 'Manager', 'Captured on / Submitted on', 'Re-takes',
  'Location check', 'Duplicate photo', 'Reviewed by / Reviewed on', 'Overall remark', '<Photo> – Photo',
  '<Photo> – Decision', '<Photo> – Reason / Reviewed by / Reviewed on', '<Photo> – Location', '', 'PHOTO LINKS',
  'REVIEW HISTORY', 'NOT CAPTURED',
];
const GOLDEN_VIS_ROWS = [
  ['A001', 'Shop 1', 'Retailer', '', '', 'Pune', 'MH', '2026-11-P1', 'Portal app', 'Approved', '', '', '', '', '05 Nov 2026, 10:30 am', '05 Nov 2026, 10:31 am', 0, 'Inside fence (12 m, ±5 m)', 'No', 'Asha Auditor', '06 Nov 2026, 9:31 am', '', 'Open photo', 'Approved', '', 'Asha Auditor', '06 Nov 2026, 9:30 am', ''],
  ['A002', 'Shop 2', 'Retailer', '', '', 'Pune', 'MH', '2026-11-P1', 'Portal app', 'Waiting for review', '', '', '', '', '05 Nov 2026, 10:30 am', '05 Nov 2026, 10:31 am', 0, 'Inside fence (12 m, ±5 m)', 'No', '', '', '', 'Open photo', 'Pending', '', '', '', ''],
  ['A003', 'Shop 3', 'Retailer', '', '', 'Pune', 'MH', '2026-11-P1', 'Portal app', 'Rejected', '', '', '', '', '05 Nov 2026, 10:30 am', '05 Nov 2026, 10:31 am', 0, 'Inside fence (12 m, ±5 m)', 'No', 'Chitra Head', '08 Nov 2026, 11:30 am', 'Wrong outlet', 'Open photo', 'Rejected', 'Wrong outlet', 'Chitra Head', '08 Nov 2026, 11:30 am', ''],
  ['A004', 'Shop 4', 'Retailer', '', '', 'Pune', 'MH', '2026-11-P1', 'Portal app', 'Approved', '', '', '', '', '05 Nov 2026, 10:30 am', '05 Nov 2026, 10:31 am', 0, 'Inside fence (12 m, ±5 m)', 'No', 'Gifsy Ops', '09 Nov 2026, 11:30 am', '', 'Open photo', 'Approved', '', 'Gifsy Ops', '09 Nov 2026, 11:30 am', ''],
];
const GOLDEN_PHOTO_LINKS =
  'Each link opens the photo in the portal (rewards.bajaj.example). You must be signed in with an account that may view visibility photos; if you are not signed in, the portal asks you to sign in and then opens the photo. The link never works for anyone outside the programme.';

const savedEnv = { ...process.env };
beforeEach(() => {
  process.env.TENANT_LINK_ENV = 'production';
  delete process.env.PLATFORM_DOMAIN;
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
});
afterEach(() => jest.useRealTimers());
afterAll(() => {
  process.env = savedEnv;
});

describe('visibility campaigns — Excel, switch OFF (Bajaj-shaped): byte-identical to the pre-campaigns workbook', () => {
  it('switch absent: headers, rows, Not captured and About items = the recorded golden', async () => {
    const { header, sheet, about, back } = await run(undefined);
    expect(back.names).toEqual(['Visibility', 'Review history', 'Not captured', 'About']);
    expect(header).toEqual(GOLDEN_VIS_HEADERS);
    expect(sheet('Visibility').slice(1)).toEqual(GOLDEN_VIS_ROWS);
    expect(sheet('Not captured')[0]).toEqual(GOLDEN_NC_HEADERS);
    // Not in any campaign scope: every in-scope outlet without a capture is listed (o5, o6), no Campaign column.
    expect(sheet('Not captured').slice(1).map((r) => [r[0], r.length])).toEqual([['A005', 12], ['A006', 12]]);
    expect(sheet('About').map((r) => r[0])).toEqual(GOLDEN_ABOUT_ITEMS);
    expect(about.get('  Waiting for review')).toBe(1); // the held capture is still just "Waiting for review"
    expect(about.get('PHOTO LINKS')).toBe(GOLDEN_PHOTO_LINKS);
    expect(JSON.stringify(back.rows)).not.toMatch(/On hold|Diwali|Summer Shelf|Campaign|Held by|Reviewed by role|OTHER-TENANT/);
  });

  it('no campaign table is read, and no campaign / hold column is selected', async () => {
    const { prisma } = await run(undefined);
    for (const k of CAMPAIGN_TABLE_CALLS) expect(prisma.calls[k]).toBeUndefined();
    for (const a of prisma.calls['visibilityCapture.findMany'] ?? []) {
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(a.select?.[k]).toBeUndefined();
      expect(JSON.stringify(a.where)).not.toContain('campaignId');
    }
    for (const a of prisma.calls['visibilityCaptureSubmission.findMany'] ?? []) expect(a.select?.campaignId).toBeUndefined();
    for (const a of prisma.calls['outlet.findMany'] ?? []) expect(JSON.stringify(a.where)).not.toContain('visibilityCampaignOutlets');
  });

  it.each([[false], ['true'], [1], [null]])('switch = %p (not strictly true) → the same workbook as switch absent', async (sw) => {
    const off = await run(undefined);
    const other = await run(sw);
    expectSameWorkbook(other.res.buffer, off.res.buffer);
    expect(other.res.rowCount).toBe(off.res.rowCount);
  });

  it('a campaignId param on a switch-OFF tenant is ignored (same workbook, same file name)', async () => {
    const off = await run(undefined, { month: '2026-11' });
    const withParam = await run(undefined, { month: '2026-11', campaignId: 'K1' });
    expectSameWorkbook(withParam.res.buffer, off.res.buffer);
    expect(withParam.res.fileName).toBe(off.res.fileName);
    for (const k of CAMPAIGN_TABLE_CALLS) expect(withParam.prisma.calls[k]).toBeUndefined();
  });
});

describe('visibility campaigns — Excel, campaign periods (owner 2027-01-01)', () => {
  // 2027-01-01 follow-up: switched OFF with recorded periods → the campaign DISPLAY columns are present (Campaign,
  // Reviewed by role, hold columns, Not captured Campaign cell, About rows) so two rows of one outlet-month differ.
  it('switched OFF, the month ran under campaigns → Not captured lists BOTH streams, each row naming its stream', async () => {
    const { sheet, header, rowOf, about } = await run(undefined, { month: '2026-11' }, { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }] });
    const fixed = withCampaignCells<string>(VISIBILITY_REPORT_BASE_HEADERS, {
      campaign: 'Campaign', role: 'Reviewed by role', hold: ['Held by', 'Held on', 'Hold reason'],
    });
    // Campaign / hold / role columns + a campaign capture's photos read with ITS campaign form (K1's "Shelf" group).
    expect(header.slice(0, fixed.length)).toEqual(fixed);
    expect(header).toContain('Shelf – Photo');
    expect(rowOf('A001')('Campaign')).toBe('Diwali Windows');
    expect(rowOf('A004')('Campaign')).toBe(NO_CAMPAIGN_CELL);
    expect(rowOf('A002')('Status')).toBe(VISIBILITY_ON_HOLD_STATUS);
    const nc = sheet('Not captured');
    const nci = (nc[0] as string[]).indexOf('Campaign');
    expect(nci).toBeGreaterThan(-1);
    // Standing visits missing (o4 has its standing capture), then the campaign visits missing (o5 K1, o7 K1) — the
    // two A005 rows are told apart by the Campaign cell.
    expect(nc.slice(1).map((r) => `${r[0]}:${r[nci]}`)).toEqual([
      'A001:Standing', 'A002:Standing', 'A003:Standing', 'A005:Standing', 'A006:Standing', 'A005:Diwali Windows', 'A007:Diwali Windows',
    ]);
    expect(about.get('  On hold')).toBe(1);
    expect(about.get('Campaign')).toMatch(/"Standing" for the normal \(standing\) visit/);
    expect(about.get('CAMPAIGNS')).toMatch(/A campaign ADDS visits for its months/);
  });

  it('switched OFF with recorded periods: the campaign filter applies (K1 / STANDING), unknown → 400', async () => {
    const periods = { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }] };
    const k1 = await run(undefined, { month: '2026-11', campaignId: 'K1' }, periods);
    expect(k1.sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A001', 'A002']);
    expect(k1.sheet('Not captured').slice(1).map((r) => r[0])).toEqual(['A005', 'A007']);
    expect(k1.about.get('Covers')).toBe('November 2026 — every window of the month — campaign "Diwali Windows" only');
    const std = await run(undefined, { month: '2026-11', campaignId: 'STANDING' }, periods);
    expect(std.sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A004']);
    await expect(run(undefined, { month: '2026-11', campaignId: 'nope' }, periods)).rejects.toThrow(
      new BadRequestException(CAMPAIGN_NOT_FOUND_MESSAGE),
    );
  });

  it('switched OFF, the month is after the campaign period → the standing stream only (a campaign capture never fills a standing visit)', async () => {
    const after = await run(undefined, { month: '2026-11' }, { campaignPeriods: [{ fromMonth: '2026-08', toMonth: '2026-10' }] });
    // Recorded periods → the campaign columns are present (each capture says its stream).
    expect(after.header).toContain('Campaign');
    expect(after.sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A001', 'A002', 'A003', 'A004']); // one row per capture
    expect(after.rowOf('A001')('Campaign')).toBe('Diwali Windows');
    expect(after.rowOf('A004')('Campaign')).toBe(NO_CAMPAIGN_CELL);
    const nc = after.sheet('Not captured');
    const nci = (nc[0] as string[]).indexOf('Campaign');
    expect(nc.slice(1).map((r) => [r[0], r[nci]])).toEqual(
      ['A001', 'A002', 'A003', 'A005', 'A006'].map((c) => [c, NO_CAMPAIGN_CELL]),
    );
  });

  it('S2: switched on AND off inside 2026-11 with campaign captures (kept as { 2026-11, 2026-11 }) → both streams stay', async () => {
    const kept = { campaignHistory: true, campaignPeriods: [{ fromMonth: '2026-11', toMonth: '2026-11' }] };
    const { sheet, rowOf } = await run(undefined, { month: '2026-11' }, kept);
    expect(rowOf('A001')('Campaign')).toBe('Diwali Windows');
    expect(rowOf('A004')('Campaign')).toBe(NO_CAMPAIGN_CELL);
    const nc = sheet('Not captured');
    const nci = (nc[0] as string[]).indexOf('Campaign');
    expect(nc.slice(1).map((r) => `${r[0]}:${r[nci]}`)).toEqual([
      'A001:Standing', 'A002:Standing', 'A003:Standing', 'A005:Standing', 'A006:Standing', 'A005:Diwali Windows', 'A007:Diwali Windows',
    ]);
    // The campaign filter still works on that month.
    const k1 = await run(undefined, { month: '2026-11', campaignId: 'K1' }, kept);
    expect(k1.sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A001', 'A002']);
  });

  it('A: the lasting marker alone (switched off, no period) → campaign columns stay, standing stream only', async () => {
    const only = await run(undefined, { month: '2026-11' }, { campaignHistory: true });
    expect(only.header).toContain('Campaign');
    expect(only.rowOf('A001')('Campaign')).toBe('Diwali Windows');
    const nc = only.sheet('Not captured');
    const nci = (nc[0] as string[]).indexOf('Campaign');
    expect(nc.slice(1).map((r) => [r[0], r[nci]])).toEqual(
      ['A001', 'A002', 'A003', 'A005', 'A006'].map((c) => [c, NO_CAMPAIGN_CELL]),
    );
  });

  it('switch ON, the month is before the period began → the standing stream only', async () => {
    const before = await run(true, { month: '2026-11' }, { campaignPeriods: [{ fromMonth: '2026-12', toMonth: null }] });
    const nc = before.sheet('Not captured');
    const ci = (nc[0] as string[]).indexOf('Campaign');
    expect(nc.slice(1).map((r) => [r[0], r[ci]])).toEqual(
      ['A001', 'A002', 'A003', 'A005', 'A006'].map((c) => [c, NO_CAMPAIGN_CELL]),
    );
  });
});

describe('visibility campaigns — Excel, switch-off month kept as a campaign month (owner 2027-01-02)', () => {
  it('Not captured lists no campaign outlet that was never captured that month; standing rows unchanged', async () => {
    const extra = (marked: boolean) => ({
      campaignHistory: true,
      campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11', ...(marked ? { capturedOnlyLastMonth: true } : {}) }],
    });
    const all = await run(undefined, { month: '2026-11' }, extra(false));
    const kept = await run(undefined, { month: '2026-11' }, extra(true));
    const campIdx = (h: unknown[]) => h.indexOf(VISIBILITY_CAMPAIGN_HEADER);
    const nc = (s: typeof all) => {
      const rows = s.sheet('Not captured');
      const i = campIdx(rows[0] as unknown[]);
      return rows.slice(1).map((r) => [r[0], i >= 0 ? r[i] : null]);
    };
    const campaignRows = (s: typeof all) => nc(s).filter(([, c]) => c && c !== NO_CAMPAIGN_CELL);
    expect(campaignRows(all).length).toBeGreaterThan(0);
    expect(campaignRows(kept)).toEqual([]);
    expect(nc(kept).filter(([, c]) => c === NO_CAMPAIGN_CELL)).toEqual(nc(all).filter(([, c]) => c === NO_CAMPAIGN_CELL));
  });
});

describe('visibility campaigns — Excel About: On hold wording (owner sign-off 2027-01-01)', () => {
  it('campaign tenant: only head office decides a held visit — Gifsy is view-only (no "or Gifsy")', async () => {
    const { about } = await run(true);
    const text = String(about.get(VISIBILITY_ON_HOLD_STATUS));
    expect(text).toContain('only head office (a Client Admin) can approve or reject it now (Gifsy is view-only for this client)');
    expect(text).not.toContain('or Gifsy');
  });
  it('Duplicate photo cell (campaign tenants) names where the photo was used before; first 3 + "+N more"', () => {
    expect(duplicateCellWithSources(undefined)).toBe('No');
    expect(duplicateCellWithSources(['A1 · Standing · 2027-01-P1'])).toBe('Yes — same photo as A1 · Standing · 2027-01-P1');
    expect(duplicateCellWithSources(['a', 'b', 'c', 'd', 'e'])).toBe('Yes — same photo as a; b; c +2 more');
  });

  it('non-campaign tenant (Bajaj-shaped): no On hold row at all (unchanged)', async () => {
    const { about } = await run(undefined);
    expect(about.has(VISIBILITY_ON_HOLD_STATUS)).toBe(false);
  });
});

describe('visibility campaigns — Excel, switch ON', () => {
  it('column plan: Campaign after State, Reviewed by role after Reviewed on, hold columns after Overall remark; campaign form photos', async () => {
    const { header } = await run(true);
    const fixed = withCampaignCells<string>(VISIBILITY_REPORT_BASE_HEADERS, {
      campaign: 'Campaign', role: 'Reviewed by role', hold: ['Held by', 'Held on', 'Hold reason'],
    });
    expect(header.slice(0, fixed.length)).toEqual(fixed);
    expect(header.slice(header.indexOf('State'), header.indexOf('State') + 3)).toEqual(['State', 'Campaign', 'Window']);
    expect(header.slice(header.indexOf('Reviewed on'), header.indexOf('Reviewed on') + 6)).toEqual([
      'Reviewed on', 'Reviewed by role', 'Overall remark', 'Held by', 'Held on', 'Hold reason',
    ]);
    // Campaign K1's form adds a "Shelf" photo → its own column group (validated against the CAMPAIGN form version).
    expect(header).toContain('Window 1 – Photo');
    expect(header).toContain('Shelf – Photo');
    expect(header.length).toBe(fixed.length + 12);
  });

  it('rows: campaign names, On hold status + hold cells, Reviewed by role (event actorRole, else the reviewer role)', async () => {
    const { rowOf } = await run(true);
    const c1 = rowOf('A001');
    expect(c1('Campaign')).toBe('Diwali Windows');
    expect(c1('Status')).toBe('Approved');
    expect(c1('Reviewed by')).toBe('Asha Auditor');
    expect(c1('Reviewed by role')).toBe('Visibility Auditor'); // event actorRole MIS_USER
    expect([c1('Held by'), c1('Held on'), c1('Hold reason')]).toEqual(['', '', '']);
    expect(c1('Shelf – Photo')).toBe('Open photo');
    expect(c1('Shelf – Decision')).toBe('Approved');

    const c2 = rowOf('A002');
    expect(c2('Status')).toBe(VISIBILITY_ON_HOLD_STATUS);
    expect(c2('Status')).toBe('On hold');
    expect(c2('Held by')).toBe('Asha Auditor');
    expect(c2('Held on')).toBe('07 Nov 2026, 2:00 pm'); // IST, the same format as the other date columns
    expect(c2('Hold reason')).toBe('Brand not clear — head office to check');
    expect(c2('Reviewed by')).toBe('');
    expect(c2('Reviewed by role')).toBe('');

    const c3 = rowOf('A003');
    expect(c3('Campaign')).toBe('Summer Shelf');
    expect(c3('Status')).toBe('Rejected');
    expect(c3('Reviewed by role')).toBe('Head office (Client Admin)'); // event has no actorRole → user role
    expect(c3('Shelf – Photo')).toBe('Not applicable'); // K2's form has no Shelf photo

    const c4 = rowOf('A004');
    expect(c4('Campaign')).toBe(NO_CAMPAIGN_CELL);
    expect(c4('Reviewed by role')).toBe('Gifsy Admin');
  });

  it('Not captured: one row per missing (outlet, stream) — standing visits ("Standing") + live memberships (campaign name)', async () => {
    const { sheet } = await run(true);
    const nc = sheet('Not captured');
    const hdr: string[] = [...VISIBILITY_NOT_CAPTURED_HEADERS];
    hdr.splice(hdr.indexOf('State') + 1, 0, 'Campaign');
    expect(nc[0]).toEqual(hdr);
    expect(nc.slice(1).map((r) => [r[0], r[hdr.indexOf('Campaign')], r[hdr.indexOf('Status')]])).toEqual([
      // STANDING stream (RET outlets; o4's standing capture fills its visit; a K1/K2 capture never does).
      ['A001', 'Standing', 'Not captured yet'],
      ['A002', 'Standing', 'Not captured yet'],
      ['A003', 'Standing', 'Not captured yet'],
      ['A005', 'Standing', 'Not captured yet'],
      ['A006', 'Standing', 'Not captured yet'], // removed from K2 → standing only
      // CAMPAIGN streams (o1/o2 K1 and o3 K2 are captured): o5 (standing AND in K1) and o7 (campaign-only, WHS).
      ['A005', 'Diwali Windows', 'Not captured yet'],
      ['A007', 'Diwali Windows', 'Not captured yet'],
    ]);
    expect(nc.slice(1).map((r) => r[hdr.indexOf('Outlet Type')])).toEqual([...Array(6).fill('Retailer'), 'Wholesaler']);
  });

  it('an outlet captured in both streams the same month: two Visibility rows (Standing + campaign), no Not captured row for it', async () => {
    const { sheet, header } = await run(true, { month: '2026-11' }, {}, campaignDb({ streams: true }));
    const ci = header.indexOf('Campaign');
    const si = header.indexOf('Status');
    expect(sheet('Visibility').slice(1).filter((r) => r[0] === 'A001').map((r) => [r[ci], r[si]])).toEqual([
      ['Diwali Windows', 'Approved'],
      ['Standing', 'Waiting for review'],
    ]);
    const nc = sheet('Not captured');
    const nci = (nc[0] as string[]).indexOf('Campaign');
    expect(nc.slice(1).map((r) => `${r[0]}:${r[nci]}`)).toEqual([
      'A002:Standing', 'A003:Standing', 'A005:Standing', 'A006:Standing', 'A005:Diwali Windows', 'A007:Diwali Windows',
    ]);
  });

  it('About: On hold count (out of Waiting for review), status + column legends, CAMPAIGNS paragraph', async () => {
    const { about, sheet } = await run(true);
    expect(about.get('Visits in the Visibility sheet')).toBe(4);
    expect(about.get('  Waiting for review')).toBe(0);
    expect(about.get('  On hold')).toBe(1);
    const items = sheet('About').map((r) => r[0]);
    expect(items.indexOf('  On hold')).toBe(items.indexOf('  Not approved — window closed') + 1);
    expect(items.indexOf('On hold')).toBe(items.indexOf('Waiting for review') + 1);
    expect(about.get('On hold')).toMatch(/head office/);
    expect(about.get('Campaign')).toMatch(/"Standing" for the normal \(standing\) visit/);
    expect(about.get('Campaign')).toMatch(/captured twice that month/);
    expect(about.get('Reviewed by role')).toMatch(/Visibility Auditor/);
    expect(about.get('Held by / Held on / Hold reason')).toMatch(/On hold right now/);
    expect(about.get('CAMPAIGNS')).toMatch(/A campaign ADDS visits for its months/);
    expect(about.get('CAMPAIGNS')).toMatch(/captured twice that month/);
    expect(about.get('Covers')).toBe('November 2026 — every window of the month');
    // Every original About item is still there, in the same order.
    expect(items.filter((i) => GOLDEN_ABOUT_ITEMS.includes(i as string))).toEqual(GOLDEN_ABOUT_ITEMS);
  });

  it('Review history uses the campaign form (the Shelf photo of K1 visits is listed)', async () => {
    const { sheet } = await run(true);
    const rows = sheet('Review history').slice(1).map((r) => `${r[0]}:${r[5]}:${r[7]}`);
    expect(rows).toEqual(['A001:Window 1:Approved', 'A001:Shelf:Approved', 'A002:Window 1:Pending', 'A002:Shelf:Pending', 'A004:Window 1:Approved']);
  });

  it('reviewerRoleWords: plain words; unknown role passes through; none → blank', () => {
    expect(reviewerRoleWords('MIS_USER')).toBe('Visibility Auditor');
    expect(reviewerRoleWords('CLIENT_ADMIN')).toBe('Head office (Client Admin)');
    expect(reviewerRoleWords('GIFSY_STAFF')).toBe('Gifsy Staff');
    expect(reviewerRoleWords('SOMETHING')).toBe('SOMETHING');
    expect(reviewerRoleWords(null)).toBe('');
  });
});

describe('visibility campaigns — Excel campaign filter (switch ON)', () => {
  it('campaignId=K1: only K1 visits, history and outlets; Covers + CAMPAIGNS name the campaign', async () => {
    const { sheet, about } = await run(true, { month: '2026-11', campaignId: 'K1' });
    expect(sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A001', 'A002']);
    expect([...new Set(sheet('Review history').slice(1).map((r) => r[0]))]).toEqual(['A001', 'A002']);
    expect(sheet('Not captured').slice(1).map((r) => r[0])).toEqual(['A005', 'A007']);
    expect(about.get('Covers')).toBe('November 2026 — every window of the month — campaign "Diwali Windows" only');
    expect(about.get('CAMPAIGNS')).toMatch(/This file covers the campaign "Diwali Windows" only\./);
  });

  it('campaignId=STANDING: only standing visits, history and missing standing visits; Covers says so', async () => {
    const { sheet, about, header } = await run(true, { month: '2026-11', campaignId: 'STANDING' }, {}, campaignDb({ streams: true }));
    const ci = header.indexOf('Campaign');
    expect(sheet('Visibility').slice(1).map((r) => [r[0], r[ci]])).toEqual([['A001', 'Standing'], ['A004', 'Standing']]);
    expect([...new Set(sheet('Review history').slice(1).map((r) => r[0]))]).toEqual(['A001', 'A004']);
    expect(sheet('Not captured').slice(1).map((r) => r[0])).toEqual(['A002', 'A003', 'A005', 'A006']);
    expect(about.get('Covers')).toBe('November 2026 — every window of the month — standing visits only (not the campaign visits)');
    expect(about.get('CAMPAIGNS')).toMatch(/This file covers the standing visits only\./);
  });

  it('campaignId=K2: o3 only; nothing to list as not captured', async () => {
    const { sheet } = await run(true, { month: '2026-11', campaignId: 'K2' });
    expect(sheet('Visibility').slice(1).map((r) => r[0])).toEqual(['A003']);
    expect(sheet('Not captured').slice(1)).toEqual([]);
  });

  it.each([['KX'], ['nope']])('campaignId=%p (another tenant / unknown) → 400 with the contract message', async (id) => {
    await expect(run(true, { month: '2026-11', campaignId: id })).rejects.toThrow(new BadRequestException(CAMPAIGN_NOT_FOUND_MESSAGE));
  });

  it('parseParams: campaignId is trimmed + passed through; too long → 400; absent → no key', () => {
    expect(VISIBILITY_CAPTURES_KIND.parseParams({ month: '2026-11', campaignId: ' K1 ' }, undefined as any)).toEqual({ month: '2026-11', campaignId: 'K1' });
    expect(VISIBILITY_CAPTURES_KIND.parseParams({ month: '2026-11' }, undefined as any)).toEqual({ month: '2026-11' });
    expect(() => VISIBILITY_CAPTURES_KIND.parseParams({ campaignId: 'x'.repeat(65) }, undefined as any)).toThrow(BadRequestException);
  });
});
