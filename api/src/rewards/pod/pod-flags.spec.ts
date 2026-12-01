import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { RewardsService } from '../rewards.service';
import { loadNoPodOrderIds } from './pod-flags';
import { isNoPod, isPhysicalGift } from './pod.helpers';

/** "No POD" — the pure rule, the one-query page loader, and its wiring into the order lists (never the member view). */
describe('No POD flag', () => {
  it('isNoPod: only a CURRENTLY Delivered physical gift with no live file and no typed link', () => {
    const base = { status: 'DELIVERED', redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: 'GIFSY_WAREHOUSE', podUrl: null, livePodCount: 0 };
    expect(isNoPod(base)).toBe(true);
    expect(isNoPod({ ...base, livePodCount: 1 })).toBe(false);
    expect(isNoPod({ ...base, podUrl: 'https://x/pod.pdf' })).toBe(false);
    expect(isNoPod({ ...base, podUrl: '   ' })).toBe(true);
    expect(isNoPod({ ...base, status: 'DISPATCHED' })).toBe(false);
    expect(isNoPod({ ...base, status: 'RETURNED' })).toBe(false);
    expect(isNoPod({ ...base, redemptionMode: 'GIFT_CARD' })).toBe(false);
    expect(isNoPod({ ...base, fulfilmentChannel: 'DIGITAL_VOUCHER' })).toBe(false);
    expect(isNoPod({ ...base, redemptionMode: 'UPI' })).toBe(false);
    expect(isPhysicalGift({ redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: null })).toBe(true);
  });

  it('loadNoPodOrderIds: one query for the page\'s Delivered rows only; nothing to read → no query', async () => {
    const findMany = jest.fn(async () => [
      { id: 'a', status: 'DELIVERED', redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: null, podUrl: null, _count: { pods: 0 } },
      { id: 'b', status: 'DELIVERED', redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: null, podUrl: null, _count: { pods: 2 } },
      { id: 'c', status: 'DELIVERED', redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: null, podUrl: null }, // unreadable count
    ]);
    const prisma = { redemptionOrder: { findMany } } as never;
    const ids = await loadNoPodOrderIds(prisma, [
      { id: 'a', status: 'DELIVERED' },
      { id: 'b', status: 'DELIVERED' },
      { id: 'c', status: 'DELIVERED' },
      { id: 'd', status: 'DISPATCHED' },
    ]);
    expect([...ids]).toEqual(['a']);
    expect(findMany).toHaveBeenCalledTimes(1);
    const args = (findMany.mock.calls[0] as unknown as [{ where: { id: { in: string[] } }; select: Record<string, unknown> }])[0];
    expect(args.where.id.in).toEqual(['a', 'b', 'c']);
    expect(args.select._count).toEqual({ select: { pods: { where: { removedAt: null } } } });
    findMany.mockClear();
    expect((await loadNoPodOrderIds(prisma, [{ id: 'd', status: 'DISPATCHED' }])).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  describe('GET /rewards/orders wiring', () => {
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      orderNumber: `N-${id}`,
      status: 'DELIVERED',
      redemptionMode: 'PHYSICAL_GIFT',
      totalPointsCost: 100,
      quantity: 1,
      voucherCode: null,
      voucherPin: null,
      voucherProvider: null,
      trackingNumber: null,
      trackingUrl: null,
      logisticsPartner: null,
      dispatchedAt: null,
      deliveredAt: new Date(),
      cancelledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      reward: { id: 'r', name: 'Bag', imageUrls: [], redemptionMode: 'PHYSICAL_GIFT' },
      partner: { id: 'cp1', businessName: 'Shop', outlets: [], phone: null },
      metadata: null,
      pointsDeducted: 100,
      partnerId: 'cp1',
      ...over,
    });

    function serviceWith(rows: Array<Record<string, unknown>> = [row('o1')]) {
      const findMany = jest.fn(async (args: { select?: { _count?: unknown } }) =>
        args.select?._count
          ? [{ id: 'o1', status: 'DELIVERED', redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: null, podUrl: null, _count: { pods: 0 } }]
          : rows,
      );
      const prisma = {
        redemptionOrder: { findMany, count: jest.fn(async () => 1) },
        channelPartner: { findFirst: jest.fn(async () => ({ id: 'cp1', groupId: null })), findMany: jest.fn(async () => []) },
      };
      const svc = new RewardsService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, undefined);
      return { svc, findMany };
    }

    it('client admin / Gifsy list: each row carries noPod', async () => {
      const { svc } = serviceWith();
      const admin: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' };
      const res = await svc.listOrders(admin, {} as never);
      expect(res.orders[0]).toMatchObject({ id: 'o1', noPod: true });
    });

    it('admin list: podEligible follows the server POD rule (physical gift sent as a digital voucher → false); fulfilmentChannel never returned', async () => {
      const { svc } = serviceWith([
        row('o1', { fulfilmentChannel: null }),
        row('o2', { fulfilmentChannel: 'DIGITAL_VOUCHER' }),
        row('o3', { redemptionMode: 'GIFT_CARD', fulfilmentChannel: null }),
      ]);
      const admin: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' };
      const res = await svc.listOrders(admin, {} as never);
      const byId = Object.fromEntries(res.orders.map((o) => [o.id, o as Record<string, unknown>]));
      expect(byId.o1.podEligible).toBe(true);
      expect(byId.o2.podEligible).toBe(false);
      expect(byId.o3.podEligible).toBe(false);
      for (const o of Object.values(byId)) expect('fulfilmentChannel' in o).toBe(false);
    });

    it('member list: never reads POD data and never returns the flag', async () => {
      const { svc, findMany } = serviceWith();
      const member: JwtPayload = { sub: 'u1', role: 'WHOLESALER', clientId: 'bajaj', phone: '9999999999', name: 'M' };
      const res = await svc.listOrders(member, {} as never);
      expect('noPod' in (res.orders[0] ?? {})).toBe(false);
      expect('podEligible' in (res.orders[0] ?? {})).toBe(false);
      expect(findMany.mock.calls.some((c) => (c[0] as { select?: { _count?: unknown } }).select?._count)).toBe(false);
    });
  });
});
