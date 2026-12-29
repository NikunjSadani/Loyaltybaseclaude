import { HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinEntry, SpinWin } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  checkClaimStep,
  effectiveCampaignState,
  effectiveClaimStatus,
  entryMobile,
  isCampaignStopped,
  lockSpinRows,
  readDbClock,
  SPIN_ENTRY_LINKS,
  textKeyOf,
  type SpinCampaignTimes,
  type SpinDetailField,
  type SpinLockedRows,
  type SpinLockRequest,
} from '../core';
import { currentMobileFilter, mobileDigits } from '../list/mobile-search';
import { scrub, SPIN_PII_RETENTION_MS, termsOf } from '../play/play-rules';
import { SpinMessengerService } from '../play/spin-messenger.service';
import { SpinPanService, type ApprovedPan } from '../play/spin-pan.service';
import type { CloseSpinCampaignDto, SpinReasonDto, SpinVersionDto } from '../setup/dto/spin-setup.dto';
import { assertFresh, diffOf, gifsyClientOf, must, needsConfirmation, refuseAll, spinChangeRow, spinRead, spinWrite, type SpinChangeInput, type Tx } from '../setup/spin-write';
import { SpinClaimDetailService } from './claim-detail.service';
import { fileIdOf, otherImagesOf } from './claim-files';
import { SpinClaimFilesService, type NewClaimFile } from './claim-files.service';
import { CLAIM_ROW_SELECT, CLAIM_VIEWS, claimRow, detailsForRules, mayUseKycPan, UNDECIDED_PARCEL, unlessPurged, viewWhere, type ClaimDetail, type ClaimView } from './claim-rows';
import type { EditSpinClaimDto, SpinClaimListQueryDto } from './dto/spin-claims.dto';

const MAX_OTHER_IMAGES = 5;
const DEFAULT_PAGE_SIZE = 25;
const ADDRESS_FIELDS = ['address', 'city', 'state', 'pincode'] as const;

export interface ClaimAnswer {
  claim: ClaimDetail;
  warnings: string[];
}
export interface ClaimEditFiles {
  panPhoto?: Express.Multer.File;
  otherImage?: Express.Multer.File;
}
type Locked = SpinLockedRows & { win: SpinWin; entry: SpinEntry };
/** What a step leaves for after the commit. */
type Done = { warnings: string[]; messageId?: string };

/** Gifsy's work on submitted claims (plan §15): the queue, and edit, check, send back and cancel. */
@Injectable()
export class SpinClaimsService {
  private readonly logger = new Logger(SpinClaimsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pan: SpinPanService,
    private readonly files: SpinClaimFilesService,
    private readonly messenger: SpinMessengerService,
    private readonly details: SpinClaimDetailService,
  ) {}

