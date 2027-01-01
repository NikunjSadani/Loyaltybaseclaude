/**
 * Audit fix round 2027-01-01 — VisibilityCampaignService on an in-memory Postgres (PGlite) with the REAL Prisma client:
 *   S4  an early-ended membership survives an end-month extension (explicit endedEarlyAt marker; put back clears it)
 *   S10 the draft save and the first-read copy of the tenant form write a campaign event + AuditLog row
 *   S12 a campaign form's sample image must be a guide key of the client (or one of the client's own form's keys)
 *   U3  "remove all N matching" (removableTotal on the list; count re-checked under the lock → 409 when it changed)
 *   U7  switch-summary (assumed Gifsy only; answered with the switch on or off)
 * Months relative to the current IST month (never hardcoded).
 *
 * Run: npx jest src/visibility/campaigns/campaign-audit-fixes.service.spec.ts
 */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { VisibilityCampaignService } from './visibility-campaign.service';
import { CAMPAIGN_AUDIT_ENTITY, currentIstMonth, shiftCampaignMonth } from './campaigns.contract';
import {
  CAMPAIGN_ASSUME_FIRST_MESSAGE,
  CAMPAIGN_FORM_SAMPLE_IMAGE_INVALID_MESSAGE,
  CAMPAIGN_REMOVE_BODY_INVALID_MESSAGE,
  CAMPAIGN_ROLE_REFUSED_MESSAGE,
  campaignRemoveMatchingChangedMessage,
} from './campaign-messages';

const ACTIVE_KEY_SQL =
  'CREATE UNIQUE INDEX "visibility_campaign_outlets_active_key" ON "visibility_campaign_outlets" ("campaignId", "outletId") WHERE "removedAt" IS NULL';
const CUR = currentIstMonth();
const PREV = shiftCampaignMonth(CUR, -1);
const M = (n: number) => shiftCampaignMonth(CUR, n);
const TENANT_SAMPLE = 'visibility-media/t1/2026-07/tenant-sample.jpg';
const FORM = {
  captureGpsOnSubmit: false,
  fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf photo', required: true, order: 1, sampleImageKey: TENANT_SAMPLE }],
};
const cfgOn = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 }, programs: [], subPrograms: [], campaigns: true };
const CFG: Record<string, Record<string, unknown>> = {
  t1: cfgOn,
  t3: { ...cfgOn, campaigns: undefined },
  // Switched OFF after campaign months (recorded periods).
  t6: { ...cfgOn, campaigns: undefined, campaignPeriods: [{ fromMonth: PREV, toMonth: PREV }] },
};

const CA1: JwtPayload = { sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 't1', phone: '1', name: 'Head Office One' };
const GIFSY_T1: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Gifsy Owner', assumed: true };
const GIFSY_T3: JwtPayload = { ...GIFSY_T1, clientId: 't3' };
const GIFSY_HOME: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '9', name: 'Gifsy Owner' };

let pg: PglitePrisma;
let svc: VisibilityCampaignService;
let typeSss = '';
let seq = 0;
const name = (b: string) => `${b} ${++seq}`;

