import { Injectable, NotFoundException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { checkReplacementUnit, countUnchosenByTier, readDbClock, type RuleCheck } from '../core';
import { claimMessages, receiptsOf } from '../messages/message-row';
import { SpinMessengerService } from '../play/spin-messenger.service';
import { SpinPanService } from '../play/spin-pan.service';
import { gifsyClientOf } from '../setup/spin-write';
import { CLAIM_DETAIL_SELECT, checkEditable, claimDetail, holdsKycPan, type ClaimDetail, type ClaimDetailIn } from './claim-rows';

/** The full claim as a Gifsy admin sees it (plan §15). Every claim and delivery write answers with it, read after the commit. */
@Injectable()
export class SpinClaimDetailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pan: SpinPanService,
    private readonly messenger: SpinMessengerService,
  ) {}

  async detail(user: JwtPayload, campaignId: string, winId: string): Promise<ClaimDetail> {
    const clientId = gifsyClientOf(user);
    const now = await readDbClock(this.prisma);
    const win = await this.prisma.spinWin.findFirst({ where: { id: winId, campaignId, clientId }, select: CLAIM_DETAIL_SELECT });
    if (!win) throw new NotFoundException('Claim not found.');
    // By id only: a Gifsy admin's own login is not in this client.
    const ids = [win.checkedById, win.detailsEnteredById].filter((id): id is string => id != null);
    const people = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
    const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? null;
    const kyc = checkEditable(win, now).ok ? await this.pan.usablePan(this.prisma, clientId, win.entry.outletId) : null;
    const holds = await this.messenger.holdsOf(win.campaign);
    return claimDetail(win, now, {
      nameOf,
      holds,
      messages: await claimMessages(this.prisma, clientId, winId, holds),
      receipts: await receiptsOf(this.prisma, clientId, win.messages.map((m) => m.receiptId)),
      kycPan: kyc != null && !holdsKycPan(win, kyc),
      anotherUnit: await this.anotherUnit(clientId, win, now),
    });
  }

  /** Plain reads, for the screen. The dispatch itself asks the same rule again under its locks. */
  private async anotherUnit(clientId: string, w: ClaimDetailIn, now: Date): Promise<RuleCheck<object> | null> {
    if (w.fulfilmentStatus !== 'FAILED' || w.dispatches.at(-1)?.failedParcel !== 'LOST' || !w.prizeId) return null;
    const { campaignId, tierId, prizeId } = w;
    const prizes = await this.prisma.spinPrize.findMany({ where: { clientId, campaignId, tierId } });
    const unchosen = await countUnchosenByTier(this.prisma, { clientId, campaignId, tierId, now });
    return checkReplacementUnit({ prizes, prizeId, unchosen: unchosen.get(tierId) ?? 0 });
  }
}
