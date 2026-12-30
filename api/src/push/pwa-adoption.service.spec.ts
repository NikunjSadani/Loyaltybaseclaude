import { PwaAdoptionService, PLATFORM_NOT_RECORDED } from './pwa-adoption.service';
import { istDayStartOfDate, loadTenantInstalledUsers } from './installed-users';
import { istDateKey } from '../common/ist-date';

describe('istDayStartOfDate', () => {
  it('maps a DATE (UTC midnight) to 00:00 IST of the same Y-M-D; istDateKey gives the same day back', () => {
    const d = istDayStartOfDate(new Date('2026-12-03T00:00:00Z'))!;
    expect(d.toISOString()).toBe('2026-12-02T18:30:00.000Z');
    expect(istDateKey(d)).toBe('2026-12-03');
    expect(istDayStartOfDate(null)).toBeNull();
  });
});

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537';
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

function makeService() {
  const prisma = {
    pwaInstall: { upsert: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
    pushSubscription: { findMany: jest.fn() },
    userActivityDay: { groupBy: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new PwaAdoptionService(prisma as never);
  return { service, prisma };
}

const D = (iso: string) => new Date(iso);

/**
 * A fake tenant that HONOURS every where (install rows, installed-app activity days, users), so the tests prove the
 * filters' effect — not just their shape.
 */
function fakeTenant() {
  const users: Record<string, { clientId: string; deletedAt: Date | null; role: string }> = {
    both: { clientId: 'bajaj', deletedAt: null, role: 'SALES_ISR' }, // install row AND app activity → counted once
    beacon: { clientId: 'bajaj', deletedAt: null, role: 'SALES_SO' }, // install row only
    seen: { clientId: 'bajaj', deletedAt: null, role: 'WHOLESALER' }, // app activity only (beacon missed) → counted
    browser: { clientId: 'bajaj', deletedAt: null, role: 'WHOLESALER' }, // activity but appUsed=false → NOT counted
    op: { clientId: 'gifsy', deletedAt: null, role: 'GIFSY_ADMIN' }, // operator assumed into bajaj → NOT counted
    gone: { clientId: 'bajaj', deletedAt: D('2026-10-01T00:00:00Z'), role: 'SALES_SO' }, // soft-deleted → NOT counted
    deo: { clientId: 'deoleo', deletedAt: null, role: 'SALES_ASM' }, // other tenant → NOT counted
  };
  const installs = [
    { userId: 'both', clientId: 'bajaj', platform: 'ANDROID', installedAt: D('2026-12-10T00:00:00Z'), lastSeenAt: D('2026-12-11T00:00:00Z') },
    { userId: 'beacon', clientId: 'bajaj', platform: 'IOS', installedAt: D('2026-12-05T00:00:00Z'), lastSeenAt: D('2026-12-06T00:00:00Z') },
    { userId: 'beacon', clientId: 'bajaj', platform: 'DESKTOP', installedAt: D('2026-12-07T00:00:00Z'), lastSeenAt: D('2026-12-08T00:00:00Z') },
    { userId: 'deo', clientId: 'deoleo', platform: 'ANDROID', installedAt: D('2026-12-01T00:00:00Z'), lastSeenAt: D('2026-12-01T00:00:00Z') },
  ];
  // activityDate = a Prisma DATE (UTC midnight of the IST calendar day).
  const days = [
    { userId: 'both', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-01T00:00:00Z') },
    { userId: 'both', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-20T00:00:00Z') },
    { userId: 'seen', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-03T00:00:00Z') },
    { userId: 'seen', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-15T00:00:00Z') },
    { userId: 'browser', clientId: 'bajaj', appUsed: false, activityDate: D('2026-12-03T00:00:00Z') },
    { userId: 'op', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-03T00:00:00Z') },
    { userId: 'gone', clientId: 'bajaj', appUsed: true, activityDate: D('2026-12-03T00:00:00Z') },
    { userId: 'deo', clientId: 'deoleo', appUsed: true, activityDate: D('2026-12-03T00:00:00Z') },
  ];
  type UserWhere = { clientId: string; deletedAt: null };
  const member = (id: string, w: UserWhere) => users[id]?.clientId === w.clientId && users[id]?.deletedAt === w.deletedAt;
  const { service, prisma } = makeService();
  prisma.pushSubscription.findMany.mockResolvedValue([]);
  prisma.pwaInstall.findMany.mockImplementation(async ({ where }: { where: { clientId: string; user: UserWhere } }) =>
    installs
      .filter((i) => i.clientId === where.clientId && member(i.userId, where.user))
      .map((i) => ({ ...i, user: { role: users[i.userId].role } })),
  );
  prisma.userActivityDay.groupBy.mockImplementation(
    async ({ where }: { where: { clientId: string; appUsed: boolean; user: UserWhere } }) => {
      const g = new Map<string, { userId: string; _min: { activityDate: Date }; _max: { activityDate: Date } }>();
      for (const d of days.filter((x) => x.clientId === where.clientId && x.appUsed === where.appUsed && member(x.userId, where.user))) {
        const cur = g.get(d.userId) ?? { userId: d.userId, _min: { activityDate: d.activityDate }, _max: { activityDate: d.activityDate } };
        if (d.activityDate < cur._min.activityDate) cur._min.activityDate = d.activityDate;
        if (d.activityDate > cur._max.activityDate) cur._max.activityDate = d.activityDate;
        g.set(d.userId, cur);
      }
      return [...g.values()];
    },
  );
  prisma.user.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } & UserWhere }) =>
    where.id.in.filter((id) => member(id, where)).map((id) => ({ id, role: users[id].role })),
  );
  return { service, prisma };
}

describe('PwaAdoptionService', () => {
  describe('recordInstall', () => {
    it('upserts on (userId, platform), stamps clientId, refreshes lastSeenAt', async () => {
      const { service, prisma } = makeService();
      const res = await service.recordInstall('u1', 'deoleo', 'ANDROID', ANDROID);
      expect(res).toEqual({ ok: true });
      const arg = prisma.pwaInstall.upsert.mock.calls[0][0];
      expect(arg.where).toEqual({ userId_platform: { userId: 'u1', platform: 'ANDROID' } });
      expect(arg.create).toMatchObject({ userId: 'u1', clientId: 'deoleo', platform: 'ANDROID', userAgent: ANDROID });
      expect(arg.update).toMatchObject({ clientId: 'deoleo', userAgent: ANDROID });
      expect(arg.create.lastSeenAt).toBeInstanceOf(Date);
      expect(arg.update.lastSeenAt).toBeInstanceOf(Date);
    });
  });

  describe('adoption', () => {
    it('scopes both queries by the caller clientId', async () => {
      const { service, prisma } = makeService();
      prisma.pushSubscription.findMany.mockResolvedValue([]);
      prisma.pwaInstall.findMany.mockResolvedValue([]);
      await service.adoption('deoleo');
      expect(prisma.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
      expect(prisma.pwaInstall.findMany.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo',
        user: { clientId: 'deoleo', deletedAt: null },
      });
      // Installed-app activity: same tenant-membership rule, appUsed only, ONE grouped aggregate.
      expect(prisma.userActivityDay.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.userActivityDay.groupBy.mock.calls[0][0]).toMatchObject({
        by: ['userId'],
        where: { clientId: 'deoleo', appUsed: true, user: { clientId: 'deoleo', deletedAt: null } },
      });
      expect(prisma.user.findMany).not.toHaveBeenCalled(); // nobody activity-only → no role read
    });

    it('installed = install beacon ∪ installed-app activity: activity-only user counts (platform "Not recorded"), each user once', async () => {
      const { service, prisma } = fakeTenant();
      const r = await service.adoption('bajaj');
      // both + beacon + seen. NOT browser (appUsed=false), NOT op (other tenant's user), NOT gone (deleted), NOT deo.
      expect(r.installed.users).toBe(3);
      // 1 (both) + 2 (beacon: iOS + Desktop) + 1 (seen: device not recorded)
      expect(r.installed.devices).toBe(4);
      expect(r.installed.byPlatform).toEqual(
        expect.arrayContaining([
          { platform: 'ANDROID', users: 1 },
          { platform: 'IOS', users: 1 },
          { platform: 'DESKTOP', users: 1 },
          { platform: PLATFORM_NOT_RECORDED, users: 1 },
        ]),
      );
      expect(r.installed.byPlatform).toHaveLength(4);
      // byRole over the union — the activity-only user's role comes from ONE users read.
      expect(r.installed.byRole).toEqual(
        expect.arrayContaining([
          { role: 'SALES_ISR', users: 1 },
          { role: 'SALES_SO', users: 1 },
          { role: 'WHOLESALER', users: 1 },
        ]),
      );
      expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['seen'] }, clientId: 'bajaj', deletedAt: null });
    });

    it('the shared loader: a beacon user keeps its exact beacon times; activity-only = first/last IST DAY, no platforms', async () => {
      const { prisma } = fakeTenant();
      const m = await loadTenantInstalledUsers(prisma as never, 'bajaj');
      expect([...m.keys()].sort()).toEqual(['beacon', 'both', 'seen']);
      const both = m.get('both')!;
      expect([...both.platforms]).toEqual(['ANDROID']);
      expect(both.activityOnly).toBe(false);
      // activity days (12-01, 12-20) are IGNORED for a beacon user — exact pwa_install times untouched
      expect(both.firstAt).toEqual(D('2026-12-10T00:00:00Z'));
      expect(both.lastAt).toEqual(D('2026-12-11T00:00:00Z'));
      const seen = m.get('seen')!;
      expect(seen.platforms.size).toBe(0);
      expect(seen.activityOnly).toBe(true);
      expect(seen.installRows).toBe(0);
      // 00:00 IST of 2026-12-03 / 2026-12-15 (min / max activityDate)
      expect(seen.firstAt).toEqual(D('2026-12-02T18:30:00Z'));
      expect(seen.lastAt).toEqual(D('2026-12-14T18:30:00Z'));
      expect(prisma.userActivityDay.groupBy.mock.calls[0][0]).toMatchObject({
        _min: { activityDate: true },
        _max: { activityDate: true },
      });
      expect(m.get('beacon')!.installRows).toBe(2);
      expect(prisma.pwaInstall.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.userActivityDay.groupBy).toHaveBeenCalledTimes(1);
    });

    it('installed count = the tenant\'s own, non-deleted users (same population as the installed-users Excel)', async () => {
      // A fake that honours the where (install clientId + the user relation filter), so this proves the filter's effect.
      const users: Record<string, { clientId: string; deletedAt: Date | null }> = {
        u1: { clientId: 'deoleo', deletedAt: null },
        inactive: { clientId: 'deoleo', deletedAt: null }, // status is irrelevant: inactive users still count
        op: { clientId: 'gifsy', deletedAt: null }, // Gifsy operator, install recorded while assumed into deoleo
        gone: { clientId: 'deoleo', deletedAt: new Date('2026-10-01T00:00:00Z') }, // soft-deleted
      };
      const rows = [
        { userId: 'u1', clientId: 'deoleo', platform: 'ANDROID' },
        { userId: 'u1', clientId: 'deoleo', platform: 'IOS' },
        { userId: 'inactive', clientId: 'deoleo', platform: 'ANDROID' },
        { userId: 'op', clientId: 'deoleo', platform: 'DESKTOP' },
        { userId: 'gone', clientId: 'deoleo', platform: 'ANDROID' },
      ];
      const { service, prisma } = makeService();
      prisma.pushSubscription.findMany.mockResolvedValue([]);
      prisma.pwaInstall.findMany.mockImplementation(
        async ({ where }: { where: { clientId: string; user: { clientId: string; deletedAt: null } } }) =>
          rows
            .filter((r) => r.clientId === where.clientId)
            .filter((r) => users[r.userId].clientId === where.user.clientId && users[r.userId].deletedAt === where.user.deletedAt)
            .map(({ userId, platform }) => ({ userId, platform })),
      );
      const r = await service.adoption('deoleo');
      expect(r.installed.users).toBe(2); // u1 + inactive; NOT the operator, NOT the deleted user
      expect(r.installed.byPlatform).toEqual(
        expect.arrayContaining([
          { platform: 'ANDROID', users: 2 },
          { platform: 'IOS', users: 1 },
        ]),
      );
      expect(r.installed.byPlatform.find((p) => p.platform === 'DESKTOP')).toBeUndefined();
    });

    it('counts distinct subscribed users + devices, and buckets by role and OS', async () => {
      const { service, prisma } = makeService();
      // u1 has 2 Android devices (SALES_ISR); u2 one iOS (SALES_SO).
      prisma.pushSubscription.findMany.mockResolvedValue([
        { userId: 'u1', userAgent: ANDROID, user: { role: 'SALES_ISR' } },
        { userId: 'u1', userAgent: ANDROID, user: { role: 'SALES_ISR' } },
        { userId: 'u2', userAgent: IOS, user: { role: 'SALES_SO' } },
      ]);
      prisma.pwaInstall.findMany.mockResolvedValue([]);
      const r = await service.adoption('deoleo');
      expect(r.subscribed.users).toBe(2); // distinct users
      expect(r.subscribed.devices).toBe(3); // rows
      expect(r.subscribed.byRole).toEqual(
        expect.arrayContaining([
          { role: 'SALES_ISR', users: 1 },
          { role: 'SALES_SO', users: 1 },
        ]),
      );
      const android = r.subscribed.byOs.find((o) => o.os === 'Android');
      const ios = r.subscribed.byOs.find((o) => o.os === 'iOS');
      expect(android?.users).toBe(1); // u1 (deduped across 2 devices)
      expect(ios?.users).toBe(1);
    });

    it('buckets a desktop userAgent as Desktop and a junk one as Other', async () => {
      const { service, prisma } = makeService();
      prisma.pushSubscription.findMany.mockResolvedValue([
        { userId: 'd1', userAgent: DESKTOP, user: { role: 'CLIENT_ADMIN' } },
        { userId: 'x1', userAgent: 'curl/8.0', user: { role: 'CLIENT_ADMIN' } },
      ]);
      prisma.pwaInstall.findMany.mockResolvedValue([]);
      const r = await service.adoption('deoleo');
      expect(r.subscribed.byOs.find((o) => o.os === 'Desktop')?.users).toBe(1);
      expect(r.subscribed.byOs.find((o) => o.os === 'Other')?.users).toBe(1);
    });

    it('counts distinct installed users + buckets by platform', async () => {
      const { service, prisma } = makeService();
      prisma.pushSubscription.findMany.mockResolvedValue([]);
      prisma.pwaInstall.findMany.mockResolvedValue([
        { userId: 'u1', platform: 'ANDROID', user: { role: 'SALES_SO' } },
        { userId: 'u2', platform: 'ANDROID', user: { role: 'SALES_ISR' } },
        { userId: 'u3', platform: 'IOS', user: { role: 'SALES_SO' } },
        { userId: 'u3', platform: 'DESKTOP', user: { role: 'SALES_SO' } },
      ]);
      const r = await service.adoption('deoleo');
      expect(r.installed.users).toBe(3);
      // Same shape as the notifications card (owner 2026-11-21): devices + by-role (distinct users per role).
      expect(r.installed.devices).toBe(4);
      expect(r.installed.byRole).toEqual([
        { role: 'SALES_SO', users: 2 },
        { role: 'SALES_ISR', users: 1 },
      ]);
      expect(r.installed.byPlatform).toEqual(
        expect.arrayContaining([
          { platform: 'ANDROID', users: 2 },
          { platform: 'IOS', users: 1 },
          { platform: 'DESKTOP', users: 1 },
        ]),
      );
    });

    it('returns zeros for an empty tenant', async () => {
      const { service, prisma } = makeService();
      prisma.pushSubscription.findMany.mockResolvedValue([]);
      prisma.pwaInstall.findMany.mockResolvedValue([]);
      const r = await service.adoption('empty');
      expect(r.subscribed.users).toBe(0);
      expect(r.subscribed.devices).toBe(0);
      expect(r.installed.users).toBe(0);
      expect(r.subscribed.byRole).toEqual([]);
      expect(r.installed.byPlatform).toEqual([]);
    });
  });
});
