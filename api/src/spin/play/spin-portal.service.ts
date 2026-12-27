import { HttpStatus, Injectable } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { resolveActivePartnerId } from '../../common/partner-group.helper';
import { PrismaService } from '../../prisma/prisma.service';
import { currentMobileOf, SPIN_ENTRY_LINKS, effectiveCampaignState, normaliseSpinMobile, readDbClock } from '../core';
import { outletSummaries } from './outlet-summary';
import { campaignNotFound, campaignView, outletNotFound, SpinRefusal, type SpinCampaignView } from './play-rules';
import { wheelSwitches, type SpinActor } from './spin-actor';

type PortalActor = Extract<SpinActor, { door: 'PORTAL' }>;
export const SPIN_PARTNER_ROLES = ['SSS', 'WHOLESALER', 'SUB_STOCKIST'] as const;

/** The portal door: a signed-in partner (SPIN-WHEEL-MODULE-PLAN.md §4.3). */
@Injectable()
export class SpinPortalService {
  constructor(private readonly prisma: PrismaService) {}

  /** Who is acting. The x-active-partner-id header is only a wish; `resolveActivePartnerId` decides. */
  async actorFor(user: JwtPayload, requestedPartnerId?: string): Promise<PortalActor> {
    const actor = await this.find(user, requestedPartnerId);
    if (!actor) throw outletNotFound();
    return actor;
  }

  /** The partner's listed outlets in campaigns that have not ended. Only a LIVE one can be opened. */
  async outlets(user: JwtPayload, requestedPartnerId?: string) {
    const actor = await this.find(user, requestedPartnerId);
    if (!actor) return { outlets: [] };
    const now = await readDbClock(this.prisma);
    const entries = await this.prisma.spinEntry.findMany({
      where: {
        clientId: actor.clientId,
        outlet: { partnerId: actor.partnerId, clientId: actor.clientId, deletedAt: null },
        campaign: { status: { in: ['LIVE', 'PAUSED'] }, closedAt: null },
      },
      include: { ...SPIN_ENTRY_LINKS, campaign: true },
      orderBy: [{ campaign: { endAt: 'asc' } }, { name: 'asc' }, { id: 'asc' }],
    });
    const open = new Map<string, SpinCampaignView>();
    let otherMobile = false;
    for (const e of entries) {
      const state = effectiveCampaignState(e.campaign, true, now);
      if (state === 'STOPPED' || state === 'DRAFT') continue;
      if (currentMobileOf(e) === actor.mobile) open.set(e.id, campaignView(e.campaign, state));
      else otherMobile = true;
    }
    // An empty page would hide the reason: the number was changed after this login was made.
    if (open.size === 0 && otherMobile) {
      throw new SpinRefusal(HttpStatus.FORBIDDEN, 'MOBILE_CHANGED', 'The mobile number of this outlet has changed. Please sign in again.');
    }
    const rows = await outletSummaries(this.prisma, [...open.keys()], now);
    return { outlets: rows.map((r) => ({ ...r, campaign: open.get(r.entryId)! })) };
  }

  private async find(user: JwtPayload, requestedPartnerId?: string): Promise<PortalActor | null> {
    // RolesGuard lets GIFSY_ADMIN through every @Roles. Staff must never spin or claim as an outlet.
    if (!SPIN_PARTNER_ROLES.some((r) => r === user.role)) throw new SpinRefusal(HttpStatus.FORBIDDEN, 'PARTNER_ONLY', 'Only a partner login can use this page.');
    const switches = await wheelSwitches(this.prisma, user.clientId);
    if (!switches?.wheelOn) throw campaignNotFound();
    if (switches.linkOnly) throw new SpinRefusal(HttpStatus.FORBIDDEN, 'LINK_ONLY', 'Please open the wheel from the campaign link.');
    const mobile = normaliseSpinMobile(user.phone);
    if ('error' in mobile) return null;
    const { partnerId, forbidden } = await resolveActivePartnerId(this.prisma, {
      clientId: user.clientId,
      userSub: user.sub,
      phone: user.phone,
      requestedPartnerId,
    });
    if (forbidden) throw new SpinRefusal(HttpStatus.FORBIDDEN, 'OUTLET_FORBIDDEN', 'You cannot act for this outlet.');
    return partnerId ? { door: 'PORTAL', clientId: user.clientId, partnerId, mobile: mobile.mobile, userId: user.sub } : null;
  }
}
