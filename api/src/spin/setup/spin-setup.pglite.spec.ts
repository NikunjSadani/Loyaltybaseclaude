/** Campaign setup on an in-memory Postgres with the real migration. One connection: races between sessions come later. */
import type { PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StorageService } from '../../storage/storage.service';
import { SpinSetupService } from './spin-setup.service';
import { fromNow, gifsy, HOUR, refusal, startSpinDb } from './spin-setup-testkit-spec';

let pg: PglitePrisma;
let svc: SpinSetupService;
const uploaded: string[] = [];
const storage = {
  generateKey: (folder: string, name: string) => `${folder}/2027-01/uuid${uploaded.length}-${name}`,
  uploadFile: async (_b: Buffer, key: string) => void uploaded.push(key),
  openBoundedObject: jest.fn(async () => null),
};
const user = gifsy();
const PNG = { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), originalname: 'my secret name.png' } as Express.Multer.File;

beforeAll(async () => {
  pg = await startSpinDb();
  svc = new SpinSetupService(pg.prisma as unknown as PrismaService, storage as unknown as StorageService);
}, 240_000);
afterAll(async () => { await pg?.close(); }, 60_000);

type Detail = Awaited<ReturnType<SpinSetupService['getCampaign']>>;
let n = 0;

/** A draft that is ready to switch on: Gold/North, cap 2, one gift with 3 units, one outlet per mobile. */
async function ready(mobiles = ['9876543210']): Promise<Detail> {
  const c = await svc.createCampaign(user, { name: `Event ${++n}`, code: `Event-${n}`, startAt: fromNow(-HOUR).toISOString(), endAt: fromNow(24 * HOUR).toISOString() }, true);
  const id = c.campaign.id;
  await svc.updateCampaign(user, id, { version: 0, terms: 'T', templates: { otp: 'o', claimSubmitted: 'c' } }, true);
  const tierId = (await svc.createTier(user, id, { name: 'Gold' }, true)).tiers[0].id;
  await svc.createRule(user, id, tierId, { zoneName: 'North', winChanceBp: 0, cap: 2 }, true);
  await svc.createPrize(user, id, tierId, { name: 'Fan', valuePaise: 250_000, stock: 3 }, true);
  for (const mobile of mobiles) {
    await pg.prisma.spinEntry.create({
      data: { clientId: 'a', campaignId: id, outletKey: `M:${mobile}`, name: mobile, mobile, tierId, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 3, createdById: 'u' },
    });
  }
  return svc.getCampaign(user, id, true);
}
async function live(mobiles?: string[]): Promise<Detail> {
  const d = await ready(mobiles);
  return svc.switchCampaign(user, d.campaign.id, 'GO_LIVE', { version: d.campaign.version }, true);
}
/** Writes a win for every outlet, not chosen yet. */
async function winAll(d: Detail): Promise<void> {
  const campaignId = d.campaign.id;
  const rule = d.tiers[0].rules[0];
  const base = { clientId: 'a', campaignId };
  for (const e of await pg.prisma.spinEntry.findMany({ where: { campaignId } })) {
    const play = await pg.prisma.spinPlay.create({ data: { ...base, entryId: e.id, seq: 1, requestKey: e.id, result: 'WIN', chanceBp: 1, door: 'LINK' } });
    await pg.prisma.spinEntry.update({ where: { id: e.id }, data: { spinsUsed: 1 } });
    await pg.prisma.spinWin.create({ data: { ...base, entryId: e.id, playId: play.id, tierId: e.tierId, tierName: 'Gold', ruleId: rule.id, zoneKey: 'NORTH', zoneName: 'North' } });
    await pg.prisma.spinRule.update({ where: { id: rule.id }, data: { winners: { increment: 1 } } });
  }
}
const history = (campaignId: string, action: string) => pg.prisma.spinChange.findMany({ where: { campaignId, action }, orderBy: { createdAt: 'asc' } });

