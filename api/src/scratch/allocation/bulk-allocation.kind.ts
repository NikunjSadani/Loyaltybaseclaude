/**
 * Export kind `scratch-bulk-allocation` — the BACKGROUND run of a bulk allocation from the pool (owner 2026-12-08).
 * TENANT-SCOPED (ctx.clientId = the brand). Always heavy: it runs only in the Downloads worker (or EXPORTS_RUNNER=inline
 * locally). Only the Allocate page's confirm queues it (with a server-issued run TICKET); a request made through the
 * generic POST admin/exports with invented / re-used params is refused by the run (ExportRefusedException — shown as
 * written on Downloads; nothing allocated). Result workbook (cells formula-safe via the stream writer):
 *   Summary        — campaign, file, result, counts, stop reason;
 *   Allocated      — every row allocated (now, or by an earlier run of this file);
 *   Not allocated  — every row not allocated, with the reason.
 */
import type { AnyExportKind, ExportKindDef, ExportRunContext } from '../../exports/export-kinds';
import type { XlsxStreamWriter } from '../../common/xlsx-stream';
import { JsonSheet } from '../../exports/kinds/batch2/kind-support';
import { formatDateIST, istDateKey } from '../../common/ist-date';
import { ScratchBulkAllocationService, type BulkRunResult } from './bulk-allocation.service';
import { parseBulkAllocationParams, SCRATCH_BULK_ALLOCATION_KIND, type ScratchBulkAllocationParams } from './bulk-allocation.contract';

const RESULT_WORDS = { DONE: 'Done', STOPPED: 'Stopped part-way — the rest was NOT allocated (preview the same file again to continue)', QUEUED: 'Not started', RUNNING: 'Running', NOT_STARTED: 'Not started' } as const;

/** Write the result workbook; returns the number of ROW lines (Allocated + Not allocated). Exported for the tests. */
export async function writeBulkAllocationWorkbook(r: BulkRunResult, out: XlsxStreamWriter, now: Date): Promise<number> {
  const sum = new JsonSheet(out, 'Summary');
  const S = (Item: string, Value: string | number) => sum.add({ Item, Value });
  await S('Campaign', `${r.campaign.code} — ${r.campaign.name}`);
  await S('File', r.fileName);
  await S('Run on', formatDateIST(now));
  await S('Result', RESULT_WORDS[r.state]);
  if (r.generation > 0) await S('Allocated again on purpose', `Yes (allocation ${r.generation + 1} of this file)`);
  await S('Rows in file', r.rowsInFile);
  await S('Rows allocated now', r.allocatedNow);
  await S('Cards allocated now', r.cardsAllocatedNow);
  await S('Rows allocated by an earlier run of this file (not again)', r.alreadyDone);
  await S('Rows not allocated', r.notAppliedTotal);
  if (r.notAppliedTotal > r.notApplied.length) {
    await S('Not-allocated list', `List truncated — the first ${r.notApplied.length.toLocaleString('en-IN')} rows are below; ${(r.notAppliedTotal - r.notApplied.length).toLocaleString('en-IN')} more were not kept (preview the same file again to see every row).`);
  }
  if (r.stoppedReason) await S('Stopped because', r.stoppedReason);
  await sum.end();
  let rows = 0;
  const ap = new JsonSheet(out, 'Allocated');
  for (const a of r.applied) {
    await ap.add({
      Row: a.rowNumber,
      'Employee ID': a.employeeCode,
      'Employee name': a.employeeName ?? '',
      Club: a.clubName,
      'Number of cards': a.count,
      When: a.earlier ? 'By an earlier run of this file (not again)' : 'This run',
    });
  }
  rows += await ap.end();
  const na = new JsonSheet(out, 'Not allocated');
  for (const x of r.notApplied) {
    await na.add({ Row: x.rowNumber, 'Employee ID': x.employeeCode, 'Employee name': x.employeeName ?? '', Club: x.clubName, 'Number of cards': x.count ?? '', 'Why not allocated': x.reason });
  }
  rows += await na.end();
  return rows;
}

async function run(ctx: ExportRunContext, p: ScratchBulkAllocationParams, out: XlsxStreamWriter): Promise<{ rowCount: number }> {
  const svc = ctx.moduleRef.get(ScratchBulkAllocationService, { strict: false });
  const r = await svc.runBackground(ctx.user, ctx.clientId, p, ctx.requestId, ctx.claimToken);
  return { rowCount: await writeBulkAllocationWorkbook(r, out, new Date()) };
}

export const SCRATCH_BULK_ALLOCATION_EXPORT_KIND: ExportKindDef<ScratchBulkAllocationParams> = {
  kind: SCRATCH_BULK_ALLOCATION_KIND,
  label: 'Scratch bulk allocation result',
  // Pool operators (CLIENT_ADMIN + assumed GIFSY_ADMIN — re-checked by parseParams and the run). No permission is set,
  // so GIFSY_STAFF never passes the roles floor.
  access: { roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  parseParams: parseBulkAllocationParams,
  isHeavy: () => true,
  describeParams: (p) => [p.campaignCode, p.fileName].filter(Boolean).join(' · '),
  fileName: (p, now) => `scratch-bulk-allocation-result-${(p.campaignCode || 'campaign').replace(/[^A-Za-z0-9-]/g, '')}-${istDateKey(now)}.xlsx`,
  run,
};

/** Registered in exports/kinds/index.ts. */
export const SCRATCH_BULK_ALLOCATION_EXPORT_KINDS: readonly AnyExportKind[] = [SCRATCH_BULK_ALLOCATION_EXPORT_KIND];
