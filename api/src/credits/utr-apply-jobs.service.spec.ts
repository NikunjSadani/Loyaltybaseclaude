import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  UTR_ACTIVE_DOWNLOAD_INDEX, UTR_LOCK_BUSY_TEXT, UTR_QUEUED_EXPIRED_MESSAGE, UTR_QUEUED_EXPIRED_RETRY_MESSAGE, UTR_REAPPLY_SAFE_NOTE, UtrApplyJobsService,
  UtrClaimLostError, sha256Hex, type UtrJobRow,
} from './utr-apply-jobs.service';
import { UtrApplyJobsController } from './utr-apply-jobs.controller';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import { SalesImportRunnerService } from '../sales-import/ingest/sales-import-runner.service';
import {
  UTR_APPLY_MAX_ATTEMPTS, UTR_APPLY_QUEUED_EXPIRY_MINUTES, UTR_APPLY_STALE_HEARTBEAT_MINUTES, UTR_WORKER_UNAVAILABLE_MESSAGE,
  type UtrApplyHooks,
} from './utr-apply-job.contract';

const sqlText = (s: Prisma.Sql) => s.sql.replace(/\s+/g, ' ');
const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '', name: 'Gifsy Ops' };
const file = (text = 'xlsx-bytes') => ({ buffer: Buffer.from(text), originalname: 'PD-2026-10-001 UTR.xlsx' }) as Express.Multer.File;

function row(over: Partial<UtrJobRow> = {}): UtrJobRow {
  return {
    id: 'job-1', clientId: 'bajaj', downloadId: 'd1', downloadCode: 'PD-2026-10-001', requestId: null, fileName: 'f.xlsx',
    fileSha256: sha256Hex(Buffer.from('xlsx-bytes')), requestedById: 'g1', requestedByName: 'Gifsy Ops',
    requestedByRole: 'GIFSY_ADMIN', status: 'QUEUED', stage: 'QUEUED', processed: 0, total: 2887, claimToken: null,
    attempts: 0, result: null, error: null, lastError: null, createdAt: new Date('2027-01-01T10:00:00Z'), startedAt: null,
    finishedAt: null, ...over,
  };
}

function setup() {
  const queryRaw = jest.fn(async (_q: Prisma.Sql) => [] as unknown[]);
  // Row counts: 0 by default (e.g. the expiry sweep found nothing); guarded run writes are not count-checked.
  const executeRaw = jest.fn(async (_q: Prisma.Sql) => 0);
  const tx = { auditLog: { create: jest.fn().mockResolvedValue({}) } };
  const prisma = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
    user: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE', deletedAt: null, role: 'GIFSY_ADMIN', gifsyRoleId: null }) },
    gifsyRole: { findFirst: jest.fn().mockResolvedValue(null) },
    gifsyStaffTenantGrant: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0) },
    client: { findUnique: jest.fn().mockResolvedValue({ features: {} }) },
  };
  const credits = {
    precheckUtrApply: jest.fn().mockResolvedValue({ downloadId: 'd1', downloadCode: 'PD-2026-10-001', total: 2887 }),
    runUtrApplyJob: jest.fn(),
  };
  const outbox = {
    summary: jest.fn().mockResolvedValue({ total: 3, sent: 1, failed: 1, skipped: 0, pending: 1, resendable: 1, done: false }),
    resendDefiniteFailures: jest.fn().mockResolvedValue(1),
  };
  const svc = new UtrApplyJobsService(prisma as never, credits as never, outbox as never);
  return { svc, prisma, credits, queryRaw, executeRaw, outbox, tx };
}
const sqlCalls = (m: jest.Mock) => m.mock.calls.map((c) => c[0] as Prisma.Sql);
const insertOf = (m: jest.Mock) => sqlCalls(m).find((q) => sqlText(q).includes('INSERT INTO "payout_utr_apply_jobs"'));

/** A transaction client whose DONE update reports `n` rows. */
const txWith = (n: number) => ({ $executeRaw: jest.fn(async () => n) });