describe('campaign', () => {
  it('is created as a draft with a lower-case code; the same code is refused for this client and free for another', async () => {
    const c = await svc.createCampaign(user, { name: ' Diwali ', code: 'DIWALI-1' }, true);
    expect(c.campaign).toMatchObject({ code: 'diwali-1', name: 'Diwali', status: 'DRAFT', state: 'DRAFT', version: 0 });
    expect((await refusal(svc.createCampaign(user, { name: 'x', code: 'diwali-1' }, true))).status).toBe(409);
    await svc.createCampaign(gifsy('b'), { name: 'x', code: 'diwali-1' }, true);
    expect(await history(c.campaign.id, 'CAMPAIGN_CREATE')).toHaveLength(1);
  });

  it('a stale edit is refused and saves nothing; an edit without a change does not raise the version', async () => {
    const d = await ready();
    const { id, version } = d.campaign;
    await svc.updateCampaign(user, id, { version, name: 'New' }, true);
    const r = await refusal(svc.updateCampaign(user, id, { version, name: 'Late' }, true));
    expect(r).toMatchObject({ status: 409, details: { code: 'STALE' } });
    const same = await svc.updateCampaign(user, id, { version: version + 1, name: 'New' }, true);
    expect(same.campaign).toMatchObject({ name: 'New', version: version + 1 });
  });

  it('another client gets "not found" for every kind of request, and changes nothing', async () => {
    const d = await ready();
    const { id } = d.campaign;
    const [t] = d.tiers;
    const b = gifsy('b');
    const calls = [
      svc.getCampaign(b, id, true),
      svc.updateCampaign(b, id, { version: d.campaign.version, name: 'x' }, true),
      svc.switchCampaign(b, id, 'GO_LIVE', { version: d.campaign.version }, true),
      svc.closeCampaign(b, id, { version: d.campaign.version, confirm: true, reason: 'x' }, true),
      svc.createTier(b, id, { name: 'x' }, true),
      svc.updateRule(b, id, t.rules[0].id, { version: 0, cap: 0 }, true),
      svc.updatePrize(b, id, t.prizes[0].id, { version: 0, stock: 9 }, true),
      svc.setPrizeImage(b, id, t.prizes[0].id, 0, PNG, true),
    ];
    for (const c of calls) expect((await refusal(c)).status).toBe(404);
    // A tier of another campaign of the SAME client is not reachable either.
    const other = await ready();
    expect((await refusal(svc.createPrize(user, other.campaign.id, t.id, { name: 'x', valuePaise: 1, stock: 1 }, true))).status).toBe(404);
    expect(await svc.getCampaign(user, id, true)).toEqual({ ...d, campaign: expect.objectContaining({ version: d.campaign.version }) });
    expect((await svc.listCampaigns(b)).items.every((c) => c.id !== id)).toBe(true);
  });

  it('only a Gifsy admin working inside a client may call it', async () => {
    for (const role of ['CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF', 'SALES_ASM', 'ZONAL_ADMIN', 'SSS']) {
      expect((await refusal(svc.listCampaigns(gifsy('a', { role })))).status).toBe(403);
    }
    expect((await refusal(svc.listCampaigns(gifsy('a', { assumed: undefined })))).status).toBe(400);
  });
});

describe('switch on', () => {
  it('returns every gap at once', async () => {
    const c = await svc.createCampaign(user, { name: 'Empty', code: 'empty' }, false);
    const r = await refusal(svc.switchCampaign(user, c.campaign.id, 'GO_LIVE', { version: 0 }, false));
    expect(r.status).toBe(422);
    expect(r.details.reasons).toEqual(c.switchOnGaps);
    expect(r.details.reasons).toEqual(
      expect.arrayContaining(['Set a start date.', 'Set an end date.', 'Add the terms and conditions.', 'Add at least one tier.', 'The outlet list is empty.']),
    );
    expect(r.details.reasons!.length).toBeGreaterThanOrEqual(8);
  });

  it('switches on, pauses and resumes; what it needs can then not be removed', async () => {
    const d = await ready();
    expect(d.switchOnGaps).toEqual([]);
    const { id } = d.campaign;
    let c = await svc.switchCampaign(user, id, 'GO_LIVE', { version: d.campaign.version }, true);
    expect(c.campaign).toMatchObject({ status: 'LIVE', state: 'LIVE' });
    const r = await refusal(svc.updateCampaign(user, id, { version: c.campaign.version, terms: null }, true));
    expect(r.details.reasons).toContain('Add the terms and conditions.');
    expect((await refusal(svc.updateCampaign(user, id, { version: c.campaign.version, code: 'other' }, true))).status).toBe(422);
    c = await svc.switchCampaign(user, id, 'PAUSE', { version: c.campaign.version, reason: 'rain' }, true);
    expect(c.campaign.state).toBe('PAUSED');
    c = await svc.switchCampaign(user, id, 'RESUME', { version: c.campaign.version }, true);
    expect(c.campaign).toMatchObject({ state: 'LIVE', pausedAt: null });
    expect(await history(id, 'CAMPAIGN_PAUSE')).toMatchObject([{ reason: 'rain', actorUserId: 'admin1' }]);
  });
});

