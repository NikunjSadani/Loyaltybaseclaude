/** The outlet list on an in-memory Postgres with the real migration. One connection: races between sessions come later. */
import * as XLSX from 'xlsx';
import type { PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import type { PrismaService } from '../../prisma/prisma.service';
import { fromNow, gifsy, holdStaffSlots, HOUR, refusal, startSpinDb, waitsForSlot } from '../setup/spin-setup-testkit-spec';
import { SpinListUploadService } from './spin-list-upload.service';
import { SpinListService } from './spin-list.service';

let pg: PglitePrisma;
let up: SpinListUploadService;
let list: SpinListService;
const user = gifsy();
const HEAD = ['Mobile', 'Outlet name', 'Tier', 'Zone', 'Spins', 'Outlet ID', 'Win chance (%)', 'Employee code', 'Cases purchased'];

beforeAll(async () => {
  pg = await startSpinDb();
  up = new SpinListUploadService(pg.prisma as unknown as PrismaService);
  list = new SpinListService(pg.prisma as unknown as PrismaService);
  const p = pg.prisma;
  await p.user.createMany({
    data: [
      { id: 'uo', clientId: 'a', phone: '+919000000001', name: 'Owner', role: 'SSS', status: 'ACTIVE' },
      { id: 'us', clientId: 'a', phone: '9000000050', name: 'Rep', role: 'SALES_ISR', status: 'ACTIVE' },
    ],
  });
  await p.salesHierarchyLevel.create({ data: { id: 'lv', clientId: 'a', code: 'ISR', name: 'ISR', level: 1 } });
  await p.salesUser.create({ data: { id: 'su', clientId: 'a', userId: 'us', hierarchyLevelId: 'lv', employeeCode: 'Emp1' } });
  await p.outletType.create({ data: { id: 'ot', code: 'RET', name: 'Retail' } });
  await p.channelPartner.create({ data: { id: 'cp', clientId: 'a', userId: 'uo', partnerCode: 'P1', businessName: 'P', ownerName: 'P', phone: '9000000099' } });
  const o = { clientId: 'a', outletTypeId: 'ot', city: 'Panaji', state: 'Goa', zone: 'North' };
  await p.outlet.createMany({
    data: [
      { ...o, id: 'o1', outletCode: 'Reg1', name: 'Reg One', partnerId: 'cp', phone: '9000000098' },
      { ...o, id: 'o2', outletCode: 'REG2', name: 'Reg Two', phone: '09000000002' },
      { ...o, id: 'o3', outletCode: 'REG3', name: 'No phone' },
      { ...o, id: 'o9', clientId: 'b', outletCode: 'REG9', name: 'Other client', phone: '9000000009' },
    ],
  });
}, 240_000);
afterAll(async () => { await pg?.close(); }, 60_000);

let n = 0;
async function campaign(): Promise<string> {
  const id = `c${++n}`;
  const base = { clientId: 'a', campaignId: id };
  await pg.prisma.spinCampaign.create({ data: { id, clientId: 'a', code: `code-${n}`, name: id, status: 'LIVE', startAt: fromNow(-HOUR), endAt: fromNow(HOUR), createdById: 'u' } });
  await pg.prisma.spinTier.create({ data: { id: `${id}-t`, ...base, name: 'Gold', nameKey: 'GOLD' } });
  await pg.prisma.spinRule.create({ data: { id: `${id}-r`, ...base, tierId: `${id}-t`, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 5000, cap: 5 } });
  return id;
}
function file(rows: unknown[][]): Express.Multer.File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'Outlets');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'list.xlsx' } as Express.Multer.File;
}
const r = (mobile: string, name: string, spins: number | string = 2, code = '', chance: number | string = '', emp = '') => [mobile, name, 'Gold', 'North', spins, code, chance, emp];
async function save(c: string, rows: unknown[][], mode: 'ADD' | 'SET' = 'ADD') {
  const p = await up.previewFile(user, c, file(rows), mode);
  return up.confirm(user, c, p.id, { acceptWarnings: ['STAFF_MOBILE', 'FULL_CHANCE', 'REPEAT_FILE'] });
}
const entries = (c: string) => pg.prisma.spinEntry.findMany({ where: { campaignId: c }, orderBy: { mobile: 'asc' } });

