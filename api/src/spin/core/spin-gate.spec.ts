/** The wheel's share of a server's database connections. The proof on real Postgres is in test/spin-play-concurrency.e2e-spec.ts. */
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { staffOf } from './spin-gate';
import { SPIN_SLOTS, SpinBusyError, withOutletSlot, withSpinTx, type SpinTxLimits, type SpinTxRunner } from './index';

type Job = { client: string; end: () => void; fail: (e: unknown) => void };

/** A server whose transactions stay open, as if waiting for a lock, until the test ends them. */
function server() {
  const open: Job[] = [];
  let most = 0;
  const prisma: SpinTxRunner = {
    $transaction: async (fn) => {
      const result = await fn({} as Prisma.TransactionClient);
      const client = String(result);
      await new Promise<void>((ok, no) => {
        const job: Job = { client, end: () => done(ok), fail: (e) => done(() => no(e)) };
        const done = (then: () => void) => {
          open.splice(open.indexOf(job), 1);
          then();
        };
        open.push(job);
        most = Math.max(most, open.length);
      });
      return result;
    },
  };
  const start = (client: string, limits: SpinTxLimits, runner = prisma) =>
    withSpinTx(runner, () => Promise.resolve(client), limits).catch((e: unknown) => (e instanceof SpinBusyError && !e.maybeSaved ? 'BUSY' : e));
  return {
    prisma,
    open,
    most: () => most,
    outlet: (client: string) => start(client, { outletOf: client }),
    staff: (name = 'quick') => start(name, {}),
    bulk: () => start('bulk', { maxWait: 20_000, timeout: 180_000 }),
    /** Staff work of one client. */
    of: (client: string, name: string, kind: 'edit' | 'upload' | 'report' = 'edit') =>
      start(name, kind === 'edit' ? {} : { timeout: 180_000 }, staffOf(prisma, client, kind !== 'report')),
    names: () => open.map((j) => j.client),
  };
}
const tick = () => jest.advanceTimersByTimeAsync(0);
const many = <T>(n: number, fn: () => T) => Array.from({ length: n }, fn);