describe('UtrApplyJobsService — start (API side)', () => {
  it('re-validates the file (the synchronous apply checks) THEN records the job QUEUED and returns it — 202 shape', async () => {
    const { svc, credits, queryRaw, executeRaw } = setup();
    queryRaw
      .mockResolvedValueOnce([]) // no active job
      .mockResolvedValueOnce([row()]); // the inserted job read back
    const out = await svc.start(gifsy, 'd1', file());
    expect(credits.precheckUtrApply).toHaveBeenCalledWith(gifsy, 'd1', expect.objectContaining({ originalname: 'PD-2026-10-001 UTR.xlsx' }));
    expect(out).toMatchObject({ alreadyRunning: false, sameFile: true, job: { id: 'job-1', status: 'QUEUED', total: 2887, processed: 0, result: null, error: null } });
    const insert = insertOf(executeRaw)!;
    expect(insert.values).toEqual(expect.arrayContaining(['bajaj', 'd1', 'PD-2026-10-001', sha256Hex(Buffer.from('xlsx-bytes')), 'g1', 'GIFSY_ADMIN', 2887]));
    // Expired QUEUED jobs of this tenant are swept BEFORE the "already running?" check (a dead job never blocks a start).
    expect(sqlText(sqlCalls(executeRaw)[0])).toContain('"status" = \'FAILED\'');
    expect(sqlText(sqlCalls(executeRaw)[0])).toContain('"queuedAt" <=');
    // The poll DTO never carries the stored file bytes.
    expect(out.job).not.toHaveProperty('fileBytes');
  });

  it('B3: the page\'s requestId is stored; a resent start of the same click returns ITS job (never a second one)', async () => {
    const { svc, credits, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([row({ requestId: 'req-12345678' })]);
    const first = await svc.start(gifsy, 'd1', file(), 'req-12345678');
    expect(insertOf(executeRaw)!.values).toContain('req-12345678');
    expect(first.job.requestId).toBe('req-12345678');
    executeRaw.mockClear();
    credits.precheckUtrApply.mockClear();
    queryRaw.mockResolvedValueOnce([row({ requestId: 'req-12345678', status: 'RUNNING' })]);
    await expect(svc.start(gifsy, 'd1', file(), 'req-12345678')).resolves.toMatchObject({ alreadyRunning: false, job: { requestId: 'req-12345678' } });
    expect(insertOf(executeRaw)).toBeUndefined();
    expect(credits.precheckUtrApply).not.toHaveBeenCalled();
    // The lookup is tenant-scoped AND the same requester AND the same payout file; a malformed id is ignored.
    const lookup = queryRaw.mock.calls.at(-1)![0];
    expect(lookup.values).toEqual(expect.arrayContaining(['bajaj', 'req-12345678', 'g1', 'd1']));
    expect(sqlText(lookup)).toContain('"requestedById" =');
    expect(sqlText(lookup)).toContain('"downloadId" =');
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([row()]);
    await svc.start(gifsy, 'd1', file(), 'x y;--');
    expect(insertOf(executeRaw)!.values).toContain(null);
  });

  it('item 4: another user\'s click with the same requestId (unique violation) is NOT mapped to their job', async () => {
    const { svc, queryRaw, executeRaw } = setup();
    // my lookup finds nothing (the job is another user's), no active job, then the insert hits the requestId index
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    executeRaw.mockResolvedValueOnce(0); // expiry
    const dup = Object.assign(new Error('duplicate key value violates unique constraint "payout_utr_apply_jobs_clientId_requestId_key"'), { code: 'P2010', meta: { code: '23505' } });
    executeRaw.mockRejectedValueOnce(dup);
    await expect(svc.start(gifsy, 'd1', file(), 'req-12345678')).rejects.toBe(dup);
  });

  it('item 7: reads never write — an expired QUEUED job is REPORTED failed (reason by attempts); no expiry UPDATE on a poll', async () => {
    const { svc, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'QUEUED', expired: true, attempts: 0 })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ status: 'FAILED', error: UTR_QUEUED_EXPIRED_MESSAGE, retrying: false });
    queryRaw.mockResolvedValueOnce([row({ status: 'QUEUED', expired: true, attempts: 2 })]);
    const retried = await svc.getJob('bajaj', 'job-1');
    expect(retried).toMatchObject({ status: 'FAILED', error: UTR_QUEUED_EXPIRED_RETRY_MESSAGE });
    expect(retried.error).not.toMatch(/never started/);
    expect(executeRaw).not.toHaveBeenCalled();
    // The sweep (start / hasClaimable / drain) records the same reason by attempts.
    await svc.expireQueued('bajaj');
    const sweep = sqlCalls(executeRaw)[0];
    expect(sqlText(sweep)).toContain('CASE WHEN "attempts" > 0');
    expect(sweep.values).toEqual(expect.arrayContaining([UTR_QUEUED_EXPIRED_RETRY_MESSAGE, UTR_QUEUED_EXPIRED_MESSAGE]));
  });

  it('item 2: a job handed back after an attempt is "retrying" (attempts + maxAttempts in the DTO)', async () => {
    const { svc, queryRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'QUEUED', attempts: 1, secondsSinceUpdate: 400 })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ status: 'QUEUED', retrying: true, attempts: 1, maxAttempts: UTR_APPLY_MAX_ATTEMPTS });
    queryRaw.mockResolvedValueOnce([row({ status: 'QUEUED', attempts: 0 })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ retrying: false });
  });

  it('item 3: latest also returns the newest DONE within 24 h when a later job was refused / cancelled (a success is never hidden)', async () => {
    const { svc, queryRaw } = setup();
    queryRaw
      .mockResolvedValueOnce([row({ id: 'job-2', status: 'FAILED', error: 'refused', finishedAt: new Date(), secondsSinceFinished: 30 })])
      .mockResolvedValueOnce([row({ id: 'job-1', status: 'DONE', result: { paidCount: 9 }, finishedAt: new Date(), secondsSinceFinished: 600 })]);
    const out = await svc.latestForDownload('bajaj', 'd1');
    expect(out.job).toMatchObject({ id: 'job-2', status: 'FAILED' });
    expect(out.recentDone).toMatchObject({ id: 'job-1', status: 'DONE', result: { paidCount: 9 } });
    expect(sqlText(queryRaw.mock.calls[1][0])).toContain('make_interval(hours => 24)');
    // Newest already DONE → no second query.
    queryRaw.mockClear();
    queryRaw.mockResolvedValueOnce([row({ status: 'DONE' })]);
    await expect(svc.latestForDownload('bajaj', 'd1')).resolves.toMatchObject({ job: { status: 'DONE' }, recentDone: null });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('B1/S7: a QUEUED job older than 30 min is FAILED with a plain reason + file dropped, and the claim never takes it', async () => {
    const { svc, executeRaw, queryRaw } = setup();
    await svc.expireQueued(null);
    const q = sqlCalls(executeRaw)[0];
    expect(sqlText(q)).toContain('"fileBytes" = NULL');
    expect(q.values).toEqual(expect.arrayContaining([UTR_QUEUED_EXPIRED_MESSAGE, UTR_APPLY_QUEUED_EXPIRY_MINUTES]));
    await svc.claimNext('tok');
    const claim = sqlText(queryRaw.mock.calls.at(-1)![0]);
    expect(claim).toContain('"queuedAt" >'); // only a QUEUED job younger than the expiry is claimable
    // abandonUnstarted: only while still QUEUED and unclaimed.
    executeRaw.mockResolvedValueOnce(1);
    await expect(svc.abandonUnstarted(gifsy, 'job-1')).resolves.toBe(true);
    const abq = sqlCalls(executeRaw).at(-1)!;
    const ab = sqlText(abq);
    expect(ab).toContain('"status" = \'QUEUED\' AND "claimToken" IS NULL');
    expect(ab).toContain('"requestedById" ='); // only this user's own job
    expect(abq.values).toEqual(expect.arrayContaining(['job-1', 'bajaj', 'g1']));
    expect(ab).toContain('"fileBytes" = NULL');
  });

  it('S8: the DTO carries heartbeatAt + the server-clock ages (secondsSinceUpdate / secondsSinceFinished)', async () => {
    const { svc, queryRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'RUNNING', heartbeatAt: new Date('2027-01-01T10:01:00Z'), secondsSinceUpdate: 95 })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ heartbeatAt: '2027-01-01T10:01:00.000Z', secondsSinceUpdate: 95, secondsSinceFinished: null });
    expect(sqlText(queryRaw.mock.calls[0][0])).toContain('AS "secondsSinceUpdate"');
  });

  it('S10: the job\'s payout messages (outbox counts) and "resend failed" (definite failures only, audited), tenant-scoped', async () => {
    const { svc, queryRaw, outbox, tx } = setup();
    queryRaw.mockResolvedValue([row({ status: 'DONE' })]);
    await expect(svc.notifications('bajaj', 'job-1')).resolves.toEqual({ jobId: 'job-1', total: 3, sent: 1, failed: 1, skipped: 0, pending: 1, resendable: 1, done: false });
    expect(outbox.summary).toHaveBeenCalledWith('bajaj', 'PAYOUT_UTR_APPLY', 'job-1', 0);
    await expect(svc.resendNotifications(gifsy, 'job-1')).resolves.toEqual({ requeued: 1 });
    expect(outbox.resendDefiniteFailures).toHaveBeenCalledWith(tx, 'bajaj', 'PAYOUT_UTR_APPLY', 'job-1');
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ entityType: 'PAYOUT_UTR_APPLY', entityId: 'job-1', actorId: 'g1' });
    queryRaw.mockResolvedValue([]);
    await expect(svc.notifications('deoleo', 'job-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a second Start for the same download while one is QUEUED / RUNNING returns THAT job — no re-check, no second job', async () => {
    const { svc, credits, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'RUNNING', stage: 'APPLYING', processed: 900 })]);
    const out = await svc.start(gifsy, 'd1', file());
    expect(out).toMatchObject({ alreadyRunning: true, sameFile: true, job: { status: 'RUNNING', processed: 900 } });
    expect(credits.precheckUtrApply).not.toHaveBeenCalled();
    expect(insertOf(executeRaw)).toBeUndefined();
    // A different file → still the running job, flagged as not the same file.
    queryRaw.mockResolvedValueOnce([row({ status: 'RUNNING' })]);
    await expect(svc.start(gifsy, 'd1', file('other'))).resolves.toMatchObject({ alreadyRunning: true, sameFile: false });
  });

  it('two Starts racing: the loser hits the partial unique index and gets the winner\'s job', async () => {
    const { svc, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ id: 'job-winner' })]);
    executeRaw.mockResolvedValueOnce(0); // the expiry sweep
    executeRaw.mockRejectedValueOnce(Object.assign(new Error(`duplicate key value violates unique constraint "${UTR_ACTIVE_DOWNLOAD_INDEX}"`), { code: 'P2010', meta: { code: '23505' } }));
    await expect(svc.start(gifsy, 'd1', file())).resolves.toMatchObject({ alreadyRunning: true, job: { id: 'job-winner' } });
  });

  it('a refusal of the synchronous apply (400 parse errors / 404 other tenant) records NOTHING', async () => {
    const { svc, credits, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValue([]);
    credits.precheckUtrApply.mockRejectedValueOnce(new BadRequestException('Cannot apply — parse result has errors or no valid rows'));
    await expect(svc.start(gifsy, 'd1', file())).rejects.toBeInstanceOf(BadRequestException);
    credits.precheckUtrApply.mockRejectedValueOnce(new NotFoundException('Payout download not found'));
    await expect(svc.start({ ...gifsy, clientId: 'deoleo' }, 'd1', file())).rejects.toBeInstanceOf(NotFoundException);
    expect(insertOf(executeRaw)).toBeUndefined();
  });

  it('tenant isolation: every read is scoped by the caller clientId; another tenant\'s job id → 404', async () => {
    const { svc, queryRaw } = setup();
    queryRaw.mockResolvedValue([]);
    await expect(svc.getJob('deoleo', 'job-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining(['job-1', 'deoleo']));
    expect(sqlText(queryRaw.mock.calls[0][0])).toContain('"clientId" =');
    await expect(svc.latestForDownload('deoleo', 'd1')).resolves.toEqual({ job: null, recentDone: null });
    expect(queryRaw.mock.calls[1][0].values).toEqual(expect.arrayContaining(['deoleo', 'd1']));
    // The read columns never include the file bytes.
    expect(sqlText(queryRaw.mock.calls[0][0])).not.toContain('fileBytes');
  });

  it('DTO: result only when DONE, error only when FAILED (never a stale one)', async () => {
    const { svc, queryRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'DONE', result: { paidCount: 2800 }, error: 'old' })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ result: { paidCount: 2800 }, error: null });
    queryRaw.mockResolvedValueOnce([row({ status: 'FAILED', result: { paidCount: 1 }, error: 'Boom.' })]);
    await expect(svc.getJob('bajaj', 'job-1')).resolves.toMatchObject({ result: null, error: 'Boom.' });
  });
});