describe('upload', () => {
  it('previews without saving, then saves, links registered outlets by any-case ID, and records history', async () => {
    const c = await campaign();
    const p = await up.previewFile(user, c, file([r('9000000001', 'One', 2, 'REG1', '', 'emp1'), r('9811111111', 'Two', 3), r('9000000009', 'Not ours', 1, 'REG9'), r('12', 'Bad')]), 'ADD');
    expect(p).toMatchObject({ status: 'PREVIEWED', canConfirm: true, outcomes: { NEW: 3, REJECTED: 1 } });
    expect(await entries(c)).toHaveLength(0);
    const done = await up.confirm(user, c, p.id, {});
    expect(done).toMatchObject({ status: 'CONFIRMED', outcomes: { NEW: 3, REJECTED: 1 } });
    const [one, other, two] = await entries(c);
    expect(one).toMatchObject({ outletKey: 'ID:REG1', outletCode: 'Reg1', outletId: 'o1', partnerId: 'cp', salesUserId: 'su', employeeCode: 'Emp1', spinsTotal: 2, lastUploadId: p.id });
    expect(two).toMatchObject({ outletKey: 'M:9811111111', outletId: null, spinsTotal: 3 });
    // Another client's outlet is never linked.
    expect(other).toMatchObject({ outletCode: 'REG9', outletId: null });
    expect(await pg.prisma.spinChange.count({ where: { campaignId: c, action: 'LIST_UPLOAD', entityType: 'ENTRY' } })).toBe(3);
    // A second confirm writes nothing.
    await up.confirm(user, c, p.id, {});
    expect(await pg.prisma.spinChange.count({ where: { campaignId: c } })).toBe(4);
    const rows = await up.uploadRows(user, c, p.id, { outcome: 'REJECTED' });
    expect(rows).toMatchObject({ total: 1, items: [{ rowNumber: 5, reasons: [expect.stringMatching(/10-digit/)] }] });
  });

  it('a stale preview saves only the rows that still do what was shown, and lists the others', async () => {
    const c = await campaign();
    await save(c, [r('9811111101', 'A', 1, 'A'), r('9811111102', 'B', 1, 'B')]);
    const rows = [r('9811111101', 'A', 2, 'A'), r('9811111102', 'B', 2, 'B')];
    const first = await up.previewFile(user, c, file(rows), 'ADD');
    const [a] = await entries(c);
    await list.spins(user, c, a.id, { version: a.version, mode: 'ADD', n: 10 });
    const done = await up.confirm(user, c, first.id, {});
    expect(done.outcomes).toMatchObject({ UPDATED: 1, REJECTED: 1 });
    expect((await entries(c)).map((e) => e.spinsTotal)).toEqual([11, 3]);
    const { items } = await up.uploadRows(user, c, first.id, { outcome: 'REJECTED' });
    expect(items[0].reasons[0]).toMatch(/Not saved/);
    // Two previews of one list: the second confirm cannot add the spins again.
    const p1 = await up.previewFile(user, c, file([r('9811111102', 'B', 4, 'B')]), 'ADD');
    const p2 = await up.previewFile(user, c, file([r('9811111102', 'B', 4, 'B')]), 'ADD');
    await up.confirm(user, c, p1.id, {});
    expect((await refusal(up.confirm(user, c, p2.id, { acceptWarnings: ['REPEAT_FILE'] }))).status).toBe(422);
    expect((await entries(c))[1].spinsTotal).toBe(7);
  });

  it('warnings must be accepted: staff mobile, 100% chance, and the same file added twice', async () => {
    const c = await campaign();
    const f = file([r('9000000050', 'Staff', 1), r('9811111121', 'Sure', 1, '', 100)]);
    const p = await up.previewFile(user, c, f, 'ADD');
    const no = await refusal(up.confirm(user, c, p.id, { acceptWarnings: ['STAFF_MOBILE'] }));
    expect(no).toMatchObject({ status: 409, details: { confirm: 'acceptWarnings', warnings: [{ code: 'FULL_CHANCE', count: 1 }] } });
    expect(await entries(c)).toHaveLength(0);
    await up.confirm(user, c, p.id, { acceptWarnings: ['STAFF_MOBILE', 'FULL_CHANCE'] });
    expect(await entries(c)).toMatchObject([{ staffMobileAcceptedBy: 'admin1', winChanceBp: null }, { staffMobileAcceptedBy: null, winChanceBp: 10_000 }]);
    expect((await up.previewFile(user, c, f, 'ADD')).warnings.map((w) => w.code)).toEqual(['REPEAT_FILE']);
    expect((await up.previewFile(user, c, f, 'SET')).warnings).toEqual([]);
  });

  it('held rows block the confirm until decided; "same outlet" gives a mobile-only entry its ID', async () => {
    const c = await campaign();
    // An ID nobody knows with REG2's mobile: the uploader says it is really another outlet.
    const first = await up.previewFile(user, c, file([r('9000000002', 'Two', 1, 'OWN'), r('9811111131', 'Mob', 1)]), 'ADD');
    expect(first.outcomes).toMatchObject({ NEW: 1, HELD: 1 });
    await up.choose(user, c, first.id, { choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }] });
    await up.confirm(user, c, first.id, {});
    const p = await up.previewFile(user, c, file([r('9811111131', 'Mob', 1, 'NEWID'), r('9000000002', 'Two', 1)]), 'ADD');
    expect(p).toMatchObject({ canConfirm: false, outcomes: { HELD: 2 } });
    expect((await refusal(up.confirm(user, c, p.id, {}))).message).toMatch(/2 row\(s\) still need a choice/);
    const { items } = await up.uploadRows(user, c, p.id, { outcome: 'HELD' });
    expect(items[1].candidates.map((x) => x.type)).toEqual(['ENTRY', 'OUTLET']);
    const all = await up.choose(user, c, p.id, { sameOutletForAll: true });
    expect(all.outcomes).toMatchObject({ UPDATED: 1, HELD: 1 });
    expect((await refusal(up.choose(user, c, p.id, { choices: [{ rowNumber: 3, action: 'SAME_OUTLET', type: 'ENTRY', id: 'x' }] }))).status).toBe(422);
    await up.choose(user, c, p.id, { choices: [{ rowNumber: 3, action: 'SAME_OUTLET', type: 'OUTLET', id: 'o2' }] });
    await up.confirm(user, c, p.id, {});
    const saved = await entries(c);
    expect(saved).toHaveLength(3);
    expect(saved.find((e) => e.mobile === '9811111131')).toMatchObject({ outletKey: 'ID:NEWID', spinsTotal: 2, version: 1 });
    expect(saved.find((e) => e.outletId === 'o2')).toMatchObject({ outletKey: 'ID:REG2', spinsTotal: 1 });
  });

  it('is refused after the stop, for a discarded preview, and for another client', async () => {
    const c = await campaign();
    const f = file([r('9811111141', 'A')]);
    const p = await up.previewFile(user, c, f, 'ADD');
    for (const call of [() => up.getUpload(gifsy('b'), c, p.id), () => up.confirm(gifsy('b'), c, p.id, {}), () => up.previewFile(gifsy('b'), c, f, 'ADD'), () => list.list(gifsy('b'), c, {})]) {
      expect((await refusal(call())).status).toBe(404);
    }
    expect((await refusal(up.uploads(gifsy('a', { role: 'CLIENT_ADMIN' }), c))).status).toBe(403);
    const gone = await up.previewFile(user, c, f, 'ADD');
    await up.discard(user, c, gone.id);
    expect((await refusal(up.confirm(user, c, gone.id, {}))).status).toBe(409);
    await pg.prisma.spinCampaign.update({ where: { id: c }, data: { endAt: fromNow(-1000) } });
    expect((await refusal(up.confirm(user, c, p.id, {}))).message).toMatch(/stopped/);
    expect((await refusal(up.previewFile(user, c, f, 'ADD'))).message).toMatch(/stopped/);
    expect(await entries(c)).toHaveLength(0);
  });

  it('5,000 rows: new and then updated, with a fixed number of queries', async () => {
    const c = await campaign();
    const rows = Array.from({ length: 5_000 }, (_, i) => r(String(7_000_000_000 + i), `Shop ${i}`, 1, `B${i}`));
    let queries = 0;
    const spy = jest.spyOn(pg.pool, 'query');
    const connect = jest.spyOn(pg.pool, 'connect');
    await save(c, rows);
    const again = await save(c, rows, 'ADD');
    queries = spy.mock.calls.length + connect.mock.calls.length;
    spy.mockRestore();
    connect.mockRestore();
    expect(again.outcomes.UPDATED).toBe(5_000);
    const total = await pg.prisma.spinEntry.aggregate({ where: { campaignId: c }, _sum: { spinsTotal: true }, _count: true });
    expect(total).toEqual({ _count: 5_000, _sum: { spinsTotal: 10_000 } });
    expect(queries).toBeGreaterThan(0);
    expect(queries).toBeLessThan(300);
  }, 180_000);
});

/** Registered outlets of this test only: [id, code, phone, login status?]. */
async function outlets(...rows: [id: string, code: string, phone: string | null, login?: 'ACTIVE' | 'INACTIVE'][]): Promise<void> {
  for (const [id, outletCode, phone, status] of rows) {
    if (status) {
      await pg.prisma.user.create({ data: { id: `u-${id}`, clientId: 'a', phone: phone!, name: id, role: 'SSS', status } });
      await pg.prisma.channelPartner.create({ data: { id: `p-${id}`, clientId: 'a', userId: `u-${id}`, partnerCode: id, businessName: id, ownerName: id, phone: phone! } });
    }
    await pg.prisma.outlet.create({ data: { id, clientId: 'a', outletTypeId: 'ot', outletCode, name: id, city: 'P', state: 'Kerala', zone: 'South', phone, partnerId: status ? `p-${id}` : null } });
  }
}
const heldRow = async (c: string, uploadId: string) => (await up.uploadRows(user, c, uploadId, { outcome: 'HELD' })).items[0];

