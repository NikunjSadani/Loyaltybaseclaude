/**
 * CREDITED outlet message — the ONE writer (SCRATCH-CARD-MODULE-DESIGN.md §6 rule 5, M9, OQ-6, OQ-17). TENANT-SCOPED.
 *
 * Once per redemption, queued (outbox row, status QUEUED) in the SAME transaction as the change that makes it due:
 *  - a payout import (a card becomes PAID / FAILED), or
 *  - an approval decision (the last PENDING card is decided while the approved cards are already settled).
 * Due = no card PENDING approval, every APPROVED card PAID or FAILED, ≥ 1 PAID (`creditedMessageDue`). Guard =
 * `creditedNotifiedAt` claimed by a conditional UPDATE … WHERE IS NULL, so it can never be queued twice — a card paid
 * after the message went out gets no second message (OQ-17; listed as "paid after the credited message").
 *
 * CALLER CONTRACT: the redemption rows must already be locked FOR UPDATE (sorted by id) in this transaction, so two
 * concurrent writers on different cards of one redemption serialise and the last one sees the settled state.
 * The total in the message body is read from the DB by the messenger at send time (Σ PAID amounts), never a sheet.
 */
import type { Prisma } from '@prisma/client';
import { maskMobile, phoneHashOf } from '../redeem/redeem.rules';
import type { ScratchCampaignSettings } from '../scratch.types';
import { creditedMessageDue } from './payouts.rules';

export interface CreditedQueued {
  messageId: string;
  redemptionId: string;
  ref: string;
  paidCards: number;
  paidPaise: bigint;
}

const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0).split('.')[0] || '0'));

export async function queueCreditedMessages(
  tx: Prisma.TransactionClient,
  args: { clientId: string; campaignId: string; settings: unknown; redemptionIds: string[]; actorUserId: string | null; now?: Date },
): Promise<CreditedQueued[]> {
  const ids = [...new Set(args.redemptionIds)].sort();
  if (!ids.length) return [];
  const now = args.now ?? new Date();
  const states = await tx.$queryRaw<
    { id: string; ref: string; outletMobile: string; notified: boolean; pending: number; approved: number; settled: number; paid: number; paidPaise: bigint | null }[]
  >`
    SELECT r.id, r.ref, r."outletMobile", (r."creditedNotifiedAt" IS NOT NULL) AS notified,
      COUNT(*) FILTER (WHERE c."approvalStatus" = 'PENDING')::int AS pending,
      COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED')::int AS approved,
      COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED' AND c."payoutStatus" IN ('PAID', 'FAILED'))::int AS settled,
      COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED' AND c."payoutStatus" = 'PAID')::int AS paid,
      SUM(c."amountPaise") FILTER (WHERE c."approvalStatus" = 'APPROVED' AND c."payoutStatus" = 'PAID') AS "paidPaise"
    FROM scratch_redemptions r
    JOIN scratch_cards c ON c."redemptionId" = r.id AND c."clientId" = ${args.clientId}
    WHERE r."clientId" = ${args.clientId} AND r."campaignId" = ${args.campaignId} AND r.id = ANY(${ids}::text[])
    GROUP BY r.id
    ORDER BY r.id`;
  const s = args.settings && typeof args.settings === 'object' && !Array.isArray(args.settings) ? (args.settings as ScratchCampaignSettings) : {};
  const tpl = s.whatsapp?.credited?.templateName ?? null;
  const out: CreditedQueued[] = [];
  for (const st of states) {
    const state = { pending: num(st.pending), approved: num(st.approved), settled: num(st.settled), paid: num(st.paid), notified: st.notified };
    if (!creditedMessageDue(state)) continue;
    const claimed = await tx.scratchRedemption.updateMany({
      where: { id: st.id, clientId: args.clientId, creditedNotifiedAt: null },
      data: { creditedNotifiedAt: now },
    });
    if (claimed.count !== 1) continue;
    const paidPaise = big(st.paidPaise);
    const m = await tx.scratchMessage.create({
      data: {
        clientId: args.clientId,
        campaignId: args.campaignId,
        redemptionId: st.id,
        kind: 'CREDITED',
        channel: 'WHATSAPP',
        phoneMasked: maskMobile(st.outletMobile),
        phoneHash: phoneHashOf(st.outletMobile),
        templateRef: tpl,
        bodyVarsRef: { redemptionId: st.id, kind: 'credited', paidCards: state.paid, paidTotalPaise: paidPaise.toString() },
        status: 'QUEUED',
        triggeredByUserId: args.actorUserId,
      },
      select: { id: true },
    });
    out.push({ messageId: m.id, redemptionId: st.id, ref: st.ref, paidCards: state.paid, paidPaise });
  }
  return out;
}
