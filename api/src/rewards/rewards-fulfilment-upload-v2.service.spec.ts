/**
 * Bulk fulfilment upload v2 (2026-11-30) — through the REAL guarded transitionOrder, against a small
 * stateful fake of the order row: the one-upload jump (one history row per step, ONE member
 * notification), a jump stopping mid-way, backward / unreachable targets, lenient status input, the
 * Dispatch / Delivery date columns (stamps, history metadata, row errors, FY notice) and the timeline
 * readers preferring the back-dated effective time.
 *
 * Dates are computed relative to `new Date()` (never hardcoded).
 */
import { Test, TestingModule } from '@nestjs/testing';
import * as XLSX from 'xlsx';
import { RewardsService } from './rewards.service';
import { PrismaService } from '../prisma/prisma.service';
import { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import { WalletService } from '../wallet/wallet.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Msg91Service } from '../notifications/msg91.service';
import { HubbleService } from '../hubble/hubble.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istDateKey } from '../common/ist-date';
import { fyLabelOfDayKey } from './rewards-fulfilment.helpers';

const DAY = 86_400_000;
const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '9990001111', name: '' };

/** IST day key `n` days before now, and its DD-MM-YYYY sheet text. */
const daysAgo = (n: number) => istDateKey(new Date(Date.now() - n * DAY));
const sheetText = (key: string) => key.split('-').reverse().join('-');
const istNoon = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12) - 330 * 60_000);
};

// ── A stateful fake of ONE order row ───────────────────────────────────────────
type Row = Record<string, unknown>;
let order: Row;
const history: Row[] = [];

const mockPrisma = {
  cancelledVoucherCode: { findFirst: jest.fn().mockResolvedValue(null) },
  channelPartner: { findFirst: jest.fn().mockResolvedValue({ userId: 'u1', phone: '9811111111', ownerName: 'Owner' }) },
  auditLog: { create: jest.fn().mockResolvedValue({}) },
  walletTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
  user: { findMany: jest.fn().mockResolvedValue([]) },
  client: { findFirst: jest.fn().mockResolvedValue({ features: {} }), findUnique: jest.fn().mockResolvedValue(null) },
  redemptionOrder: {
    findFirst: jest.fn(async () => (order ? { ...order } : null)),
    findUnique: jest.fn(async () => ({ ...order })),
    findUniqueOrThrow: jest.fn(async () => ({ ...order })),
    updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
      if (where.status !== undefined && where.status !== order.status) return { count: 0 };
      if (where.pointsDeducted !== undefined && !((order.pointsDeducted as number) > 0)) return { count: 0 };
      for (const [k, v] of Object.entries(data)) if (v !== undefined) order[k] = v;
      return { count: 1 };
    }),
  },
  redemptionStatusHistory: {
    create: jest.fn(async ({ data }: { data: Row }) => {
      history.push({ ...data });
      return data;
    }),
  },
  rewardStockMovement: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
  $executeRaw: jest.fn().mockResolvedValue(1),
  $queryRaw: jest.fn().mockResolvedValue([]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: jest.fn((fn: (tx: any) => unknown) => fn(mockPrisma)),
};
const mockNotifications = {
  enqueue: jest.fn(),
  writeInApp: jest.fn(),
  notifyUser: jest.fn(),
  notifyUserWithChannels: jest.fn().mockResolvedValue(undefined),
};

const baseOrder = (over: Row = {}): Row => ({
  id: 'o1',
  orderNumber: 'RDM-1',
  partnerId: 'cp1',
  status: 'CONFIRMED',
  redemptionMode: 'PHYSICAL_GIFT',
  fulfilmentChannel: null,
  voucherCode: null,
  voucherPin: null,
  voucherProvider: null,
  trackingNumber: null,
  pointsDeducted: 1000,
  metadata: {},
  createdAt: new Date(Date.now() - 30 * DAY),
  dispatchedAt: null,
  deliveredAt: null,
  cancelledAt: null,
  partner: { clientId: 'deoleo' },
  ...over,
});

const HEADERS = ['Order Number', 'Voucher Code', 'Voucher Provider', 'Tracking Number', 'New Status', 'Dispatch date', 'Delivery date'];
/** One-row upload file: [voucherCode, provider, tracking, newStatus, dispatchDate, deliveryDate]. */
const file = (cells: (string | number | null)[]): Express.Multer.File => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ['RDM-1', ...cells]]), 'Fulfilment');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'f.xlsx' } as Express.Multer.File;
};
const milestoneKeys = () => mockNotifications.notifyUserWithChannels.mock.calls.map((c) => (c[0] as { eventKey: string }).eventKey);
const statusWrites = () =>
  mockPrisma.redemptionOrder.updateMany.mock.calls
    .map((c) => (c[0] as { data: Row }).data)
    .filter((d) => d.status !== undefined);

