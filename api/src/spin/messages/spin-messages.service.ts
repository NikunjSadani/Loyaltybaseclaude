import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinMessageStatus } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { currentMobileOf, lockSpinRows, readDbClock } from '../core';
import { maskMobile } from '../play/play-rules';
import { SpinMessengerService, type SpinOutletMessageKind } from '../play/spin-messenger.service';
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

  /** `counts` use the same kind and claim, whatever status is chosen. */
  async list(user: JwtPayload, campaignId: string, q: SpinMessageListQueryDto) {
    const clientId = gifsyClientOf(user);
    if (!(await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true } }))) throw new NotFoundException('Campaign not found.');
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    const all: Prisma.SpinMessageWhereInput = { clientId, campaignId, ...(q.kind ? { kind: q.kind } : {}), ...(q.winId ? { winId: q.winId } : {}) };
    const where = { ...all, ...(q.status ? { status: q.status } : {}) };
    const [groups, total, rows, now] = await Promise.all([
      this.prisma.spinMessage.groupBy({ by: ['status'], where: all, _count: { _all: true } }),
      this.prisma.spinMessage.count({ where }),
      this.prisma.spinMessage.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize, select: MESSAGE_SELECT }),
      readDbClock(this.prisma),
    ]);
    const counts: Record<SpinMessageStatus, number> = { QUEUED: 0, SENT: 0, FAILED: 0, NOT_CONFIGURED: 0, INVALID_RECIPIENT: 0 };
    for (const g of groups) counts[g.status] = g._count._all;
    return { items: await messageViews(this.prisma, clientId, rows, now), counts, page, pageSize, total };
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
    // Without a claim there is nothing to lock, and the rule always refuses.
    if (!entryId || !winId) refuseAll([cannotResend(found, new Date()) ?? 'This message cannot be sent again.']);

    const id = await spinWrite(this.prisma, clientId, async (tx) => {
      const { now } = await lockSpinRows(tx, { clientId, campaignId, mode: 'SHARE', entryId, winId });
      const m = await tx.spinMessage.findFirstOrThrow({ where, select: MESSAGE_SELECT });
      const why = cannotResend(m, now);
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
    await this.messenger.deliver(id); // never throws; its outcome is in the answer

    const row = await this.prisma.spinMessage.findFirstOrThrow({ where: { id, clientId }, select: MESSAGE_SELECT });
    return (await messageViews(this.prisma, clientId, [row], await readDbClock(this.prisma)))[0];
  }
}
