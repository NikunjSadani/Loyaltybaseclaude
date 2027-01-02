import 'reflect-metadata';
import { Controller, ExecutionContext, Get, HttpException, Logger, Post } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminHierarchyConfigController } from '../../admin-core/hierarchy-config.controller';
import { AdminUsersController } from '../../admin-core/users.controller';
import { AuthController } from '../../auth/auth.controller';
import {
  SPIN_ONLY_BLOCKED_CODE,
  SPIN_ONLY_BLOCKED_MESSAGE,
  SPIN_PORTAL_ONLY_ROLE_MESSAGE,
  SPIN_ZONAL_READ_ONLY_MESSAGE,
} from '../../spin/access/spin-access.constants';
import { SpinFeatureGuard } from '../../spin/access/spin-feature.guard';
import { SpinZonalRead } from '../../spin/access/spin-zonal-read.decorator';
import { SpinResultsController } from '../../spin/results/spin-results.controller';
import { ScratchLandingController } from '../landing.controller';
import { ScratchPublicController } from '../public/scratch-public.controller';
import { ScratchSetupController } from '../setup/scratch-setup.controller';
import { SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS, ScratchOnlyClientsService } from './scratch-only-clients.service';
import {
  SCRATCH_ONLY_BLOCKED_CODE,
  SCRATCH_ONLY_BLOCKED_MESSAGE,
  SCRATCH_PORTAL_ONLY_ROLE_MESSAGE,
  SPIN_MODULE_CONTROLLERS,
  ScratchOnlyGuard,
} from './scratch-only.guard';

/**
 * ScratchOnlyGuard × Spin the Wheel — the whole SPIN-WHEEL-MODULE-PLAN.md §14.6 table. The pre-wheel behaviour stays
 * pinned, unchanged, in scratch-only.guard.spec.ts. A stand-in controller, registered as a wheel controller for this file
 * only, covers cases no real handler has (a marked POST); the real results controller is tested beside it.
 */
@Controller('spin/test')
class FakeSpinController {
  @Get('plain') plain() { return 1; }
  @SpinZonalRead() @Get('results') results() { return 1; }
  @SpinZonalRead() @Post('oops') oops() { return 1; }
}
const wheelSet = SPIN_MODULE_CONTROLLERS as Set<unknown>;
beforeAll(() => { wheelSet.add(FakeSpinController); });
afterAll(() => { wheelSet.delete(FakeSpinController); });

type Ctor = abstract new (...args: never[]) => unknown;
type Route = { controller: Ctor; handler: string; method?: string };

const OTHER: Route = { controller: AdminUsersController, handler: 'list' };
const SCRATCH: Route = {
  controller: ScratchSetupController,
  handler: Object.getOwnPropertyNames(ScratchSetupController.prototype).find((n) => n !== 'constructor')!,
};
const LANDING: Route = { controller: ScratchLandingController, handler: 'landing' };
const SHARED: Route = { controller: AdminHierarchyConfigController, handler: 'get' };
const AUTH_ME: Route = { controller: AuthController, handler: 'me' };
const WHEEL: Route = { controller: FakeSpinController, handler: 'plain' };
const WHEEL_ZONAL: Route = { controller: FakeSpinController, handler: 'results' };

function ctx(r: Route, user: unknown) {
  const handler = (r.controller as unknown as { prototype: Record<string, unknown> }).prototype[r.handler];
  const req = { user, method: r.method ?? 'GET', originalUrl: '/v1/x', route: { path: '/v1/x' } };
  return {
    getType: () => 'http', getClass: () => r.controller, getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

/** What the database holds for each client. Only the first four match the loader's query. */
const DB: Record<string, Record<string, unknown>> = {
  scratchonly: { scratchCards: true, scratchOnly: true },
  scratchwheel: { scratchCards: true, scratchOnly: true, spinWheel: true },
  wheelonly: { spinWheel: true, spinOnly: true },
  bothbad: { scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: true }, // direct DB edit; console refuses it
};

function makeGuard(load?: () => Promise<unknown[]>) {
  const clock = { t: 5_000_000 };
  const findMany = jest.fn(load ?? (async () => Object.entries(DB).map(([id, features]) => ({ id, features }))));
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0, client: { findMany } }),
  };
  const clients = new ScratchOnlyClientsService(prisma as never, () => clock.t);
  return { guard: new ScratchOnlyGuard(new Reflector(), clients, () => clock.t), findMany, clients, clock };
}

