import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { UTR_ACTIVE_DOWNLOAD_INDEX, UTR_REAPPLY_SAFE_NOTE, UtrApplyJobsService, UtrClaimLostError, sha256Hex, type UtrJobRow } from './utr-apply-jobs.service';
import { UtrApplyJobsController } from './utr-apply-jobs.controller';
import { UTR_APPLY_MAX_ATTEMPTS, UTR_APPLY_STALE_HEARTBEAT_MINUTES, type UtrApplyHooks } from './utr-apply-job.contract';

const sqlText = (s: Prisma.Sql) => s.sql.replace(/\s+/g, ' ');
const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '', name: 'Gifsy Ops' };
const file = (text = 'xlsx-bytes') => ({ buffer: Buffer.from(text), originalname: 'PD-2026-10-001 UTR.xlsx' }) as Express.Multer.File;

function row(over: Partial<UtrJobRow> = {}): UtrJobRow {
  return {
    id: 'job-1', clientId: 'bajaj', downloadId: 'd1', downloadCode: 'PD-2026-10-001', fileName: 'f.xlsx',
    fileSha256: sha256Hex(Buffer.from('xlsx-bytes')), requestedById: 'g1', requestedByName: 'Gifsy Ops',
    requestedByRole: 'GIFSY_ADMIN', status: 'QUEUED', stage: 'QUEUED', processed: 0, total: 2887, claimToken: null,
    attempts: 0, result: null, error: null, lastError: null, createdAt: new Date('2027-01-01T10:00:00Z'), startedAt: null,
    finishedAt: null, ...over,
  };
}

function setup() {
  const queryRaw = jest.fn(async (_q: Prisma.Sql) => [] as unknown[]);
  const executeRaw = jest.fn(async (_q: Prisma.Sql) => 1);
  const prisma = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    user: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE', deletedAt: null, role: 'GIFSY_ADMIN' }) },
  };
  const credits = {
    precheckUtrApply: jest.fn().mockResolvedValue({ downloadId: 'd1', downloadCode: 'PD-2026-10-001', total: 2887 }),
    runUtrApplyJob: jest.fn(),
  };
  const svc = new UtrApplyJobsService(prisma as never, credits as never);
  return { svc, prisma, credits, queryRaw, executeRaw };
}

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
    const insert = executeRaw.mock.calls[0][0];
    expect(sqlText(insert)).toContain('INSERT INTO "payout_utr_apply_jobs"');
    expect(insert.values).toEqual(expect.arrayContaining(['bajaj', 'd1', 'PD-2026-10-001', sha256Hex(Buffer.from('xlsx-bytes')), 'g1', 'GIFSY_ADMIN', 2887]));
    // The poll DTO never carries the stored file bytes.
    expect(out.job).not.toHaveProperty('fileBytes');
  });

  it('a second Start for the same download while one is QUEUED / RUNNING returns THAT job — no re-check, no second job', async () => {
    const { svc, credits, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([row({ status: 'RUNNING', stage: 'APPLYING', processed: 900 })]);
    const out = await svc.start(gifsy, 'd1', file());
    expect(out).toMatchObject({ alreadyRunning: true, sameFile: true, job: { status: 'RUNNING', processed: 900 } });
    expect(credits.precheckUtrApply).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    // A different file → still the running job, flagged as not the same file.
    queryRaw.mockResolvedValueOnce([row({ status: 'RUNNING' })]);
    await expect(svc.start(gifsy, 'd1', file('other'))).resolves.toMatchObject({ alreadyRunning: true, sameFile: false });
  });

  it('two Starts racing: the loser hits the partial unique index and gets the winner\'s job', async () => {
    const { svc, queryRaw, executeRaw } = setup();
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ id: 'job-winner' })]);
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
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('tenant isolation: every read is scoped by the caller clientId; another tenant\'s job id → 404', async () => {
    const { svc, queryRaw } = setup();
    queryRaw.mockResolvedValue([]);
    await expect(svc.getJob('deoleo', 'job-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(queryRaw.mock.calls[0][0].values).toEqual(['job-1', 'deoleo']);
    expect(sqlText(queryRaw.mock.calls[0][0])).toContain('"clientId" =');
    await expect(svc.latestForDownload('deoleo', 'd1')).resolves.toBeNull();
    expect(queryRaw.mock.calls[1][0].values).toEqual(['deoleo', 'd1']);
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
    prisma.user.findUnique.mockResolvedValueOnce({ status: 'ACTIVE', deletedAt: null, role: 'CLIENT_ADMIN' });
    executeRaw.mockClear();
    await svc.runClaimed(claimed());
    expect(lastFailText(executeRaw)).toContain('is no longer a Gifsy admin');
    expect(credits.runUtrApplyJob).not.toHaveBeenCalled();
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

  it('start kicks the worker for a QUEUED job (never for one already running elsewhere in a RUNNING state)', async () => {
    const jobs = { start: jest.fn(), latestForDownload: jest.fn(), getJob: jest.fn() };
    const runner = { kick: jest.fn().mockResolvedValue('job') };
    const ctrl = new UtrApplyJobsController(jobs as never, runner as never);
    jobs.start.mockResolvedValueOnce({ job: { status: 'QUEUED' }, alreadyRunning: false, sameFile: true });
    await ctrl.start(gifsy, 'd1', file());
    expect(runner.kick).toHaveBeenCalledTimes(1);
    jobs.start.mockResolvedValueOnce({ job: { status: 'RUNNING' }, alreadyRunning: true, sameFile: true });
    await ctrl.start(gifsy, 'd1', file());
    expect(runner.kick).toHaveBeenCalledTimes(1);
    // Reads are scoped by the caller's tenant.
    jobs.latestForDownload.mockResolvedValueOnce(null);
    await expect(ctrl.latest(gifsy, 'd1')).resolves.toEqual({ job: null });
    expect(jobs.latestForDownload).toHaveBeenCalledWith('bajaj', 'd1');
    await ctrl.getJob(gifsy, 'job-9');
    expect(jobs.getJob).toHaveBeenCalledWith('bajaj', 'job-9');
  });
});
