/** Test-only (not a suite): PGlite with the REAL spin migration, plus small helpers shared by the setup and list specs. */
import { HttpException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { inSpinSlot, SPIN_SLOTS } from '../core/spin-gate';
import { migrationSql, startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';

export const HOUR = 3_600_000;
export const fromNow = (ms: number): Date => new Date(Date.now() + ms);

/** The spin tables Prisma's own DDL creates are replaced by the real migration, CHECKs and partial indexes included. */
export async function startSpinDb(): Promise<PglitePrisma> {
  const pg = await startPglitePrisma();
  const { rows: tables } = await pg.pool.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE 'spin\\_%'`);
  await pg.pool.query(`DROP TABLE ${tables.map((t: { tablename: string }) => `"${t.tablename}"`).join(', ')} CASCADE`);
  const { rows: types } = await pg.pool.query(`SELECT typname FROM pg_type WHERE typname LIKE 'Spin%' AND typtype = 'e'`);
  await pg.pool.query(`DROP TYPE ${types.map((t: { typname: string }) => `"${t.typname}"`).join(', ')}`);
  await pg.pool.query(migrationSql('20261225100100_spin_wheel_core'));
  await pg.pool.query(migrationSql('20261227100000_spin_entry_terms_acceptance'));
  return pg;
}

export const gifsy = (clientId = 'a', over: Partial<JwtPayload> = {}): JwtPayload =>
  ({ sub: 'admin1', role: 'GIFSY_ADMIN', clientId, assumed: true, ...over }) as JwtPayload;

export interface Refusal {
  status: number;
  message: string;
  details: { code?: string; reasons?: string[]; confirm?: string; unchosenWinners?: number; chosenNotSubmitted?: number; warnings?: unknown[] };
}

/** Runs a call that must be refused and returns the refusal. */
export async function refusal(p: Promise<unknown>): Promise<Refusal> {
  try {
    await p;
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    const body = e.getResponse() as { message: string; details?: Refusal['details'] };
    return { status: e.getStatus(), message: body.message, details: body.details ?? {} };
  }
  throw new Error('Expected a refusal, but the call succeeded');
}

/** Occupies the staff database slots ('long' = the one for long work). `full` also fills the queue, so the next one hears BUSY at once. */
export function holdStaffSlots(prisma: object, which: 'long' | 'all', full = false): () => Promise<void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { total, queuePerKey } = SPIN_SLOTS.STAFF;
  const hold = (long: boolean, n: number) => Array.from({ length: n }, () => inSpinSlot(prisma, { lane: 'STAFF', long }, 60_000, () => held));
  const jobs = [...hold(true, 1), ...hold(false, which === 'all' ? total - 1 : 0)];
  if (full) jobs.push(...hold(true, queuePerKey), ...hold(false, queuePerKey));
  return async () => {
    release();
    await Promise.all(jobs);
  };
}

/** Starts `call` while the slots are taken; proves that it opens no transaction until one is free. */
export async function waitsForSlot<T>(prisma: PglitePrisma['prisma'], which: 'long' | 'all', call: () => PromiseLike<T>): Promise<T> {
  const release = holdStaffSlots(prisma, which);
  const opened = jest.spyOn(prisma, '$transaction');
  try {
    const result = Promise.resolve(call());
    result.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const early = opened.mock.calls.length;
    await release();
    const value = await result;
    expect({ early, later: opened.mock.calls.length > 0 }).toEqual({ early: 0, later: true });
    return value;
  } finally {
    await release();
    opened.mockRestore();
  }
}