describe('bulk fulfilment upload v2 (real transitionOrder)', () => {
  let service: RewardsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    history.length = 0;
    order = baseOrder();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RewardsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: WalletService, useValue: { reverse: jest.fn(), debitRedeem: jest.fn() } },
        { provide: TenantSettingsService, useValue: { getEffectiveSettings: jest.fn(), getConversionRate: jest.fn(), getOtpTemplateId: jest.fn() } },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: Msg91Service, useValue: { sendOtp: jest.fn() } },
        { provide: HubbleService, useValue: { isConfigured: jest.fn().mockReturnValue(false) } },
        { provide: GifsyRoleService, useValue: { getPermissions: jest.fn().mockResolvedValue(new Set()) } },
      ],
    }).compile();
    service = module.get(RewardsService);
  });

  describe('one-upload jump', () => {
    it('CONFIRMED → DELIVERED: 3 guarded transitions, 3 history rows, ONE member notification (DELIVERED)', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', 'TRK-1', 'Delivered', null, null]));
      expect(res).toMatchObject({ processed: 1, succeeded: 1, failed: 0, errors: [], notices: [] });
      expect(statusWrites().map((d) => d.status)).toEqual(['PROCESSING', 'DISPATCHED', 'DELIVERED']);
      expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([
        ['CONFIRMED', 'PROCESSING'],
        ['PROCESSING', 'DISPATCHED'],
        ['DISPATCHED', 'DELIVERED'],
      ]);
      // Tracking rides on the FIRST step; each step stamps its own column (no back-dating → now).
      expect(statusWrites()[0].trackingNumber).toBe('TRK-1');
      expect(statusWrites()[1].dispatchedAt).toBeInstanceOf(Date);
      expect(statusWrites()[2].deliveredAt).toBeInstanceOf(Date);
      expect(history.every((h) => h.metadata === undefined)).toBe(true);
      // The DELIVERED step's payee/TDS snapshot ran (in-tx raw update).
      expect(mockPrisma.$executeRaw).toHaveBeenCalled();
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
      expect(mockNotifications.notifyUserWithChannels.mock.calls[0][0]).toMatchObject({
        vars: expect.objectContaining({ orderId: 'RDM-1', trackingId: 'TRK-1' }),
      });
      expect(order.status).toBe('DELIVERED');
    });

    it('PROCESSING → DELIVERED: 2 steps, one notification', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res.succeeded).toBe(1);
      expect(history.map((h) => h.toStatus)).toEqual(['DISPATCHED', 'DELIVERED']);
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
    });

    it('a jump stopping mid-way: reported with where it stopped, counted failed, member told the status reached', async () => {
      order = baseOrder({ redemptionMode: 'GIFT_CARD', fulfilmentChannel: 'DIGITAL_VOUCHER' }); // no code
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res).toMatchObject({ succeeded: 0, failed: 1 });
      expect(res.errors).toEqual([{
        row: 2,
        orderNumber: 'RDM-1',
        message:
          'Moved CONFIRMED → PROCESSING → DISPATCHED; DELIVERED refused: A voucher code is required before a digital voucher order can be marked delivered.',
      }]);
      expect(order.status).toBe('DISPATCHED');
      expect(history.map((h) => h.toStatus)).toEqual(['PROCESSING', 'DISPATCHED']);
      expect(milestoneKeys()).toEqual(['ORDER_DISPATCHED']);
    });

    it('a jump refused at the FIRST step changes nothing and says so', async () => {
      order = baseOrder({ redemptionMode: 'UPI' }); // cash: no dispatch workflow
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res.errors[0].message).toBe(
        'Not changed (still CONFIRMED); PROCESSING refused: Cash redemptions are settled via payout, not the dispatch workflow.',
      );
      expect(history).toHaveLength(0);
      expect(milestoneKeys()).toEqual([]);
    });

    it('a jump that issues the voucher code: the code message supersedes the milestone (no ORDER_DELIVERED)', async () => {
      order = baseOrder({ redemptionMode: 'GIFT_CARD', fulfilmentChannel: 'DIGITAL_VOUCHER' });
      const voucherSpy = jest
        .spyOn(service as unknown as { notifyVoucherIssued: () => Promise<void> }, 'notifyVoucherIssued')
        .mockResolvedValue(undefined);
      const res = await service.uploadFulfilment(gifsy, file(['CODE-123', 'Amazon', '', 'DELIVERED', null, null]));
      expect(res.succeeded).toBe(1);
      expect(statusWrites()[0]).toMatchObject({ status: 'PROCESSING', voucherCode: 'CODE-123' });
      expect(statusWrites()[1].voucherCode).toBeUndefined(); // fill values only on the first step
      expect(order.status).toBe('DELIVERED');
      expect(voucherSpy).toHaveBeenCalledTimes(1);
      expect(milestoneKeys()).toEqual([]);
    });

    it('other edges stay single-step (CANCELLED from PROCESSING) with their own notification', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'cancelled', null, null]));
      expect(res.succeeded).toBe(1);
      expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([['PROCESSING', 'CANCELLED']]);
      expect(milestoneKeys()).toEqual(['ORDER_CANCELLED']);
    });

    it('a backward target is a row error naming the current status + allowed next steps; nothing written', async () => {
      order = baseOrder({ status: 'DELIVERED' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'Dispatched', null, null]));
      expect(res.errors[0].message).toBe("Can't move this order to DISPATCHED: it is DELIVERED; from DELIVERED it can only go to RETURNED");
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('an unreachable target (FAILED from CONFIRMED) is a row error', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'FAILED', null, null]));
      expect(res.errors[0].message).toMatch(/^Can't move this order to FAILED: it is CONFIRMED; from CONFIRMED it can only go to /);
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('lenient New Status', () => {
    it.each(['In transit', 'Transit', ' in-transit ', 'dispatched'])('%p on a PROCESSING order → DISPATCHED', async (word) => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', word, null, null]));
      expect(res.succeeded).toBe(1);
      expect(order.status).toBe('DISPATCHED');
      expect(milestoneKeys()).toEqual(['ORDER_DISPATCHED']);
    });

    it('an unknown word lists the valid ones', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'Shipped', null, null]));
      expect(res.errors[0].message).toBe(
        'Unknown New Status "Shipped" — use one of: PROCESSING, DISPATCHED, DELIVERED, CANCELLED, FAILED, RETURNED ("In transit" = DISPATCHED)',
      );
    });
  });

  describe('Dispatch / Delivery dates', () => {
    it('back-dates the stamps (12:00 IST), records effectiveAt in history metadata, keeps one notification', async () => {
      const dispatch = daysAgo(10);
      const delivery = daysAgo(5);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(dispatch), sheetText(delivery)]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0, notices: [] });
      expect(order.dispatchedAt).toEqual(istNoon(dispatch));
      expect(order.deliveredAt).toEqual(istNoon(delivery));
      expect(history.map((h) => (h.metadata as { effectiveAt?: string } | undefined)?.effectiveAt)).toEqual([
        istNoon(dispatch).toISOString(), // PROCESSING: never after the dispatch
        istNoon(dispatch).toISOString(),
        istNoon(delivery).toISOString(),
      ]);
      expect(history[2].metadata).toMatchObject({ effectiveAtSource: 'FULFILMENT_SHEET' });
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
    });

    it('an Excel date cell (serial number) works like the text', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const key = daysAgo(3);
      const [y, m, d] = key.split('-').map(Number);
      const serial = Date.UTC(y, m - 1, d) / DAY + 25_569;
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DISPATCHED', serial, null]));
      expect(res.succeeded).toBe(1);
      expect(order.dispatchedAt).toEqual(istNoon(key));
    });

    it('a single-step DELIVERED with today\'s date stamps now (no back-dating metadata)', async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: new Date(Date.now() - 2 * DAY) });
      const before = Date.now();
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(istDateKey(new Date()))]));
      expect(res.succeeded).toBe(1);
      expect((order.deliveredAt as Date).getTime()).toBeGreaterThanOrEqual(before);
      expect(history[0].metadata).toBeUndefined();
    });

    it('a date for a step that does NOT happen in the row is a row error (nothing written)', async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: new Date(Date.now() - 2 * DAY) });
      const res = await service.uploadFulfilment(gifsy, file(['', '', 'TRK-9', '', sheetText(daysAgo(1)), null]));
      expect(res.errors[0].message).toBe(
        'Dispatch date applies only when the status moves to DISPATCHED in this row, but this row does not change its status (DISPATCHED) — clear the Dispatch date',
      );
      expect(res.failed).toBe(1);
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('future / before redemption / delivery before dispatch / unreadable → row errors', async () => {
      const tomorrow = istDateKey(new Date(Date.now() + DAY));
      let res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(tomorrow)]));
      expect(res.errors[0].message).toMatch(/is in the future/);
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(daysAgo(31)), null]));
      expect(res.errors[0].message).toMatch(/is before the order was redeemed/);
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(daysAgo(3)), sheetText(daysAgo(4))]));
      expect(res.errors[0].message).toMatch(/is before the dispatch date/);
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', 'soon', null]));
      expect(res.errors[0].message).toBe('Dispatch date "soon" is not a date — use DD-MM-YYYY (e.g. 28-11-2026)');
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it("delivery may not be before the order's stored dispatchedAt", async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: istNoon(daysAgo(5)) });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(daysAgo(6))]));
      expect(res.errors[0].message).toBe(`Delivery date ${sheetText(daysAgo(6))} is before the dispatch date ${sheetText(daysAgo(5))}`);
    });

    it('a previous-FY Delivery date is applied AND listed in notices', async () => {
      const old = daysAgo(400);
      order = baseOrder({ status: 'DISPATCHED', createdAt: new Date(Date.now() - 500 * DAY), dispatchedAt: new Date(Date.now() - 450 * DAY) });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(old)]));
      expect(res.succeeded).toBe(1);
      expect(order.deliveredAt).toEqual(istNoon(old));
      expect(res.notices).toEqual([{ row: 2, orderNumber: 'RDM-1', message: `delivery date ${sheetText(old)} counts in FY ${fyLabelOfDayKey(old)} for 194R TDS` }]);
      expect(res.noticeCount).toBe(1);
    });

    it('only a Delivery date in a jump: dispatch recorded on it, and the result says so', async () => {
      const d = daysAgo(4);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(d)]));
      expect(res.succeeded).toBe(1);
      expect(order.dispatchedAt).toEqual(istNoon(d));
      expect(res.notices).toEqual([
        { row: 2, orderNumber: 'RDM-1', message: `no Dispatch date given — dispatch recorded on the Delivery date ${sheetText(d)}` },
      ]);
    });
  });

  describe('timeline readers prefer the back-dated effective time', () => {
    const recorded = new Date();
    const effective = new Date(Date.now() - 10 * DAY);
    const rows = [
      { fromStatus: 'PENDING', toStatus: 'CONFIRMED', changedById: null, notes: null, createdAt: new Date(Date.now() - 20 * DAY), metadata: null },
      { fromStatus: 'DISPATCHED', toStatus: 'DELIVERED', changedById: null, notes: null, createdAt: recorded, metadata: { effectiveAt: effective.toISOString(), effectiveAtSource: 'FULFILMENT_SHEET' } },
    ];

    it('partner /track timeline: createdAt = the effective time; metadata never returned', async () => {
      order = baseOrder({ status: 'DELIVERED', deliveredAt: effective, reward: { id: 'r', name: 'R', imageUrls: [] }, quantity: 1, statusHistory: rows });
      const res = await service.trackOrder(gifsy, 'o1') /* Gifsy: no member-partner check */;
      expect(res.tracking.timeline).toEqual([
        { fromStatus: 'PENDING', toStatus: 'CONFIRMED', createdAt: rows[0].createdAt },
        { fromStatus: 'DISPATCHED', toStatus: 'DELIVERED', createdAt: effective },
      ]);
      expect(JSON.stringify(res)).not.toContain('FULFILMENT_SHEET');
    });

    it('console order detail: `at` = effective, `recordedAt` only for the back-dated row', async () => {
      order = baseOrder({
        status: 'DELIVERED', deliveredAt: effective, reward: { name: 'R' }, partner: { clientId: 'deoleo', businessName: 'B' },
        fulfilledByVendor: null, statusHistory: rows, quantity: 1, valuePaise: null,
      });
      const res = await service.getFulfilmentOrder(gifsy, 'o1');
      expect(res.statusHistory.map((h) => [h.status, h.at, h.recordedAt])).toEqual([
        ['CONFIRMED', rows[0].createdAt, null],
        ['DELIVERED', effective, recorded],
      ]);
    });
  });
});
