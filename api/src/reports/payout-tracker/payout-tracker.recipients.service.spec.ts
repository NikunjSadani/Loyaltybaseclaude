import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import {
  NOT_SET_UP_MESSAGE,
  PAYOUT_TRACKER_RECIPIENTS_AUDIT,
  PayoutTrackerRecipientsService,
  STALE_MESSAGE,
  WRITE_FORBIDDEN_MESSAGE,
} from './payout-tracker.recipients.service';
import { MAX_TOTAL_RECIPIENTS, parsePayoutTrackerConfig } from './payout-tracker.config';
import { bajajRow, GRANTS, makeFakeGrants, makeFakePrisma, makeFakeRoles, ROLE_PERMS, USERS, type FakeRow } from './payout-tracker.recipients.fakes.testspec';

function setup(rows: FakeRow[] = [bajajRow()]) {
  const { prisma, rows: store, audits } = makeFakePrisma({ rows });
  const svc = new PayoutTrackerRecipientsService(prisma, makeFakeRoles(ROLE_PERMS) as any, makeFakeGrants(GRANTS) as any);
  return { svc, prisma, store, audits };
}

const stored = (store: Map<string, FakeRow>, slug = 'bajaj') => store.get(`${slug}|payoutTracker`)!;
const loadVersion = async (svc: PayoutTrackerRecipientsService) => (await svc.getForConsole(USERS.admin, 'bajaj')).version!;