describe('a mobile that already belongs to a known outlet', () => {
  it.each(['SET', 'ADD'] as const)('an old list uploaded again after the registered phone changed never adds the outlet twice (%s)', async (mode) => {
    const k = mode === 'SET' ? '31' : '32';
    await outlets([`k${k}`, `K${k}`, `90000001${k}`]);
    const c = await campaign();
    await save(c, [r(`90000001${k}`, 'One', 2, `K${k}`)]);
    await pg.prisma.outlet.update({ where: { id: `k${k}` }, data: { phone: `90000002${k}` } });
    const p = await up.previewFile(user, c, file([r(`90000001${k}`, 'One')]), mode);
    expect(p).toMatchObject({ canConfirm: false, outcomes: { HELD: 1, NEW: 0 } });
    expect(await heldRow(c, p.id)).toMatchObject({ canGiveId: true, canBeDifferent: true, candidates: [{ type: 'ENTRY', mobile: `90000002${k}`, usedEarlier: true }] });
    await up.choose(user, c, p.id, { sameOutletForAll: true });
    if (mode === 'ADD') await up.confirm(user, c, p.id, {});
    expect(await entries(c)).toHaveLength(1);
  });

  it('an earlier mobile from "Change mobile" and "Link to outlet" is remembered, for rows with and without an ID', async () => {
    await outlets(['k33', 'K33', '9000000133']);
    const c = await campaign();
    await save(c, [r('9811112201', 'A'), r('9811112203', 'B')]);
    const [a, b] = await entries(c);
    await list.changeMobile(user, c, a.id, { version: 0, mobile: '9811112202', reason: 'typo' });
    await list.link(user, c, b.id, { version: 0, outletCode: 'K33', reason: 'same shop', accept: true });
    const p = await up.previewFile(user, c, file([r('9811112201', 'A'), r('9811112201', 'A', 2, 'NEW1'), r('9811112203', 'B')]), 'ADD');
    expect(p.outcomes).toMatchObject({ HELD: 2, REJECTED: 1 }); // two rows share a mobile, one of them without an ID
    const q = await up.previewFile(user, c, file([r('9811112201', 'A'), r('9811112203', 'B', 2, 'NEW2')]), 'ADD');
    expect(q.outcomes).toMatchObject({ HELD: 2, NEW: 0 });
    expect((await heldRow(c, q.id)).candidates).toMatchObject([{ id: a.id, mobile: '9811112202', usedEarlier: true }]);
    await up.choose(user, c, q.id, { choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }, { rowNumber: 3, action: 'SAME_OUTLET', type: 'ENTRY', id: b.id }] });
    await up.confirm(user, c, q.id, {});
    expect((await entries(c)).map((e) => [e.outletKey, e.mobile, e.spinsTotal])).toEqual([
      ['ID:K33', '9000000133', 4], ['M:9811112201', '9811112201', 2], ['M:9811112202', '9811112202', 2],
    ]);
  });

  it('an ID that lost its leading zeros is held, not added; the answer lists the registered outlet once', async () => {
    await outlets(['k34', '00134', '9000000134']);
    const c = await campaign();
    const p = await up.previewFile(user, c, file([r('9000000134', 'Zero', 2, 134 as unknown as string)]), 'ADD');
    expect(await heldRow(c, p.id)).toMatchObject({ outletCode: '134', canBeDifferent: true, candidates: [{ type: 'OUTLET', id: 'k34' }] });
    await up.choose(user, c, p.id, { sameOutletForAll: true });
    await up.confirm(user, c, p.id, {});
    expect(await entries(c)).toMatchObject([{ outletKey: 'ID:00134', outletId: 'k34' }]);
    const again = await up.previewFile(user, c, file([r('9000000134', 'Zero', 2, 134 as unknown as string)]), 'ADD');
    expect((await heldRow(c, again.id)).candidates).toMatchObject([{ type: 'ENTRY' }]);
  });

  it('DIFFERENT_OUTLET is refused where it is not offered', async () => {
    const c = await campaign();
    await save(c, [r('9811112211', 'A')]);
    const p = await up.previewFile(user, c, file([r('9811112211', 'A', 1, 'X1')]), 'ADD');
    expect((await refusal(up.choose(user, c, p.id, { choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }] }))).message).toMatch(/cannot be a different outlet/);
  });

  it('"Link to outlet" refuses to put two entries on one mobile and names the other; outlets with their own registered IDs may share', async () => {
    await outlets(['k35', 'K35', '9000000135'], ['k36', 'K36', '9000000136'], ['k37', 'K37', '9000000136']);
    const c = await campaign();
    await save(c, [r('9811112221', 'A'), r('9811112222', 'Bina')]);
    const [a, b] = await entries(c);
    await pg.prisma.spinEntry.update({ where: { id: b.id }, data: { mobile: '9000000135', outletKey: 'M:9000000135' } });
    const link = (outletCode: string, accept = true) => list.link(user, c, a.id, { version: 0, outletCode, reason: 'x', accept });
    expect((await refusal(link('K35'))).message).toMatch(/"Bina"/);
    // The same when the other one has an ID that is registered nowhere.
    await pg.prisma.spinEntry.update({ where: { id: b.id }, data: { outletCode: 'OWN', outletKey: 'ID:OWN' } });
    expect((await refusal(link('K35'))).message).toMatch(/"Bina"/);
    // Bina had the number only earlier: a warning to accept.
    await list.changeMobile(user, c, b.id, { version: 0, mobile: '9811112229', reason: 'x' });
    expect((await refusal(link('K35', false))).details.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/"Bina".*earlier/)]));
    await save(c, [r('9000000136', 'K37', 1, 'K37')]);
    expect(await link('K36')).toMatchObject({ mobile: '9000000136', linkedOutlet: { id: 'k36' } });
  });

  it('"Change mobile": outlets without a registered ID share a mobile only after an explicit yes', async () => {
    const c = await campaign();
    await save(c, [r('9811112231', 'A', 1, 'A1'), r('9811112232', 'B', 1, 'B1'), r('9811112233', 'C')]);
    const [a, , third] = await entries(c);
    const change = (id: string, mobile: string, accept?: boolean) => list.changeMobile(user, c, id, { version: 0, mobile, reason: 'x', accept });
    expect((await refusal(change(a.id, '9811112233'))).message).toMatch(/"C".*already uses this mobile/);
    expect((await refusal(change(third.id, '9811112232', true))).message).toMatch(/"B".*already uses this mobile/);
    expect((await refusal(change(third.id, '9000000002', true))).message).toMatch(/Link to outlet/);
    expect((await refusal(change(a.id, '9811112232'))).details.warnings).toEqual([expect.stringMatching(/"B"/)]);
    expect((await change(a.id, '9811112232', true)).mobile).toBe('9811112232');
  });
});

