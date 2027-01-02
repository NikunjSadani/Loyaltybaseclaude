/**
 * Spin-the-Wheel — the transaction every spin write runs in (SPIN-WHEEL-MODULE-PLAN.md §14.2).
 */
import { ConflictException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isLockConflictError } from '../../common/partner-group.helper';
import { inSpinSlot, SpinNoSlotError, type SpinSlotUser } from './spin-gate';

const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 50;
const DEFAULT_LIMITS = { maxWait: 10_000, timeout: 15_000 };
/** Longest wait for a slot, all attempts together. Longer than a large list confirm holds the campaign lock (3 to 6 s). */
const SLOT_WAIT_MS = 10_000;

/** Deadlock, serialization failure, lock not available. */
const CONFLICT_SQLSTATES: readonly unknown[] = ['40P01', '40001', '55P03'];

const logger = new Logger('SpinTx');

/** PrismaService, or anything that can open an interactive transaction. */
export interface SpinTxRunner {
  $transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T>;
}

const NOTHING_SAVED = 'This is busy right now and nothing was saved. Please try again.';
const MAYBE_SAVED = 'This is busy right now and took too long to finish. Reload and check whether it was saved before you try again.';

/**
 * Thrown when every attempt hit a lock conflict, the transaction ran out of time, or no slot came free. Answers 409 with details.code
 * `BUSY` (nothing was saved) or `MAYBE_SAVED` (nobody knows).
 */
export class SpinBusyError extends ConflictException {
  /**
   * `maybeSaved` true = the transaction may have been committed, so do NOT undo anything that belongs to it, such as an
   * uploaded file. False = certainly nothing was saved.
   */
  constructor(cause?: unknown, readonly maybeSaved = false) {
    super({ message: maybeSaved ? MAYBE_SAVED : NOTHING_SAVED, details: { code: maybeSaved ? 'MAYBE_SAVED' : 'BUSY' } }, { cause });
  }
}

/**
 * Prisma's P2028 texts that PROVE nothing was saved: it never started, or it was rolled back. A commit and the timeout wait
 * for each other inside Prisma, so "expired" is never said of a transaction that was committed. Any other P2028 (such as
 * "Transaction not found") proves nothing.
 */
const NOT_SAVED = /Unable to start a transaction|on an expired transaction|on a transaction that was rolled back/i;

/**
 * Did the database abort this transaction because of another one? `isLockConflictError` alone misses some Prisma 7 shapes:
 * the driver adapter keeps the SQLSTATE in `cause.originalCode`, and a raw query's P2010 wraps that in
 * `meta.driverAdapterError` with no `meta.code`.
 */
export function isSpinLockConflict(e: unknown): boolean {
  if (isLockConflictError(e)) return true;
  const err = asRecord(e);
  const meta = asRecord(err?.meta);
  const causes = [asRecord(err?.cause), asRecord(asRecord(meta?.driverAdapterError)?.cause)];
  return [err?.code, meta?.code, ...causes.flatMap((c) => [c?.originalCode, c?.code])].some((code) => CONFLICT_SQLSTATES.includes(code));
}

const asRecord = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined);

/** ⚠️ `isolationLevel` is only for a transaction that reads one snapshot. Anything that locks or writes stays READ COMMITTED. */
export interface SpinTxLimits {
  maxWait?: number;
  timeout?: number;
  isolationLevel?: Prisma.TransactionIsolationLevel;
  /** Set for everything an OUTLET does: its client id. Without it the work counts as staff work (core/spin-gate.ts). */
  outletOf?: string;
}

/**
 * One write outside a transaction that may wait for a campaign lock. Every insert that names a campaign does: Postgres checks
 * the foreign key with a row lock, which waits for a staff write. `SpinBusyError` = it was not started.
 */
export const withOutletSlot = <T>(prisma: object, clientId: string, work: () => Promise<T>): Promise<T> => inSlot(prisma, { lane: 'OUTLET', clientId }, SLOT_WAIT_MS, work);

async function inSlot<T>(prisma: object, user: SpinSlotUser, waitMs: number, work: () => Promise<T>): Promise<T> {
  try {
    return await inSpinSlot(prisma, user, waitMs, work);
  } catch (e) {
    if (!(e instanceof SpinNoSlotError)) throw e;
    logger.warn(`${user.lane === 'OUTLET' ? `Outlet of client ${user.clientId}` : 'Staff'}: ${e.message}`);
    throw new SpinBusyError(e);
  }
}

/**
 * Runs `fn` in a READ COMMITTED transaction. On a lock conflict, deadlock or serialization failure it is rolled back and
 * run again after a short random wait, up to 4 runs in all; then `SpinBusyError`. A transaction that ran out of time gives
 * `SpinBusyError` at once: running it again would only take as long again. Any other error is thrown at once.
 *
 * Each run first needs a slot (core/spin-gate.ts), given back before the pause between two runs.
 *
 * ⚠️ `fn` MAY RUN MORE THAN ONCE. Do only database work through `tx` inside it. Send messages, upload files and call other
 * services outside it, after it returns. Reset any outer variable it writes at the start of each run, and let database
 * errors leave it: an error caught inside cannot be retried.
 */
export async function withSpinTx<T>(
  prisma: SpinTxRunner,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  limits: SpinTxLimits = {},
): Promise<T> {
  const { outletOf, ...txLimits } = limits;
  const options = { ...DEFAULT_LIMITS, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, ...txLimits };
  const user: SpinSlotUser = outletOf != null ? { lane: 'OUTLET', clientId: outletOf } : { lane: 'STAFF', long: options.timeout > DEFAULT_LIMITS.timeout };
  let slotWait = Math.max(SLOT_WAIT_MS, options.maxWait);
  for (let attempt = 1; ; attempt++) {
    try {
      const asked = Date.now();
      return await inSlot(prisma, user, slotWait, () => {
        slotWait = Math.max(0, slotWait - (Date.now() - asked));
        return prisma.$transaction(fn, options);
      });
    } catch (e) {
      const err = asRecord(e);
      if (err?.code === 'P2028') {
        const text = typeof err.message === 'string' ? err.message : '';
        const certain = NOT_SAVED.test(text);
        logger.warn(`A transaction ran out of time (${certain ? 'nothing saved' : 'outcome unknown'}): ${text.slice(0, 200)}`);
        throw new SpinBusyError(e, !certain);
      }
      if (!isSpinLockConflict(e)) throw e;
      if (attempt >= MAX_ATTEMPTS) {
        logger.warn(`Gave up after ${attempt} lock conflicts in a row`);
        throw new SpinBusyError(e);
      }
      // Full jitter, so two transactions that collided do not collide again in step.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * BASE_DELAY_MS * 2 ** attempt));
    }
  }
}
