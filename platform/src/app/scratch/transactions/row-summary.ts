/**
 * The compact Transactions row (owner 2026-12-07: "this is looking very cluttered … check how earlier it was being
 * shown"): ONE plain status word, ONE marker for things to check, and a delivery note ONLY when a message went wrong.
 * Everything else (cards, per-channel delivery, flags explained, rep, mobile, actions) lives in the opened row. Pure.
 */
import { deliveryCell, progressLabel, riskFlagLabel, type ScratchTxRow } from '@/lib/scratch/reports';

/**
 * One honest word for where the redemption stands. Money states win once EVERY card agrees (all paid → "Paid", all
 * approved → "Approved", all rejected → "Rejected"); a failed payout is said on its own. Anything mixed shows the
 * outlet's progress (the opened row has the per-card approval / payout).
 */
export function rowStatus(row: Pick<ScratchTxRow, 'cards' | 'outletProgress'>): string {
  const cards = row.cards;
  if (cards.length > 0) {
    if (cards.some((c) => c.payoutStatus === 'FAILED')) return 'Payment failed';
    if (cards.every((c) => c.payoutStatus === 'PAID')) return 'Paid';
    if (cards.every((c) => c.approvalStatus === 'REJECTED')) return 'Rejected';
    if (cards.every((c) => c.approvalStatus === 'APPROVED')) return 'Approved';
  }
  return progressLabel(row.outletProgress);
}

/** The single "check this" marker: flags (HO / Gifsy / MIS) and / or not in the uploaded list. null = nothing. */
export function checkMarker(row: Pick<ScratchTxRow, 'flags' | 'inList'>): { label: string; reasons: string[]; short: string[] } | null {
  const flags = row.flags ?? [];
  const reasons = flags.map((f) => `${riskFlagLabel(f.code)}: ${f.message}`);
  const short = flags.map((f) => riskFlagLabel(f.code));
  if (!row.inList) {
    reasons.push('Not in list: the outlet is not in the uploaded outlet list.');
    short.push('not in the outlet list');
  }
  if (reasons.length === 0) return null;
  return { label: flags.length > 0 ? 'Check' : 'Not in list', reasons, short };
}

/**
 * The delivery note — shown ONLY when something went wrong (nothing for sent / delivered / read / untracked):
 * "Message failed" (failed / not delivered / never sent), "No delivery report" (24 h without a report),
 * "No message sent" (none on record). `details` = per-channel reasons (tooltip). null = nothing to say.
 */
export function deliveryAlert(row: Pick<ScratchTxRow, 'delivery' | 'linkHandedOver'>): { label: string; details: string[] } | null {
  if (row.delivery === null) return null; // SALES: no delivery status (owner 2026-12-07)
  if (row.linkHandedOver && row.delivery.length === 0) return null; // handed over by Gifsy — not a delivery problem
  if (row.delivery.length === 0) return { label: 'No message sent', details: ['No link message was recorded for this redemption.'] };
  const problems = row.delivery.filter((d) => d.problem);
  if (problems.length === 0) return null;
  const details = problems.map((d) => `${d.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}: ${deliveryCell(d)}`);
  return { label: problems.every((d) => d.status === 'NO_REPORT') ? 'No delivery report' : 'Message failed', details };
}