describe('UtrApplyJobsService — worker run', () => {
  const claimed = (over: Partial<UtrJobRow> = {}) =>
    row({ status: 'RUNNING', claimToken: 'tok', attempts: 1, fileBytes: new Uint8Array(Buffer.from('xlsx-bytes')), ...over });
  const lastFailText = (executeRaw: jest.Mock) => {
    const call = executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql).find((q) => sqlText(q).includes("\"status\" = 'FAILED'"));
    return call ? String(call.values[0]) : null;
  };

  it('claim SQL: one QUEUED-or-heartbeat-stale RUNNING job, FOR UPDATE SKIP LOCKED, attempts + 1 (crash recovery)', async () => {
    const { svc, queryRaw } = setup();
    await svc.claimNext('tok-x');
    const text = sqlText(queryRaw.mock.calls[0][0]);
    expect(text).toContain('UPDATE "payout_utr_apply_jobs" SET "status" = \'RUNNING\'');
    expect(text).toContain('"attempts" = "attempts" + 1');
    expect(text).toContain('FOR UPDATE SKIP LOCKED');
    expect(text).toContain('"heartbeatAt" IS NULL');
    expect(queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining(['tok-x', UTR_APPLY_STALE_HEARTBEAT_MINUTES]));
    // timezone-safe: never a bare now()
    expect(text.replace(/\(now\(\) AT TIME ZONE 'UTC'\)/g, '')).not.toMatch(/now\(\)/i);
  });

  it('runs the apply as the requester with the job hooks; DONE + result is written INSIDE the apply transaction, guarded by the claim token', async () => {
    const { svc, credits, executeRaw } = setup();
    const tx = txWith(1);
    credits.runUtrApplyJob.mockImplementation(async (_u: JwtPayload, _d: string, _b: Uint8Array, hooks: UtrApplyHooks) => {
      await hooks.onProgress!({ stage: 'APPLYING', processed: 0, total: 2 });
      await hooks.inTx!(tx as never, { applied: true, paidCount: 1, failedCount: 1, skippedCount: 0 });
      return {};
    });
    await expect(svc.runClaimed(claimed())).resolves.toBe('finished');
    const [user, downloadId, bytes, hooks] = credits.runUtrApplyJob.mock.calls[0];
    expect(user).toMatchObject({ sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'bajaj' });
    expect(downloadId).toBe('d1');
    expect(Buffer.from(bytes).toString()).toBe('xlsx-bytes');
    expect(hooks.outbox).toEqual({ sourceId: 'job-1' });
    const done = (tx.$executeRaw.mock.calls[0] as unknown as [Prisma.Sql])[0];
    expect(sqlText(done)).toContain('"status" = \'DONE\'');
    expect(sqlText(done)).toContain('"claimToken" =');
    expect(sqlText(done)).toContain('"fileBytes" = NULL');
    expect(done.values).toEqual(expect.arrayContaining(['job-1', 'tok', JSON.stringify({ applied: true, paidCount: 1, failedCount: 1, skippedCount: 0 })]));
    // Progress went to the job row (outside the apply transaction), guarded by the token.
    const prog = executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql).find((q) => sqlText(q).includes('"processed" ='));
    expect(prog && prog.values).toEqual(expect.arrayContaining(['APPLYING', 0, 2, 'job-1', 'tok']));
    expect(lastFailText(executeRaw)).toBeNull();
  });

  it('item 6: the apply runs with the requester\'s CURRENT (re-checked) role, not the one recorded at start', async () => {
    const { svc, prisma, credits } = setup();
    credits.runUtrApplyJob.mockImplementation(async (_u: unknown, _d: unknown, _b: unknown, hooks: UtrApplyHooks) => {
      await hooks.inTx!(txWith(1) as never, {});
      return {};
    });
    // Recorded as GIFSY_STAFF at start; now a GIFSY_ADMIN.
    prisma.user.findUnique.mockResolvedValueOnce({ status: 'ACTIVE', deletedAt: null, role: 'GIFSY_ADMIN', gifsyRoleId: null });
    await svc.runClaimed(claimed({ requestedByRole: 'GIFSY_STAFF' }));
    expect(credits.runUtrApplyJob.mock.calls[0][0]).toMatchObject({ role: 'GIFSY_ADMIN' });
  });

  it('lost claim (another run took it over): the DONE write matches nothing → the apply rolls back, nothing recorded', async () => {
    const { svc, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockImplementation(async (_u: unknown, _d: unknown, _b: unknown, hooks: UtrApplyHooks) => {
      await hooks.inTx!(txWith(0) as never, {});
      return {};
    });
    await expect(svc.runClaimed(claimed())).resolves.toBe('released');
    expect(lastFailText(executeRaw)).toBeNull();
    // The throw the apply saw is the claim-lost error (its transaction rolls back).
    const inner = credits.runUtrApplyJob.mock.results[0].value as Promise<unknown>;
    await expect(inner).rejects.toBeInstanceOf(UtrClaimLostError);
  });

  it('failure path: a refusal (409 race / 400) → FAILED with the server message + the "re-applying is safe" note', async () => {
    const { svc, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockRejectedValueOnce(new ConflictException('UTR apply race on outlet O7: expected 1 entries still awaiting a result but updated 0. Nothing was applied — re-check the file and retry.'));
    await expect(svc.runClaimed(claimed())).resolves.toBe('finished');
    expect(lastFailText(executeRaw)).toBe(`UTR apply race on outlet O7: expected 1 entries still awaiting a result but updated 0. Nothing was applied — re-check the file and retry. ${UTR_REAPPLY_SAFE_NOTE}`);
  });

  it('a transaction timeout → FAILED (rolled back, plain words), not retried in a loop', async () => {
    const { svc, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockRejectedValueOnce(new Error('Transaction already closed: A commit cannot be executed on an expired transaction. The timeout for this transaction was 180000 ms'));
    await expect(svc.runClaimed(claimed())).resolves.toBe('finished');
    expect(lastFailText(executeRaw)).toContain('took longer than 3 minutes and was rolled back');
  });

  it('a transient DB error hands the job back (QUEUED, attempt counted, error kept) for the next run', async () => {
    const { svc, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockRejectedValueOnce(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'P1017' }));
    await expect(svc.runClaimed(claimed())).resolves.toBe('released');
    const rel = executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql).find((q) => sqlText(q).includes('"status" = \'QUEUED\''))!;
    expect(rel.values).toEqual(expect.arrayContaining([0, 'Connection terminated unexpectedly', 'job-1', 'tok']));
    expect(lastFailText(executeRaw)).toBeNull();
  });

  it(`crash recovery: a job reclaimed more than ${UTR_APPLY_MAX_ATTEMPTS} times is FAILED with its last error — never run again`, async () => {
    const { svc, credits, executeRaw } = setup();
    await expect(svc.runClaimed(claimed({ attempts: UTR_APPLY_MAX_ATTEMPTS + 1, lastError: 'worker killed' }))).resolves.toBe('finished');
    expect(credits.runUtrApplyJob).not.toHaveBeenCalled();
    expect(lastFailText(executeRaw)).toBe(`Stopped after ${UTR_APPLY_MAX_ATTEMPTS} attempts without finishing (last error: worker killed). ${UTR_REAPPLY_SAFE_NOTE}`);
  });

  it('crash recovery: a RUNNING job reclaimed (attempt 2) simply runs the apply again — its dead attempt wrote nothing', async () => {
    const { svc, credits } = setup();
    credits.runUtrApplyJob.mockImplementation(async (_u: unknown, _d: unknown, _b: unknown, hooks: UtrApplyHooks) => {
      await hooks.inTx!(txWith(1) as never, { noop: false });
      return {};
    });
    await expect(svc.runClaimed(claimed({ attempts: 2, stage: 'APPLYING', processed: 1400 }))).resolves.toBe('finished');
    expect(credits.runUtrApplyJob).toHaveBeenCalledTimes(1);
  });

  it('permission re-check: a requester no longer active / no longer a Gifsy admin → FAILED with the reason, nothing run', async () => {
    const { svc, prisma, credits, executeRaw } = setup();
    prisma.user.findUnique.mockResolvedValueOnce({ status: 'INACTIVE', deletedAt: null, role: 'GIFSY_ADMIN' });
    await svc.runClaimed(claimed());
    expect(lastFailText(executeRaw)).toContain("Gifsy Ops's account is no longer active");
    prisma.user.findUnique.mockResolvedValueOnce({ status: 'ACTIVE', deletedAt: null, role: 'CLIENT_ADMIN', gifsyRoleId: null });
    executeRaw.mockClear();
    await svc.runClaimed(claimed());
    expect(lastFailText(executeRaw)).toContain('is no longer allowed to apply UTR results for this client');
    expect(credits.runUtrApplyJob).not.toHaveBeenCalled();
  });

  it('money SF1: GIFSY_STAFF runs only with credits:mark_paid on its role AND a grant for this tenant (same rule as the route)', async () => {
    const { svc, prisma, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockImplementation(async (_u: unknown, _d: unknown, _b: unknown, hooks: UtrApplyHooks) => {
      await hooks.inTx!(txWith(1) as never, {});
      return {};
    });
    const staff = { status: 'ACTIVE', deletedAt: null, role: 'GIFSY_STAFF', gifsyRoleId: 'r1' };
    const grant = jest.spyOn(GifsyTenantGrantService.prototype, 'hasGrantUncached');
    // Permission + grant → runs.
    prisma.user.findUnique.mockResolvedValueOnce(staff);
    prisma.gifsyRole.findFirst.mockResolvedValueOnce({ permissions: ['credits:mark_paid'] });
    grant.mockResolvedValueOnce(true);
    await expect(svc.runClaimed(claimed({ requestedByRole: 'GIFSY_STAFF' }))).resolves.toBe('finished');
    expect(credits.runUtrApplyJob).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledWith('g1', 'bajaj');
    // Permission but no grant for this tenant → refused with the reason.
    prisma.user.findUnique.mockResolvedValueOnce(staff);
    prisma.gifsyRole.findFirst.mockResolvedValueOnce({ permissions: ['credits:mark_paid'] });
    grant.mockResolvedValueOnce(false);
    executeRaw.mockClear();
    await svc.runClaimed(claimed({ requestedByRole: 'GIFSY_STAFF' }));
    expect(lastFailText(executeRaw)).toContain('is no longer allowed to apply UTR results for this client');
    // No permission on the role → refused.
    prisma.user.findUnique.mockResolvedValueOnce(staff);
    prisma.gifsyRole.findFirst.mockResolvedValueOnce({ permissions: ['credits:read'] });
    executeRaw.mockClear();
    await svc.runClaimed(claimed({ requestedByRole: 'GIFSY_STAFF' }));
    expect(lastFailText(executeRaw)).toContain('is no longer allowed');
    expect(credits.runUtrApplyJob).toHaveBeenCalledTimes(1);
    grant.mockRestore();
  });

  it('money NIT2: a lock timeout (another apply of this file still running) hands the job back — honest last error, no FAILED', async () => {
    const { svc, credits, executeRaw } = setup();
    credits.runUtrApplyJob.mockRejectedValueOnce(Object.assign(new Error('Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`'), { code: 'P2010', meta: { code: '55P03' } }));
    await expect(svc.runClaimed(claimed())).resolves.toBe('released');
    const rel = sqlCalls(executeRaw).find((q) => sqlText(q).includes('"status" = \'QUEUED\''))!;
    expect(rel.values).toEqual(expect.arrayContaining([0, UTR_LOCK_BUSY_TEXT]));
    expect(sqlText(rel)).toContain('"queuedAt" ='); // the expiry clock restarts on hand-back
    expect(lastFailText(executeRaw)).toBeNull();
    // After the attempts run out the FAILED text carries it.
    executeRaw.mockClear();
    await svc.runClaimed(claimed({ attempts: UTR_APPLY_MAX_ATTEMPTS + 1, lastError: UTR_LOCK_BUSY_TEXT }));
    expect(lastFailText(executeRaw)).toContain('a lock was busy — nothing was applied by this attempt');
  });

  it('a stop signal during the run hands the job back at once; the in-flight DONE write then matches nothing (rolled back)', async () => {
    const { svc, credits, executeRaw } = setup();
    let fire: (reason: string) => void = () => undefined;
    const stop = { requested: false, onStop: (cb: (r: string) => void) => { fire = cb; return () => undefined; } };
    credits.runUtrApplyJob.mockImplementation(async (_u: unknown, _d: unknown, _b: unknown, hooks: UtrApplyHooks) => {
      stop.requested = true;
      fire('SIGTERM');
      await hooks.inTx!(txWith(0) as never, {});
      return {};
    });
    await expect(svc.runClaimed(claimed(), stop)).resolves.toBe('released');
    const rel = executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql).find((q) => sqlText(q).includes('"status" = \'QUEUED\''))!;
    expect(rel.values).toEqual(expect.arrayContaining([1, 'job-1', 'tok'])); // attempt given back
    expect(lastFailText(executeRaw)).toBeNull();
  });

  it('drain: claims until nothing is claimable; a handed-back job is not re-claimed by the same run', async () => {
    const { svc, queryRaw, credits } = setup();
    credits.runUtrApplyJob.mockRejectedValue(Object.assign(new Error('deadlock detected'), {}));
    queryRaw.mockResolvedValueOnce([claimed()]).mockResolvedValueOnce([]);
    const handedBack: string[] = [];
    await expect(svc.drain({ requested: false }, handedBack)).resolves.toEqual({ finished: 0, released: 1 });
    expect(handedBack).toEqual(['job-1']);
    expect(queryRaw.mock.calls[1][0].values).toEqual(expect.arrayContaining([['job-1']]));
  });
});