  async list(user: JwtPayload, campaignId: string, q: SpinClaimListQueryDto) {
    const clientId = gifsyClientOf(user);
    const campaign = await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId } });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    const now = await readDbClock(this.prisma);
    const { view = 'TO_CHECK', page = 1, pageSize = DEFAULT_PAGE_SIZE } = q;
    const base: Prisma.SpinWinWhereInput = {
      clientId,
      campaignId,
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(q.zone?.trim() ? { zoneKey: textKeyOf(q.zone) } : {}),
      ...(await this.search(clientId, campaignId, q.q)),
    };
    // One snapshot, so the counts and the rows agree.
    const { counts, rows } = await spinRead(
      this.prisma,
      clientId,
      async (tx) => ({ counts: await countViews(tx, base, campaign, now), rows: await pageOf(tx, view, { AND: [base, viewWhere(view, campaign, now)] }, (page - 1) * pageSize, pageSize) }),
      { maxWait: 20_000, timeout: 30_000 },
    );
    return {
      campaign: {
        id: campaign.id,
        name: campaign.name,
        code: campaign.code,
        state: effectiveCampaignState(campaign, true, now),
        endAt: campaign.endAt,
        closedAt: campaign.closedAt,
        stopped: isCampaignStopped(campaign, now),
        taxRecorded: campaign.taxRecordedAt != null,
      },
      counts,
      items: rows.map((w) => claimRow(w, w.dispatches[0], campaign, now)),
      page,
      pageSize,
      total: counts[view],
    };
  }

  private async search(clientId: string, campaignId: string, q: string | undefined): Promise<Prisma.SpinWinWhereInput> {
    const text = q?.trim();
    if (!text) return {};
    // % and _ are wildcards to the database; they must match as typed.
    const has = { contains: text.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
    const digits = mobileDigits(text);
    const byMobile = digits ? await currentMobileFilter(this.prisma, { clientId, campaignId, digits }) : [];
    return { entry: { OR: [{ name: has }, { outletCode: has }, ...byMobile] } };
  }

  /** §8.0. New files are stored before the transaction; a replaced file stays in the history until its clean-up date. */
  async edit(user: JwtPayload, campaignId: string, winId: string, dto: EditSpinClaimDto, files: ClaimEditFiles): Promise<ClaimAnswer> {
    if (dto.otherImageLabel && !files.otherImage) refuseAll(['Choose the image this label belongs to.']);

    const useKyc = dto.useKycPan === 'true';
    if (useKyc && (dto.panNumber !== undefined || files.panPhoto)) refuseAll(['Use the PAN from the KYC, or enter a new one. Not both.']);

    /** The rule's answer for this win, with the values as they would be. */
    const plan = (win: SpinWin, campaign: SpinCampaignTimes, now: Date, panKey: string | null, otherKey: string | null, kyc: ApprovedPan | null) => {
      assertFresh(win.version, dto.version);
      const { claimantName, address, city, state, pincode } = dto;
      const panNumber = kyc?.panNumber ?? dto.panNumber;
      const text = diffOf(win, { claimantName, address, city, state, pincode, panNumber });
      const images = otherImagesOf(win.otherImages);
      const removed = dto.removeOtherImage ? images.find((i) => fileIdOf(win.id, i.key) === dto.removeOtherImage) : undefined;
      const kept = images.filter((i) => i !== removed);
      const otherImages = otherKey ? [...kept, { key: otherKey, label: dto.otherImageLabel ?? 'Other image', addedAt: now.toISOString() }] : kept;
      const data = { ...text?.data, ...(panKey ? { panImageKey: panKey } : {}) } as Partial<Pick<SpinWin, 'claimantName' | 'address' | 'city' | 'state' | 'pincode' | 'panNumber' | 'panImageKey'>>;
      const changed: SpinDetailField[] = [];
      if ('claimantName' in data) changed.push('name');
      if (ADDRESS_FIELDS.some((f) => f in data)) changed.push('address');
      if ('panNumber' in data) changed.push('panNumber');
      if (panKey) changed.push('panImage');
      if (removed || otherKey) changed.push('otherImage');
      const step = must(
        unlessPurged(win, checkClaimStep({ action: 'GIFSY_EDIT', claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now, details: detailsForRules({ ...win, ...data }), changed, reason: dto.reason ?? '' })),
      );
      if (kyc && !mayUseKycPan(win)) refuseAll(['The PAN from the KYC can be used only before the details are submitted, while the PAN number or photo is missing.']);
      if (dto.removeOtherImage && !removed) refuseAll(['The image to remove is no longer on this claim.']);
      if (otherImages.length > MAX_OTHER_IMAGES) refuseAll([`A claim can hold ${MAX_OTHER_IMAGES} other images. Remove one first.`]);
      return { step, data, before: text?.before ?? {}, images, otherImages, removed, changed };
    };

    // Refuse everything that can be refused before a file is stored.
    const first = await this.find(gifsyClientOf(user), campaignId, winId);
    const soon = (f: unknown) => (f ? 'to be stored' : null);
    const { outletId } = first.entry;
    const kyc = useKyc ? await this.pan.usablePan(this.prisma, first.clientId, outletId) : null;
    if (useKyc && !kyc) refuseAll(['This outlet has no approved KYC with a PAN number and PAN card. Enter the PAN here.']);
    plan(first, first.campaign, await readDbClock(this.prisma), soon(kyc ?? files.panPhoto), soon(files.otherImage), kyc);
    const fresh: NewClaimFile[] = [];
    if (kyc) fresh.push({ kind: 'pan', photo: kyc });
    if (files.panPhoto) fresh.push({ kind: 'pan', photo: this.pan.checkPhoto(files.panPhoto) });
    if (files.otherImage) fresh.push({ kind: 'other', photo: this.pan.checkPhoto(files.otherImage, 'other') });

    const done = await this.files.withFiles(user, { campaignId, winId }, fresh, (keys) => {
      const panKey = kyc || files.panPhoto ? keys[0] : null;
      const otherKey = files.otherImage ? keys[keys.length - 1] : null;
      return this.write(user, campaignId, first, {}, async (tx, { win, entry, campaign, now }): Promise<Done> => {
        const { step, data, before, images, otherImages, removed, changed } = plan(win, campaign, now, panKey, otherKey, kyc);
        if (kyc) {
          const again = await this.pan.approvedPan(tx, win.clientId, entry.outletId);
          if (again?.kycSubmissionId !== kyc.kycSubmissionId || again.panNumber !== kyc.panNumber || again.fileKey !== kyc.fileKey) refuseAll(["The outlet's KYC changed just now, so its PAN was not used. Reload and try again."]);
        }
        const status = effectiveClaimStatus(win.claimStatus, campaign, now);
        const submitsNow = step.next === 'SUBMITTED' && (status === 'CHOSEN' || status === 'SENT_BACK');
        const terms = termsOf(campaign);
        const newPan = changed.includes('panNumber') || changed.includes('panImage');
        const otherChanged = changed.includes('otherImage');
        await tx.spinWin.update({
          where: { id: win.id },
          data: {
            ...data,
            ...(otherChanged ? { otherImages: otherImages as unknown as Prisma.InputJsonValue } : {}),
            ...(newPan ? (kyc ? { panSource: 'KYC', kycSubmissionId: kyc.kycSubmissionId } : { panSource: 'GIFSY', kycSubmissionId: null }) : {}),
            claimStatus: step.next,
            detailsSource: 'GIFSY',
            detailsEnteredById: user.sub,
            detailsUpdatedAt: now,
            ...(submitsNow ? { submittedAt: now } : {}),
            // The outlet's own agreement from its first spin. Its text is known only while the terms are still the same.
            ...(submitsNow && !win.consentAt ? { consentAt: entry.termsAcceptedAt, consentText: entry.termsAcceptedAt && entry.termsHash === terms.termsHash ? terms.terms : null } : {}),
            ...(step.next !== 'CHECKED' ? { checkedAt: null, checkedById: null } : {}),
            version: { increment: 1 },
          },
        });
        const labels = (list: typeof images) => list.map((i) => i.label);
        const moved = step.next !== status;
        await this.record(tx, user, win, now, {
          action: 'CLAIM_EDIT',
          reason: dto.reason,
          before: { ...before, ...(panKey ? { panImageKey: win.panImageKey } : {}), ...(otherChanged ? { otherImages: labels(images) } : {}), ...(moved ? { claimStatus: status } : {}) },
          after: { ...data, ...(otherChanged ? { otherImages: labels(otherImages) } : {}), ...(moved ? { claimStatus: step.next } : {}) },
          replaced: [panKey ? win.panImageKey : null, removed?.key].filter((k): k is string => k != null),
        });
        const again = moved && status === 'CHECKED' ? ['The details must be checked again.'] : [];
        return { warnings: [...step.warnings, ...again] };
      });
    });
    return this.answer(user, campaignId, winId, done);
  }

  async check(user: JwtPayload, campaignId: string, winId: string, dto: SpinVersionDto): Promise<ClaimAnswer> {
    return this.step(user, campaignId, winId, dto, {}, async (tx, { win, campaign, now }) => {
      const { next, warnings } = must(
        unlessPurged(win, checkClaimStep({ action: 'GIFSY_CHECK', claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now, details: detailsForRules(win) })),
      );
      await tx.spinWin.update({ where: { id: win.id }, data: { claimStatus: next, checkedAt: now, checkedById: user.sub, version: { increment: 1 } } });
      await this.record(tx, user, win, now, { action: 'CLAIM_CHECK', before: { claimStatus: win.claimStatus }, after: { claimStatus: next } });
      return { warnings };
    });
  }

  async sendBack(user: JwtPayload, campaignId: string, winId: string, dto: SpinReasonDto): Promise<ClaimAnswer> {
    return this.step(user, campaignId, winId, dto, {}, async (tx, { win, campaign, now }) => {
      const reason = dto.reason?.trim() ?? '';
      const { next, warnings } = must(checkClaimStep({ action: 'GIFSY_SEND_BACK', claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now, reason }));
      await tx.spinWin.update({ where: { id: win.id }, data: { claimStatus: next, sentBackAt: now, sentBackById: user.sub, sentBackReason: reason, version: { increment: 1 } } });
      await this.record(tx, user, win, now, { action: 'CLAIM_SEND_BACK', reason, before: { claimStatus: win.claimStatus }, after: { claimStatus: next } });
      const mobile = entryMobile(await tx.spinEntry.findUniqueOrThrow({ where: { id: win.entryId }, include: SPIN_ENTRY_LINKS }));
      if (mobile.state === 'BLOCKED') return { warnings: [...warnings, `The claim was sent back, but no message could be sent to the outlet. ${mobile.reason}`] };
      const messageId = await this.messenger.queue(tx, {
        kind: 'SENT_BACK',
        clientId: win.clientId,
        campaignId,
        entryId: win.entryId,
        winId,
        eventId: win.version + 1,
        mobile: mobile.mobile,
        byUserId: user.sub,
      });
      return { warnings, messageId };
    });
  }

  /** Gives the unit back, also of a retired gift. The winner count stays: the outlet did win. */
  async cancel(user: JwtPayload, campaignId: string, winId: string, dto: CloseSpinCampaignDto): Promise<ClaimAnswer> {
    return this.step(user, campaignId, winId, dto, { prizes: 'TIER' }, async (tx, { win, campaign, now }) => {
      const reason = dto.reason?.trim() ?? '';
      const parcel = await tx.spinDispatch.findFirst({ where: { winId, campaignId }, orderBy: { attemptNo: 'desc' }, select: { failedParcel: true } });
      const { next, warnings, releasesUnit } = must(
        checkClaimStep({ action: 'GIFSY_CANCEL', claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now, reason, failedParcel: parcel?.failedParcel ?? null }),
      );
      if (dto.confirm !== true) needsConfirmation(`Cancel this win? "${win.prizeName}" goes back to stock and the outlet does not get it. This cannot be undone.`, 'confirm');
      if (releasesUnit && win.prizeId) await tx.spinPrize.update({ where: { id: win.prizeId }, data: { reserved: { decrement: 1 } } });
      await tx.spinWin.update({ where: { id: win.id }, data: { claimStatus: next, cancelledAt: now, cancelledById: user.sub, cancelReason: reason, version: { increment: 1 } } });
      await this.record(tx, user, win, now, { action: 'CLAIM_CANCEL', reason, before: { claimStatus: win.claimStatus, prizeName: win.prizeName }, after: { claimStatus: next } });
      return { warnings };
    });
  }

  // ── shared ────────────────────────────────────────────────────────────────────────────────────────────────────────

  private async find(clientId: string, campaignId: string, winId: string) {
    const win = await this.prisma.spinWin.findFirst({ where: { id: winId, campaignId, clientId }, include: { campaign: true, entry: { select: { outletId: true } } } });
    if (!win) throw new NotFoundException('Win not found.');
    return win;
  }

  private async step(user: JwtPayload, campaignId: string, winId: string, dto: SpinVersionDto, rows: Pick<SpinLockRequest, 'prizes'>, fn: (tx: Tx, l: Locked) => Promise<Done>): Promise<ClaimAnswer> {
    const found = await this.find(gifsyClientOf(user), campaignId, winId);
    const done = await this.write(user, campaignId, found, rows, (tx, l) => {
      assertFresh(l.win.version, dto.version);
      return fn(tx, l);
    });
    return this.answer(user, campaignId, winId, done);
  }

  /** One locked write. An unexpected error is logged without values (it could hold a PAN) and answered plainly. */
  private async write(user: JwtPayload, campaignId: string, { id: winId, entryId }: { id: string; entryId: string }, rows: Pick<SpinLockRequest, 'prizes'>, fn: (tx: Tx, l: Locked) => Promise<Done>): Promise<Done> {
    const clientId = gifsyClientOf(user);
    try {
      return await spinWrite(this.prisma, clientId, async (tx) => fn(tx, (await lockSpinRows(tx, { clientId, campaignId, mode: 'SHARE', entryId, winId, ...rows })) as Locked));
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.logger.error(`Claim write failed for win ${winId}: ${scrub((e as { code?: unknown })?.code ?? (e as Error)?.name)}`);
      throw new InternalServerErrorException('Something went wrong. Reload the claim and check whether it was saved before trying again.');
    }
  }

  private async answer(user: JwtPayload, campaignId: string, winId: string, { warnings, messageId }: Done): Promise<ClaimAnswer> {
    if (messageId) await this.messenger.deliver(messageId); // never throws
    return { claim: await this.details.detail(user, campaignId, winId), warnings };
  }

  private async record(tx: Tx, user: JwtPayload, win: SpinWin, now: Date, c: Omit<SpinChangeInput, 'entityType' | 'entityId'> & { replaced?: string[] }): Promise<void> {
    const { replaced = [], ...change } = c;
    await tx.spinChange.create({
      data: {
        ...spinChangeRow(user, win.campaignId, { ...change, entityType: 'WIN', entityId: win.id }),
        winId: win.id,
        createdAt: now,
        replacedFileKeys: replaced,
        // Also without a file: an edit's old values can hold a PAN number that must be cleaned up too.
        ...(c.action === 'CLAIM_EDIT' ? { filesDeleteAfter: new Date(now.getTime() + SPIN_PII_RETENTION_MS) } : {}),
      },
    });
  }
}

