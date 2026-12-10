// Voucher-code masking on the HTTP WRITE ECHOES (owner 2026-12-08, "Mask + permission").
// The write paths (RewardsService.updateOrder / transitionOrder) return the RAW row — the bulk upload reads
// the real code from it — so each controller MUST pass the result through projectOrderEcho. These specs call
// the real controller handlers over a real RewardsService whose write methods are stubbed to return a raw row
// holding the full code: a handler that returned the service result unprojected fails here.
// Run: npx jest src/rewards/voucher-echo.controllers.spec.ts

import { RewardsController } from './rewards.controller';
import { DispatchController } from '../gift-catalogue/dispatch.controller';
import { MASKED_VOUCHER_PIN, RewardsService } from './rewards.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { UpdatableOrderStatus } from './dto/rewards.dto';

const CODE = 'AMZN-9876-5432-QRST';
const PIN = '771234';
const RAW = { id: 'o1', status: 'PROCESSING', voucherCode: CODE, voucherPin: PIN, voucherProvider: 'Amazon' };

const gifsyRoles = { getPermissions: jest.fn() };
// Only projectOrderEcho / operatorOrderAccess run for real; every other dependency is unused here.
const service = new RewardsService(
  {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, gifsyRoles as never,
);
const rewardsCtl = new RewardsController(service);
const dispatchCtl = new DispatchController(service);

const owner: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '9990001111', name: '' };
const staff: JwtPayload = { sub: 'st1', role: 'GIFSY_STAFF', clientId: 'deoleo', assumed: true, gifsyRoleId: 'role-1', phone: '9990004444', name: '' };

type Handler = (u: JwtPayload) => Promise<unknown>;
const HANDLERS: [string, Handler][] = [
  ['PATCH /rewards/orders/:id', (u) => rewardsCtl.updateOrder(u, 'o1', { trackingNumber: 'T' })],
  ['POST /rewards/orders/:id/transition', (u) => rewardsCtl.transitionOrder(u, 'o1', { toStatus: UpdatableOrderStatus.DISPATCHED })],
  ['PATCH /admin/gift-orders/:id/fulfilment', (u) => dispatchCtl.updateFulfilment(u, 'o1', { trackingNumber: 'T' })],
  ['POST /admin/gift-orders/:id/transition', (u) => dispatchCtl.transition(u, 'o1', { toStatus: UpdatableOrderStatus.DISPATCHED })],
];

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(service, 'updateOrder').mockResolvedValue({ order: { ...RAW } } as never);
  jest.spyOn(service, 'transitionOrder').mockResolvedValue({ order: { ...RAW } } as never);
});

describe('write echoes follow the caller\'s voucher-code access', () => {
  it.each(HANDLERS)('%s — staff with manage_orders only gets the MASKED code + PIN', async (_route, run) => {
    gifsyRoles.getPermissions.mockResolvedValue(new Set(['rewards:read', 'rewards:manage_orders']));
    const res = (await run(staff)) as { order: Record<string, unknown> };
    expect(res.order).toMatchObject({ voucherCode: '••••QRST', voucherPin: MASKED_VOUCHER_PIN, voucherCodeMasked: true, voucherIssued: true });
    const body = JSON.stringify(res);
    expect(body).not.toContain('AMZN');
    expect(body).not.toContain(PIN);
  });

  it.each(HANDLERS)('%s — staff with view_voucher_code and the owner get the full code', async (_route, run) => {
    gifsyRoles.getPermissions.mockResolvedValue(new Set(['rewards:read', 'rewards:manage_orders', 'rewards:view_voucher_code']));
    expect(((await run(staff)) as { order: unknown }).order).toMatchObject({ voucherCode: CODE, voucherPin: PIN });
    expect(((await run(owner)) as { order: unknown }).order).toMatchObject({ voucherCode: CODE, voucherPin: PIN });
  });
});