describe('more ways to list one shop twice', () => {
  const zero = (n: number) => n as unknown as string;

  it('0045 and 45 in one file, and lost zeros with an unknown mobile, are held', async () => {
    const c = await campaign();
    const p = await up.previewFile(user, c, file([r('9811113001', 'S', 2, '0045'), r('9811113001', 'S', 2, zero(45))]), 'SET');
    expect(p).toMatchObject({ canConfirm: false, outcomes: { HELD: 2, NEW: 0 } });
    await up.choose(user, c, p.id, { choices: [{ rowNumber: 3, action: 'SKIP' }] });
    await up.confirm(user, c, p.id, {});
    expect(await entries(c)).toMatchObject([{ outletKey: 'ID:0045' }]);
    await outlets(['z1', '000045', '9811113002']);
    const q = await up.previewFile(user, c, file([r('9811113009', 'S', 2, zero(45))]), 'SET');
    expect((await heldRow(c, q.id)).candidates).toMatchObject([{ type: 'ENTRY', outletCode: '0045' }, { type: 'OUTLET', id: 'z1' }]);
  });

  it('listed by ID, registered later on another mobile: a row with that mobile points to the listed one', async () => {
    const c = await campaign();
    await save(c, [r('9811113011', 'S', 2, 'LATER1')]);
    await outlets(['z2', 'later1', '9811113012']);
    const p = await up.previewFile(user, c, file([r('9811113012', 'S')]), 'SET');
    expect((await heldRow(c, p.id)).candidates).toMatchObject([{ type: 'ENTRY', outletCode: 'LATER1' }]);
  });

  it('the outlet phone is known although the login signs in; both for listed and unlisted outlets', async () => {
    await outlets(['z3', 'Z3', '9811113021', 'ACTIVE']);
    await pg.prisma.outlet.update({ where: { id: 'z3' }, data: { phone: '9811113022' } });
    const c = await campaign();
    const row = [r('9811113022', 'S')];
    expect((await heldRow(c, (await up.previewFile(user, c, file(row), 'SET')).id)).candidates).toMatchObject([{ type: 'OUTLET', id: 'z3', mobile: '9811113021' }]);
    await save(c, [r('9811113021', 'S', 2, 'Z3')]);
    expect((await heldRow(c, (await up.previewFile(user, c, file(row), 'SET')).id)).candidates).toMatchObject([{ type: 'ENTRY', mobile: '9811113021', usedEarlier: false }]);
    expect((await list.list(user, c, {})).items).toMatchObject([{ mobile: '9811113021' }]); // sign-in is unchanged
  });

  it('a number that a linked outlet no longer uses can move to another shop after a warning', async () => {
    await outlets(['z4', 'Z4', '9811113031']);
    const c = await campaign();
    await save(c, [r('9811113031', 'Linked', 2, 'Z4'), r('9811113035', 'Other')]);
    await pg.prisma.outlet.update({ where: { id: 'z4' }, data: { phone: '9811113032' } });
    const other = (await entries(c)).find((e) => !e.outletId)!;
    const move = (accept?: boolean) => list.changeMobile(user, c, other.id, { version: 0, mobile: '9811113031', reason: 'x', accept });
    expect((await refusal(move())).details.warnings).toEqual([expect.stringMatching(/"Linked".*earlier/)]);
    expect((await move(true)).mobile).toBe('9811113031');
  });

  it('linking an entry that already shares its mobile names the other entry; so does another number of the registered outlet', async () => {
    await outlets(['z5', 'Z5', '9811113041', 'ACTIVE']);
    await pg.prisma.outlet.update({ where: { id: 'z5' }, data: { phone: '9811113049' } });
    const c = await campaign();
    const p = await up.previewFile(user, c, file([r('9811113041', 'A', 1, 'A5'), r('9811113041', 'Bina', 1, 'B5'), r('9811113049', 'Cara')]), 'SET');
    await up.choose(user, c, p.id, { choices: [2, 3].map((rowNumber) => ({ rowNumber, action: 'DIFFERENT_OUTLET' as const })).concat({ rowNumber: 4, action: 'NEW_ID', outletCode: 'C5' } as never) });
    await up.confirm(user, c, p.id, {});
    const a = (await entries(c)).find((e) => e.name === 'A')!;
    const link = (accept?: boolean) => list.link(user, c, a.id, { version: 0, outletCode: 'Z5', reason: 'x', accept });
    const { warnings } = (await refusal(link())).details;
    expect(warnings).toEqual(expect.arrayContaining([expect.stringMatching(/"Bina".*already uses this mobile/), expect.stringMatching(/"Cara".*9811113049/)]));
    expect(await link(true)).toMatchObject({ mobile: '9811113041', linkedOutlet: { id: 'z5' } });
  });

  it('moving one outlet to a tier without gifts returns the note an upload shows', async () => {
    const c = await campaign();
    const base = { clientId: 'a', campaignId: c };
    await pg.prisma.spinTier.create({ data: { id: `${c}-s`, ...base, name: 'Silver', nameKey: 'SILVER' } });
    await pg.prisma.spinRule.create({ data: { ...base, tierId: `${c}-s`, zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 1, cap: 0 } });
    await pg.prisma.spinPrize.create({ data: { ...base, tierId: `${c}-t`, name: 'Mixer', valuePaise: 1n, stock: 1 } });
    await save(c, [r('9811113051', 'A')]);
    const [e] = await entries(c);
    const moved = await list.update(user, c, e.id, { version: 0, tierId: `${c}-s` });
    expect(moved.notes).toEqual(['Tier "Silver" has no gift in stock, so this outlet cannot win yet.']);
    expect((await list.update(user, c, e.id, { version: 1, name: 'B' })).notes).toEqual([]);
    expect((await list.update(user, c, e.id, { version: 2, tierId: `${c}-t` })).notes).toEqual([]);
  });

  it('5,000 registered outlets, five to each owner phone: nothing is held, first time or again', async () => {
    const o = Array.from({ length: 5_000 }, (_, i) => ({ id: `many${i}`, clientId: 'a', outletTypeId: 'ot', outletCode: String(700_000 + i), name: `Many ${i}`, city: 'P', state: 'Kerala', zone: 'South', phone: String(8_000_000_000 + Math.floor(i / 5)) }));
    await pg.prisma.outlet.createMany({ data: o });
    const c = await campaign();
    const rows = o.map((x) => r(x.phone, x.name, 1, zero(Number(x.outletCode))));
    for (const outcome of ['NEW', 'UPDATED'] as const) {
      const p = await up.previewFile(user, c, file(rows), 'ADD');
      expect(p.outcomes).toMatchObject({ HELD: 0, REJECTED: 0, [outcome]: 5_000 });
      await up.confirm(user, c, p.id, { acceptWarnings: ['REPEAT_FILE'] });
    }
  }, 180_000);
});

describe('a blocked outlet', () => {
  it('is rejected with the reason, shown with it, and never listed again under its numbers', async () => {
    await outlets(['k41', 'K41', '9000000141', 'ACTIVE'], ['k42', 'K42', '9000000142', 'INACTIVE']);
    const c = await campaign();
    await save(c, [r('9000000141', 'Shop', 2, 'K41')]);
    const [e] = await entries(c);
    await pg.prisma.user.update({ where: { id: 'u-k41' }, data: { status: 'INACTIVE', phone: '9000000149' } });

    const p = await up.previewFile(user, c, file([r('9000000141', 'S', 1, 'K41'), r('9000000142', 'S', 1, 'K42'), r('9000000149', 'S')]), 'ADD');
    expect(p.outcomes).toMatchObject({ REJECTED: 2, HELD: 1 });
    const { items } = await up.uploadRows(user, c, p.id, { outcome: 'REJECTED' });
    for (const i of items) expect(i.reasons[0]).toMatch(/login for this outlet is switched off/);
    const picked = await up.previewPick(user, c, { spinsMode: 'SET', tierId: `${c}-t`, zoneName: 'North', spins: 1, filter: { outletCodes: ['K42'] } });
    expect((await up.uploadRows(user, c, picked.id, {})).items).toMatchObject([{ outcome: 'REJECTED', reasons: [expect.stringMatching(/switched off/)] }]);

    expect((await list.list(user, c, {})).items).toMatchObject([{ mobile: '', mobileProblem: expect.stringMatching(/switched off/), uploadedMobile: '9000000141' }]);
    expect((await refusal(list.changeMobile(user, c, e.id, { version: 0, mobile: '9811112241', reason: 'x', accept: true }))).message).toMatch(/switched off/);
    const other = await campaign();
    await save(other, [r('9811112242', 'A')]);
    const [a] = await entries(other);
    expect((await refusal(list.link(user, other, a.id, { version: 0, outletCode: 'K42', reason: 'x', accept: true }))).message).toMatch(/switched off/);
  });
});