describe('PayoutTrackerRecipientsService — GET', () => {
  it('returns the configured tracker (normalised lists, read-only fields, version, canEdit)', async () => {
    const { svc, store } = setup();
    const v = await svc.getForConsole(USERS.admin, 'bajaj');
    expect(v).toMatchObject({
      slug: 'bajaj', configured: true, enabled: true,
      recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'],
      sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: false,
      parseError: null, problems: [], canEdit: true, maxTotalRecipients: MAX_TOTAL_RECIPIENTS, lastChange: null,
    });
    expect(v.updatedAt).toBe(stored(store).updatedAt.toISOString());
    expect(v.version).toMatch(new RegExp(`^${stored(store).updatedAt.toISOString().replace(/[.]/g, '\\.')}\\|[0-9a-f]{16}$`));
  });

  it('no row → "not set up" (configured false), nothing created', async () => {
    const { svc, prisma } = setup([]);
    const v = await svc.getForConsole(USERS.admin, 'deoleo');
    expect(v).toMatchObject({ configured: false, enabled: false, recipients: [], cc: [], updatedAt: null, version: null });
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  it('invalid row → parseError kept + PLAIN-ENGLISH problems; invalid entries listed so they can be removed', async () => {
    const { svc } = setup([bajajRow({ recipients: ['ok@bajaj.com', 'broken'], sendTimeIst: '25:00' })]);
    const v = await svc.getForConsole(USERS.admin, 'bajaj');
    expect(v.parseError).toContain('"broken" is not a valid email address');
    expect(v.problems).toEqual([
      '1 entry is not a valid email address — To: "broken".',
      'The send time is not valid — Gifsy needs to fix it.',
    ]);
    expect(v.recipients).toEqual(['ok@bajaj.com', 'broken']);
    expect(v.sendTimeIst).toBe('25:00');
  });

  it('switched-off row → enabled false, lists shown; a recipient problem is still reported', async () => {
    const { svc } = setup([bajajRow({ enabled: false, recipients: [] })]);
    const v = await svc.getForConsole(USERS.admin, 'bajaj');
    expect(v).toMatchObject({ configured: true, enabled: false, recipients: [], cc: ['c@bajaj.com'] });
    expect(v.problems).toEqual(['To has no addresses — at least one is needed.']);
  });

  it('a granted staff reader sees canEdit false; the client admin sees canEdit true on its own tenant', async () => {
    const { svc } = setup();
    expect((await svc.getForConsole(USERS.staffReader, 'bajaj')).canEdit).toBe(false);
    expect((await svc.getForTenant(USERS.clientAdmin)).canEdit).toBe(true);
  });

  it('unknown client / the gifsy home tenant → 404', async () => {
    const { svc } = setup();
    await expect(svc.getForConsole(USERS.admin, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.getForConsole(USERS.admin, 'gifsy')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PayoutTrackerRecipientsService — PUT recipients', () => {
  it('happy path: replaces To + CC (normalised), other fields untouched, audit row (counts, added/removed, raw before, actor role)', async () => {
    const { svc, store, audits } = setup([bajajRow({ recipients: ['A@Bajaj.com ', 'b@bajaj.com'] })]);
    const before = structuredClone(stored(store).settingValue) as Record<string, unknown>;
    const r = await svc.updateForConsole(USERS.admin, 'bajaj', {
      recipients: [' A@Bajaj.com ', 'd@bajaj.com', 'D@bajaj.com'],
      cc: ['c@bajaj.com', 'a@bajaj.com', 'e@bajaj.com'],
      expectedVersion: await loadVersion(svc),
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
    for (const k of Object.keys(before)) if (k !== 'recipients' && k !== 'cc') expect(after[k]).toEqual(before[k]);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(parsePayoutTrackerConfig(after).kind).toBe('on');
    expect(stored(store).updatedById).toBe('u-admin');

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'UPDATE', entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT, entityId: 'bajaj', actorId: 'u-admin',
      // RAW as stored — not normalised.
      oldValues: { toCount: 2, ccCount: 1, recipients: ['A@Bajaj.com ', 'b@bajaj.com'], cc: ['c@bajaj.com'] },
      newValues: { toCount: 2, ccCount: 2 },
    });
    expect(audits[0].metadata).toMatchObject({
      via: 'gifsy-console', actorRole: 'GIFSY_ADMIN', actorKind: 'gifsy',
      before: { to: 2, cc: 1, total: 3 }, after: { to: 2, cc: 2, total: 4 },
      added: { to: ['d@bajaj.com'], cc: ['e@bajaj.com'] }, removed: { to: ['b@bajaj.com'], cc: [] },
    });
  });

  it('client admin edits its OWN tenant from the session; audit records actor role CLIENT_ADMIN', async () => {
    const { svc, store, audits } = setup();
    const v = await svc.getForTenant(USERS.clientAdmin);
    await svc.updateForTenant(USERS.clientAdmin, { recipients: ['a@bajaj.com'], cc: [], expectedVersion: v.version! });
    expect((stored(store).settingValue as any).recipients).toEqual(['a@bajaj.com']);
    expect(audits[0]).toMatchObject({ entityId: 'bajaj', actorId: 'u-ca' });
    expect(audits[0].metadata).toMatchObject({ via: 'client-admin', actorRole: 'CLIENT_ADMIN', actorKind: 'client-admin' });
  });

  it('keeps unknown extra keys and an absent optional field absent (only recipients/cc written)', async () => {
    const { svc, store } = setup([{ ...bajajRow(), settingValue: { enabled: true, recipients: ['a@bajaj.com'], note: 'keep me' } }]);
    await svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com', 'z@bajaj.com'], cc: [], expectedVersion: await loadVersion(svc) });
    expect(stored(store).settingValue).toEqual({ enabled: true, recipients: ['a@bajaj.com', 'z@bajaj.com'], cc: [], note: 'keep me' });
  });

  it('an unchanged list writes nothing and logs nothing', async () => {
    const { svc, prisma, audits } = setup();
    const r = await svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'], expectedVersion: await loadVersion(svc) });
    expect(r.changed).toBe(false);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it('no row → refused with the "not set up" message; no row is created (console and client admin)', async () => {
    const { svc, prisma } = setup([]);
    const p = svc.updateForConsole(USERS.admin, 'deoleo', { recipients: ['a@deoleo.com'], cc: [], expectedVersion: 'x' });
    await expect(p).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(p).rejects.toThrow(NOT_SET_UP_MESSAGE);
    await expect(svc.updateForTenant(USERS.deoleoClientAdmin, { recipients: ['a@deoleo.com'], cc: [], expectedVersion: 'x' }))
      .rejects.toThrow(NOT_SET_UP_MESSAGE);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  it('a damaged (non-object) row is refused, not overwritten', async () => {
    const { svc, prisma } = setup([{ ...bajajRow(), settingValue: ['nope'] }]);
    await expect(svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com'], cc: [], expectedVersion: await loadVersion(svc) }))
      .rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
  });

  describe('validation (400, nothing written) — every problem named', () => {
    const cases: Array<[string, { recipients: string[]; cc: string[] }, RegExp[]]> = [
      ['invalid entries in To and CC — each listed', { recipients: ['a@bajaj.com', 'not-an-email', 'x@y'], cc: ['also bad', 'c@bajaj.com'] },
        [/3 entries are not a valid email address/, /To: "not-an-email", "x@y"/, /CC: "also bad"/]],
      ['one invalid entry', { recipients: ['a@bajaj.com', 'Isha Arora <isha@bajaj.com>'], cc: [] },
        [/1 entry is not a valid email address — To: "Isha Arora <isha@bajaj.com>"/]],
      ['stricter rule: list punctuation / double dot / dot before @', { recipients: ['a,b@bajaj.com', 'a..b@bajaj.com', 'a.@bajaj.com', '.a@bajaj.com'], cc: [] },
        [/4 entries are not a valid email address/]],
      ['empty To', { recipients: [], cc: ['c@bajaj.com'] }, [/Add at least one address to To\./]],
      ['blank-only To', { recipients: ['   '], cc: [] }, [/1 entry is not a valid email address — To: "   "/]],
      ['over the total cap', {
        recipients: Array.from({ length: 600 }, (_, i) => `t${i}@bajaj.com`),
        cc: Array.from({ length: 401 }, (_, i) => `c${i}@bajaj.com`),
      }, [new RegExp(`To \\+ CC has 1001 distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} are allowed`)]],
    ];
    it.each(cases)('%s', async (_n, body, patterns) => {
      const { svc, prisma, audits } = setup();
      const p = svc.updateForConsole(USERS.admin, 'bajaj', { ...body, expectedVersion: await loadVersion(svc) });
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
      const r = await svc.updateForConsole(USERS.admin, 'bajaj', { recipients: to, cc, expectedVersion: await loadVersion(svc) });
      expect(r.recipients.length + r.cc.length).toBe(MAX_TOTAL_RECIPIENTS);
      expect(r.ccAlsoInTo).toEqual(['t1@bajaj.com']);
      expect(r.duplicatesRemoved).toEqual(['c1@bajaj.com']);
    });

    it('zero-width characters in a pasted entry are stripped, not rejected', async () => {
      const { svc } = setup();
      const r = await svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['​z@bajaj.com﻿'], cc: [], expectedVersion: await loadVersion(svc) });
      expect(r.recipients).toEqual(['z@bajaj.com']);
    });
  });

  describe('optimistic concurrency (409, nothing written)', () => {
    it('stale version (someone saved since)', async () => {
      const { svc, prisma, store } = setup();
      const loaded = await loadVersion(svc);
      await svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['a@bajaj.com'], cc: [], expectedVersion: loaded });
      prisma.programSetting.updateMany.mockClear();
      const p = svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedVersion: loaded });
      await expect(p).rejects.toBeInstanceOf(ConflictException);
      await expect(p).rejects.toThrow(STALE_MESSAGE);
      expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
      expect((stored(store).settingValue as any).recipients).toEqual(['a@bajaj.com']);
    });

    it('a raw database edit that changed the value but NOT updatedAt (between load and save) → 409', async () => {
      const { svc, store, audits } = setup();
      const loaded = await loadVersion(svc);
      (stored(store).settingValue as any).recipients = ['raw-sql@bajaj.com']; // updatedAt untouched
      await expect(svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedVersion: loaded }))
        .rejects.toThrow(STALE_MESSAGE);
      expect((stored(store).settingValue as any).recipients).toEqual(['raw-sql@bajaj.com']);
      expect(audits).toHaveLength(0);
    });

    it('a raw edit (value only) landing between the read and the conditional write → 409 (value compare-and-set)', async () => {
      const { svc, prisma, store, audits } = setup();
      const loaded = await loadVersion(svc);
      const orig = prisma.programSetting.findUnique.getMockImplementation();
      prisma.programSetting.findUnique.mockImplementationOnce(async (args: any) => {
        const snap = await orig(args);
        (stored(store).settingValue as any).cc = ['raw@bajaj.com']; // updatedAt NOT bumped
        return snap;
      });
      await expect(svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedVersion: loaded }))
        .rejects.toThrow(STALE_MESSAGE);
      expect((stored(store).settingValue as any).cc).toEqual(['raw@bajaj.com']);
      expect(audits).toHaveLength(0);
    });

    it('a concurrent save landing between the read and the conditional write → 409 (updatedAt compare-and-set)', async () => {
      const { svc, prisma, store, audits } = setup();
      const loaded = await loadVersion(svc);
      const orig = prisma.programSetting.findUnique.getMockImplementation();
      prisma.programSetting.findUnique.mockImplementationOnce(async (args: any) => {
        const snap = await orig(args);
        stored(store).updatedAt = new Date(stored(store).updatedAt.getTime() + 5);
        return snap;
      });
      await expect(svc.updateForConsole(USERS.admin, 'bajaj', { recipients: ['zz@bajaj.com'], cc: [], expectedVersion: loaded }))
        .rejects.toThrow(STALE_MESSAGE);
      expect(audits).toHaveLength(0);
    });
  });

  it('an assumed GIFSY_ADMIN is audited as assumed', async () => {
    const { svc, audits } = setup();
    const v = await svc.getForTenant(USERS.adminAssumedBajaj);
    await svc.updateForTenant(USERS.adminAssumedBajaj, { recipients: ['a@bajaj.com'], cc: [], expectedVersion: v.version! });
    expect(audits[0].metadata).toMatchObject({ assumed: true, actorClientId: 'bajaj', actorRole: 'GIFSY_ADMIN', via: 'client-admin' });
  });
});

describe('PayoutTrackerRecipientsService — access (service re-check, independent of the guards)', () => {
  const body = (expectedVersion: string) => ({ recipients: ['a@bajaj.com'], cc: [], expectedVersion });

  it('console: GIFSY_ADMIN (assumed or not) reads + writes any client', async () => {
    for (const u of [USERS.admin, USERS.adminAssumedDeoleo]) {
      const { svc } = setup();
      const v = await svc.getForConsole(u, 'bajaj');
      await expect(svc.updateForConsole(u, 'bajaj', body(v.version!))).resolves.toMatchObject({ changed: true });
    }
  });

  it('console: GIFSY_STAFF may read (tenancy:read + grant) but NEVER write, whatever its permissions', async () => {
    for (const u of [USERS.staffWriter, USERS.staffReader]) {
      const { svc, prisma } = setup();
      const v = await svc.getForConsole(u, 'bajaj');
      expect(v.canEdit).toBe(false);
      await expect(svc.updateForConsole(u, 'bajaj', body(v.version!))).rejects.toThrow(WRITE_FORBIDDEN_MESSAGE);
      expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    }
  });

  it('console: staff with no role, or without a grant for the client → 403', async () => {
    const { svc } = setup([bajajRow(), { ...bajajRow(), id: 'ps-deoleo', clientId: 'deoleo' }]);
    await expect(svc.getForConsole(USERS.staffNoRole, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.getForConsole(USERS.staffNoGrant, 'bajaj')).rejects.toThrow('You do not have access to this client.');
    await expect(svc.getForConsole(USERS.staffWriter, 'deoleo')).rejects.toThrow('You do not have access to this client.');
  });

  it('console: CLIENT_ADMIN (even of that client) and every other role → 403', async () => {
    for (const u of [USERS.clientAdmin, USERS.deoleoClientAdmin, USERS.misUser, USERS.salesUser, USERS.partner]) {
      const { svc, prisma } = setup();
      await expect(svc.getForConsole(u, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.updateForConsole(u, 'bajaj', body('x'))).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.programSetting.updateMany).not.toHaveBeenCalled();
    }
  });

  it('client admin route: the tenant is the SESSION tenant — a Deoleo admin only ever sees Deoleo', async () => {
    const { svc, store } = setup([bajajRow()]);
    const v = await svc.getForTenant(USERS.deoleoClientAdmin);
    expect(v).toMatchObject({ slug: 'deoleo', configured: false });
    await expect(svc.updateForTenant(USERS.deoleoClientAdmin, body('x'))).rejects.toThrow(NOT_SET_UP_MESSAGE);
    expect((stored(store).settingValue as any).recipients).toEqual(['a@bajaj.com', 'b@bajaj.com']);
  });

  it('client admin route: un-assumed GIFSY_ADMIN → 403 "open a client first"; staff / other roles → 403', async () => {
    const { svc } = setup();
    await expect(svc.getForTenant(USERS.admin)).rejects.toThrow('Open a client first');
    for (const u of [USERS.staffAssumedBajaj, USERS.staffWriter, USERS.misUser, USERS.salesUser, USERS.partner]) {
      await expect(svc.getForTenant(u)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.updateForTenant(u, body('x'))).rejects.toBeInstanceOf(ForbiddenException);
    }
  });
});
