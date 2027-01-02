/**
 * One outlet message as Gifsy sees it, and the ONE rule for "may it be sent again?" (plan §15). Used by the message list, the
 * resend and the claim detail.
 *
 * All messages of one event (say, one send-back) share the start of their `dedupeKey`: `SENT_BACK:<winId>:<event>`; each
 * resend adds `:again:<n>`. Only the newest message of the newest event can be sent again.
 */
import type { MessageDeliveryStatus, Prisma, SpinMessageKind, SpinMessageStatus } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { entryMobile, isCampaignStopped, readDbClock, SPIN_ENTRY_LINKS } from '../core';
import { scrub } from '../play/play-rules';
import type { SpinHold, SpinHolds } from '../play/spin-messenger.service';

export type SpinMessageView = {
  id: string;
  kind: SpinMessageKind;
  status: SpinMessageStatus;
  /** Why it was not sent, or did not arrive. */
  error: string | null;
  phoneMasked: string;
  outletName: string | null;
  entryId: string | null;
  winId: string | null;
  createdAt: Date;
  sentAt: Date | null;
  /** Sending was started. A QUEUED one never tried goes out by itself; a tried one is never sent again by itself. */
  tried: boolean;
  /** Set while it was never tried and cannot go out now, with the plain reason. */
  waitingFor: SpinHold['waitingFor'] | null;
  waitingReason: string | null;
  /** What the provider reported afterwards; null without a receipt. */
  deliveryStatus: MessageDeliveryStatus | null;
  /** A later message for the same event exists. */
  sentAgain: boolean;
  canResend: boolean;
  cannotResendReason: string | null;
};

export const MESSAGE_SELECT = {
  id: true,
  kind: true,
  status: true,
  error: true,
  phoneMasked: true,
  entryId: true,
  winId: true,
  createdAt: true,
  sentAt: true,
  attemptedAt: true,
  receiptId: true,
  dedupeKey: true,
  bodyVarsRef: true,
  campaign: { select: { status: true, endAt: true, closedAt: true } },
  entry: { select: { clientId: true, name: true, mobile: true, outletId: true, ...SPIN_ENTRY_LINKS } },
  win: {
    select: {
      claimStatus: true,
      dispatches: { select: { id: true, outcome: true } },
      messages: { select: { id: true, kind: true, dedupeKey: true, createdAt: true } },
    },
  },
} satisfies Prisma.SpinMessageSelect;
export type SpinMessageIn = Prisma.SpinMessageGetPayload<{ select: typeof MESSAGE_SELECT }>;

type ReceiptDb = Pick<Prisma.TransactionClient, 'messageDeliveryReceipt'>;

/** A send this recent may still be waiting for the provider's answer. */
const SENDING_MS = 60_000;

type Keyed = { id: string; dedupeKey: string | null };
/** The event a message is about, and how many times it was sent again before this one. */
export function eventOf(m: Keyed): { event: string; n: number } {
  const [, event, n] = /^(.*?)(?::again:(\d+))?$/s.exec(m.dedupeKey ?? m.id)!;
  return { event, n: Number(n ?? 0) };
}

export const isSentAgain = (m: SpinMessageIn): boolean => {
  const own = eventOf(m);
  return (m.win?.messages ?? []).some((x) => {
    const e = eventOf(x);
    return e.event === own.event && e.n > own.n;
  });
};

/** `holds` = the messenger's `holdsOf` for this campaign. */
export function waitingOf(m: Pick<SpinMessageIn, 'kind' | 'status' | 'attemptedAt'>, holds: SpinHolds): Pick<SpinMessageView, 'waitingFor' | 'waitingReason'> {
  const hold = m.status === 'QUEUED' && !m.attemptedAt ? holds[m.kind] : undefined;
  return { waitingFor: hold?.waitingFor ?? null, waitingReason: hold?.reason ?? null };
}

