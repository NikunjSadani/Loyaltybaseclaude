import { Logger } from '@nestjs/common';
import {
  SCRATCH_ONLY_ERROR_LOG_EVERY_MS,
  SCRATCH_ONLY_FIRST_LOAD_WAIT_MS,
  SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS,
  SCRATCH_ONLY_SET_TTL_MS,
  SCRATCH_ONLY_STATEMENT_TIMEOUT_SQL,
  SCRATCH_ONLY_STUCK_LOAD_MS,
  SCRATCH_ONLY_TX_MAX_WAIT_MS,
  SCRATCH_ONLY_TX_TIMEOUT_MS,
  ScratchOnlyClientsService,
} from './scratch-only-clients.service';

/**
 * Fake timers drive BOTH the service clock (Date.now) and the 3 s first-load timer. Each findMany call takes the next
 * queued step: rows, an error, or `hang` (a promise that never settles unless released).
 */
type Step = { rows?: string[]; error?: Error; gate?: Promise<void>; hang?: boolean };

function harness() {
  const queue: Step[] = [];
  const findMany = jest.fn((_args?: unknown) => {
    const next = queue.shift() ?? { rows: [] };
    if (next.hang) return new Promise<never>(() => undefined);
    return (async () => {
      if (next.gate) await next.gate;
      if (next.error) throw next.error;
      return (next.rows ?? []).map((id) => ({ id }));
    })();
  });
  // Every load runs in its own interactive transaction: SET LOCAL statement_timeout, then the id query (M-a).
  const order: Array<{ tx: object; op: 'set' | 'find'; sql?: string }> = [];
  const $transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>, _opts?: unknown) => {
    const tx: Record<string, unknown> = {};
    tx.$executeRaw = jest.fn(async (q: { sql: string }) => { order.push({ tx, op: 'set', sql: q.sql }); return 0; });
    tx.client = { findMany: (args: unknown) => { order.push({ tx, op: 'find' }); return findMany(args); } };
    return fn(tx);
  });
  const svc = new ScratchOnlyClientsService({ $transaction } as never, () => Date.now());
  return { svc, findMany, queue, $transaction, order };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Let settled promises run their continuations (no timer advance). */
const flush = () => jest.advanceTimersByTimeAsync(0);

/** Resolve `p` while advancing fake time; returns the value and the fake ms that elapsed. */
async function timed<T>(p: Promise<T>, stepMs = 100, maxMs = 20_000): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  let done = false;
  let value!: T;
  void p.then((v) => { done = true; value = v; });
  await flush();
  while (!done && Date.now() - start < maxMs) await jest.advanceTimersByTimeAsync(stepMs);
  if (!done) throw new Error('did not settle');
  return { value, ms: Date.now() - start };
}

