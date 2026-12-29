import { BadRequestException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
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
import { receiptsOf } from '../messages/message-row';
import { scrub, SPIN_PII_RETENTION_MS, termsOf } from '../play/play-rules';
import { SpinMessengerService } from '../play/spin-messenger.service';
import { SpinPanService, type ApprovedPan } from '../play/spin-pan.service';
import type { CloseSpinCampaignDto, SpinReasonDto, SpinVersionDto } from '../setup/dto/spin-setup.dto';
import { assertFresh, diffOf, gifsyClientOf, must, needsConfirmation, refuseAll, spinChangeRow, spinRead, spinWrite, type SpinChangeInput, type Tx } from '../setup/spin-write';
import { SpinClaimDetailService } from './claim-detail.service';
import { fileIdOf, otherImagesOf } from './claim-files';
import { SpinClaimFilesService, type NewClaimFile } from './claim-files.service';
import { countViews, queuePage, type QueuePlace } from './claim-queue';
import { CLAIM_ROW_SELECT, claimRow, detailsForRules, holdsKycPan, unlessPurged, viewWhere, waitingSinceIn, type ClaimDetail, type ClaimView } from './claim-rows';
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
    this.messenger.sweep('if due');
    const campaign = await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId } });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    const now = await readDbClock(this.prisma);
    const { view = 'TO_CHECK', page = 1, pageSize = DEFAULT_PAGE_SIZE } = q;
    if (q.after && page > 1) throw new BadRequestException('Use either after or page.');
    if (q.afterSince && !q.after) throw new BadRequestException('afterSince needs after.');
    const after = q.after ? await this.placeOf(clientId, campaignId, view, q.after, q.afterSince) : null;
    const base: Prisma.SpinWinWhereInput = {
      clientId,
      campaignId,
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(q.zone?.trim() ? { zoneKey: textKeyOf(q.zone) } : {}),
      ...(await this.search(clientId, campaignId, q.q)),
    };
    // One snapshot, so the counts and the rows agree.
    const { counts, rows, receipts } = await spinRead(
      this.prisma,
      clientId,
      async (tx) => {
        const rows = await queuePage(tx, view, { AND: [base, viewWhere(view, campaign, now)] }, { after, skip: (page - 1) * pageSize, take: pageSize });
        return { counts: await countViews(tx, base, campaign, now), rows, receipts: await receiptsOf(tx, clientId, rows.map((w) => w.messages[0]?.receiptId)) };
      },
      { maxWait: 20_000, timeout: 30_000 },
    );
    const holds = await this.messenger.holdsOf(campaign);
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
      items: rows.map((w) => claimRow(w, w.dispatches[0], campaign, now, { receipts, holds }, view)),
      page,
      pageSize,
      total: counts[view],
    };
  }

  /** Where a claim stands, or stood, in this view. */
  private async placeOf(clientId: string, campaignId: string, view: ClaimView, winId: string, since: string | undefined): Promise<QueuePlace> {
    if (since) return { winId, since: new Date(since) };
    const w = await this.prisma.spinWin.findFirst({ where: { id: winId, clientId, campaignId }, select: CLAIM_ROW_SELECT });
    if (!w) throw new NotFoundException('Claim not found.');
    const at = waitingSinceIn(view, w, w.dispatches[0]);
    if (!at) refuseAll(['This claim has left the list and its old place is not known. Open the list again.']);
    return { winId, since: at };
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

    const confirms = dto.confirmUnchanged === 'true';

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
      // The rule lets an empty edit of a sent-back claim through; it must be asked for, never happen by mistake.
      if (confirms && changed.length > 0) refuseAll(['Either change the details or confirm them as they are. Not both.']);
      if (!confirms && changed.length === 0 && win.claimStatus === 'SENT_BACK') refuseAll(['Nothing was changed.']);
      const step = must(
        unlessPurged(win, checkClaimStep({ action: 'GIFSY_EDIT', claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now, details: detailsForRules({ ...win, ...data }), changed, reason: dto.reason ?? '' })),
      );
      if (kyc && holdsKycPan(win, kyc)) refuseAll(['This claim already has the PAN from the approved KYC.']);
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
        const panSource = kyc ? ('KYC' as const) : ('GIFSY' as const);
        const newSource = newPan && win.panSource !== panSource;
        const otherChanged = changed.includes('otherImage');
        await tx.spinWin.update({
          where: { id: win.id },
          data: {
            ...data,
            ...(otherChanged ? { otherImages: otherImages as unknown as Prisma.InputJsonValue } : {}),
            ...(newPan ? { panSource, kycSubmissionId: kyc?.kycSubmissionId ?? null } : {}),
            claimStatus: step.next,
            ...(confirms ? {} : { detailsSource: 'GIFSY' as const, detailsEnteredById: user.sub, detailsUpdatedAt: now }),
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
          reason: confirms ? `Details confirmed unchanged: ${dto.reason?.trim()}` : dto.reason,
          before: { ...before, ...(newSource ? { panSource: win.panSource } : {}), ...(panKey ? { panImageKey: win.panImageKey } : {}), ...(otherChanged ? { otherImages: labels(images) } : {}), ...(moved ? { claimStatus: status } : {}) },
          after: { ...data, ...(newSource ? { panSource } : {}), ...(otherChanged ? { otherImages: labels(otherImages) } : {}), ...(moved ? { claimStatus: step.next } : {}) },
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
      if (dto.confirm !== true) needsConfirmation(`Cancel this claim? "${win.prizeName}" goes back to stock and the outlet does not get it. This cannot be undone.`, 'confirm');
      if (releasesUnit && win.prizeId) await tx.spinPrize.update({ where: { id: win.prizeId }, data: { reserved: { decrement: 1 } } });
      await tx.spinWin.update({ where: { id: win.id }, data: { claimStatus: next, cancelledAt: now, cancelledById: user.sub, cancelReason: reason, version: { increment: 1 } } });
      await this.record(tx, user, win, now, { action: 'CLAIM_CANCEL', reason, before: { claimStatus: win.claimStatus, prizeName: win.prizeName }, after: { claimStatus: next } });
      return { warnings };
    });
  }

  // ── shared ────────────────────────────────────────────────────────────────────────────────────────────────────────

  private async find(clientId: string, campaignId: string, winId: string) {
    const win = await this.prisma.spinWin.findFirst({ where: { id: winId, campaignId, clientId }, include: { campaign: true, entry: { select: { outletId: true } } } });
    if (!win) throw new NotFoundException('Claim not found.');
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
    const claim = await this.details.detail(user, campaignId, winId);
    const waits = messageId && claim.lastMessage?.waitingReason;
    return { claim, warnings: waits ? [...warnings, `The outlet has not got the message yet. ${waits}`] : warnings };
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
