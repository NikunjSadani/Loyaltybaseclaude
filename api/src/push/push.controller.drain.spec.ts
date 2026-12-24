// POST /v1/push/drain (the existing every-minute Cloud Scheduler job) also drives the notification OUTBOX — no new job.
// Run: npx jest src/push/push.controller.drain.spec.ts
import { ForbiddenException } from '@nestjs/common';
import { PushController } from './push.controller';

describe('PushController.drain', () => {
  const OLD_ENV = process.env;
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('runs the push/SMS drain AND the notification-outbox drain in one request', async () => {
    process.env = { ...OLD_ENV, PUSH_DRAIN_SECRET: 's3cret' };
    const worker = { drain: jest.fn().mockResolvedValue(undefined) };
    const outbox = { drain: jest.fn().mockResolvedValue({ processed: 3, reaped: 0 }) };
    const ctrl = new PushController({} as never, {} as never, worker as never, {} as never, {} as never, outbox as never);
    await expect(ctrl.drain('s3cret')).resolves.toEqual({ ok: true });
    expect(worker.drain).toHaveBeenCalledTimes(1);
    expect(outbox.drain).toHaveBeenCalledTimes(1);
  });

  it('a wrong secret runs neither drain (fail-closed, unchanged)', async () => {
    process.env = { ...OLD_ENV, PUSH_DRAIN_SECRET: 's3cret' };
    const worker = { drain: jest.fn() };
    const outbox = { drain: jest.fn() };
    const ctrl = new PushController({} as never, {} as never, worker as never, {} as never, {} as never, outbox as never);
    await expect(ctrl.drain('nope!!')).rejects.toBeInstanceOf(ForbiddenException);
    expect(worker.drain).not.toHaveBeenCalled();
    expect(outbox.drain).not.toHaveBeenCalled();
  });
});