describe('shorten and close', () => {
  it('shortening shows the winners at risk and needs a confirmation; lengthening does not', async () => {
    const d = await live(['9876543211', '9876543212']);
    await winAll(d);
    const { id, version } = d.campaign;
    const endAt = fromNow(2 * HOUR).toISOString();
    const r = await refusal(svc.updateCampaign(user, id, { version, endAt }, true));
    expect(r).toMatchObject({ status: 409, details: { code: 'NEEDS_CONFIRMATION', confirm: 'confirmShorten', unchosenWinners: 2 } });
    const s = await svc.updateCampaign(user, id, { version, endAt, confirmShorten: true }, true);
    expect(s.campaign.endAt?.toISOString()).toBe(endAt);
    await svc.updateCampaign(user, id, { version: version + 1, endAt: fromNow(9 * HOUR).toISOString() }, true);
    expect(await history(id, 'CAMPAIGN_DATES')).toHaveLength(2);
  });

  it('closing needs a confirmation and a reason, forfeits only unchosen winners, and is final', async () => {
    const d = await live(['9876543213', '9876543214']);
    await winAll(d);
    const { id, version } = d.campaign;
    const [chosen] = await pg.prisma.spinWin.findMany({ where: { campaignId: id } });
    const prize = d.tiers[0].prizes[0];
    await pg.prisma.spinWin.update({ where: { id: chosen.id }, data: { claimStatus: 'CHOSEN', prizeId: prize.id, prizeName: 'Fan', prizeValuePaise: 1n, chosenAt: new Date() } });
    await pg.prisma.spinPrize.update({ where: { id: prize.id }, data: { reserved: 1 } });

    expect((await refusal(svc.closeCampaign(user, id, { version, reason: 'done' }, true))).details).toMatchObject({ confirm: 'confirm', unchosenWinners: 1 });
    expect((await refusal(svc.closeCampaign(user, id, { version, confirm: true }, true))).status).toBe(422);
    const c = await svc.closeCampaign(user, id, { version, confirm: true, reason: 'done' }, true);
    expect(c.forfeited).toBe(1);
    expect(c.campaign).toMatchObject({ status: 'CLOSED', state: 'STOPPED', closedForfeited: 1, closeReason: 'done' });
    expect(c.totals).toMatchObject({ winners: 2, unchosenWinners: 0, claims: { CHOSEN: 1, FORFEITED: 1 } });
    // Stock and winner counts do not move.
    expect(c.tiers[0]).toMatchObject({ units: { stock: 3, reserved: 1, free: 2 }, winners: 2 });
    const wins = await pg.prisma.spinWin.findMany({ where: { campaignId: id } });
    expect(wins.filter((w) => w.claimStatus === 'FORFEITED' && w.forfeitedAt)).toHaveLength(1);

    const v = c.campaign.version;
    for (const p of [
      () => svc.closeCampaign(user, id, { version: v, confirm: true, reason: 'x' }, true),
      () => svc.switchCampaign(user, id, 'RESUME', { version: v }, true),
      () => svc.updateCampaign(user, id, { version: v, endAt: fromNow(99 * HOUR).toISOString() }, true),
      () => svc.updateCampaign(user, id, { version: v, terms: 'new' }, true),
      () => svc.createTier(user, id, { name: 'Late' }, true),
    ]) expect((await refusal(p())).status).toBe(422);
  });
});

