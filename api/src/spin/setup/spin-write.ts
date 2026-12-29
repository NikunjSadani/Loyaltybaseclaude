/**
 * Spin-the-Wheel setup + outlet list — the shared shell of every Gifsy write: who may do it, the transaction, the error
 * shapes the screens rely on, and the SpinChange history row.
 *
 * Refusals (error envelope `{ success: false, error, details }`):
 *   422 details.code REFUSED             a rule said no; `reasons` lists every reason
 *   409 details.code STALE               someone saved first; reload
 *   409 details.code NEEDS_CONFIRMATION  repeat the call with the named confirmation; `confirm` says which one
 */
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { staffOf } from '../core/spin-gate';
import { SPIN_ASSUME_FIRST_MESSAGE } from '../access/spin-feature.guard';
import { SpinBusyError, SpinLockTargetMissingError, withSpinTx, type RuleCheck, type SpinChangeAction, type SpinChangeEntity, type SpinTxLimits, type SpinTxRunner } from '../core';

export type Tx = Prisma.TransactionClient;

/** The client this request works in: the signed-in user's own (assumed) client, never anything from the request. */
export function gifsyClientOf(user: JwtPayload): string {
  if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException('Only a Gifsy admin can set up the wheel.');
  if (!user.assumed || !user.clientId) throw new BadRequestException(SPIN_ASSUME_FIRST_MESSAGE);
  return user.clientId;
}

const NOT_FOUND = { CAMPAIGN: 'Campaign not found.', ENTRY: 'Outlet not found in this campaign.', WIN: 'Claim not found.' } as const;

/**
 * Limits of long staff work: a 10,000-row confirm has to fit. More than 15 s also marks it as long for core/spin-gate.ts, so it
 * leaves a slot for Close and Pause.
 */
export const LONG_WORK = { maxWait: 20_000, timeout: 180_000 } satisfies SpinTxLimits;

/**
 * `withSpinTx` for staff + "not found" answers. ⚠️ `fn` may run more than once: database work only, all of it through `tx`, and
 * never another `spinWrite` or `spinRead` inside.
 */
export const spinWrite = <T>(prisma: SpinTxRunner, clientId: string, fn: (tx: Tx) => Promise<T>, limits?: SpinTxLimits): Promise<T> =>
  run(staffOf(prisma, clientId, true), fn, limits);

/** Long staff work that only READS, on one snapshot. ⚠️ No writes and no locks in `fn`. */
export async function spinRead<T>(prisma: SpinTxRunner, clientId: string, fn: (tx: Tx) => Promise<T>, limits: SpinTxLimits = LONG_WORK): Promise<T> {
  try {
    return await run(staffOf(prisma, clientId, false), fn, { ...limits, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  } catch (e) {
    // It only read, so nobody has to check whether anything was saved.
    throw e instanceof SpinBusyError && e.maybeSaved ? new SpinBusyError(e) : e;
  }
}

async function run<T>(prisma: SpinTxRunner, fn: (tx: Tx) => Promise<T>, limits?: SpinTxLimits): Promise<T> {
  try {
    return await withSpinTx(prisma, fn, limits);
  } catch (e) {
    if (e instanceof SpinLockTargetMissingError) throw new NotFoundException(NOT_FOUND[e.target]);
    throw e;
  }
}

export function refuseAll(reasons: string[]): never {
  throw new UnprocessableEntityException({ message: reasons.join(' '), details: { code: 'REFUSED', reasons } });
}

/** The rule's result, or a 422 with all its reasons. */
export function must<T extends object>(check: RuleCheck<T>): { ok: true; warnings: string[] } & T {
  if (!check.ok) refuseAll(check.reasons);
  return check;
}

export function needsConfirmation(message: string, confirm: string, extra: Record<string, unknown> = {}): never {
  throw new ConflictException({ message, details: { code: 'NEEDS_CONFIRMATION', confirm, ...extra } });
}

export function assertFresh(current: number, seen: number): void {
  if (current !== seen) {
    throw new ConflictException({ message: 'Someone else changed this while you were editing. Reload and try again.', details: { code: 'STALE', version: current } });
  }
}

/** Plain JSON for the history columns. BigInt is written as text, dates as ISO text. */
export function toJson(v: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x))) as Prisma.InputJsonValue;
}

export interface SpinChangeInput {
  action: SpinChangeAction;
  entityType: SpinChangeEntity;
  entityId: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

export function spinChangeRow(user: JwtPayload, campaignId: string, c: SpinChangeInput): Prisma.SpinChangeCreateManyInput {
  return {
    clientId: user.clientId,
    campaignId,
    action: c.action,
    entityType: c.entityType,
    entityId: c.entityId,
    reason: c.reason?.trim() || null,
    before: c.before == null ? undefined : toJson(c.before),
    after: c.after == null ? undefined : toJson(c.after),
    actorUserId: user.sub,
    actorRole: user.role,
  };
}

export async function recordChange(tx: Tx, user: JwtPayload, campaignId: string, c: SpinChangeInput): Promise<void> {
  await tx.spinChange.createMany({ data: [spinChangeRow(user, campaignId, c)] });
}

/** Only the keys of `next` whose value differs from `row`, with their old values. Null when nothing differs. */
export function diffOf(row: object, next: Record<string, unknown>): { before: Record<string, unknown>; data: Record<string, unknown> } | null {
  const old = row as Record<string, unknown>;
  // Deep and blind to key order: a jsonb column returns its keys in another order than they were sent.
  const same = (a: unknown, b: unknown) => isDeepStrictEqual(toJson({ v: a ?? null }), toJson({ v: b ?? null }));
  const keys = Object.keys(next).filter((k) => next[k] !== undefined && !same(old[k], next[k]));
  if (keys.length === 0) return null;
  return {
    before: Object.fromEntries(keys.map((k) => [k, old[k] ?? null])),
    data: Object.fromEntries(keys.map((k) => [k, next[k]])),
  };
}
