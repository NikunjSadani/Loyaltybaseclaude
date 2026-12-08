/**
 * One call = the whole payout-tracker pack (rows → summary → workbook + email) from a TrackerInput.
 * Used by the scheduled sender / portal download (product) and by the manual first run.
 */
import { buildRows } from './payout-tracker.rows';
import { buildSummary } from './payout-tracker.summary';
import { writeTrackerWorkbook } from './payout-tracker.excel';
import { renderTrackerEmail } from './payout-tracker.email';
import type { TrackerInput, TrackerRows, TrackerSummary } from './payout-tracker.types';
import type { PaymentFileInfo } from './payout-tracker.excel';

export interface TrackerPack {
  rows: TrackerRows;
  summary: TrackerSummary;
  workbook: Buffer;
  email: { subject: string; html: string; text: string };
  fileName: string;
}

export async function generateTrackerPack(
  input: TrackerInput,
  generatedAt: Date = new Date(),
  /** Only the Compute page's payment file passes it (month-named About / summary wording); the email never does. */
  opts: { paymentFile?: PaymentFileInfo } = {},
): Promise<TrackerPack> {
  const rows = buildRows(input);
  const summary = buildSummary(rows);
  const workbook = await writeTrackerWorkbook(opts.paymentFile ? { ...input, paymentFile: opts.paymentFile } : input, rows, summary, generatedAt);
  const email = renderTrackerEmail(input, summary);
  const safeClient = input.clientName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // The DAILY email's attachment name (owner 2026-12-08: renamed, no -PROVISIONAL suffix). The payment file is named by
  // its export kind (points-compute.kinds.ts trackerFileName), never by this.
  const fileName = `${safeClient}-RLP-BSC-MTD-Tracker-${input.month}.xlsx`;
  return { rows, summary, workbook, email, fileName };
}