describe('ScratchOnlyClientsService (scratch-only brand set, stale-while-revalidate)', () => {
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    jest.useRealTimers();
  });

  it('loads with ONE query filtering the JSON booleans features.scratchOnly / spinOnly = true', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ rows: ['pladis'] });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true);
    await expect(svc.isScratchOnly('deoleo')).resolves.toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { OR: [{ features: { path: ['scratchOnly'], equals: true } }, { features: { path: ['spinOnly'], equals: true } }] },
      select: { id: true, features: true },
    });
  });

  it('M-a: each load runs SET LOCAL statement_timeout = 2s FIRST, in the SAME transaction as the id query (bounded tx options)', async () => {
    const { svc, queue, $transaction, order } = harness();
    queue.push({ rows: ['pladis'] });
    await svc.isScratchOnly('pladis');
    expect($transaction).toHaveBeenCalledTimes(1);
    expect($transaction.mock.calls[0][1]).toEqual({ maxWait: SCRATCH_ONLY_TX_MAX_WAIT_MS, timeout: SCRATCH_ONLY_TX_TIMEOUT_MS });
    expect(order.map((o) => o.op)).toEqual(['set', 'find']);
    expect(order[0].tx).toBe(order[1].tx); // same transaction object
    expect(order[0].sql).toBe("SET LOCAL statement_timeout = '2s'");
    expect(SCRATCH_ONLY_STATEMENT_TIMEOUT_SQL.values).toEqual([]); // no bind parameters (SET can't take them)
  });

  it('M-a: a Postgres statement time-out is a normal load failure (last good set kept, ERROR, back-off)', async () => {
    const { svc, queue, findMany } = harness();
    queue.push({ rows: ['pladis'] });
    await svc.isScratchOnly('pladis');
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS);
    queue.push({ error: new Error('canceling statement due to statement timeout') });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true);
    await flush();
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/statement timeout.*still using the last good list/);
    await svc.isScratchOnly('pladis'); // inside the 5 s back-off → no new query
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('a FRESH set answers from memory — no DB call on the hot path (1,000 requests, 1 query)', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ rows: ['pladis'] });
    await svc.isScratchOnly('x');
    for (let i = 0; i < 1000; i++) {
      jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS / 2000);
      await svc.isScratchOnly(i % 2 ? 'deoleo' : 'bajaj');
    }
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('STALE set answers at once from the old set (never awaits the DB) and starts ONE coalesced background reload', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ rows: [] });
    await svc.isScratchOnly('pladis');
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS);
    const gate = deferred();
    queue.push({ rows: ['pladis'], gate: gate.promise });
    // 50 stale requests: all answer from the OLD set without waiting; one background load.
    const answers = await Promise.all(Array.from({ length: 50 }, () => svc.isScratchOnly('pladis')));
    expect(answers.every((a) => a === false)).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);
    gate.resolve();
    await flush();
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true); // background result applied
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('a stale set whose reload HANGS: every request still answers instantly from the last good set', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ rows: ['pladis'] });
    await svc.isScratchOnly('pladis');
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS);
    queue.push({ hang: true });
    for (let i = 0; i < 20; i++) {
      const { value, ms } = await timed(svc.isScratchOnly('pladis'), 1);
      expect(value).toBe(true);
      expect(ms).toBe(0);
    }
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('FIRST load hangs: the first request fails open within the 3 s bound (ERROR logged), later ones answer instantly', async () => {
    const { svc, queue } = harness();
    queue.push({ hang: true });
    const first = await timed(svc.isScratchOnly('pladis'));
    expect(first.value).toBe(false);
    expect(first.ms).toBeLessThanOrEqual(SCRATCH_ONLY_FIRST_LOAD_WAIT_MS);
    expect(first.ms).toBeGreaterThanOrEqual(SCRATCH_ONLY_FIRST_LOAD_WAIT_MS - 100);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/did not load within 3s.*fail-open/);
    for (let i = 0; i < 10; i++) {
      const again = await timed(svc.isScratchOnly('pladis'), 1);
      expect(again).toEqual({ value: false, ms: 0 });
    }
  });

  it('a STUCK load is abandoned after 10 s; a fresh attempt starts after the 5 s back-off and its result applies', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ hang: true });
    await timed(svc.isScratchOnly('pladis')); // 3 s wait, fail-open
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_STUCK_LOAD_MS);
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_ERROR_LOG_EVERY_MS); // so the abandon ERROR is not rate-limited away
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(false); // abandons; back-off starts
    expect(String(errorSpy.mock.calls.at(-1)?.[0])).toMatch(/abandoned/);
    expect(findMany).toHaveBeenCalledTimes(1);
    await svc.isScratchOnly('pladis'); // still inside the back-off → no new query
    expect(findMany).toHaveBeenCalledTimes(1);
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS);
    queue.push({ rows: ['pladis'] });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('coalesces the FIRST load: 50 concurrent requests trigger ONE query and all get its answer', async () => {
    const { svc, findMany, queue } = harness();
    const gate = deferred();
    queue.push({ rows: ['pladis'], gate: gate.promise });
    const all = Promise.all(Array.from({ length: 50 }, (_, i) => svc.isScratchOnly(i % 2 ? 'pladis' : 'deoleo')));
    gate.resolve();
    const results = await all;
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(results.filter(Boolean)).toHaveLength(25);
  });

  it('a failed RELOAD keeps the last good set, logs ERROR (once a minute), retries after 5 s', async () => {
    const { svc, findMany, queue } = harness();
    queue.push({ rows: ['pladis'] });
    await svc.isScratchOnly('pladis');
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS);
    queue.push({ error: new Error('db down') });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true);
    await flush();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/still using the last good list of 1 brand/);
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS - 1);
    await svc.isScratchOnly('pladis');
    expect(findMany).toHaveBeenCalledTimes(2); // back-off
    jest.setSystemTime(Date.now() + 1);
    queue.push({ error: new Error('db down') });
    await svc.isScratchOnly('pladis');
    await flush();
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledTimes(1); // rate-limited
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_ERROR_LOG_EVERY_MS);
    queue.push({ error: new Error('db down') });
    await svc.isScratchOnly('pladis');
    await flush();
    expect(errorSpy).toHaveBeenCalledTimes(2);
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS);
    queue.push({ rows: [] });
    await svc.isScratchOnly('pladis'); // starts the reload (answers from the old set)
    await flush();
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(false);
  });

  it('NEVER loaded + load fails → fail-open with a loud ERROR saying the block is OFF; first good load turns it on', async () => {
    const { svc, queue, findMany } = harness();
    queue.push({ error: new Error('connection refused') });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(false);
    expect(svc.snapshot().ids).toBeNull();
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/NO list has ever loaded.*fail-open/);
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS);
    queue.push({ rows: ['pladis'] });
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('invalidate(clientId, value) applies to that client IMMEDIATELY (even while the reload hangs), others keep the set', async () => {
    const { svc, queue, findMany } = harness();
    queue.push({ rows: ['other'] });
    await svc.isScratchOnly('x');
    queue.push({ hang: true });
    svc.invalidate('pladis', true);
    await flush();
    expect(findMany).toHaveBeenCalledTimes(2); // background reload started at once
    const r = await timed(svc.isScratchOnly('pladis'), 1);
    expect(r).toEqual({ value: true, ms: 0 });
    await expect(svc.isScratchOnly('other')).resolves.toBe(true);
    svc.invalidate('other', false);
    await expect(svc.isScratchOnly('other')).resolves.toBe(false);
  });

  it('invalidate() with no set yet answers that client at once (no first-load wait for it)', async () => {
    const { svc, queue } = harness();
    queue.push({ hang: true });
    svc.invalidate('pladis', true);
    const r = await timed(svc.isScratchOnly('pladis'), 1);
    expect(r).toEqual({ value: true, ms: 0 });
  });

  it('a load started BEFORE invalidate that finishes late never overwrites the newer answer; the post-save load clears the override', async () => {
    const { svc, queue } = harness();
    queue.push({ rows: [] });
    await svc.isScratchOnly('x');
    jest.setSystemTime(Date.now() + SCRATCH_ONLY_SET_TTL_MS);
    const old = deferred();
    const fresh = deferred();
    queue.push({ rows: [], gate: old.promise }); // read before the save
    queue.push({ rows: ['pladis'], gate: fresh.promise }); // read after the save
    await svc.isScratchOnly('x'); // starts the "old" background load
    svc.invalidate('pladis', true); // starts the "fresh" load
    fresh.resolve();
    await flush();
    expect(svc.snapshot().overrides).toEqual({}); // superseded by the post-save load
    old.resolve();
    await flush();
    await expect(svc.isScratchOnly('pladis')).resolves.toBe(true); // the late old result did not apply
  });
});