const msgOf = async (p: Promise<unknown>): Promise<{ type: string; message: string }> => {
  try {
    await p;
  } catch (e) {
    return { type: (e as object).constructor.name, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
};

async function outlet(code: string): Promise<string> {
  return (
    await pg.prisma.outlet.create({
      data: { clientId: 't1', outletCode: code, name: `Outlet ${code}`, outletTypeId: typeSss, city: 'Pune', state: 'Maharashtra' },
      select: { id: true },
    })
  ).id;
}

beforeAll(async () => {
  pg = await startPglitePrisma([ACTIVE_KEY_SQL]);
  const p = pg.prisma;
  for (const [id, role, clientId] of [['ca1', 'CLIENT_ADMIN', 't1'], ['g1', 'GIFSY_ADMIN', 'gifsy']] as const) {
    await p.user.create({ data: { id, role, clientId, phone: `p-${id}`, name: `User ${id}` } });
  }
  typeSss = (await p.outletType.create({ data: { code: 'SSS', name: 'SSS' } })).id;
  await p.visibilityForm.create({ data: { clientId: 't1', formSchema: FORM, version: 3 } });
  const tenant = { resolveVisibilityEnabled: async () => true, resolveVisibilityCaptureMode: async () => 'PHOTO_APPROVAL' };
  const settings = { invalidate: () => undefined, getEffectiveSettings: async (c: string) => ({ visibilityConfig: CFG[c] ?? cfgOn }) };
  svc = new VisibilityCampaignService(p as never, tenant as never, settings as never);
}, 240_000);

afterAll(async () => {
  await pg?.close();
}, 60_000);

describe('S4 — an early-ended membership is never extended again', () => {
  it('refit (pure): the marker keeps the own end even when it equals the old campaign end', () => {
    const old = { startMonth: PREV, endMonth: CUR };
    const next = { startMonth: PREV, endMonth: M(3) };
    expect(VisibilityCampaignService.refit({ fromMonth: PREV, toMonth: CUR }, old, next)).toEqual({ fromMonth: PREV, toMonth: M(3) });
    expect(VisibilityCampaignService.refit({ fromMonth: PREV, toMonth: CUR, endedEarlyAt: new Date() }, old, next)).toEqual({ fromMonth: PREV, toMonth: CUR });
  });

  it('remove in the campaign LAST month (captured this month) → marked; extending the end month leaves it; put back clears it', async () => {
    const { campaign } = await svc.create(CA1, { name: name('S4'), startMonth: CUR, endMonth: CUR });
    await pg.prisma.visibilityCampaign.update({ where: { id: campaign.id }, data: { startMonth: PREV } });
    const oKeep = await outlet('S4-KEEP');
    const oRun = await outlet('S4-RUN');
    const base = { clientId: 't1', campaignId: campaign.id, fromMonth: PREV, toMonth: CUR, addedById: 'ca1' };
    await pg.prisma.visibilityCampaignOutlet.create({ data: { ...base, outletId: oKeep, outletCode: 'S4-KEEP' } });
    await pg.prisma.visibilityCampaignOutlet.create({ data: { ...base, outletId: oRun, outletCode: 'S4-RUN' } });
    await pg.prisma.visibilityCapture.create({
      data: { clientId: 't1', outletId: oKeep, outletCode: 'S4-KEEP', outletName: 'x', formVersion: 1, campaignId: campaign.id, windowKey: `${CUR}-P1`, status: 'SUBMITTED' },
    });
    const res = await svc.removeOutlets(CA1, campaign.id, [oKeep]);
    expect(res.outcomes[0].outcome).toBe('ENDS_AFTER_THIS_MONTH');
    const kept = await pg.prisma.visibilityCampaignOutlet.findFirst({ where: { campaignId: campaign.id, outletId: oKeep } });
    expect(kept).toMatchObject({ toMonth: CUR, endedEarlyById: 'ca1' });
    expect(kept!.endedEarlyAt).toBeInstanceOf(Date);

    await svc.update(CA1, campaign.id, { endMonth: M(2) });
    const after = await pg.prisma.visibilityCampaignOutlet.findMany({ where: { campaignId: campaign.id } });
    expect(after.find((m) => m.outletId === oKeep)?.toMonth).toBe(CUR); // NOT put back by the extension
    expect(after.find((m) => m.outletId === oRun)?.toMonth).toBe(M(2)); // runs with the campaign

    // Put back in → runs with the campaign again and the marker is cleared.
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Outlet code'], ['S4-KEEP']]), 'Sheet1');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const pv = await svc.previewOutlets(CA1, campaign.id, { buffer, size: buffer.length, originalname: 'o.xlsx' } as Express.Multer.File, undefined);
    expect(pv.rows.map((r) => r.status)).toEqual(['WILL_ADD']);
    await svc.confirmOutlets(CA1, campaign.id, pv.previewId);
    const back = await pg.prisma.visibilityCampaignOutlet.findFirst({ where: { campaignId: campaign.id, outletId: oKeep } });
    expect(back).toMatchObject({ toMonth: M(2), endedEarlyAt: null, endedEarlyById: null });
  });
});

describe('S10 — form draft save + first-read copy are audited', () => {
  it('saving a draft writes FORM_DRAFT_SAVED (+ AuditLog)', async () => {
    const { campaign } = await svc.create(CA1, { name: name('S10'), startMonth: M(1), endMonth: M(2) });
    await svc.saveFormDraft(CA1, campaign.id, { ...FORM, fields: [{ ...FORM.fields[0], label: 'Shelf (new)' }] });
    const { events } = await svc.history(CA1, campaign.id);
    expect(events[0]).toMatchObject({ action: 'FORM_DRAFT_SAVED', actionLabel: 'Saved a draft of the photo form', changes: { fieldCount: 1 } });
    const audits = await pg.prisma.auditLog.findMany({ where: { entityType: CAMPAIGN_AUDIT_ENTITY, entityId: campaign.id } });
    expect(audits.some((a) => (a.metadata as { campaignAction?: string }).campaignAction === 'FORM_DRAFT_SAVED')).toBe(true);
  });

  it('a campaign without a form: the first read copies the tenant form AND records FORM_COPIED once', async () => {
    const { campaign } = await svc.create(CA1, { name: name('S10c'), startMonth: M(1), endMonth: M(2) });
    await pg.prisma.visibilityCampaignForm.deleteMany({ where: { campaignId: campaign.id } });
    await svc.getForm(CA1, campaign.id);
    await svc.getForm(CA1, campaign.id);
    const copied = (await svc.history(CA1, campaign.id)).events.filter((e) => e.action === 'FORM_COPIED');
    expect(copied).toHaveLength(1);
    expect(copied[0].changes).toMatchObject({ copiedFromTenantVersion: 3 });
  });
});

describe('S12 — campaign form sample images', () => {
  it('a guide key of the client or the client form\'s own sample key is accepted; any other key is refused', async () => {
    const { campaign } = await svc.create(CA1, { name: name('S12'), startMonth: M(1), endMonth: M(2) });
    const withKey = (k: string) => ({ ...FORM, fields: [{ ...FORM.fields[0], sampleImageKey: k }] });
    await expect(svc.saveFormDraft(CA1, campaign.id, withKey(`visibility-media/t1/guide/${CUR}/ref.jpg`))).resolves.toBeDefined();
    await expect(svc.saveFormDraft(CA1, campaign.id, withKey(TENANT_SAMPLE))).resolves.toBeDefined();
    for (const bad of ['visibility-media/t1/u/rep9/2027-01/capture.jpg', 'visibility-media/t2/guide/2027-01/x.jpg', 'visibility-media/t1/2026-07/other.jpg']) {
      expect(await msgOf(svc.saveFormDraft(CA1, campaign.id, withKey(bad)))).toEqual({
        type: BadRequestException.name,
        message: CAMPAIGN_FORM_SAMPLE_IMAGE_INVALID_MESSAGE,
      });
    }
  });
});

describe('U3 — remove all N matching', () => {
  it('removableTotal follows the search; a matching remove acts on all of them; a stale count → 409, nothing removed', async () => {
    const { campaign } = await svc.create(CA1, { name: name('U3'), startMonth: CUR, endMonth: M(1) });
    const ids: string[] = [];
    for (const code of ['U3-A1', 'U3-A2', 'U3-A3', 'U3-B1']) {
      const id = await outlet(code);
      ids.push(id);
      await pg.prisma.visibilityCampaignOutlet.create({
        data: { clientId: 't1', campaignId: campaign.id, outletId: id, outletCode: code, fromMonth: CUR, toMonth: M(1), addedById: 'ca1' },
      });
    }
    const list = await svc.listOutlets(CA1, campaign.id, { q: 'U3-A', limit: 1 });
    expect(list.pagination.total).toBe(3);
    expect(list.removableTotal).toBe(3);
    expect(list.outlets).toHaveLength(1);

    expect(await msgOf(svc.removeOutlets(CA1, campaign.id, { matching: { q: 'U3-A' }, expectedTotal: 2 }))).toEqual({
      type: ConflictException.name,
      message: campaignRemoveMatchingChangedMessage(3),
    });
    expect(await pg.prisma.visibilityCampaignOutlet.count({ where: { campaignId: campaign.id, removedAt: null } })).toBe(4);
    expect(await msgOf(svc.removeOutlets(CA1, campaign.id, { outletIds: [ids[0]], matching: { q: 'x' }, expectedTotal: 1 }))).toMatchObject({
      message: CAMPAIGN_REMOVE_BODY_INVALID_MESSAGE,
    });

    const res = await svc.removeOutlets(CA1, campaign.id, { matching: { q: 'U3-A' }, expectedTotal: 3 });
    expect(res.removed).toBe(3);
    expect(res.outcomes.map((o) => o.outletCode)).toEqual(['U3-A1', 'U3-A2', 'U3-A3']);
    expect((await svc.listOutlets(CA1, campaign.id, {})).removableTotal).toBe(1);
    const ev = (await svc.history(CA1, campaign.id)).events[0];
    expect(ev.changes).toMatchObject({ selection: { kind: 'ALL_MATCHING', q: 'U3-A' } });
  });
});

describe('switched off with recorded campaign periods — read-only campaign list (report filter)', () => {
  it('the list is allowed; every write still refused with the off message; no history → list refused', async () => {
    const CA6: JwtPayload = { sub: 'ca6', role: 'CLIENT_ADMIN', clientId: 't6', phone: '6', name: 'HO Six' };
    const CA3: JwtPayload = { sub: 'ca3', role: 'CLIENT_ADMIN', clientId: 't3', phone: '3', name: 'HO Three' };
    await expect(svc.list(CA6, {})).resolves.toMatchObject({ campaigns: [] });
    expect(await msgOf(svc.create(CA6, { name: 'x', startMonth: CUR, endMonth: CUR }))).toMatchObject({ type: ForbiddenException.name });
    expect(await msgOf(svc.list(CA3, {}))).toMatchObject({ type: ForbiddenException.name });
  });
});

describe('U7 — switch summary', () => {
  it('assumed Gifsy only; answered with the switch off; counts live campaigns / outlets / held captures', async () => {
    expect(await msgOf(svc.switchSummary(CA1))).toMatchObject({ type: ForbiddenException.name, message: CAMPAIGN_ROLE_REFUSED_MESSAGE });
    expect(await msgOf(svc.switchSummary(GIFSY_HOME))).toMatchObject({ type: BadRequestException.name, message: CAMPAIGN_ASSUME_FIRST_MESSAGE });
    const on = await svc.switchSummary(GIFSY_T1);
    expect(on.campaignsOn).toBe(true);
    expect(on.liveCampaigns).toBeGreaterThan(0);
    expect(typeof on.liveOutlets).toBe('number');
    expect(typeof on.heldCaptures).toBe('number');
    const off = await svc.switchSummary(GIFSY_T3);
    expect(off).toEqual({ campaignsOn: false, liveCampaigns: 0, liveOutlets: 0, heldCaptures: 0 });
  });
});
