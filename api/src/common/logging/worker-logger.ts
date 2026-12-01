/**
 * The Nest logger for the Cloud Run JOB entrypoints (exports/worker.main.ts, sales-import/worker.main.ts,
 * sales-import/oneoff/sales-history-trim.main.ts).
 *
 * WHY: those entrypoints created their app context with `{ bufferLogs: true }` but never called `useLogger` /
 * `flushLogs`, so EVERY Nest `Logger` line in a job (e.g. "export X FAILED: <stack>") was buffered forever and never
 * written — a failed export left no trace in Cloud Logging (found 2026-12-01). The jobs now pass this logger as the
 * context's `logger` option, so lines are written as they happen (nothing to buffer, nothing to forget to flush).
 *
 * Output matches the API's nestjs-pino stream (common/logging/logger.config.ts): in production one JSON object per line
 * with the text under `message` and Cloud Logging's `severity` (INFO / WARNING / ERROR …), so levels surface in GCP;
 * elsewhere Nest's normal readable console lines.
 */
import { ConsoleLogger, type LogLevel } from '@nestjs/common';

const SEVERITY: Record<LogLevel, string> = {
  log: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
  debug: 'DEBUG',
  verbose: 'DEBUG',
};

/** ConsoleLogger in JSON mode, plus the `severity` field Cloud Logging reads. */
export class WorkerJsonLogger extends ConsoleLogger {
  constructor() {
    super({ json: true, colors: false });
  }

  protected override getJsonLogObject(
    message: unknown,
    options: { context: string; logLevel: LogLevel; writeStreamType?: 'stdout' | 'stderr'; errorStack?: unknown },
  ) {
    return { severity: SEVERITY[options.logLevel] ?? 'DEFAULT', ...super.getJsonLogObject(message, options) };
  }
}

/** The logger a job's application context must use (JSON + severity in production, readable lines elsewhere). */
export function createWorkerLogger(env: NodeJS.ProcessEnv = process.env): ConsoleLogger {
  return env.NODE_ENV === 'production' ? new WorkerJsonLogger() : new ConsoleLogger();
}
