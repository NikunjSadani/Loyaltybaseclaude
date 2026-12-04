/**
 * Export kind `scratch-payout-apply` — the BACKGROUND apply of a scratch payout RESULT file (owner 2026-12-03;
 * SCRATCH-CARD-MODULE-DESIGN.md §5.2a "As built"). TENANT-SCOPED (ctx.clientId = the assumed brand). Always heavy: it
 * runs only in the Downloads worker (or EXPORTS_RUNNER=inline locally), never as an instant download.
 *
 * Only the Payments confirm queues it (with a server-issued apply TICKET); a request made through the generic
 * POST admin/exports with invented or re-used params is refused by the run (ExportRefusedException — shown as written on
 * Downloads; nothing applied). The run applies the parts exactly as the in-request confirm did
 * (ScratchPayoutsService.runBackgroundApply → applyImport / applyPart) and writes the RESULT workbook:
 *   Summary      — file, rows, parts saved / failed, applied counts, 194R lines, CREDITED, dates summary + warnings,
 *                  voided-outside;
 *   Applied      — every row applied (action, amount, UTR, paid on, reason, notes);
 *   Not applied  — every row not applied (refused / already done / no status / part not saved) with the reason, the part
 *                  and whether THIS card stopped its part (the Q6 error report).
 * Cells go through the stream writer (formula-safe).
 */
import { ScratchPayoutsService, type PayoutApplyRunResult } from './scratch-payouts.service';
import {
  SCRATCH_PAYOUT_APPLY_KIND,
  parsePayoutApplyParams,
  type ScratchPayoutApplyParams,
} from './scratch-payout-apply.contract';
import type { AnyExportKind, ExportKindDef, ExportRunContext } from '../../exports/export-kinds';
import type { XlsxStreamWriter } from '../../common/xlsx-stream';
import { JsonSheet } from '../../exports/kinds/batch2/kind-support';
import { formatDateIST, istDateKey } from '../../common/ist-date';
import { paiseToRupees } from '../../common/money';

const ACTION_WORDS = { PAY: 'Paid', FAIL: 'Failed', RETURN: 'Bank return (paid → failed)', CORRECT: 'Correction (failed → paid)' } as const;
const KIND_WORDS: Record<string, string> = {
  REFUSED: 'Refused',
  ALREADY_DONE: 'Already done',
  NO_STATUS: 'No status (left as it is)',
  NOT_LISTED: 'Not applied',
};
const rupees = (p: bigint | number) => paiseToRupees(p);