const u = (role: string, clientId: string, extra = {}) => ({ sub: 'u1', role, clientId, ...extra });

/** 'pass', or the refusal's exact body. */
async function outcome(guard: ScratchOnlyGuard, r: Route, user: unknown) {
  try {
    return (await guard.canActivate(ctx(r, user))) ? 'pass' : 'false';
  } catch (e) {
    expect((e as HttpException).getStatus()).toBe(403);
    return (e as HttpException).getResponse();
  }
}

const SCRATCH_REFUSAL = { message: SCRATCH_ONLY_BLOCKED_MESSAGE, details: { code: SCRATCH_ONLY_BLOCKED_CODE } };
const WHEEL_REFUSAL = { message: SPIN_ONLY_BLOCKED_MESSAGE, details: { code: SPIN_ONLY_BLOCKED_CODE } };
const ROLES = ['CLIENT_ADMIN', 'MIS_USER', 'SALES_HO', 'SALES_ISR', 'RETAILER', 'WHOLESALER', 'VENDOR'];

let warnSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;
beforeEach(() => {
  warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => { warnSpy.mockRestore(); errorSpy.mockRestore(); });

describe('§14.6 table', () => {
  const TABLE: Array<[string, { scratch: unknown; wheel: unknown; other: unknown }]> = [
    ['deoleo', { scratch: 'pass', wheel: 'pass', other: 'pass' }], // neither switch: feature guards decide
    ['scratchonly', { scratch: 'pass', wheel: SCRATCH_REFUSAL, other: SCRATCH_REFUSAL }],
    ['scratchwheel', { scratch: 'pass', wheel: 'pass', other: SCRATCH_REFUSAL }],
    ['wheelonly', { scratch: WHEEL_REFUSAL, wheel: 'pass', other: WHEEL_REFUSAL }],
    ['bothbad', { scratch: 'pass', wheel: 'pass', other: SCRATCH_REFUSAL }], // stays scratch-only, as before the wheel
  ];

  it.each(TABLE)('%s', async (clientId, want) => {
    for (const role of ROLES) {
      const { guard, findMany } = makeGuard();
      await guard.canActivate(ctx(OTHER, u('CLIENT_ADMIN', 'warmup'))); // the list is loaded
      const user = u(role, clientId);
      expect(await outcome(guard, SCRATCH, user)).toEqual(want.scratch);
      expect(await outcome(guard, WHEEL, user)).toEqual(want.wheel);
      expect(await outcome(guard, OTHER, user)).toEqual(want.other);
      for (const r of [LANDING, SHARED, AUTH_ME]) expect(await outcome(guard, r, user)).toBe('pass');
      expect(findMany).toHaveBeenCalledTimes(1); // both switches, every client, one query
    }
  });

  it('Gifsy operators are never blocked and never look at the list', async () => {
    const { guard, findMany } = makeGuard();
    for (const role of ['GIFSY_ADMIN', 'GIFSY_STAFF']) {
      for (const r of [SCRATCH, WHEEL, OTHER]) expect(await outcome(guard, r, u(role, 'wheelonly', { assumed: true }))).toBe('pass');
    }
    expect(findMany).not.toHaveBeenCalled();
  });

  it('@Public routes are untouched for a wheel-only client', async () => {
    const { guard, findMany } = makeGuard();
    expect(await outcome(guard, { controller: ScratchPublicController, handler: 'view' }, u('CLIENT_ADMIN', 'wheelonly'))).toBe('pass');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('cold start: the first request on a non-scratch route waits for the load, so a wheel-only client is refused at once', async () => {
    const { guard } = makeGuard();
    expect(await outcome(guard, OTHER, u('CLIENT_ADMIN', 'wheelonly'))).toEqual(WHEEL_REFUSAL);
  });

  it('a scratch route never waits for the list, even when the first load hangs', async () => {
    const { guard } = makeGuard(() => new Promise(() => undefined));
    expect(await outcome(guard, SCRATCH, u('CLIENT_ADMIN', 'scratchonly'))).toBe('pass');
  });

  it('list never loaded + database down → fail-open for a wheel-only client too, ERROR logged, back on after recovery', async () => {
    let down = true;
    const { guard, clock } = makeGuard(async () => {
      if (down) throw new Error('db down');
      return [{ id: 'wheelonly', features: DB.wheelonly }];
    });
    expect(await outcome(guard, OTHER, u('CLIENT_ADMIN', 'wheelonly'))).toBe('pass');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    down = false;
    clock.t += SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS;
    expect(await outcome(guard, OTHER, u('CLIENT_ADMIN', 'wheelonly'))).toEqual(WHEEL_REFUSAL);
  });

  it('the refusal is logged with the wheel-only wording and code', async () => {
    const { guard } = makeGuard();
    await outcome(guard, OTHER, u('SALES_ISR', 'wheelonly'));
    expect(String(warnSpy.mock.calls[0][0])).toMatch(/SPIN_ONLY_BLOCKED\): wheel-only brand clientId=wheelonly role=SALES_ISR/);
  });
});

describe('zonal admin (ZONAL_ADMIN) on wheel routes: marked reads only', () => {
  const ZONAL_REFUSAL = { message: SPIN_ZONAL_READ_ONLY_MESSAGE, details: { code: SPIN_ONLY_BLOCKED_CODE } };

  it.each(['deoleo', 'scratchwheel', 'wheelonly'])('%s: marked GET passes; unmarked, or marked but not a GET, is refused', async (clientId) => {
    const { guard } = makeGuard();
    const z = u('ZONAL_ADMIN', clientId);
    expect(await outcome(guard, WHEEL_ZONAL, z)).toBe('pass');
    expect(await outcome(guard, WHEEL, z)).toEqual(ZONAL_REFUSAL);
    expect(await outcome(guard, { ...WHEEL_ZONAL, method: 'POST' }, z)).toEqual(ZONAL_REFUSAL);
    expect(await outcome(guard, { controller: FakeSpinController, handler: 'oops', method: 'POST' }, z)).toEqual(ZONAL_REFUSAL);
  });

  it('scratch-only client without the wheel: even a marked read is refused with the scratch-only text', async () => {
    const { guard } = makeGuard();
    expect(await outcome(guard, WHEEL_ZONAL, u('ZONAL_ADMIN', 'scratchonly'))).toEqual(SCRATCH_REFUSAL);
  });

  it('everything else: today\'s text on every brand, wheel text on a wheel-only one', async () => {
    const { guard } = makeGuard();
    await guard.canActivate(ctx(OTHER, u('CLIENT_ADMIN', 'warmup')));
    for (const c of ['deoleo', 'scratchonly', 'scratchwheel']) {
      expect(await outcome(guard, OTHER, u('ZONAL_ADMIN', c))).toEqual({
        message: SCRATCH_PORTAL_ONLY_ROLE_MESSAGE, details: { code: SCRATCH_ONLY_BLOCKED_CODE },
      });
    }
    expect(await outcome(guard, OTHER, u('ZONAL_ADMIN', 'wheelonly'))).toEqual({
      message: SPIN_PORTAL_ONLY_ROLE_MESSAGE, details: { code: SPIN_ONLY_BLOCKED_CODE },
    });
  });
});

describe('the real SpinResultsController (registered through SpinModule)', () => {
  const READS = ['campaigns', 'summary', 'outlets', 'outlet', 'winners'];
  const NOT_ZONAL: Array<[string, string]> = [['exportXlsx', 'GET'], ['caWinnersXlsx', 'GET'], ['panPhotoLink', 'POST'], ['panPhoto', 'GET']];
  const real = (handler: string, method = 'GET'): Route => ({ controller: SpinResultsController, handler, method });
  const ALL = [...READS.map((h) => real(h)), ...NOT_ZONAL.map(([h, m]) => real(h, m))];

  it('is a registered wheel controller, and this list covers every one of its handlers', () => {
    expect(SPIN_MODULE_CONTROLLERS.has(SpinResultsController)).toBe(true);
    expect(Object.getOwnPropertyNames(SpinResultsController.prototype).filter((n) => n !== 'constructor').sort())
      .toEqual(ALL.map((r) => r.handler).sort());
  });

  it.each([
    ['deoleo', 'pass'], // neither switch: SpinFeatureGuard decides
    ['scratchonly', SCRATCH_REFUSAL],
    ['scratchwheel', 'pass'],
    ['wheelonly', 'pass'],
    ['bothbad', 'pass'],
  ])('client staff of %s', async (clientId, want) => {
    const { guard } = makeGuard();
    for (const role of ROLES) for (const r of ALL) expect(await outcome(guard, r, u(role, clientId))).toEqual(want);
  });

  it.each([
    ['deoleo', 'pass'],
    ['scratchonly', SCRATCH_REFUSAL],
    ['scratchwheel', 'pass'],
    ['wheelonly', 'pass'],
    ['bothbad', 'pass'],
  ])('zonal admin of %s: the five reads follow the table; the download and PAN routes are always refused', async (clientId, want) => {
    const { guard } = makeGuard();
    const z = u('ZONAL_ADMIN', clientId);
    const refused = { message: SPIN_ZONAL_READ_ONLY_MESSAGE, details: { code: SPIN_ONLY_BLOCKED_CODE } };
    for (const h of READS) {
      expect(await outcome(guard, real(h), z)).toEqual(want);
      expect(await outcome(guard, real(h, 'POST'), z)).toEqual(refused);
    }
    for (const [h, m] of NOT_ZONAL) expect(await outcome(guard, real(h, m), z)).toEqual(refused);
  });

  it('second check: SpinFeatureGuard refuses every client without the wheel and lets the others in', async () => {
    const features: Record<string, unknown> = { ...DB, deoleo: {} };
    const prisma = { client: { findUnique: async ({ where }: { where: { id: string } }) => ({ features: features[where.id] }) } };
    const feature = new SpinFeatureGuard(prisma as never);
    for (const role of ['CLIENT_ADMIN', 'ZONAL_ADMIN']) {
      for (const c of ['deoleo', 'scratchonly']) {
        await expect(feature.canActivate(ctx(real('campaigns'), u(role, c)))).rejects.toBeInstanceOf(HttpException);
      }
      for (const c of ['scratchwheel', 'wheelonly']) {
        await expect(feature.canActivate(ctx(real('campaigns'), u(role, c)))).resolves.toBe(true);
      }
    }
  });
});

describe('ScratchOnlyClientsService — wheel switches', () => {
  it('classifies each stored combination; ordinary clients are all false', async () => {
    const { clients } = makeGuard();
    await clients.isScratchOnly('x');
    expect(clients.peek('scratchonly')).toEqual({ scratchOnly: true, spinOnly: false, spinWheel: false });
    expect(clients.peek('scratchwheel')).toEqual({ scratchOnly: true, spinOnly: false, spinWheel: true });
    expect(clients.peek('wheelonly')).toEqual({ scratchOnly: false, spinOnly: true, spinWheel: true });
    expect(clients.peek('bothbad')).toEqual({ scratchOnly: true, spinOnly: false, spinWheel: true });
    expect(clients.peek('deoleo')).toEqual({ scratchOnly: false, spinOnly: false, spinWheel: false });
    expect(clients.snapshot()).toMatchObject({ ids: ['bothbad', 'scratchonly', 'scratchwheel'], spinOnlyIds: ['wheelonly'] });
    await expect(clients.isScratchOnly('wheelonly')).resolves.toBe(false);
  });

  it('invalidate applies the wheel switches at once; omitted means both off', async () => {
    const { clients } = makeGuard(() => new Promise(() => undefined));
    clients.invalidate('acme', false, { spinWheel: true, spinOnly: true });
    expect(clients.peek('acme')).toEqual({ scratchOnly: false, spinOnly: true, spinWheel: true });
    clients.invalidate('acme', true, { spinWheel: true, spinOnly: false });
    expect(clients.peek('acme')).toEqual({ scratchOnly: true, spinOnly: false, spinWheel: true });
    clients.invalidate('acme', false);
    expect(clients.peek('acme')).toEqual({ scratchOnly: false, spinOnly: false, spinWheel: false });
  });
});
