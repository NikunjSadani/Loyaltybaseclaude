/**
 * Spin-the-Wheel: how many database connections the wheel may use at once (SPIN-WHEEL-MODULE-PLAN.md §14.2).
 *
 * One server has 10 connections for ALL clients (pg's default; prisma.service.ts sets none). A wheel write that waits for the
 * campaign lock keeps its connection, so without a limit a crowd on one wheel would stop every other client. Work that may
 * wait for a lock therefore takes a slot here first. Those without a slot wait in memory, holding no connection.
 *
 * Outlets and staff have separate slots, so Close and Pause never queue behind outlets on the server:
 *   outlets  3 in all, 2 per client: one client's crowd always leaves a slot for the others. Clients take turns.
 *   staff    2 in all, 1 for long work (uploads, reports): long work always leaves a slot for Close and Pause.
 *            One client WRITES in one slot at a time (`staffOf`): its writes wait for each other's campaign lock anyway, and
 *            in both slots they would keep every other client's Close waiting.
 *
 * ⚠️ Never take a slot while holding one (for example `withSpinTx` inside `withSpinTx`): the two could wait for each other.
 */
import type { SpinTxRunner } from './spin-tx';

export const SPIN_SLOTS = {
  OUTLET: { total: 3, perKey: 2, queuePerKey: 200, queueTotal: 400 },
  STAFF: { total: 2, perKey: 2, queuePerKey: 20, queueTotal: 40 },
} as const;
const LONG = 'long';

export type SpinSlotUser = { lane: 'OUTLET'; clientId: string } | { lane: 'STAFF'; long: boolean };

/** No slot came free in time, or too many were waiting. The work was NOT started. */
export class SpinNoSlotError extends Error {
  constructor(readonly why: 'QUEUE_FULL' | 'WAITED_TOO_LONG') {
    super(`No wheel database slot: ${why}`);
    this.name = 'SpinNoSlotError';
  }
}

type Limits = { total: number; perKey: number; queuePerKey: number; queueTotal: number };
interface Turn {
  /** Of the work that shares one of these names, only one runs at a time, whatever its key. */
  readonly alone: readonly string[];
  running: number;
  waiting: (() => void)[];
}

class Lane {
  /** Keys with work running or waiting. The order is whose turn is next. */
  private readonly turns = new Map<string, Turn>();
  private readonly busy = new Set<string>();
  private running = 0;
  private queued = 0;

  constructor(private readonly limits: Limits) {}

  /** Runs `work` in a slot. The slot is given back when `work` ends, however it ends. One key always has the same `alone`. */
  async run<T>(key: string, waitMs: number, work: () => Promise<T>, alone: readonly string[] = []): Promise<T> {
    await this.take(key, waitMs, alone);
    try {
      return await work();
    } finally {
      this.running--;
      const mine = this.turns.get(key)!;
      mine.running--;
      mine.alone.forEach((name) => this.busy.delete(name));
      // More than one can start: a slot may have stood empty because all who waited had to run alone.
      while (this.next());
      this.forget(key);
    }
  }

  private take(key: string, waitMs: number, alone: readonly string[]): Promise<void> {
    let turn = this.turns.get(key);
    if (!turn) this.turns.set(key, (turn = { alone, running: 0, waiting: [] }));
    const mine = turn;
    if (mine.waiting.length === 0 && this.free(mine)) {
      this.start(mine);
      return Promise.resolve();
    }
    if (mine.waiting.length >= this.limits.queuePerKey || this.queued >= this.limits.queueTotal) {
      this.forget(key);
      return Promise.reject(new SpinNoSlotError('QUEUE_FULL'));
    }
    return new Promise((resolve, reject) => {
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      // Granting removes `go` from the list and stops the timer in one step, so a slot can never go to someone who gave up.
      const timer = setTimeout(() => {
        mine.waiting.splice(mine.waiting.indexOf(go), 1);
        this.queued--;
        this.forget(key);
        reject(new SpinNoSlotError('WAITED_TOO_LONG'));
      }, waitMs);
      mine.waiting.push(go);
      this.queued++;
    });
  }

  private free = (t: Turn): boolean => this.running < this.limits.total && t.running < this.limits.perKey && !t.alone.some((name) => this.busy.has(name));

  private start(t: Turn): void {
    this.running++;
    t.running++;
    t.alone.forEach((name) => this.busy.add(name));
  }

  /** Starts the next one that may run. False = nobody can. */
  private next(): boolean {
    for (const [key, t] of this.turns) {
      if (t.waiting.length === 0 || !this.free(t)) continue;
      // To the end of the line: the other keys come first next time.
      this.turns.delete(key);
      this.turns.set(key, t);
      this.start(t);
      this.queued--;
      t.waiting.shift()!();
      return true;
    }
    return false;
  }

  private forget(key: string): void {
    const t = this.turns.get(key);
    if (t && t.running === 0 && t.waiting.length === 0) this.turns.delete(key);
  }
}

class Gate {
  readonly OUTLET = new Lane(SPIN_SLOTS.OUTLET);
  readonly STAFF = new Lane(SPIN_SLOTS.STAFF);
}

/** One gate per Prisma client, that is, per connection pool. A server has one. */
const gates = new WeakMap<object, Gate>();

interface StaffOf {
  prisma: object;
  clientId: string;
  writes: boolean;
}
const staff = new WeakMap<object, StaffOf>();

/**
 * `prisma` for one piece of staff work of this client: pass it to `withSpinTx`. `writes` false = it only reads, so it can never
 * wait for a campaign lock and may run beside the client's own writes.
 */
export function staffOf(prisma: SpinTxRunner, clientId: string, writes: boolean): SpinTxRunner {
  const runner: SpinTxRunner = { $transaction: (fn, options) => prisma.$transaction(fn, options) };
  staff.set(runner, { prisma, clientId, writes });
  return runner;
}

/** Runs `work`, which may hold ONE connection, when a slot is free; otherwise throws `SpinNoSlotError` without starting it. */
export function inSpinSlot<T>(prisma: object, user: SpinSlotUser, waitMs: number, work: () => Promise<T>): Promise<T> {
  const who = staff.get(prisma);
  const pool = who?.prisma ?? prisma;
  let gate = gates.get(pool);
  if (!gate) gates.set(pool, (gate = new Gate()));
  if (user.lane === 'OUTLET') return gate.OUTLET.run(user.clientId, waitMs, work);
  const alone = [...(user.long ? [LONG] : []), ...(who?.writes ? [`writes of ${who.clientId}`] : [])];
  return gate.STAFF.run(JSON.stringify([who?.clientId ?? null, who?.writes ?? null, user.long]), waitMs, work, alone);
}