/** Write the result workbook for one run; returns the number of CARD rows (Applied + Not applied). Exported for the tests. */
export async function writePayoutApplyWorkbook(r: PayoutApplyRunResult, out: XlsxStreamWriter, now: Date): Promise<number> {
  const b = r.body;
  const sum = new JsonSheet(out, 'Summary');
  const S = (Item: string, Value: string | number) => sum.add({ Item, Value });
  await S('Campaign', `${r.campaign.code} — ${r.campaign.name}`);
  await S('File', r.fileName);
  await S('Applied on', formatDateIST(now));
  await S('Result', r.stopped ? 'Stopped part-way — the rest was NOT applied (upload the same file again)' : b.partsFailed ? 'Done — some parts could not be saved' : 'Done');
  await S('Rows in file', b.rowsInFile);
  await S('Uploaded before', b.alreadyImported ? 'Yes — rows applied then are "already done"' : 'No');
  await S('Parts', b.partsTotal ?? b.parts.length);
  await S('Parts saved', b.parts.filter((p) => p.ok).length);
  await S('Parts not saved', b.partsFailed);
  await S('Cards paid (incl. corrections)', b.paid);
  await S('Amount paid (₹)', rupees(b.paidPaise));
  await S('Corrections failed → paid', b.corrected);
  await S('Cards failed', b.failed);
  await S('Amount failed (₹)', rupees(b.failedPaise));
  await S('Bank returns', b.returned);
  await S('Amount returned (₹)', rupees(b.returnedPaise));
  await S('Already done', b.alreadyDone);
  await S('Refused', b.refused);
  await S('Not applied (part not saved / stopped)', b.notApplied);
  await S('No status', b.noStatus);
  await S('Outlets getting the "credited" WhatsApp', b.creditedQueued);
  await S('Payment files fully reconciled', b.reconciled.join(', ') || '—');
  await S('Paid after the "credited" message', b.paidAfterCreditedTotal ?? b.paidAfterCredited.length);
  await S('194R voided-outside cards flagged', b.voidedOutsideFlagged);
  if (b.voidedOutsideError) await S('194R voided-outside check', b.voidedOutsideError);
  if (b.partsNote) await S('Parts', b.partsNote);
  for (const line of b.tdsNotes) await S('194R', line);
  for (const d of r.dates.byDay) await S(`Paid on ${d.day}`, `${d.cards} cards (₹${rupees(d.amountPaise)})`);
  for (const f of r.dates.byFy) await S(`Financial year ${f.fy}`, `${f.cards} cards (₹${rupees(f.amountPaise)})`);
  for (const w of r.dates.warnings) await S('Date warning', w.text);
  for (const p of b.parts.filter((x) => !x.ok)) {
    await S(`Part ${p.part} not saved`, `${p.error ?? 'error'}${p.problems.length ? ` — ${p.problems.map((x) => `${x.cardNumber}${x.rowNumber != null ? ` (row ${x.rowNumber})` : ''}: ${x.reason}`).join('; ')}` : ''}`);
  }
  await sum.end();
  // Downloads shows this as the file's "Rows": count only CARD rows (Applied + Not applied), never the Summary
  // sheet's lines — a one-card result showed "28 rows" (staging screen pass 2026-12-04).
  let rows = 0;

  const ap = new JsonSheet(out, 'Applied');
  for (const a of [...r.applied].sort((x, y) => x.rowNumber - y.rowNumber)) {
    await ap.add({
      Row: a.rowNumber,
      'Card number': a.cardNumber,
      'Redemption ref': a.ref,
      'Export code': a.exportCode,
      Result: ACTION_WORDS[a.action],
      'Amount (₹)': rupees(a.amountPaise),
      UTR: a.utr ?? '',
      'Paid on': a.paidDay ?? '',
      Reason: a.reason ?? '',
      Notes: a.notes.join(' '),
    });
  }
  rows += await ap.end();

  const na = new JsonSheet(out, 'Not applied');
  for (const s of r.notApplied) {
    const x = s as { rowNumber: number; cardNumber: string; kind: string; reason: string; ref?: string; status?: string; code?: string; part?: number; problemCard?: boolean };
    await na.add({
      Row: x.rowNumber,
      'Card number': x.cardNumber,
      'Redemption ref': x.ref ?? '',
      'Status in file': x.status ?? '',
      Result: x.code === 'PART_FAILED' ? 'Not applied — part not saved' : (KIND_WORDS[x.kind] ?? x.kind),
      Part: x.part ?? '',
      'This card stopped its part': x.code === 'PART_FAILED' ? (x.problemCard ? 'Yes' : 'No') : '',
      Reason: x.reason,
    });
  }
  rows += await na.end();
  return rows;
}

async function run(ctx: ExportRunContext, p: ScratchPayoutApplyParams, out: XlsxStreamWriter): Promise<{ rowCount: number }> {
  const svc = ctx.moduleRef.get(ScratchPayoutsService, { strict: false });
  const r = await svc.runBackgroundApply(ctx.user, ctx.clientId, p, ctx.requestId);
  return { rowCount: await writePayoutApplyWorkbook(r, out, new Date()) };
}

export const SCRATCH_PAYOUT_APPLY_EXPORT_KIND: ExportKindDef<ScratchPayoutApplyParams> = {
  kind: SCRATCH_PAYOUT_APPLY_KIND,
  label: 'Scratch payout result',
  // Assumed GIFSY_ADMIN only (re-checked by parseParams and the run); GIFSY_STAFF / brand roles never.
  access: { roles: ['GIFSY_ADMIN'] },
  parseParams: parsePayoutApplyParams,
  isHeavy: () => true,
  describeParams: (p) => [p.campaignCode, p.fileName].filter(Boolean).join(' · '),
  fileName: (p, now) => `scratch-payout-result-${(p.campaignCode || 'campaign').replace(/[^A-Za-z0-9-]/g, '')}-${istDateKey(now)}.xlsx`,
  run,
};

/** The scratch module's export kinds (registered in exports/kinds/index.ts). */
export const SCRATCH_EXPORT_KINDS: readonly AnyExportKind[] = [SCRATCH_PAYOUT_APPLY_EXPORT_KIND];
