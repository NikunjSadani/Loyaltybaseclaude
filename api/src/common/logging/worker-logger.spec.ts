/**
 * The Cloud Run JOB entrypoints (exports / sales-import workers) must actually WRITE their Nest Logger lines. Before
 * 2026-12-01 they used `{ bufferLogs: true }` with no useLogger/flushLogs, so "export X FAILED: <stack>" never
 * reached Cloud Logging. These tests build an application context exactly like the entrypoints do and capture stdout
 * / stderr.
 */
import { Injectable, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ModuleRef } from '@nestjs/core';
import type { ExportRequest } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StorageService } from '../../storage/storage.service';
import type { AnyExportKind } from '../../exports/export-kinds';
import { ExportsProcessorService } from '../../exports/exports-processor.service';
import { createWorkerLogger, WorkerJsonLogger } from './worker-logger';

@Injectable()
class Noop {}
@Module({ providers: [Noop] })
class TinyModule {}

/** Capture everything written to stdout + stderr while `fn` runs (writes are still swallowed, not echoed). */
async function capture(fn: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const o = jest.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never);
  const e = jest.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never);
  try {
    await fn();
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
  return out.join('');
}

function failingProcessor(): ExportsProcessorService {
  const kind: AnyExportKind = {
    kind: 'k',
    label: 'K',
    access: { roles: ['GIFSY_ADMIN'] },
    parseParams: (raw) => raw as Record<string, unknown>,
    isHeavy: () => true,
    describeParams: () => '',
    fileName: () => 'k.xlsx',
    run: async () => {
      throw new Error('relation "redemption_order_pods" does not exist');
    },
  };
  const prisma = {
    $executeRaw: jest.fn(async () => 1),
    exportRequest: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const storage = {
    uploadStream: jest.fn(async (_k: string, s: NodeJS.ReadableStream) => {
      for await (const _c of s) void _c;
      return 'gs://x';
    }),
    deleteFile: jest.fn(async () => undefined),
  };
  return new ExportsProcessorService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
    {} as ModuleRef,
    new Map([[kind.kind, kind]]),
  );
}

const row = (): ExportRequest => {
  const t = new Date();
  return {
    id: 'exp-log', clientId: 'bajaj', requestedById: 'u1', kind: 'k', params: {},
    actor: { role: 'GIFSY_ADMIN', clientId: 'bajaj', assumed: true, gifsyRoleId: null, vendorId: null, name: 'Op' },
    status: 'RUNNING', fileName: null, storagePath: null, sizeBytes: null, rowCount: null, error: null, attempts: 1,
    claimToken: 'tok', heartbeatAt: t, createdAt: t, startedAt: t, finishedAt: null, expiresAt: null, updatedAt: t,
  };
};

describe('worker logger (Cloud Run job entrypoints)', () => {
  afterEach(() => Logger.overrideLogger(new Logger())); // restore Nest's default for other suites in this worker

  it('production: an ExportsProcessorService failure is WRITTEN as one JSON line with severity ERROR + the stack', async () => {
    const text = await capture(async () => {
      const app = await NestFactory.createApplicationContext(TinyModule, { logger: createWorkerLogger({ NODE_ENV: 'production' }) });
      try {
        await failingProcessor().processClaimed(row());
      } finally {
        await app.close();
      }
    });
    const lines = text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = lines.find((l) => String(l.message).includes('export exp-log (k) FAILED'));
    expect(failed).toBeDefined();
    expect(failed).toMatchObject({ severity: 'ERROR', level: 'error', context: 'ExportsProcessorService' });
    expect(String(failed!.message)).toContain('relation "redemption_order_pods" does not exist');
    expect(String(failed!.message)).toContain('at '); // the stack, not just the message
    // Framework lines carry a severity too (INFO), so Cloud Logging shows levels correctly.
    expect(lines.some((l) => l.severity === 'INFO')).toBe(true);
  });

  it('non-production: readable console lines (still written immediately)', async () => {
    const logger = createWorkerLogger({ NODE_ENV: 'development' });
    expect(logger).not.toBeInstanceOf(WorkerJsonLogger);
    const text = await capture(async () => {
      const app = await NestFactory.createApplicationContext(TinyModule, { logger });
      try {
        await failingProcessor().processClaimed(row());
      } finally {
        await app.close();
      }
    });
    expect(text).toContain('export exp-log (k) FAILED');
  });

  it('the OLD setup (bufferLogs, never flushed) wrote NOTHING — the bug this guards against', async () => {
    const text = await capture(async () => {
      const app = await NestFactory.createApplicationContext(TinyModule, { bufferLogs: true });
      try {
        await failingProcessor().processClaimed(row());
      } finally {
        await app.close();
      }
    });
    expect(text).not.toContain('FAILED');
  });
});
