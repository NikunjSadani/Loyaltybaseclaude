/** withSpinTx with injected errors. The shapes real Prisma produces are covered in spin.pglite.spec.ts. */
import { ConflictException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isSpinLockConflict, SpinBusyError, withSpinTx, type SpinTxRunner } from './index';

const deadlock = { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01', kind: 'postgres' } } } };

/** A runner whose first transactions fail with `errors`, in order. */
function runner(errors: unknown[]) {
  const options: unknown[] = [];
  const prisma: SpinTxRunner = {
    $transaction: async (fn, opts) => {
      options.push(opts);
      const result = await fn({} as Prisma.TransactionClient);
      if (options.length <= errors.length) throw errors[options.length - 1]; // e.g. a conflict raised at commit
      return result;
    },
  };
  return { prisma, options };
}

describe('withSpinTx', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('runs once when nothing goes wrong, READ COMMITTED, with limits the caller can raise', async () => {
    const { prisma, options } = runner([]);
    await expect(withSpinTx(prisma, () => Promise.resolve('done'), { timeout: 60_000 })).resolves.toBe('done');
    expect(options).toEqual([{ isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 60_000 }]);
  });

  it('runs again after conflicts and returns the last result', async () => {
    const { prisma } = runner([deadlock, { code: 'P2034' }, { code: '55P03' }]);
    let runs = 0;
    await expect(withSpinTx(prisma, () => Promise.resolve(++runs))).resolves.toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives up after 4 runs with a clear 409 that keeps the cause', async () => {
    const { prisma, options } = runner(Array(9).fill(deadlock));
    const error = await withSpinTx(prisma, () => Promise.resolve(1)).catch((e: unknown) => e as SpinBusyError);
    expect(error).toBeInstanceOf(SpinBusyError);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error).toMatchObject({ message: expect.stringContaining('Please try again') as string, cause: deadlock });
    expect(error).toMatchObject({ maybeSaved: false });
    expect((error as SpinBusyError).getResponse()).toMatchObject({ details: { code: 'BUSY' } });
    expect(options).toHaveLength(4);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('waits a random time that can grow, and never after the last run', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.1);
    const wait = jest.spyOn(global, 'setTimeout');
    await withSpinTx(runner(Array(9).fill(deadlock)).prisma, () => Promise.resolve(1)).catch(() => undefined);
    expect(wait.mock.calls.map(([, ms]) => ms)).toEqual([10, 20, 40]);
  });

  // The texts of @prisma/client 7.8 (runtime/client.js, TransactionManagerError).
  it.each([
    ['Transaction API error: Unable to start a transaction in the given time.', true],
    ['Transaction API error: A commit cannot be executed on an expired transaction. The timeout for this transaction was 15000 ms, however 15020 ms passed.', true],
    ['Transaction API error: Transaction already closed: A query cannot be executed on a transaction that was rolled back.', true],
    ["Transaction API error: Transaction not found. Transaction ID is invalid, refers to an old closed transaction Prisma doesn't have information about anymore.", false],
    ['Transaction API error: Transaction already closed: A query cannot be executed on a committed transaction.', false],
    ['', false],
  ])('answers a transaction timeout with the busy 409, once, claiming "nothing was saved" only when that is certain: %s', async (message, certain) => {
    const timeout = { code: 'P2028', message };
    const { prisma, options } = runner([timeout]);
    const error = await withSpinTx(prisma, () => Promise.resolve(1)).catch((e: unknown) => e as SpinBusyError);
    expect(error).toBeInstanceOf(SpinBusyError);
    expect(error).toMatchObject({ cause: timeout });
    expect((error as SpinBusyError).message.includes('nothing was saved')).toBe(certain);
    if (!certain) expect((error as SpinBusyError).message).toMatch(/Reload and check/);
    // Callers must not undo their own work (such as deleting an uploaded file) when it may have been saved.
    expect((error as SpinBusyError).maybeSaved).toBe(!certain);
    expect((error as SpinBusyError).getStatus()).toBe(409);
    expect((error as SpinBusyError).getResponse()).toMatchObject({ message: (error as SpinBusyError).message, details: { code: certain ? 'BUSY' : 'MAYBE_SAVED' } });
    expect(options).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a business refusal', new ConflictException('This campaign has closed.')],
    ['a unique violation', { code: 'P2002' }],
    ['a lost connection', { code: 'P1017' }],
    ['a plain error', new Error('boom')],
    ['nothing at all', undefined],
  ])('throws %s at once, unchanged', async (_name, thrown) => {
    const { prisma, options } = runner([thrown]);
    let caught: unknown = 'not thrown';
    await withSpinTx(prisma, () => Promise.resolve(1)).catch((e: unknown) => (caught = e));
    expect(caught).toBe(thrown);
    expect(options).toHaveLength(1);
    expect(isSpinLockConflict(thrown)).toBe(false);
  });
});
