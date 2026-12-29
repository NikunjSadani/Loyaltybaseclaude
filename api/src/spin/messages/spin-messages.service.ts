import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type SpinMessageStatus } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { currentMobileOf, lockSpinRows, readDbClock } from '../core';
import { maskMobile } from '../play/play-rules';
import { SpinMessengerService, WAITING, type SpinOutletMessageKind } from '../play/spin-messenger.service';
import { gifsyClientOf, needsConfirmation, refuseAll, spinChangeRow, spinWrite } from '../setup/spin-write';
import type { SpinMessageListQueryDto, SpinResendDto } from './dto/spin-messages.dto';
import { cannotResend, dispatchIdOf, eventOf, MESSAGE_SELECT, messageViews, type SpinMessageView } from './message-row';

/** What was sent to outlets, and sending it again (plan §15). Gifsy admin only. */
@Injectable()
export class SpinMessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messenger: SpinMessengerService,
  ) {}

  private async campaign(clientId: string, id: string) {
    const c = await this.prisma.spinCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  /**
   * Sends what still waits, for example after a large delivery file. The caller repeats it while `waiting` is above 0. Two
   * callers at once share the work: every message is taken by one of them.
   *
   * What cannot go out now (no template, no WhatsApp, MSG91 refuses everything) stays waiting, because a try would end it and
   * each would have to be sent again by hand. `leftReason` says why, also when nothing could be sent.
   * `stopped` = MSG91 keeps failing and nothing else can go: do not call again.
   */
  async sendWaiting(user: JwtPayload, campaignId: string) {
    const clientId = gifsyClientOf(user);
    const campaign = await this.campaign(clientId, campaignId);
    const done = await this.messenger.sendWaiting(clientId, campaignId, [...WAITING.kind.in]);
    const groups = await this.prisma.spinMessage.groupBy({ by: ['kind'], where: { clientId, campaignId, ...WAITING }, orderBy: { kind: 'asc' }, _count: { _all: true } });
    const left = groups.map((g) => ({ kind: g.kind as SpinOutletMessageKind, n: g._count._all }));
    return { ...done, waiting: left.reduce((sum, g) => sum + g.n, 0), ...(left.length ? await this.messenger.whyLeft(campaign, left) : { leftReason: null, stopped: false }) };
  }

  /**
   * `counts` use the same kind and claim, whatever status is chosen. `notDelivered` is a part of SENT; `waiting` (never tried)
   * and `notConfirmed` (tried, no result) make up QUEUED.
   */
  async list(user: JwtPayload, campaignId: string, q: SpinMessageListQueryDto) {
    const clientId = gifsyClientOf(user);
    this.messenger.sweep('if due');
    const campaign = await this.campaign(clientId, campaignId);
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    const all: Prisma.SpinMessageWhereInput = { clientId, campaignId, ...(q.kind ? { kind: q.kind } : {}), ...(q.winId ? { winId: q.winId } : {}) };
    const where: Prisma.SpinMessageWhereInput = { ...all, ...(q.status ? { status: q.status } : {}), ...(q.tried ? { attemptedAt: q.tried === 'true' ? { not: null } : null } : {}) };
    const skip = (page - 1) * pageSize;
    const lost = await this.prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n ${notDelivered(all)}`;
    const lostOnly = q.delivery === 'FAILED';
    // Which messages are on this page is decided in SQL, because the receipt is in another table.
    const lostIds = lostOnly
      ? await this.prisma.$queryRaw<{ id: string }[]>`SELECT m.id ${notDelivered(where)} ORDER BY m."createdAt" DESC, m.id DESC LIMIT ${pageSize} OFFSET ${skip}`
      : [];
    const [waiting, groups, total, rows, now] = await Promise.all([
      this.prisma.spinMessage.count({ where: { AND: [all, WAITING] } }),
      this.prisma.spinMessage.groupBy({ by: ['status'], where: all, _count: { _all: true } }),
      lostOnly ? ((q.status && q.status !== 'SENT') || q.tried === 'false' ? 0 : lost[0].n) : this.prisma.spinMessage.count({ where }),
      this.prisma.spinMessage.findMany({
        where: lostOnly ? { AND: [where, { id: { in: lostIds.map((r) => r.id) } }] } : where,
        skip: lostOnly ? 0 : skip,
        take: pageSize,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: MESSAGE_SELECT,
      }),
      readDbClock(this.prisma),
    ]);
    const counts: Record<SpinMessageStatus | 'notDelivered' | 'waiting' | 'notConfirmed', number> = { QUEUED: 0, SENT: 0, FAILED: 0, NOT_CONFIGURED: 0, INVALID_RECIPIENT: 0, notDelivered: lost[0].n, waiting, notConfirmed: 0 };
    for (const g of groups) counts[g.status] = g._count._all;
    counts.notConfirmed = Math.max(0, counts.QUEUED - waiting); // counted a moment apart
    return { items: await messageViews(this.prisma, clientId, rows, now, await this.messenger.holdsOf(campaign)), counts, page, pageSize, total };
  }

  /**
   * A new row for the same event, to the mobile the outlet uses now. The rule is checked under the claim's lock, where the
   * first of two clicks has already made the newer message, so the second is refused.
   */
  async resend(user: JwtPayload, campaignId: string, messageId: string, dto: SpinResendDto): Promise<SpinMessageView> {
    const clientId = gifsyClientOf(user);
    const where = { id: messageId, clientId, campaignId };
    const found = await this.prisma.spinMessage.findFirst({ where, select: MESSAGE_SELECT });
    if (!found) throw new NotFoundException('Message not found.');
    const { entryId, winId } = found;
    const holds = await this.messenger.holdsOf(await this.campaign(clientId, campaignId));
    // Without a claim there is nothing to lock, and the rule always refuses.
    if (!entryId || !winId) refuseAll([cannotResend(found, new Date(), holds) ?? 'This message cannot be sent again.']);

    const id = await spinWrite(this.prisma, clientId, async (tx) => {
      const { now } = await lockSpinRows(tx, { clientId, campaignId, mode: 'SHARE', entryId, winId });
      const m = await tx.spinMessage.findFirstOrThrow({ where, select: MESSAGE_SELECT });
      const why = cannotResend(m, now, holds);
      if (why) refuseAll([why]);
      if (m.status === 'QUEUED' && dto.confirm !== true) {
        needsConfirmation('The server stopped while sending this message, so the outlet may already have it. Send it again?', 'confirm');
      }
      const mobile = currentMobileOf(m.entry!)!; // blocked = refused above
      const { event, n } = eventOf(m);
      const kind = m.kind as SpinOutletMessageKind;
      const newId = await this.messenger.queue(tx, {
        kind,
        clientId,
        campaignId,
        entryId,
        winId,
        eventId: `${event.slice(`${kind}:${winId}:`.length)}:again:${n + 1}`,
        mobile,
        dispatchId: dispatchIdOf(m),
        byUserId: user.sub,
      });
      await tx.spinChange.create({
        data: { ...spinChangeRow(user, campaignId, { action: 'MESSAGE_RESEND', entityType: 'WIN', entityId: winId, after: { messageKind: kind, sentTo: maskMobile(mobile) } }), winId },
        select: { id: true },
      });
      return newId;
    });
    await this.messenger.deliver(id); // never throws; its outcome, or why it waits, is in the answer

    const row = await this.prisma.spinMessage.findFirstOrThrow({ where: { id, clientId }, select: MESSAGE_SELECT });
    return (await messageViews(this.prisma, clientId, [row], await readDbClock(this.prisma), await this.messenger.holdsOf(await this.campaign(clientId, campaignId))))[0];
  }
}

/** FROM and WHERE of the messages that were sent, but whose receipt says they did not arrive. */
const notDelivered = (q: { clientId?: unknown; campaignId?: unknown; kind?: unknown; winId?: unknown; status?: unknown }): Prisma.Sql => Prisma.sql`
  FROM spin_messages m
  JOIN message_delivery_receipts r ON r.id = m."receiptId" AND r."clientId" = m."clientId"
 WHERE m."clientId" = ${q.clientId} AND m."campaignId" = ${q.campaignId} AND m.status = 'SENT' AND r.status = 'FAILED'
   ${q.status ? Prisma.sql`AND m.status::text = ${q.status}` : Prisma.empty}
   ${q.kind ? Prisma.sql`AND m.kind::text = ${q.kind}` : Prisma.empty}
   ${q.winId ? Prisma.sql`AND m."winId" = ${q.winId}` : Prisma.empty}`;
