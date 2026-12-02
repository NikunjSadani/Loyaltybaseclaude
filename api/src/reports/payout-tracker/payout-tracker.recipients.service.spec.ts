import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import {
  NOT_SET_UP_MESSAGE,
  PAYOUT_TRACKER_RECIPIENTS_AUDIT,
  PayoutTrackerRecipientsService,
  STALE_MESSAGE,
} from './payout-tracker.recipients.service';
import { MAX_TOTAL_RECIPIENTS, parsePayoutTrackerConfig } from './payout-tracker.config';
import { bajajRow, GRANTS, makeFakeGrants, makeFakePrisma, makeFakeRoles, ROLE_PERMS, USERS, type FakeRow } from './payout-tracker.recipients.fakes.testspec';

function setup(rows: FakeRow[] = [bajajRow()]) {
  const { prisma, rows: store, audits } = makeFakePrisma({ rows });
  const svc = new PayoutTrackerRecipientsService(prisma, makeFakeRoles(ROLE_PERMS) as any, makeFakeGrants(GRANTS) as any);
  return { svc, prisma, store, audits };
}

const stored = (store: Map<string, FakeRow>, slug = 'bajaj') => store.get(`${slug}|payoutTracker`)!;

describe('PayoutTrackerRecipientsService — GET', () => {
  it('returns the configured tracker (normalised lists, read-only fields, updatedAt, canEdit)', async () => {
    const { svc, store } = setup();
    const v = await svc.get(USERS.admin, 'bajaj');
    expect(v).toMatchObject({
      slug: 'bajaj', configured: true, enabled: true,
      recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'],
      sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: false,
      parseError: null, canEdit: true, maxTotalRecipients: MAX_TOTAL_RECIPIENTS, lastChange: null,
    });
    expect(v.updatedAt).toBe(stored(store).updatedAt.toISOString());
  });

  it('no row → "not set up" (configured false), nothing created', async () => {
    const { svc, prisma } = setup([]);
    const v = await svc.get(USERS.admin, 'deoleo');
    expect(v).toMatchObject({ configured: false, enabled: false, recipients: [], cc: [], updatedAt: null });
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  it('invalid row → parseError surfaced, invalid entries still listed so they can be removed', async () => {
    const { svc } = setup([bajajRow({ recipients: ['ok@bajaj.com', 'broken'], sendTimeIst: '25:00' })]);
    const v = await svc.get(USERS.admin, 'bajaj');
    expect(v.parseError).toContain('"broken" is not a valid email address');
    expect(v.parseError).toContain('sendTimeIst "25:00"');
    expect(v.recipients).toEqual(['ok@bajaj.com', 'broken']);
    expect(v.sendTimeIst).toBe('25:00');
    expect(v.enabled).toBe(true);
  });

  it('switched-off row → enabled false, lists shown; a recipient problem is still reported', async () => {
    const { svc } = setup([bajajRow({ enabled: false, recipients: [] })]);
    const v = await svc.get(USERS.admin, 'bajaj');
    expect(v).toMatchObject({ configured: true, enabled: false, recipients: [], cc: ['c@bajaj.com'] });
    expect(v.parseError).toContain('recipients is empty');
  });

  it('a staff reader sees canEdit false', async () => {
    const { svc } = setup();
    expect((await svc.get(USERS.staffReader, 'bajaj')).canEdit).toBe(false);
  });

  it('unknown client / the gifsy home tenant → 404', async () => {
    const { svc } = setup();
    await expect(svc.get(USERS.admin, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.get(USERS.admin, 'gifsy')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PayoutTrackerRecipientsService — PUT recipients', () => {
  async function load(svc: PayoutTrackerRecipientsService, user = USERS.admin) {
    return (await svc.get(user, 'bajaj')).updatedAt!;
  }

  it('happy path: replaces To + CC (normalised), other fields untouched, audit row with counts + added/removed', async () => {
    const { svc, store, audits } = setup();
    const before = structuredClone(stored(store).settingValue) as Record<string, unknown>;
    const r = await svc.update(USERS.admin, 'bajaj', {
      recipients: [' A@Bajaj.com ', 'd@bajaj.com', 'D@bajaj.com'],
      cc: ['c@bajaj.com', 'a@bajaj.com', 'e@bajaj.com'],
      expectedUpdatedAt: await load(svc),
    });
    expect(r.changed).toBe(true);
    expect(r.recipients).toEqual(['a@bajaj.com', 'd@bajaj.com']);
    expect(r.cc).toEqual(['c@bajaj.com', 'e@bajaj.com']);
    expect(r.added).toEqual({ to: ['d@bajaj.com'], cc: ['e@bajaj.com'] });
    expect(r.removed).toEqual({ to: ['b@bajaj.com'], cc: [] });
    expect(r.duplicatesRemoved).toEqual(['d@bajaj.com']);
    expect(r.ccAlsoInTo).toEqual(['a@bajaj.com']);
    expect(r.lastChange?.byName).toBe('Owner Admin');

    const after = stored(store).settingValue as Record<string, unknown>;
    // Every key other than recipients / cc is byte-identical.
    for (const k of Object.keys(before)) if (k !== 'recipients' && k !== 'cc') expect(after[k]).toEqual(before[k]);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    // The stored row still parses for the scheduled sender.
    expect(parsePayoutTrackerConfig(after).kind).toBe('on');
    expect(stored(store).updatedById).toBe('u-admin');

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'UPDATE', entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT, entityId: 'bajaj', actorId: 'u-admin',
      oldValues: { toCount: 2, ccCount: 1, recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'] },
      newValues: { toCount: 2, ccCount: 2 },
    });
    expect(audits[0].metadata).toMatchObject({
      before: { to: 2, cc: 1, total: 3 }, after: { to: 2, cc: 2, total: 4 },
      added: { to: ['d@bajaj.com'], cc: ['e@bajaj.com'] }, removed: { to: ['b@bajaj.com'], cc: [] },
    });
  });

  it('keeps unknown extra keys and an absent optional field absent (only recipients/cc written)', async () => {
    const { svc, store } = setup([{ ...bajajRow(), settingValue: { enabled: true, recipients: ['a@bajaj.com'], note: 'keep me' } }]);
    await svc.update(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com', 'z@bajaj.com'], cc: [], expectedUpdatedAt: await load(svc) });
    expect(stored(store).settingValue).toEqual({ enabled: true, recipients: ['a@bajaj.com', 'z@bajaj.com'], cc: [], note: 'keep me' });
  });

  it('an unchanged list writes nothing and logs nothing', async () => {
    const { svc, prisma, audits } = setup();
    const r = await svc.update(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'], expectedUpdatedAt: await load(svc) });
    expect(r.changed).toBe(false);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it('no row → refused with the "not set up" message; no row is created', async () => {
    const { svc, prisma } = setup([]);
    const p = svc.update(USERS.admin, 'deoleo', { recipients: ['a@deoleo.com'], cc: [], expectedUpdatedAt: new Date().toISOString() });
    await expect(p).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(p).rejects.toThrow(NOT_SET_UP_MESSAGE);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  it('a damaged (non-object) row is refused, not overwritten', async () => {
    const { svc, prisma } = setup([{ ...bajajRow(), settingValue: ['nope'] }]);
    await expect(svc.update(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com'], cc: [], expectedUpdatedAt: await load(svc) }))
      .rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  describe('validation (400, nothing written) — every problem named', () => {
    const cases: Array<[string, { recipients: string[]; cc: string[] }, RegExp[]]> = [
      ['invalid entries in To and CC — each listed', { recipients: ['a@bajaj.com', 'not-an-email', 'x@y'], cc: ['also bad', 'c@bajaj.com'] },
        [/3 entries are not a valid email address/, /To: "not-an-email", "x@y"/, /CC: "also bad"/]],
      ['one invalid entry', { recipients: ['a@bajaj.com', 'Isha Arora <isha@bajaj.com>'], cc: [] },
        [/1 entry is not a valid email address — To: "Isha Arora <isha@bajaj.com>"/]],
      ['empty To', { recipients: [], cc: ['c@bajaj.com'] }, [/Add at least one address to To\./]],
      ['blank-only To', { recipients: ['   '], cc: [] }, [/1 entry is not a valid email address — To: "   "/]],
      ['over the total cap', {
        recipients: Array.from({ length: 600 }, (_, i) => `t${i}@bajaj.com`),
        cc: Array.from({ length: 401 }, (_, i) => `c${i}@bajaj.com`),
      }, [new RegExp(`To \\+ CC has 1001 distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} are allowed`)]],
    ];
    it.each(cases)('%s', async (_n, body, patterns) => {
      const { svc, prisma, audits } = setup();
      const p = svc.update(USERS.admin, 'bajaj', { ...body, expectedUpdatedAt: await load(svc) });
      await expect(p).rejects.toBeInstanceOf(BadRequestException);
      const msg = await p.catch((e: Error) => e.message);
      expect(msg).toMatch(/^Nothing was saved\./);
      for (const re of patterns) expect(msg).toMatch(re);
      expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
      expect(audits).toHaveLength(0);
    });

    it('exactly the cap (duplicates and cc-in-To do not count) is accepted', async () => {
      const { svc } = setup();
      const to = Array.from({ length: 600 }, (_, i) => `t${i}@bajaj.com`);
      const cc = [...Array.from({ length: 400 }, (_, i) => `c${i}@bajaj.com`), 't1@bajaj.com', 'C1@bajaj.com'];
      const r = await svc.update(USERS.admin, 'bajaj', { recipients: to, cc, expectedUpdatedAt: await load(svc) });
      expect(r.recipients.length + r.cc.length).toBe(MAX_TOTAL_RECIPIENTS);
      expect(r.ccAlsoInTo).toEqual(['t1@bajaj.com']);
      expect(r.duplicatesRemoved).toEqual(['c1@bajaj.com']);
    });
  });

  it('409 when the row changed since it was loaded (stale expectedUpdatedAt); nothing written', async () => {
    const { svc, prisma, store } = setup();
    const loaded = await load(svc);
    // Someone else saves first.
    await svc.update(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com'], cc: [], expectedUpdatedAt: loaded });
    prisma.programSetting.updateMany.mockClear();
    const p = svc.update(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedUpdatedAt: loaded });
    await expect(p).rejects.toBeInstanceOf(ConflictException);
    await expect(p).rejects.toThrow(STALE_MESSAGE);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    expect((stored(store).settingValue as any).recipients).toEqual(['a@bajaj.com']);
  });

  it('409 when a concurrent write lands between the read and the conditional update (race)', async () => {
    const { svc, prisma, store, audits } = setup();
    const loaded = await load(svc);
    const orig = prisma.programSetting.findUnique.getMockImplementation();
    prisma.programSetting.findUnique.mockImplementationOnce(async (args: any) => {
      const snap = await orig(args);
      stored(store).updatedAt = new Date(stored(store).updatedAt.getTime() + 5); // the other writer commits now
      return snap;
    });
    await expect(svc.update(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedUpdatedAt: loaded }))
      .rejects.toThrow(STALE_MESSAGE);
    expect(audits).toHaveLength(0);
  });

  it('an assumed GIFSY_ADMIN is audited as assumed', async () => {
    const { svc, audits } = setup();
    await svc.update(USERS.adminAssumed, 'bajaj', { recipients: ['a@bajaj.com'], cc: [], expectedUpdatedAt: await load(svc, USERS.adminAssumed) });
    expect(audits[0].metadata).toMatchObject({ assumed: true, actorClientId: 'deoleo' });
  });
});

describe('PayoutTrackerRecipientsService — access (service re-check, independent of the guards)', () => {
  const body = (expectedUpdatedAt: string) => ({ recipients: ['a@bajaj.com'], cc: [], expectedUpdatedAt });

  it('GIFSY_ADMIN (assumed or not) and a granted staff writer may read + write', async () => {
    for (const u of [USERS.admin, USERS.adminAssumed, USERS.staffWriter]) {
      const { svc } = setup();
      const v = await svc.get(u, 'bajaj');
      await expect(svc.update(u, 'bajaj', body(v.updatedAt!))).resolves.toMatchObject({ changed: true });
    }
  });

  it('staff with tenancy:read only → may read, PUT 403', async () => {
    const { svc } = setup();
    const v = await svc.get(USERS.staffReader, 'bajaj');
    await expect(svc.update(USERS.staffReader, 'bajaj', body(v.updatedAt!))).rejects.toThrow('missing permission tenancy:write');
  });

  it('staff with no role → 403 on both', async () => {
    const { svc } = setup();
    await expect(svc.get(USERS.staffNoRole, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.update(USERS.staffNoRole, 'bajaj', body(new Date().toISOString()))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('staff WITHOUT a tenant grant for the client → 403 (tenant scoping), even with the permission', async () => {
    const { svc } = setup([bajajRow(), { ...bajajRow(), id: 'ps-deoleo', clientId: 'deoleo' }]);
    await expect(svc.get(USERS.staffNoGrant, 'bajaj')).rejects.toThrow('You do not have access to this client.');
    // the granted staff is still refused on a client they hold no grant for
    await expect(svc.get(USERS.staffWriter, 'deoleo')).rejects.toThrow('You do not have access to this client.');
  });

  it('CLIENT_ADMIN and every other role → 403', async () => {
    for (const u of [USERS.clientAdmin, USERS.misUser, USERS.salesUser, USERS.partner]) {
      const { svc, prisma } = setup();
      await expect(svc.get(u, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.update(u, 'bajaj', body(new Date().toISOString()))).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    }
  });
});
