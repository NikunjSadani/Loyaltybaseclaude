/**
 * Scratch cards — per-card 194R status at READ time (WP-B5b; SCRATCH-CARD-MODULE-DESIGN.md §6A.6 Loudness, §11 OQ-18 A).
 * TENANT-SCOPED: every query filters cards AND register rows by clientId. Read-only (never writes from a GET).
 *
 * VOIDED_OUTSIDE = a card still PAID whose register row was voided in Off-portal payments (outside the scratch module)
 * — detected by joining the card's offPortalPaymentId to the register row; shown as "194R row voided outside scratch: N"
 * on the payments screen and in the history report (OQ-18 A: flag only, fixed by hand).
 */
import { Prisma } from '@prisma/client';
import { SCRATCH_TDS_STATUS_TEXT, scratchTdsStatusOf, voidedOutsideText, type ScratchTdsStatus } from './scratch-tds.rules';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;
const LIST_MAX = 200;
const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));

interface RawRow {
  cardId: string;
  cardNumber: string;
  ref: string | null;
  outletCode: string | null;
  amountPaise: bigint | null;
  payout: string;
  offPortalPaymentId: string | null;
  registerVoidedAt: Date | null;
  registerVoidReason: string | null;
  tdsRecordedAt: Date | null;
  tdsVoidedAt: Date | null;
  lastVoidKind: string | null;
}

const rowSql = (clientId: string, where: Prisma.Sql) => Prisma.sql`
  SELECT c.id AS "cardId", c."cardNumber", r.ref, o."outletCode", c."amountPaise", c."payoutStatus"::text AS payout,
    c."offPortalPaymentId", p."voidedAt" AS "registerVoidedAt", p."voidReason" AS "registerVoidReason",
    c."tdsRecordedAt", c."tdsVoidedAt", ev.kind AS "lastVoidKind"
  FROM scratch_cards c
  LEFT JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
  LEFT JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
  LEFT JOIN off_portal_payments p ON p.id = c."offPortalPaymentId" AND p."clientId" = ${clientId}
  LEFT JOIN LATERAL (
    SELECT e.kind::text AS kind FROM scratch_tds_events e
    WHERE e."cardId" = c.id AND e."clientId" = ${clientId} AND e.kind IN ('VOIDED', 'ALREADY_VOIDED')
    ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1
  ) ev ON c."tdsVoidedAt" IS NOT NULL AND c."offPortalPaymentId" IS NULL
  WHERE c."clientId" = ${clientId} AND ${where}`;

export interface ScratchTdsCardStatus {
  cardId: string;
  status: ScratchTdsStatus;
  text: string;
}

const statusOf = (r: RawRow): ScratchTdsStatus =>
  scratchTdsStatusOf({ payoutStatus: r.payout, offPortalPaymentId: r.offPortalPaymentId, registerVoidedAt: r.registerVoidedAt, tdsVoidedAt: r.tdsVoidedAt, lastVoidKind: r.lastVoidKind });

/** Status per card for these card ids (history report batches). */
export async function scratchTdsStatusFor(db: Db, clientId: string, cardIds: string[]): Promise<Map<string, ScratchTdsCardStatus>> {
  const out = new Map<string, ScratchTdsCardStatus>();
  const uniq = [...new Set(cardIds)];
  for (let i = 0; i < uniq.length; i += 5_000) {
    const part = uniq.slice(i, i + 5_000);
    const rows = await db.$queryRaw<RawRow[]>(rowSql(clientId, Prisma.sql`c.id = ANY(${part}::text[])`));
    for (const r of rows) {
      const s = statusOf(r);
      out.set(r.cardId, { cardId: r.cardId, status: s, text: SCRATCH_TDS_STATUS_TEXT[s] });
    }
  }
  return out;
}

export interface ScratchTdsSummary {
  counts: Record<ScratchTdsStatus, { cards: number; amountPaise: number }>;
  voidedOutsideNote: string | null;
  /** Cards needing attention first (voided outside, paid-not-recorded, live-not-paid), then every other 194R state. */
  cards: Array<{
    cardId: string;
    cardNumber: string;
    ref: string | null;
    outletCode: string | null;
    amountPaise: number;
    status: ScratchTdsStatus;
    text: string;
    recordedAt: Date | null;
    voidedAt: Date | null;
    registerVoidReason: string | null;
  }>;
  cardsTruncated: boolean;
}

const ATTENTION: ScratchTdsStatus[] = ['VOIDED_OUTSIDE', 'PAID_NOT_RECORDED', 'LIVE_NOT_PAID'];

/** The payments screen's 194R block for one campaign (issued + approved cards). */
export async function scratchTdsSummary(db: Db, clientId: string, campaignId: string): Promise<ScratchTdsSummary> {
  const rows = await db.$queryRaw<RawRow[]>(
    rowSql(clientId, Prisma.sql`c."campaignId" = ${campaignId} AND c.status = 'ISSUED' AND (c."approvalStatus" = 'APPROVED' OR c."offPortalPaymentId" IS NOT NULL OR c."tdsRecordedAt" IS NOT NULL)`),
  );
  const zero = () => ({ cards: 0, amountPaise: 0 });
  const counts = Object.fromEntries((Object.keys(SCRATCH_TDS_STATUS_TEXT) as ScratchTdsStatus[]).map((k) => [k, zero()])) as ScratchTdsSummary['counts'];
  const listed: ScratchTdsSummary['cards'] = [];
  for (const r of rows) {
    const s = statusOf(r);
    counts[s].cards += 1;
    counts[s].amountPaise += num(r.amountPaise);
    if (s === 'NOT_PAID') continue;
    listed.push({
      cardId: r.cardId,
      cardNumber: r.cardNumber,
      ref: r.ref,
      outletCode: r.outletCode,
      amountPaise: num(r.amountPaise),
      status: s,
      text: SCRATCH_TDS_STATUS_TEXT[s],
      recordedAt: r.tdsRecordedAt,
      voidedAt: s === 'VOIDED_OUTSIDE' ? r.registerVoidedAt : r.tdsVoidedAt,
      registerVoidReason: s === 'VOIDED_OUTSIDE' ? r.registerVoidReason : null,
    });
  }
  const rank = (s: ScratchTdsStatus) => (ATTENTION.includes(s) ? ATTENTION.indexOf(s) : ATTENTION.length);
  listed.sort((a, b) => rank(a.status) - rank(b.status) || a.cardNumber.localeCompare(b.cardNumber));
  const outside = counts.VOIDED_OUTSIDE.cards;
  return {
    counts,
    voidedOutsideNote: outside ? voidedOutsideText(outside) : null,
    cards: listed.slice(0, LIST_MAX),
    cardsTruncated: listed.length > LIST_MAX,
  };
}