describe('wheel database slots', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('the wheel uses at most half of the 10 connections a server has, and one client at most 2 for its outlets', () => {
    expect(SPIN_SLOTS.OUTLET.total + SPIN_SLOTS.STAFF.total).toBeLessThanOrEqual(5);
    expect(SPIN_SLOTS.OUTLET.perKey).toBeLessThan(SPIN_SLOTS.OUTLET.total);
  });

  it('200 outlets of one client wait behind a lock: 2 transactions, then all are served in order', async () => {
    const s = server();
    const all = many(200, () => s.outlet('a'));
    await tick();
    expect(s.open).toHaveLength(2);
    for (let i = 0; i < 200; i++) {
      s.open[0].end();
      await tick();
    }
    expect(await Promise.all(all)).toEqual(Array(200).fill('a'));
    expect(s.most()).toBe(2);
  });

  it("one client's crowd leaves a slot for another client, and waiting clients take turns", async () => {
    const s = server();
    many(50, () => void s.outlet('a'));
    await tick();
    void s.outlet('b');
    await tick();
    expect(s.names()).toEqual(['a', 'a', 'b']);
    void s.outlet('b');
    void s.outlet('c');
    await tick();
    expect(s.open).toHaveLength(3);
    const served: string[] = [];
    for (let i = 0; i < 4; i++) {
      s.open[0].end();
      await tick();
      served.push(s.names().at(-1)!);
    }
    expect(served.slice(0, 3)).toEqual(expect.arrayContaining(['a', 'b', 'c']));
    expect(s.most()).toBe(3);
  });

  it('staff do not wait behind outlets, and one long upload leaves a slot for Close', async () => {
    const s = server();
    many(100, () => void s.outlet('a'));
    many(100, () => void s.outlet('b'));
    many(3, () => void s.bulk());
    await tick();
    expect(s.names().sort()).toEqual(['a', 'a', 'b', 'bulk']);
    void s.staff('close');
    await tick();
    expect(s.names()).toContain('close');
    expect(s.open).toHaveLength(5);
  });

  it("one client's edits, also behind its own upload, leave a slot for another client's Close", async () => {
    const s = server();
    many(2, () => void s.of('a', 'a edit'));
    await tick();
    expect(s.names()).toEqual(['a edit']);
    void s.of('b', 'b close');
    await tick();
    expect(s.names()).toEqual(['a edit', 'b close']);

    const t = server();
    void t.of('a', 'a upload', 'upload');
    void t.of('a', 'a edit');
    void t.of('b', 'b close');
    await tick();
    expect(t.names()).toEqual(['a upload', 'b close']);
    t.open[0].end();
    await tick();
    expect(t.names()).toEqual(['b close', 'a edit']);
  });

  it("a report does not hold back its own client's Close, and only one piece of long work runs", async () => {
    const s = server();
    void s.of('a', 'a report', 'report');
    void s.of('b', 'b upload', 'upload');
    void s.of('c', 'c report', 'report');
    await tick();
    expect(s.names()).toEqual(['a report']);
    void s.of('a', 'a close');
    await tick();
    expect(s.names()).toEqual(['a report', 'a close']);
  });

  it('no slot stays empty while someone who may run is waiting, and everyone is served', async () => {
    const s = server();
    void s.of('a', 'a upload', 'upload');
    void s.of('a', 'a edit');
    void s.of('b', 'b upload', 'upload');
    await tick();
    expect(s.names()).toEqual(['a upload']);
    s.open[0].end();
    await tick();
    expect(s.names().sort()).toEqual(['a edit', 'b upload']);

    const t = server();
    const kinds = ['edit', 'upload', 'report'] as const;
    const all = many(36, () => 0).map((_, i) => t.of('abc'[i % 3], String(i), kinds[Math.floor(i / 3) % 3]));
    await tick();
    for (let i = 0; i < 36; i++) {
      t.open[0].end();
      await tick();
    }
    expect(await Promise.all(all)).toEqual(all.map((_, i) => String(i)));
    expect(t.most()).toBe(2);
  });

  it('answers BUSY after 10 s without starting anything, and the slots stay usable', async () => {
    const s = server();
    many(2, () => void s.outlet('a'));
    const late = many(5, () => s.outlet('a'));
    await jest.advanceTimersByTimeAsync(9_999);
    let answered = false;
    void late[0].then(() => (answered = true));
    await tick();
    expect(answered).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await Promise.all(late)).toEqual(Array(5).fill('BUSY'));
    expect(s.open).toHaveLength(2);
    [...s.open].forEach((j) => j.end());
    await tick();
    many(3, () => void s.outlet('a'));
    await tick();
    expect(s.open).toHaveLength(2);
  });

  it('answers BUSY at once when too many already wait; another client still gets in', async () => {
    const s = server();
    many(2 + SPIN_SLOTS.OUTLET.queuePerKey, () => void s.outlet('a'));
    expect(await s.outlet('a')).toBe('BUSY');
    void s.outlet('b');
    await tick();
    expect(s.names()).toEqual(['a', 'a', 'b']);
  });

  it('limits all waiting outlets together', async () => {
    const s = server();
    for (const c of ['a', 'b', 'c', 'd']) many(150, () => void s.outlet(c));
    await tick();
    expect(await s.outlet('e')).toBe('BUSY');
  });

  it('gives the slot back after every kind of failure', async () => {
    const s = server();
    const errors = [new Error('boom'), { code: 'P2028', message: 'Unable to start a transaction in the given time.' }, { code: 'P2028', message: '' }, undefined, { code: 'P1017' }];
    for (const e of [...errors, ...errors]) {
      const failed = many(2, () => s.outlet('a'));
      await tick();
      expect(s.open).toHaveLength(2);
      [...s.open].forEach((j) => j.fail(e));
      await Promise.all(failed);
    }
    many(3, () => void s.outlet('a'));
    await tick();
    expect(s.open).toHaveLength(2);
  });

  it('holds no slot in the pause before another run', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(1);
    const s = server();
    const first = many(2, () => s.outlet('a'));
    const waiting = s.outlet('a');
    await tick();
    [...s.open].forEach((j) => j.fail({ code: '40P01' }));
    await tick();
    expect(s.open).toHaveLength(1); // the one that waited; the other two pause
    s.open[0].end();
    expect(await waiting).toBe('a');
    await jest.advanceTimersByTimeAsync(100);
    expect(s.open).toHaveLength(2);
    [...s.open].forEach((j) => j.end());
    expect(await Promise.all(first)).toEqual(['a', 'a']);
  });

  it('single statements share the outlet slots, and each server has its own', async () => {
    const s = server();
    many(2, () => void s.outlet('a'));
    await tick();
    const work = jest.fn(() => Promise.resolve('counted'));
    const counted = withOutletSlot(s.prisma, 'a', work);
    await tick();
    expect(work).not.toHaveBeenCalled();
    await expect(withOutletSlot(server().prisma, 'a', () => Promise.resolve('other server'))).resolves.toBe('other server');
    s.open[0].end();
    await expect(counted).resolves.toBe('counted');
  });
});
