import { Test } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { SalesApplyJobsService } from '../apply/sales-apply-jobs.service';
import { UtrApplyJobsService } from '../../credits/utr-apply-jobs.service';
import { CreditsService } from '../../credits/credits.service';
import { NotificationOutboxService } from '../../notifications/notification-outbox.service';
import { SalesImportProcessorService } from './sales-import-processor.service';
import { SalesImportWorkerModule } from './sales-import-worker.module';

/**
 * The gifsy-sales-import job loads SalesImportWorkerModule (never AppModule). Since 2027-01-01 it also runs the
 * background UTR apply, which pulls CreditsModule in: this compiles AND initialises the module exactly like
 * worker.main.ts (createApplicationContext → onModuleInit hooks) with Prisma / Storage stubbed, so a missing provider
 * fails a test instead of a job run — and proves init makes no DB call and starts no timer.
 */
describe('SalesImportWorkerModule (the gifsy-sales-import job context)', () => {
  it('compiles + initialises with the UTR apply services; CreditsService gets the outbox; no timers, no DB calls', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    const prismaCalls: string[] = [];
    const prismaStub = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop === 'symbol' || prop === 'then' || /^(on|before)[A-Z]/.test(prop)) return undefined;
          prismaCalls.push(String(prop));
          return () => {
            throw new Error(`worker init must not touch the DB (${String(prop)})`);
          };
        },
      },
    );
    const intervalSpy = jest.spyOn(global, 'setInterval');
    const app = await Test.createTestingModule({ imports: [SalesImportWorkerModule] })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(StorageService)
      .useValue({})
      .compile();
    await app.init();
    try {
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(prismaCalls).toEqual([]);
      expect(app.get(SalesImportProcessorService)).toBeInstanceOf(SalesImportProcessorService);
      expect(app.get(SalesApplyJobsService, { strict: false })).toBeInstanceOf(SalesApplyJobsService);
      expect(app.get(UtrApplyJobsService, { strict: false })).toBeInstanceOf(UtrApplyJobsService);
      const credits = app.get(CreditsService, { strict: false });
      // The job's messages are outbox rows: CreditsService must have the outbox in the worker (else the run refuses).
      expect((credits as unknown as { outbox?: unknown }).outbox).toBeInstanceOf(NotificationOutboxService);
      expect(() => app.get(SchedulerRegistry, { strict: false })).toThrow();
    } finally {
      intervalSpy.mockRestore();
      await app.close();
    }
  });
});