/** Null = it may be sent again. */
export function cannotResend(m: SpinMessageIn, now: Date, holds: SpinHolds): string | null {
  if (m.kind === 'OTP') return 'An OTP is sent only when the outlet asks for one.';
  if (m.kind === 'TEST' || !m.win || !m.entry) return 'Only messages about a claim can be sent again.';
  if (isSentAgain(m)) return 'This message was already sent again. Use the newest one.';
  const own = eventOf(m).event;
  if (m.win.messages.some((x) => x.kind === m.kind && x.createdAt > m.createdAt && eventOf(x).event !== own)) return 'There is a newer message of this kind for this claim.';
  if (m.status === 'QUEUED' && !m.attemptedAt) return waitingOf(m, holds).waitingReason ?? 'This message is still waiting and will be sent by itself.';
  if (m.status === 'QUEUED' && now.getTime() - m.attemptedAt!.getTime() < SENDING_MS) return 'This message is being sent right now. Reload in a minute.';

  const { claimStatus } = m.win;
  if (m.kind === 'CLAIM_SUBMITTED') {
    if (claimStatus !== 'SUBMITTED' && claimStatus !== 'CHECKED') return 'The claim is no longer submitted.';
    if (m.win.dispatches.length) return 'A parcel was already sent for this claim.';
  }
  if (m.kind === 'SENT_BACK') {
    if (claimStatus !== 'SENT_BACK') return 'The claim is no longer waiting for a correction.';
    if (isCampaignStopped(m.campaign, now)) return 'The campaign has stopped, so the outlet can no longer correct the details.';
  }
  if (m.kind === 'DISPATCHED') {
    const parcel = m.win.dispatches.find((d) => d.id === dispatchIdOf(m));
    if (!parcel) return 'The parcel was not found.';
    if (parcel.outcome) return 'The parcel is no longer on its way.';
  }
  const phone = entryMobile(m.entry);
  return phone.state === 'BLOCKED' ? phone.reason : null;
}

export const dispatchIdOf = (m: Pick<SpinMessageIn, 'bodyVarsRef'>): string | undefined => (m.bodyVarsRef as { dispatchId?: string } | null)?.dispatchId;

/** One query for all rows of a page. A receipt of another client is never read. */
export async function receiptsOf(db: ReceiptDb, clientId: string, receiptIds: readonly (string | null | undefined)[]) {
  const ids = receiptIds.filter((id): id is string => id != null);
  const receipts = ids.length ? await db.messageDeliveryReceipt.findMany({ where: { id: { in: ids }, clientId }, select: { id: true, status: true, failureReason: true } }) : [];
  return new Map(receipts.map((r) => [r.id, r]));
}

/** `now` = the database clock. */
export async function messageViews(db: ReceiptDb, clientId: string, rows: readonly SpinMessageIn[], now: Date, holds: SpinHolds): Promise<SpinMessageView[]> {
  const byId = await receiptsOf(db, clientId, rows.map((r) => r.receiptId));
  return rows.map((m) => {
    const receipt = m.receiptId ? byId.get(m.receiptId) : undefined;
    const undelivered = receipt?.status === 'FAILED' ? `It did not reach the phone${receipt.failureReason ? `: ${scrub(receipt.failureReason)}` : '.'}` : null;
    const cutOff = m.status === 'QUEUED' && m.attemptedAt && now.getTime() - m.attemptedAt.getTime() >= SENDING_MS;
    const unknown = cutOff ? 'It is not known if this was sent: the server stopped while sending it.' : null;
    const reason = cannotResend(m, now, holds);
    return {
      id: m.id,
      kind: m.kind,
      status: m.status,
      error: m.error ?? undelivered ?? unknown,
      phoneMasked: m.phoneMasked,
      outletName: m.entry?.name ?? null,
      entryId: m.entryId,
      winId: m.winId,
      createdAt: m.createdAt,
      sentAt: m.sentAt,
      tried: m.attemptedAt != null,
      ...waitingOf(m, holds),
      deliveryStatus: receipt?.status ?? null,
      sentAgain: isSentAgain(m),
      canResend: reason === null,
      cannotResendReason: reason,
    };
  });
}

/** Every message about one claim, oldest first. */
export async function claimMessages(
  prisma: Pick<PrismaService, 'spinMessage' | 'messageDeliveryReceipt' | '$queryRaw'>,
  clientId: string,
  winId: string,
  holds: SpinHolds,
): Promise<SpinMessageView[]> {
  const rows = await prisma.spinMessage.findMany({ where: { clientId, winId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: MESSAGE_SELECT });
  return rows.length ? messageViews(prisma, clientId, rows, await readDbClock(prisma), holds) : [];
}