describe('facts about a run', () => {
  it('come from the list, the caps, the gifts and the wins', async () => {
    const d = await live(['9876543221', '9876543222', '9876543223', '9876543224']);
    const { id } = d.campaign;
    expect(d.publicUrl).toBeNull();
    expect(d.runFacts).toEqual({ outlets: 4, spinsTotal: 12, maxWinners: 0, freeGifts: 3, unwinnable: [{ tierName: 'Gold', zoneName: 'North', outlets: 4, why: 'CHANCE_ZERO' }], chosenNotSubmitted: 0 });
    const list = await pg.prisma.spinEntry.findMany({ where: { campaignId: id }, orderBy: { mobile: 'asc' } });
    const own = (i: number, data: object) => pg.prisma.spinEntry.update({ where: { id: list[i].id }, data });
    await own(0, { winChanceBp: 10_000 });
    await own(1, { winChanceBp: 1, spinsUsed: 3 }); // no spin left
    await own(2, { winChanceBp: 0 });
    expect((await svc.getCampaign(user, id, true)).runFacts).toMatchObject({ maxWinners: 1, unwinnable: [{ outlets: 2, why: 'CHANCE_ZERO' }] });
    await pg.prisma.spinRule.updateMany({ where: { campaignId: id }, data: { cap: 4 } });
    await winAll(d);
    // Everybody has won: nobody can win again, and nothing is wrong with the set-up.
    expect((await svc.getCampaign(user, id, true)).runFacts).toMatchObject({ outlets: 4, maxWinners: 0, unwinnable: [] });
  });

  it('winners who chose but still have to send or correct their details are counted before ending earlier, before closing and after it', async () => {
    const d = await live(['9876543225', '9876543226', '9876543227']);
    await pg.prisma.spinRule.updateMany({ where: { campaignId: d.campaign.id }, data: { cap: 3 } });
    await winAll(d);
    const { id, version } = d.campaign;
    const wins = await pg.prisma.spinWin.findMany({ where: { campaignId: id } });
    const chosen = { prizeId: d.tiers[0].prizes[0].id, prizeName: 'Fan', prizeValuePaise: 1n, chosenAt: new Date(), claimStatus: 'CHOSEN' as const };
    await pg.prisma.spinWin.update({ where: { id: wins[0].id }, data: chosen });
    const details = { claimantName: 'Asha', address: '1 Main Rd', panNumber: 'ABCDE1234F', panImageKey: 'k', panSource: 'OUTLET' as const, detailsSource: 'OUTLET' as const, consentAt: new Date(), consentText: 'x', submittedAt: new Date() };
    await pg.prisma.spinWin.update({ where: { id: wins[1].id }, data: { ...chosen, ...details, claimStatus: 'SENT_BACK', sentBackAt: new Date(), sentBackReason: 'Photo unclear' } });
    expect((await svc.getCampaign(user, id, true)).runFacts.chosenNotSubmitted).toBe(2);
    const shorten = await refusal(svc.updateCampaign(user, id, { version, endAt: fromNow(2 * HOUR).toISOString() }, true));
    expect(shorten).toMatchObject({ message: expect.stringMatching(/2 winner\(s\) chose a gift/), details: { confirm: 'confirmShorten', unchosenWinners: 1, chosenNotSubmitted: 2 } });
    expect((await refusal(svc.closeCampaign(user, id, { version, reason: 'x' }, true))).details).toMatchObject({ confirm: 'confirm', unchosenWinners: 1, chosenNotSubmitted: 2 });
    expect(await svc.closeCampaign(user, id, { version, confirm: true, reason: 'x' }, true)).toMatchObject({ forfeited: 1, chosenNotSubmitted: 2, runFacts: { chosenNotSubmitted: 2, maxWinners: 0 } });
  });
});