describe('the current mobile and the outlet ID as typed in Loyaltybase', () => {
  it('search finds the current mobile, however it was typed; inner double spaces in an ID match', async () => {
    await outlets(['k51', 'K  51', '9000000151']);
    const c = await campaign();
    await save(c, [r('9000000151', 'Shop', 2, 'k 51'), r('9811112251', 'Other')]);
    expect(await entries(c)).toMatchObject([{ outletId: 'k51', outletCode: 'K  51', outletKey: 'ID:K 51' }, {}]);
    await pg.prisma.outlet.update({ where: { id: 'k51' }, data: { phone: '+91 90000-00152' } });
    for (const q of ['9000000152', '0000 0015', '+91 90000 00152']) expect((await list.list(user, c, { q })).items.map((i) => [i.name, i.mobile])).toEqual([['Shop', '9000000152']]);
    const p = await up.previewPick(user, c, { spinsMode: 'SET', tierId: `${c}-t`, zoneName: 'North', spins: 9, filter: { outletCodes: [' k   51 '] } });
    expect(p.outcomes).toMatchObject({ UPDATED: 1, REJECTED: 0 });
  });
});

describe('what changes between the check and the lock', () => {
  /** Runs `change` after confirm has checked everything and before it locks the campaign. */
  async function confirmWith(c: string, id: string, change: () => Promise<unknown>) {
    const real = pg.prisma.$transaction.bind(pg.prisma) as (...a: unknown[]) => Promise<unknown>;
    let calls = 0;
    const spy = jest.spyOn(pg.prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      if (++calls === 2) await change();
      return real(...args);
    }) as never);
    try {
      return await up.confirm(user, c, id, {});
    } finally {
      spy.mockRestore();
      expect(calls).toBeGreaterThanOrEqual(2);
    }
  }
  const setup = async (prefix: string) => {
    const c = await campaign();
    await save(c, [r(`${prefix}1`, 'A', 3, 'A'), r(`${prefix}2`, 'B', 3, 'B')]);
    const p = await up.previewFile(user, c, file([r(`${prefix}1`, 'A', 2, 'A'), r(`${prefix}2`, 'B', 2, 'B'), r(`${prefix}3`, 'C', 2)]), 'ADD');
    return { c, id: p.id, list: await entries(c) };
  };

  it('a spin played meanwhile is kept and stops nothing', async () => {
    const x = await setup('981111226');
    const done = await confirmWith(x.c, x.id, () => pg.prisma.spinEntry.update({ where: { id: x.list[0].id }, data: { spinsUsed: 2 } }));
    expect(done.outcomes).toMatchObject({ UPDATED: 2, NEW: 1, REJECTED: 0 });
    expect((await entries(x.c)).map((e) => [e.spinsTotal, e.spinsUsed])).toEqual([[5, 2], [5, 0], [2, 0]]);
  });

  it('a win, an edit, a new entry on the same mobile, and a new registered outlet are all seen under the lock', async () => {
    const win = await setup('981111227');
    const base = { clientId: 'a', campaignId: win.c, entryId: win.list[0].id };
    const won = await confirmWith(win.c, win.id, async () => {
      await pg.prisma.spinPlay.create({ data: { id: `pl-${win.c}`, ...base, seq: 1, requestKey: 'k', result: 'WIN', chanceBp: 1, door: 'LINK' } });
      await pg.prisma.spinWin.create({ data: { ...base, playId: `pl-${win.c}`, tierId: `${win.c}-t`, tierName: 'Gold', ruleId: `${win.c}-r`, zoneKey: 'NORTH', zoneName: 'North' } });
    });
    expect(won.outcomes).toMatchObject({ UPDATED: 1, NEW: 1, REJECTED: 1 });

    const edit = await setup('981111228');
    // On another server: a different object, so it has its own database slots.
    const elsewhere = new SpinListService(new Proxy(pg.prisma, {}) as unknown as PrismaService);
    const edited = await confirmWith(edit.c, edit.id, () => elsewhere.spins(user, edit.c, edit.list[0].id, { version: 0, mode: 'ADD', n: 10 }));
    expect(edited.outcomes).toMatchObject({ UPDATED: 1, NEW: 1, REJECTED: 1 });

    const added = await setup('981111229');
    const twice = await confirmWith(added.c, added.id, () =>
      pg.prisma.spinEntry.create({ data: { clientId: 'a', campaignId: added.c, outletKey: 'ID:Z', outletCode: 'Z', name: 'Z', mobile: '9811112293', tierId: `${added.c}-t`, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u' } }),
    );
    expect(twice.outcomes).toMatchObject({ UPDATED: 2, NEW: 0, REJECTED: 1 });

    const reg = await setup('981111230');
    const late = await confirmWith(reg.c, reg.id, () => outlets(['k61', 'K61', '9811112303']));
    expect(late.outcomes).toMatchObject({ UPDATED: 2, NEW: 0, REJECTED: 1 });
  });

  it('a choice made in another window, a second confirm, and the stop', async () => {
    const x = await setup('981111231');
    const stale = await refusal(confirmWith(x.c, x.id, () => pg.prisma.spinListUpload.update({ where: { id: x.id }, data: { updatedAt: fromNow(5_000) } })));
    expect(stale).toMatchObject({ status: 409, details: { code: 'STALE' } });
    const y = await setup('981111232');
    const once = await confirmWith(y.c, y.id, () => pg.prisma.spinListUpload.update({ where: { id: y.id }, data: { status: 'CONFIRMED' } }));
    expect(once.status).toBe('CONFIRMED');
    expect((await entries(y.c)).map((e) => e.spinsTotal)).toEqual([3, 3]);
    const z = await setup('981111233');
    expect((await refusal(confirmWith(z.c, z.id, () => pg.prisma.spinCampaign.update({ where: { id: z.c }, data: { endAt: fromNow(-1000) } })))).message).toMatch(/stopped/);
  });
});

describe('pick from Loyaltybase', () => {
  it('uses the current registered mobile and lists what could not be picked', async () => {
    const c = await campaign();
    const pick = { spinsMode: 'SET' as const, tierId: `${c}-t`, zoneName: 'North', spins: 4 };
    expect((await refusal(up.previewPick(user, c, { ...pick, filter: {} }))).message).toMatch(/at least one filter/);
    const p = await up.previewPick(user, c, { ...pick, filter: { outletCodes: ['reg1', 'REG2', 'reg3', 'REG9'], states: ['Goa'] } });
    expect(p.outcomes).toMatchObject({ NEW: 2, REJECTED: 2 });
    const { items } = await up.uploadRows(user, c, p.id, { outcome: 'REJECTED' });
    expect(items.map((x) => [x.outletCode, x.reasons[0]])).toEqual([['REG3', expect.stringMatching(/no mobile in Loyaltybase/)], ['REG9', expect.stringMatching(/No registered outlet/)]]);
    await up.confirm(user, c, p.id, {});
    expect(await entries(c)).toMatchObject([{ outletId: 'o1', mobile: '9000000001', name: 'Reg One', spinsTotal: 4 }, { outletId: 'o2', mobile: '9000000002' }]);
    expect(await up.pickerOptions(user, c)).toMatchObject({ outletTypes: [{ id: 'ot', name: 'Retail' }], zones: expect.arrayContaining([{ name: 'North', outlets: 3 }]), states: expect.arrayContaining([{ name: 'Goa', outlets: 3 }]) });
  });
});

describe('one outlet', () => {
  it('list: search, filters, paging and the current mobile', async () => {
    const c = await campaign();
    await save(c, [r('9000000001', 'Alpha', 2, 'REG1'), r('9811111151', 'Beta')]);
    expect(await list.list(user, c, { q: '9000000001' })).toMatchObject({ total: 1, items: [{ name: 'Alpha', mobile: '9000000001', linkedOutlet: { id: 'o1' }, employeeName: null, win: null }] });
    expect((await list.list(user, c, { linked: 'false' })).items.map((i) => i.name)).toEqual(['Beta']);
    expect(await list.list(user, c, { page: 2, pageSize: 1 })).toMatchObject({ total: 2, items: [{ name: 'Beta' }] });
    expect((await list.list(user, c, { won: 'true' })).total).toBe(0);
  });

  it('edit: stale refused; 0% stored; 100% needs acceptance; unknown zone refused; history written', async () => {
    const c = await campaign();
    await save(c, [r('9811111161', 'A')]);
    const [e] = await entries(c);
    const v1 = await list.update(user, c, e.id, { version: 0, winChanceBp: 0, casesPurchased: 5, employeeCode: 'EMP1' });
    expect(v1).toMatchObject({ winChanceBp: 0, casesPurchased: 5, employeeCode: 'Emp1', employeeName: 'Rep', version: 1 });
    expect((await list.update(user, c, e.id, { version: 1, casesPurchased: 5 })).version).toBe(1);
    expect((await refusal(list.update(user, c, e.id, { version: 0, name: 'x' }))).details.code).toBe('STALE');
    expect((await refusal(list.update(user, c, e.id, { version: 1, winChanceBp: 10_000 }))).details.confirm).toBe('acceptFullChance');
    expect((await refusal(list.update(user, c, e.id, { version: 1, zoneName: 'South' }))).status).toBe(422);
    expect(await pg.prisma.spinChange.findMany({ where: { entityId: e.id, action: 'ENTRY_EDIT' } })).toMatchObject([{ before: { winChanceBp: null }, after: { winChanceBp: 0, casesPurchased: '5.00' } }]);
  });

  it('spins: add and set, never below used', async () => {
    const c = await campaign();
    await save(c, [r('9811111171', 'A', 2)]);
    const [e] = await entries(c);
    await pg.prisma.spinEntry.update({ where: { id: e.id }, data: { spinsUsed: 2 } });
    expect((await list.spins(user, c, e.id, { version: 0, mode: 'ADD', n: 3 })).spinsTotal).toBe(5);
    expect((await refusal(list.spins(user, c, e.id, { version: 1, mode: 'SET', n: 1 }))).message).toMatch(/already used/);
  });

  it('change mobile: keeps the entry, moves its key, refuses taken and registered mobiles, asks about staff', async () => {
    const c = await campaign();
    await save(c, [r('9811111181', 'A'), r('9811111182', 'B'), r('9000000001', 'L', 1, 'REG1')]);
    const [linked, a] = await entries(c);
    const change = (id: string, mobile: string, version = 0, accept?: boolean) => list.changeMobile(user, c, id, { version, mobile, reason: 'typo', accept });
    expect((await refusal(change(linked.id, '9811111189'))).message).toMatch(/Change it in Loyaltybase/);
    expect((await refusal(change(a.id, '9811111182'))).message).toMatch(/already uses this mobile/);
    expect((await refusal(change(a.id, '9000000002'))).message).toMatch(/Link to outlet/);
    expect((await refusal(change(a.id, '9000000050'))).details.confirm).toBe('accept');
    await change(a.id, '9000000050', 0, true);
    await change(a.id, '+91 98111 11189', 1);
    const now = await pg.prisma.spinEntry.findUnique({ where: { id: a.id } });
    expect(now).toMatchObject({ mobile: '9811111189', outletKey: 'M:9811111189', spinsTotal: 2, staffMobileAcceptedAt: null, version: 2 });
  });

  it('link: refused when the outlet is already listed; a different mobile must be accepted; spins stay', async () => {
    const c = await campaign();
    await save(c, [r('9811111191', 'A', 7), r('9000000001', 'L', 1, 'REG1')]);
    const [, a] = await entries(c);
    const link = (outletCode: string, accept?: boolean) => list.link(user, c, a.id, { version: 0, outletCode, reason: 'same shop', accept });
    expect((await refusal(link('reg1'))).message).toMatch(/already has an entry/);
    expect((await refusal(link('REG9'))).message).toMatch(/no registered outlet/);
    const { warnings, confirm } = (await refusal(link('reg2'))).details;
    expect(confirm).toBe('accept');
    expect(warnings).toEqual(['"A" will be linked to registered outlet "Reg Two" (ID REG2), whose current mobile in Loyaltybase is 9000000002. A link cannot be removed.', expect.stringMatching(/instead of 9811111191/)]);
    expect(await link('reg2', true)).toMatchObject({ mobile: '9000000002', outletCode: 'REG2', linkedOutlet: { id: 'o2' }, spinsTotal: 7 });
    expect(await pg.prisma.spinChange.findMany({ where: { entityId: a.id, action: 'ENTRY_LINK' } })).toMatchObject([{ reason: 'same shop', before: { outletKey: 'M:9811111191' } }]);
  });

  it('link asks even when nothing else would change, also for an outlet without a mobile in Loyaltybase', async () => {
    const c = await campaign();
    await save(c, [r('9811111198', 'Same'), r('9811111197', 'Quiet')]);
    // Listed before the outlet was registered with this number.
    await pg.prisma.spinEntry.updateMany({ where: { campaignId: c, name: 'Same' }, data: { mobile: '9000000002', outletKey: 'M:9000000002' } });
    const [same, quiet] = await entries(c);
    const asked = await refusal(list.link(user, c, same.id, { version: 0, outletCode: 'REG2', reason: 'x' }));
    expect(asked).toMatchObject({ status: 409, details: { confirm: 'accept', warnings: [expect.stringMatching(/"Reg Two" \(ID REG2\).*9000000002.*cannot be removed/)] } });
    expect((await entries(c))[0].outletId).toBeNull();
    expect((await refusal(list.link(user, c, quiet.id, { version: 0, outletCode: 'REG3', reason: 'x' }))).details.warnings).toEqual([expect.stringMatching(/"No phone" \(ID REG3\).*no mobile in Loyaltybase, so 9811111197 stays.*cannot be removed/)]);
    expect(await list.link(user, c, same.id, { version: 0, outletCode: 'REG2', reason: 'x', accept: true })).toMatchObject({ linkedOutlet: { id: 'o2' } });
  });

  it('after the stop only contact details can be corrected', async () => {
    const c = await campaign();
    await save(c, [r('9811111195', 'A')]);
    const [e] = await entries(c);
    await pg.prisma.spinCampaign.update({ where: { id: c }, data: { endAt: fromNow(-1000) } });
    for (const call of [
      list.update(user, c, e.id, { version: 0, winChanceBp: 1 }),
      list.spins(user, c, e.id, { version: 0, mode: 'ADD', n: 1 }),
      list.changeMobile(user, c, e.id, { version: 0, mobile: '9811111196', reason: 'x' }),
      list.link(user, c, e.id, { version: 0, outletCode: 'REG1', reason: 'x' }),
    ]) expect((await refusal(call)).message).toMatch(/stopped/);
    expect((await list.update(user, c, e.id, { version: 0, name: 'A2' })).name).toBe('A2');
  });
});

describe('"same outlet" from the second number of a registered outlet', () => {
  it('saves one linked entry with the number it signs in with', async () => {
    const c = await campaign();
    // Reg1 signs in with 9000000001; 9000000098 is the outlet's own phone.
    const p = await up.previewFile(user, c, file([r('9000000098', 'One')]), 'ADD');
    expect(p.outcomes).toMatchObject({ HELD: 1 });
    expect((await up.choose(user, c, p.id, { sameOutletForAll: true })).outcomes).toMatchObject({ NEW: 1 });
    await up.confirm(user, c, p.id, {});
    expect(await entries(c)).toMatchObject([{ outletId: 'o1', outletCode: 'Reg1', mobile: '9000000001' }]);
    // The same file again, and the outlet by its ID, both mean that entry.
    const again = await up.previewFile(user, c, file([r('9000000098', 'One')]), 'ADD');
    expect((await up.uploadRows(user, c, again.id, {})).items[0].candidates).toMatchObject([{ type: 'ENTRY' }]);
    expect((await up.previewFile(user, c, file([r('9000000001', 'One', 2, 'reg1')]), 'ADD')).outcomes).toMatchObject({ UPDATED: 1 });
  });
});

describe('spins of the whole list on an upload', () => {
  it('before, after and the most for one outlet; a saved upload keeps its own numbers', async () => {
    const c = await campaign();
    await save(c, [r('9811119001', 'A', 5, 'SA'), r('9811119002', 'B', 7, 'SB'), r('9811119003', 'Not in the file', 100)]);
    const rows = [r('9811119001', 'A', 4, 'SA'), ['9811119002', 'B', 'Gold', 'North', '', 'SB', '', '', ''], r('9811119004', 'C', 3), r('9811119005', 'Bad', 'many')];
    const add = await up.previewFile(user, c, file(rows), 'ADD');
    expect(add).toMatchObject({ outcomes: { UPDATED: 1, UNCHANGED: 1, NEW: 1, REJECTED: 1 }, spinsBefore: 112, spinsAfter: 119, highestSpins: 9 });
    // B is unchanged, and has the most.
    const set = await up.previewFile(user, c, file(rows), 'SET');
    expect(set).toMatchObject({ spinsBefore: 112, spinsAfter: 114, highestSpins: 7 });
    expect((await up.uploadRows(user, c, set.id, {})).items[0]).not.toHaveProperty('resultSpins');
    expect(await up.confirm(user, c, add.id, {})).toMatchObject({ status: 'CONFIRMED', spinsMode: 'ADD', spinsBefore: 112, spinsAfter: 119, highestSpins: 9 });
    await save(c, [r('9811119006', 'Later', 50)]);
    expect(await up.getUpload(user, c, add.id)).toMatchObject({ spinsBefore: 112, spinsAfter: 119 });
  });
  it('a row that waits for a choice counts once it is decided', async () => {
    const c = await campaign();
    await save(c, [r('9811119011', 'A', 5, 'A1')]);
    const p = await up.previewFile(user, c, file([r('9811119011', 'A', 6)]), 'ADD');
    expect(p).toMatchObject({ outcomes: { HELD: 1 }, spinsBefore: 5, spinsAfter: 5, highestSpins: 0 });
    expect(await up.choose(user, c, p.id, { sameOutletForAll: true })).toMatchObject({ spinsBefore: 5, spinsAfter: 11, highestSpins: 11 });
  });
});

describe('"same outlet" for all', () => {
  it('counts and decides exactly the rows with one candidate that can be saved, on the true number of candidates', async () => {
    const c = await campaign();
    const shared = Array.from({ length: 11 }, (_, i) => ({
      clientId: 'a', campaignId: c, outletKey: `ID:S${i}`, outletCode: `S${i}`, name: `S${i}`, mobile: '9811118801', tierId: `${c}-t`, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u',
    }));
    await pg.prisma.spinEntry.createMany({
      data: [...shared, { ...shared[0], outletKey: 'ID:ONE', outletCode: 'ONE', mobile: '9811118802' }, { ...shared[0], outletKey: 'ID:TWO', outletCode: 'TWO', mobile: '9811118803' }],
    });
    const rows = [r('9811118801', 'Many'), r('9811118802', 'One'), ['9811118803', 'Fault', 'Bronze', 'North', 2, '', '', '', ''], r('9811118804', 'New')];
    const p = await up.previewFile(user, c, file(rows), 'ADD');
    expect(p).toMatchObject({ outcomes: { HELD: 3, NEW: 1 }, sameOutletForAllCount: 1 });
    const { items } = await up.uploadRows(user, c, p.id, { outcome: 'HELD' });
    expect(items).toMatchObject([{ candidatesTotal: 11 }, { candidatesTotal: 1, candidates: [{ cannotSave: null }] }, { candidatesTotal: 1, candidates: [{ cannotSave: expect.stringMatching(/Bronze/) }] }]);
    expect(items[0].candidates).toHaveLength(10);
    expect(items[0]).not.toHaveProperty('candidateSet');
    const all = await up.choose(user, c, p.id, { sameOutletForAll: true });
    expect(all).toMatchObject({ outcomes: { HELD: 2, UPDATED: 1, NEW: 1 }, sameOutletForAllCount: 0 });
    const after = await up.uploadRows(user, c, p.id, {});
    expect(after.items.map((x) => x.choice?.action ?? null)).toEqual([null, 'SAME_OUTLET', null, null]);
  });

  it("refuses a choice for a row that no choice can save with the row's own reason, and still lets it be left out", async () => {
    const c = await campaign();
    await pg.prisma.spinEntry.create({ data: { clientId: 'a', campaignId: c, outletKey: 'ID:OWN', outletCode: 'OWN', name: 'Own', mobile: '9811118821', tierId: `${c}-t`, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u' } });
    const p = await up.previewFile(user, c, file([['9811118821', 'Fault', 'Bronze', 'North', 2, 'N1', '', '', ''], ['9811118821', 'No tier', '', 'North', 2, 'N2', '', '', ''], r('9811118822', 'Fine')]), 'ADD');
    const { items } = await up.uploadRows(user, c, p.id, { outcome: 'HELD' });
    expect(items).toMatchObject([{ canBeDifferent: false, canGiveId: false }, { canBeDifferent: false, canGiveId: false }]);
    for (const choice of [{ action: 'DIFFERENT_OUTLET' as const }, { action: 'NEW_ID' as const, outletCode: 'Z1' }, { action: 'SAME_OUTLET' as const, type: 'ENTRY' as const, id: items[0].candidates[0].id }]) {
      expect((await refusal(up.choose(user, c, p.id, { choices: [{ rowNumber: 2, ...choice }] }))).message).toMatch(/^Row 2: Whatever you choose, .*no tier called "Bronze"/);
    }
    expect((await refusal(up.choose(user, c, p.id, { choices: [{ rowNumber: 3, action: 'DIFFERENT_OUTLET' }] }))).message).toMatch(/^Row 3: It cannot be saved as a different outlet: Tier is required/);
    expect((await up.choose(user, c, p.id, { choices: [{ rowNumber: 2, action: 'SKIP' }, { rowNumber: 3, action: 'SKIP' }] })).outcomes).toMatchObject({ SKIPPED: 2, NEW: 1 });
  });

  it('a new outlet on a crowded phone, not shown to the uploader, stops the save of that row', async () => {
    const c = await campaign();
    const base = { clientId: 'a', campaignId: c, mobile: '9811118811', tierId: `${c}-t`, zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 1, createdById: 'u' };
    const more = (from: number, n: number) =>
      pg.prisma.spinEntry.createMany({ data: Array.from({ length: n }, (_, i) => ({ ...base, outletKey: `ID:S${from + i}`, outletCode: `S${from + i}`, name: `S${from + i}` })) });
    await more(0, 11);
    const p = await up.previewFile(user, c, file([r('9811118811', 'New', 2, 'N1'), r('9811118812', 'Free')]), 'ADD');
    await up.choose(user, c, p.id, { choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }] });
    await more(11, 1);
    expect((await up.confirm(user, c, p.id, {})).outcomes).toMatchObject({ NEW: 1, REJECTED: 1 });
  });
});

describe('database slots', () => {
  const pick = (c: string) => ({ spinsMode: 'SET' as const, tierId: `${c}-t`, zoneName: 'North', spins: 4, filter: { outletCodes: ['reg1'] } });

  it('preview, pick, choices, the filter lists and confirm wait for the slot for long work', async () => {
    const c = await campaign();
    const long = <T>(call: () => Promise<T>) => waitsForSlot(pg.prisma, 'long', call);
    await long(() => up.previewPick(user, c, pick(c)));
    await long(() => up.pickerOptions(user, c));
    const p = await long(() => up.previewFile(user, c, file([r('9000000002', 'Two', 1, 'OWN')]), 'ADD'));
    expect(p.outcomes).toMatchObject({ HELD: 1 });
    await long(() => up.choose(user, c, p.id, { choices: [{ rowNumber: 2, action: 'DIFFERENT_OUTLET' }] }));
    expect((await long(() => up.confirm(user, c, p.id, {}))).status).toBe('CONFIRMED');
  });

  it('rejected.xlsx has every rejected and left-out row; the uploads list counts the left-out ones', async () => {
    const c = await campaign();
    const p = await up.previewFile(user, c, file([r('9000000002', 'Two', 1), r('9811118801', 'Fine'), r('12', 'Bad', 2, '0077'), r('9811118802', 'No zone', 1, 'Z9')].map((x, i) => (i === 3 ? [...x.slice(0, 3), 'Nowhere', ...x.slice(4)] : x))), 'ADD');
    expect((await up.uploads(user, c)).items).toMatchObject([{ rejectedCount: 2, skippedCount: 0 }]);
    await up.choose(user, c, p.id, { choices: [{ rowNumber: 2, action: 'SKIP' }] });
    await up.confirm(user, c, p.id, {});
    const { items } = await up.uploads(user, c);
    expect(items).toMatchObject([{ rejectedCount: 2, skippedCount: 1 }]);
    expect(items[0]).not.toHaveProperty('rows');
    const read = async (id: string) => XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.read((await up.rejectedFile(user, c, id)).buffer).Sheets.Outlets, { defval: '' });
    expect(await read(p.id)).toMatchObject([
      { Mobile: '9000000002', 'Outlet name': 'Two', Reason: 'Left out by the uploader.' },
      { Mobile: '12', 'Outlet ID': '0077', Tier: 'Gold', Spins: '2', Reason: expect.stringMatching(/10-digit/) },
      { Mobile: '9811118802', Zone: 'Nowhere', 'Outlet ID': 'Z9' },
    ]);
    expect(JSON.stringify(await up.uploadRows(user, c, p.id, {}))).not.toContain('"cells"');
    const clean = await up.previewFile(user, c, file([r('9811118803', 'Fine')]), 'ADD');
    expect((await refusal(up.rejectedFile(user, c, clean.id))).status).toBe(422);
    expect((await refusal(up.rejectedFile(gifsy('b'), c, p.id))).status).toBe(404);
    // An upload made before the typed cells were kept.
    const old = await pg.prisma.spinListUpload.findUniqueOrThrow({ where: { id: p.id } });
    const bare = (old.rejectedRows as { cells?: unknown }[]).map(({ cells: _cells, ...x }) => x);
    await pg.prisma.spinListUpload.update({ where: { id: p.id }, data: { rejectedRows: bare as object[] } });
    expect((await read(p.id))[1]).toMatchObject({ 'Outlet ID': '0077', 'Outlet name': 'Bad' });
  });

  it('the check reads one snapshot; everything that writes is READ COMMITTED', async () => {
    const c = await campaign();
    const spy = jest.spyOn(pg.prisma, '$transaction');
    const p = await up.previewFile(user, c, file([r('9811119901', 'A')]), 'ADD');
    await up.confirm(user, c, p.id, {});
    const levels = spy.mock.calls.map((x) => x[1] as { isolationLevel: string; timeout: number });
    spy.mockRestore();
    expect(levels.map((l) => l.isolationLevel)).toEqual(['RepeatableRead', 'ReadCommitted', 'RepeatableRead', 'ReadCommitted']);
    expect(levels.every((l) => l.timeout > 15_000)).toBe(true);
  });

  it('a discard is in the history once, with who, the file and its rows', async () => {
    const c = await campaign();
    const history = () => pg.prisma.spinChange.findMany({ where: { campaignId: c, action: 'UPLOAD_DISCARD' }, orderBy: { createdAt: 'asc' } });
    const f = file([r('9811119903', 'A'), r('9811119904', 'B')]);
    const p = await up.previewFile(user, c, f, 'ADD');
    const both = await Promise.allSettled([up.discard(user, c, p.id), up.discard(user, c, p.id)]);
    expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await history()).toMatchObject([
      { entityType: 'UPLOAD', entityId: p.id, actorUserId: user.sub, actorRole: user.role, after: { uploadType: 'OUTLETS', source: 'EXCEL', fileName: f.originalname, rowsInFile: 2 } },
    ]);
    // Not written: then it is not discarded either.
    const q = await up.previewFile(user, c, f, 'ADD');
    await pg.pool.query(`ALTER TABLE spin_changes ADD CONSTRAINT no_discard CHECK (action <> 'UPLOAD_DISCARD') NOT VALID`);
    try {
      await expect(up.discard(user, c, q.id)).rejects.toThrow();
    } finally {
      await pg.pool.query('ALTER TABLE spin_changes DROP CONSTRAINT no_discard');
    }
    expect((await up.getUpload(user, c, q.id)).status).toBe('PREVIEWED');
    const picked = await up.previewPick(user, c, pick(c));
    await up.discard(user, c, picked.id);
    expect((await history())[1].after).toMatchObject({ source: 'PICKER', fileName: null });
  });

  it('discarding waits for a slot, not for long work; BUSY saves nothing', async () => {
    const c = await campaign();
    const f = file([r('9811119902', 'A')]);
    const p = await up.previewFile(user, c, f, 'ADD');
    const full = holdStaffSlots(pg.prisma, 'all', true);
    for (const call of [() => up.previewFile(user, c, f, 'ADD'), () => up.previewPick(user, c, pick(c)), () => up.confirm(user, c, p.id, {}), () => up.discard(user, c, p.id)]) {
      expect(await refusal(call())).toMatchObject({ status: 409, message: expect.stringMatching(/nothing was saved/), details: { code: 'BUSY' } });
    }
    await full();
    expect((await up.uploads(user, c)).items).toMatchObject([{ status: 'PREVIEWED' }]);
    const release = holdStaffSlots(pg.prisma, 'long');
    expect((await up.discard(user, c, p.id)).status).toBe('DISCARDED');
    await release();
    const q = await up.previewFile(user, c, f, 'ADD');
    await waitsForSlot(pg.prisma, 'all', () => up.discard(user, c, q.id));
  });
});