/** Every view's count from one grouping, by the same rules as `viewWhere`. */
async function countViews(tx: Tx, where: Prisma.SpinWinWhereInput, campaign: SpinCampaignTimes, now: Date): Promise<Record<ClaimView, number>> {
  const counts = Object.fromEntries(CLAIM_VIEWS.map((v) => [v, 0])) as Record<ClaimView, number>;
  const groups = await tx.spinWin.groupBy({ by: ['claimStatus', 'fulfilmentStatus'], where, _count: { _all: true } });
  const undecided = await tx.spinWin.count({ where: { AND: [where, { claimStatus: 'CHECKED', fulfilmentStatus: 'FAILED', dispatches: { some: UNDECIDED_PARCEL } }] } });
  const CLAIM: Record<Exclude<SpinWin['claimStatus'], 'CHECKED'>, ClaimView> = {
    WON: 'NO_GIFT_CHOSEN',
    CHOSEN: 'WAITING_OUTLET',
    SENT_BACK: 'WAITING_OUTLET',
    SUBMITTED: 'TO_CHECK',
    FORFEITED: 'FORFEITED',
    CANCELLED: 'CANCELLED',
  };
  const DELIVERY: Record<SpinWin['fulfilmentStatus'], ClaimView> = { NOT_SENT: 'TO_SEND', FAILED: 'TO_SEND', DISPATCHED: 'ON_THE_WAY', DELIVERED: 'DELIVERED' };
  for (const g of groups) {
    const status = effectiveClaimStatus(g.claimStatus, campaign, now);
    counts[status === 'CHECKED' ? DELIVERY[g.fulfilmentStatus] : CLAIM[status]] += g._count._all;
    counts.ALL += g._count._all;
  }
  counts.TO_SEND -= undecided;
  counts.FAILED += undecided;
  return counts;
}