describe('tiers, win chances and gifts', () => {
  it('an unused tier needs no gift to switch on, and can be removed any time before the stop', async () => {
    const d = await ready();
    const { id } = d.campaign;
    const spare = async (name: string) => (await svc.createTier(user, id, { name, sortOrder: 5 }, true)).tiers.find((t) => t.name === name)!;
    const one = await spare('One');
    await svc.createRule(user, id, one.id, { zoneName: 'North', winChanceBp: 10_000, cap: 0, acceptFullChance: true }, true);
    let c = await svc.switchCampaign(user, id, 'GO_LIVE', { version: d.campaign.version }, true);
    expect(c.campaign.state).toBe('LIVE');
    c = await svc.deleteTier(user, id, one.id, 0, true);
    expect(c.tiers.map((t) => t.name)).toEqual(['Gold']);
    expect((await history(id, 'TIER_EDIT')).at(-1)).toMatchObject({ entityId: one.id, before: { name: 'One' }, after: { deleted: true } });

    // Used tiers stay: Gold has a gift, an outlet, and then a win.
    await winAll(c);
    expect((await refusal(svc.deleteTier(user, id, d.tiers[0].id, 0, true))).details.reasons).toHaveLength(3);
    // Paused is not stopped.
    const two = await spare('Two');
    const three = await spare('Three');
    c = await svc.switchCampaign(user, id, 'PAUSE', { version: c.campaign.version }, true);
    c = await svc.deleteTier(user, id, two.id, 0, true);
    await svc.closeCampaign(user, id, { version: c.campaign.version, confirm: true, reason: 'done' }, true);
    expect((await refusal(svc.deleteTier(user, id, three.id, 0, true))).message).toMatch(/stopped/);
  });

  it('a tier with listed outlets or a cap still needs a gift before the campaign resumes', async () => {
    const d = await live();
    const { id } = d.campaign;
    const silver = (await svc.createTier(user, id, { name: 'Silver', sortOrder: 5 }, true)).tiers[1];
    await svc.createRule(user, id, silver.id, { zoneName: 'North', winChanceBp: 10_000, cap: 0, acceptFullChance: true }, true);
    await pg.prisma.spinEntry.create({
      data: { clientId: 'a', campaignId: id, outletKey: 'M:9876500001', name: 'S', mobile: '9876500001', tierId: silver.id, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u' },
    });
    const c = await svc.switchCampaign(user, id, 'PAUSE', { version: d.campaign.version }, true);
    expect((await refusal(svc.switchCampaign(user, id, 'RESUME', { version: c.campaign.version }, true))).details.reasons).toEqual(['Tier "Silver" has no gift in stock.']);
  });

  it('tier names are unique ignoring case', async () => {
    const d = await ready();
    const { id } = d.campaign;
    expect((await refusal(svc.createTier(user, id, { name: ' gold ' }, true))).status).toBe(422);
    const spare = (await svc.createTier(user, id, { name: 'Spare', sortOrder: 5, colours: { background: '#abcdef' } }, true)).tiers[1];
    expect(spare.colours).toEqual({ background: '#ABCDEF' });
    expect((await refusal(svc.createTier(user, id, { name: 'Z', colours: { background: 'red;}' } }, true))).status).toBe(422);
    expect((await refusal(svc.deleteTier(user, id, d.tiers[0].id, 0, true))).details.reasons).toHaveLength(2);
    expect((await svc.deleteTier(user, id, spare.id, 0, true)).tiers).toHaveLength(1);
  });

  it('a 0 chance is real; 100% needs acceptance; out of range is refused', async () => {
    const d = await ready();
    const { id } = d.campaign;
    const tierId = d.tiers[0].id;
    expect(d.tiers[0].rules[0]).toMatchObject({ winChanceBp: 0, outlets: 1 });
    expect((await refusal(svc.createRule(user, id, tierId, { zoneName: 'South', winChanceBp: 10_000, cap: 1 }, true))).details.confirm).toBe('acceptFullChance');
    expect((await refusal(svc.createRule(user, id, tierId, { zoneName: 'South', winChanceBp: 10_001, cap: 1, acceptFullChance: true }, true))).status).toBe(422);
    expect((await refusal(svc.createRule(user, id, tierId, { zoneName: 'NORTH', winChanceBp: 1, cap: 1 }, true))).status).toBe(422);
    const c = await svc.createRule(user, id, tierId, { zoneName: 'South', winChanceBp: 10_000, cap: 1, acceptFullChance: true }, true);
    const south = c.tiers[0].rules.find((r) => r.zoneName === 'South')!;
    await svc.updateRule(user, id, south.id, { version: 0, zoneName: 'West' }, true);
    expect((await refusal(svc.updateRule(user, id, d.tiers[0].rules[0].id, { version: 0, zoneName: 'East' }, true))).message).toMatch(/cannot be renamed/);
  });

  it('once live, caps and stock obey the core rules', async () => {
    const d = await live(['9876543215', '9876543216']);
    await winAll(d);
    const { id } = d.campaign;
    const [rule] = d.tiers[0].rules;
    const [fan] = d.tiers[0].prizes;
    expect((await refusal(svc.updateRule(user, id, rule.id, { version: 0, cap: 4 }, true))).message).toMatch(/only 3 gift/);
    expect((await refusal(svc.updateRule(user, id, rule.id, { version: 0, cap: 1 }, true))).message).toMatch(/2 outlet\(s\) that have already won/);
    expect((await refusal(svc.updatePrize(user, id, fan.id, { version: 0, stock: 1 }, true))).details.reasons).toHaveLength(2);
    expect((await refusal(svc.retirePrize(user, id, fan.id, { version: 0 }, true))).status).toBe(422);
    await svc.createPrize(user, id, d.tiers[0].id, { name: 'Lamp', valuePaise: 100, stock: 2 }, true);
    const c = await svc.retirePrize(user, id, fan.id, { version: 0, reason: 'broken' }, true);
    expect(c.tiers[0].units).toEqual({ stock: 2, reserved: 0, free: 2 });
    // Retired: only the stock, up for a lost parcel, or down again after a typing mistake.
    for (const no of [{ name: 'Other' }, { valuePaise: 1 }, { stock: 9, name: 'Other' }]) {
      expect((await refusal(svc.updatePrize(user, id, fan.id, { version: 1, ...no }, true))).message).toMatch(/retired/);
    }
    await svc.updatePrize(user, id, fan.id, { version: 1, stock: 9 }, true);
    expect(await pg.prisma.spinPrize.findUnique({ where: { id: fan.id } })).toMatchObject({ stock: 9, retiredAt: expect.any(Date) });
    await svc.updatePrize(user, id, fan.id, { version: 2, stock: 2 }, true);
    await pg.prisma.spinPrize.update({ where: { id: fan.id }, data: { reserved: 1 } });
    expect((await refusal(svc.updatePrize(user, id, fan.id, { version: 3, stock: 0 }, true))).message).toMatch(/cannot go below the 1 unit/);
    // Also when the tier's other gifts are short: a retired gift does not count for them.
    await pg.prisma.spinPrize.updateMany({ where: { tierId: d.tiers[0].id, id: { not: fan.id } }, data: { stock: 0 } });
    await svc.updatePrize(user, id, fan.id, { version: 3, stock: 1 }, true);
    expect(await pg.prisma.spinPrize.findUnique({ where: { id: fan.id } })).toMatchObject({ stock: 1, reserved: 1, retiredAt: expect.any(Date) });
    expect(await history(id, 'PRIZE_RETIRE')).toMatchObject([{ reason: 'broken' }]);
  });

  it('a gift edit is recorded with its old and new value', async () => {
    const d = await ready();
    const [fan] = d.tiers[0].prizes;
    const c = await svc.updatePrize(user, d.campaign.id, fan.id, { version: 0, valuePaise: 300_000, reason: 'new price' }, true);
    expect(c.tiers[0].prizes[0]).toMatchObject({ valuePaise: 300_000, version: 1 });
    expect(await history(d.campaign.id, 'PRIZE_EDIT')).toMatchObject([{ before: { valuePaise: '250000' }, after: { valuePaise: '300000' }, reason: 'new price' }]);
    expect((await refusal(svc.createPrize(user, d.campaign.id, d.tiers[0].id, { name: 'FAN', valuePaise: 1, stock: 1 }, true))).status).toBe(422);
  });
});

describe('images', () => {
  it('are checked by content and stored under the public prefix, without the uploaded file name', async () => {
    const d = await ready();
    const { id, version } = d.campaign;
    const c = await svc.setLookImage(user, id, 'logo', version, PNG, true);
    expect(c.campaign.images.logo).toMatch(/^\/api\/spin\/setup\/images\?key=spin-public%2Fa%2F/);
    expect(uploaded.at(-1)).toMatch(new RegExp(`^spin-public/a/${id}/[^/]+/[^/]+-logo\\.png$`));
    const p = await svc.setPrizeImage(user, id, d.tiers[0].prizes[0].id, 0, PNG, true);
    expect(p.tiers[0].prizes[0].imageUrl).toContain('spin-public');
    // Colours changed later keep the image.
    const k = await svc.updateCampaign(user, id, { version: version + 1, colours: { page: '#112233' } }, true);
    expect(k.campaign).toMatchObject({ images: { logo: c.campaign.images.logo }, colours: { page: '#112233' } });
    // The same colours in another order are no change.
    const two = await svc.updateCampaign(user, id, { version: version + 2, colours: { wheel: '#000000', bg: '#FFFFFF' } }, true);
    expect((await svc.updateCampaign(user, id, { version: version + 3, colours: { bg: '#ffffff', wheel: '#000000' } }, true)).campaign.version).toBe(two.campaign.version);
    const fake = { buffer: Buffer.from('<svg onload=alert(1)>'), originalname: 'x.png', mimetype: 'image/png' } as Express.Multer.File;
    expect((await refusal(svc.setLookImage(user, id, 'logo', 9, fake, true))).status).toBe(400);
  });

  it('serves only wheel images of this client', async () => {
    storage.openBoundedObject.mockClear();
    for (const key of ['kyc/a/pan.png', 'spin-private/a/c/2027-01/pan.png', 'spin-public/b/c/2027-01/x.png', 'spin-public/a/../b/2027-01/x.png', 'spin-public/a/x.png']) {
      expect((await refusal(svc.openImage(user, key))).status).toBe(404);
    }
    expect(storage.openBoundedObject).not.toHaveBeenCalled();
    await refusal(svc.openImage(user, 'spin-public/a/c/2027-01/x.png'));
    expect(storage.openBoundedObject).toHaveBeenCalledTimes(1);
  });
});