describe('UtrApplyJobsController — gates + 202 + kick', () => {
  it('GIFSY_ADMIN only + credits:mark_paid (same gates as the synchronous UTR upload); start answers 202', () => {
    expect(Reflect.getMetadata(ROLES_KEY, UtrApplyJobsController)).toEqual(['GIFSY_ADMIN']);
    expect(Reflect.getMetadata(PERMISSION_KEY, UtrApplyJobsController)).toBe('credits:mark_paid');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, UtrApplyJobsController.prototype.start)).toBe(202);
  });

  const makeCtrl = (kick = 'job', configured = true) => {
    const jobs = {
      start: jest.fn(), latestForDownload: jest.fn(), getJob: jest.fn(), abandonUnstarted: jest.fn().mockResolvedValue(true),
      findByRequestId: jest.fn(), findResent: jest.fn().mockResolvedValue(null),
    };
    const runner = { kick: jest.fn().mockResolvedValue(kick), isConfigured: jest.fn().mockReturnValue(configured) };
    return { jobs, runner, ctrl: new UtrApplyJobsController(jobs as never, runner as never) };
  };

  it('B1: no worker configured → 503 with the plain message BEFORE anything is recorded', async () => {
    const { jobs, ctrl } = makeCtrl('job', false);
    await expect(ctrl.start(gifsy, 'd1', file())).rejects.toThrow(new ServiceUnavailableException(UTR_WORKER_UNAVAILABLE_MESSAGE));
    expect(jobs.start).not.toHaveBeenCalled();
  });

  it('item 8: a RESENT start finds its own job before the worker-availability 503', async () => {
    const { jobs, runner, ctrl } = makeCtrl('job', false);
    jobs.findResent.mockResolvedValueOnce({ job: { id: 'job-1', status: 'RUNNING' }, alreadyRunning: false, sameFile: true });
    await expect(ctrl.start(gifsy, 'd1', file(), { requestId: 'req-12345678' })).resolves.toMatchObject({ job: { id: 'job-1' } });
    expect(jobs.findResent).toHaveBeenCalledWith(gifsy, 'd1', expect.anything(), 'req-12345678');
    expect(runner.isConfigured).not.toHaveBeenCalled();
    expect(jobs.start).not.toHaveBeenCalled();
  });

  it('B1: the worker could not be started (kick → none) → this start\'s job is cancelled and 503 is returned', async () => {
    const { jobs, ctrl } = makeCtrl('none');
    jobs.start.mockResolvedValueOnce({ job: { id: 'job-1', status: 'QUEUED' }, alreadyRunning: false, sameFile: true });
    await expect(ctrl.start(gifsy, 'd1', file(), { requestId: 'req-12345678' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(jobs.start).toHaveBeenCalledWith(gifsy, 'd1', expect.anything(), 'req-12345678');
    expect(jobs.abandonUnstarted).toHaveBeenCalledWith(gifsy, 'job-1');
    // Someone else's already-running job is never cancelled by my failed kick.
    jobs.start.mockResolvedValueOnce({ job: { id: 'job-0', status: 'QUEUED' }, alreadyRunning: true, sameFile: false });
    jobs.abandonUnstarted.mockClear();
    await expect(ctrl.start(gifsy, 'd1', file())).resolves.toMatchObject({ kicked: 'none', alreadyRunning: true });
    expect(jobs.abandonUnstarted).not.toHaveBeenCalled();
  });

  it('start kicks the worker for a QUEUED job and returns the kick result (never for one already RUNNING)', async () => {
    const { jobs, runner, ctrl } = makeCtrl('job');
    jobs.start.mockResolvedValueOnce({ job: { status: 'QUEUED' }, alreadyRunning: false, sameFile: true });
    await expect(ctrl.start(gifsy, 'd1', file())).resolves.toMatchObject({ kicked: 'job' });
    expect(runner.kick).toHaveBeenCalledTimes(1);
    jobs.start.mockResolvedValueOnce({ job: { status: 'RUNNING' }, alreadyRunning: true, sameFile: true });
    await ctrl.start(gifsy, 'd1', file());
    expect(runner.kick).toHaveBeenCalledTimes(1);
    // Reads are scoped by the caller's tenant.
    jobs.latestForDownload.mockResolvedValueOnce({ job: null, recentDone: null });
    await expect(ctrl.latest(gifsy, 'd1')).resolves.toEqual({ job: null, recentDone: null });
    expect(jobs.latestForDownload).toHaveBeenCalledWith('bajaj', 'd1');
    await ctrl.getJob(gifsy, 'job-9');
    expect(jobs.getJob).toHaveBeenCalledWith('bajaj', 'job-9');
    // B3 / item 4: the lost-start lookup — tenant + requester + payout file; a malformed id or no file finds nothing.
    jobs.findByRequestId.mockResolvedValueOnce({ id: 'job-1' });
    await expect(ctrl.byRequest(gifsy, 'req-12345678', 'd1')).resolves.toEqual({ job: { id: 'job-1' } });
    expect(jobs.findByRequestId).toHaveBeenCalledWith('bajaj', 'req-12345678', 'g1', 'd1');
    await expect(ctrl.byRequest(gifsy, "x' or 1=1", 'd1')).resolves.toEqual({ job: null });
    await expect(ctrl.byRequest(gifsy, 'req-12345678', undefined)).resolves.toEqual({ job: null });
    expect(jobs.findByRequestId).toHaveBeenCalledTimes(1);
  });
});

describe('SalesImportRunnerService.hasExtraClaimable (money NIT5)', () => {
  it('a failing job-table check counts as "maybe work" (the drain kicks the worker) — never a silent "no work"', async () => {
    const runner = new SalesImportRunnerService({} as never);
    runner.registerClaimable(async () => { throw new Error('relation "payout_utr_apply_jobs" does not exist'); });
    await expect(runner.hasExtraClaimable()).resolves.toBe(true);
    const idle = new SalesImportRunnerService({} as never);
    idle.registerClaimable(async () => false);
    await expect(idle.hasExtraClaimable()).resolves.toBe(false);
  });
});