/** Oldest waiting first. */
async function pageOf(tx: Tx, view: ClaimView, where: Prisma.SpinWinWhereInput, skip: number, take: number) {
  if (view === 'ON_THE_WAY' || view === 'FAILED') {
    // Waiting since the parcel left, or since it failed. Exactly one parcel of such a claim matches.
    const parcels = await tx.spinDispatch.findMany({
      where: { ...(view === 'FAILED' ? UNDECIDED_PARCEL : { outcome: null }), win: where },
      orderBy: [view === 'FAILED' ? { outcomeAt: 'asc' } : { dispatchedAt: 'asc' }, { id: 'asc' }],
      skip,
      take,
      select: { winId: true },
    });
    const ids = parcels.map((p) => p.winId);
    const rows = await tx.spinWin.findMany({ where: { id: { in: ids } }, select: CLAIM_ROW_SELECT });
    return rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  }
  const since: Partial<Record<ClaimView, keyof SpinWin>> = { TO_CHECK: 'submittedAt', WAITING_OUTLET: 'chosenAt', TO_SEND: 'checkedAt' };
  return tx.spinWin.findMany({ where, orderBy: [{ [since[view] ?? 'wonAt']: 'asc' }, { id: 'asc' }], skip, take, select: CLAIM_ROW_SELECT });
}
