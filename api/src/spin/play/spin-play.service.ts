import { HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import type { Prisma, SpinCampaign, SpinEntry, SpinWin } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  checkChooseUnit,
  checkClaimStep,
  countUnchosenByTier,
  decideSpin,
  effectiveClaimStatus,
  freeUnits,
  lockSpinRows,
  missingClaimDetails,
  readDbClock,
  SpinBusyError,
  SpinLockTargetMissingError,
  tierStock,
  withSpinTx,
  type SpinChangeAction,
  type SpinClaimDetails,
  type SpinLockedRows,
  type SpinLockRequest,
} from '../core';
import { acceptTerms, campaignNotFound, detailsChanged, outletNotFound, requireLive, scrub, SPIN_PII_RETENTION_MS, SpinRefusal, termsOf } from './play-rules';
import { ownedEntry, wheelSwitches, type SpinActor, type SpinOwnedEntry } from './spin-actor';
import { SpinMessengerService } from './spin-messenger.service';
import { SpinPanService, type ApprovedPan } from './spin-pan.service';
import { stepOf } from './spin-step';
import type { SpinClaimDto, SpinRequestDto } from './spin-play.dto';

export interface SpinAnswer {
  result: 'WIN' | 'LOSE';
  /** 1 = the outlet's first spin. */
  spinNumber: number;
  spinsTotal: number;
  spinsRemaining: number;
  hasWon: boolean;
}

type Tx = Prisma.TransactionClient;
const conflict = (code: string, message: string, extra: Record<string, unknown> = {}) => new SpinRefusal(HttpStatus.CONFLICT, code, message, extra);

/**
 * Everything an outlet can do on the wheel, the same for both doors (SPIN-WHEEL-MODULE-PLAN.md §5, §7, §14).
 *
 * ⚠️ Answers are built field by field. Never add, or let the browser work out: win chance, cap, stock, how many gifts are
 * left, why a spin lost, or that spins after a win always lose (S11).
 */
@Injectable()
export class SpinPlayService {
  private readonly logger = new Logger(SpinPlayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pan: SpinPanService,
    private readonly messenger: SpinMessengerService,
  ) {}

  async state(actor: SpinActor, entryId: string) {
    const now = await readDbClock(this.prisma);
    const entry = await ownedEntry(this.prisma, actor, entryId, now);
    await this.requireOpen(this.prisma, entry.campaign, now);
    this.messenger.sweep('if due');
    return this.view(entry, now);
  }

  /** §7.1. The same request key always gets its saved result, even after the stop or a change of the terms, and writes nothing. */
  async spin(actor: SpinActor, entryId: string, { requestKey, termsHash }: SpinRequestDto): Promise<SpinAnswer> {
    const now = await readDbClock(this.prisma);
    const entry = await ownedEntry(this.prisma, actor, entryId, now);
    const answer = (e: { spinsTotal: number; spinsUsed: number }, play: { result: 'WIN' | 'LOSE'; seq: number }, hasWon: boolean): SpinAnswer => ({
      result: play.result,
      spinNumber: play.seq,
      spinsTotal: e.spinsTotal,
      spinsRemaining: e.spinsTotal - e.spinsUsed,
      hasWon,
    });
    // Keys are looked up inside this entry only, so a key can never show another outlet's result.
    const saved = (db: Pick<Tx, 'spinPlay'>) => db.spinPlay.findUnique({ where: { entryId_requestKey: { entryId, requestKey } }, select: { result: true, seq: true } });
    const before = await saved(this.prisma);
    if (before) {
      // Read again AFTER the play was found: `entry` may be from just before that play was saved.
      const e = await ownedEntry(this.prisma, actor, entryId, now);
      return answer(e, before, e.win != null);
    }

    return this.write(actor, entry, { rules: 'ENTRY', prizes: 'TIER' }, async (tx, l, owned) => {
      const locked = l.entry!;
      // A second request with the same key waited for the entry lock and finds the first one's play here.
      const replay = await saved(tx);
      if (replay) return answer(locked, replay, l.win != null);
      await this.requireOpen(tx, l.campaign, l.now);
      if (locked.spinsUsed >= locked.spinsTotal) throw conflict('NO_SPINS', 'There are no spins left for this outlet.');
      const { isNew, ...terms } = acceptTerms(locked, l.campaign, actor.mobile, termsHash, l.now);
      const [rule] = l.rules;
      if (!rule) {
        this.logger.error(`Wheel campaign ${l.campaign.id} has no win chance and cap for the tier and zone of entry ${entryId}`);
        throw new SpinRefusal(HttpStatus.SERVICE_UNAVAILABLE, 'NOT_READY', 'The wheel is not ready for this outlet. Please contact support.');
      }

      const tierId = locked.tierId;
      const unchosen = await countUnchosenByTier(tx, { clientId: actor.clientId, campaignId: l.campaign.id, tierId, now: l.now });
      const draw = decideSpin({
        alreadyWon: l.win != null,
        ownChanceBp: locked.winChanceBp,
        ruleChanceBp: rule.winChanceBp,
        cap: rule.cap,
        winners: rule.winners,
        free: tierStock(l.prizes).free,
        unchosen: unchosen.get(tierId) ?? 0,
      });

      const scope = { clientId: actor.clientId, campaignId: l.campaign.id, entryId };
      const seq = locked.spinsUsed + 1;
      const play = await tx.spinPlay.create({
        data: {
          ...scope,
          seq,
          requestKey,
          result: draw.result,
          forcedLoss: draw.forcedLoss,
          lossReason: draw.lossReason,
          chanceBp: draw.chanceBp,
          door: actor.door,
          sessionId: actor.door === 'LINK' ? actor.sessionId : null,
          actorUserId: actor.door === 'PORTAL' ? actor.userId : null,
          playedAt: l.now,
        },
        select: { id: true },
      });
      await tx.spinEntry.update({ where: { id: entryId }, data: { spinsUsed: seq, ...(isNew ? terms : {}) } });
      if (isNew) await this.recordReplacedTerms(tx, actor, locked, terms, l.now);
      if (draw.result === 'WIN') {
        await tx.spinWin.create({
          data: { ...scope, playId: play.id, wonAt: l.now, tierId, tierName: owned.tier.name, ruleId: rule.id, zoneKey: locked.zoneKey, zoneName: locked.zoneName },
        });
        await tx.spinRule.update({ where: { id: rule.id }, data: { winners: { increment: 1 } } });
      }
      return answer({ ...locked, spinsUsed: seq }, { result: draw.result, seq }, l.win != null || draw.result === 'WIN');
    });
  }

  /** First choice, or a change before the first submission. Reserves one unit of the gift. */
  async chooseGift(actor: SpinActor, entryId: string, prizeId: string) {
    const entry = await ownedEntry(this.prisma, actor, entryId, await readDbClock(this.prisma));
    await this.write(actor, entry, { prizes: 'TIER' }, async (tx, l) => {
      const wheelOn = await this.requireOpen(tx, l.campaign, l.now);
      const win = l.win ?? noWin();
      const spinsRemaining = l.entry!.spinsTotal - l.entry!.spinsUsed;
      const step = checkClaimStep({ action: 'OUTLET_CHOOSE', wheelOn, spinsRemaining, claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign: l.campaign, now: l.now });
      if (!step.ok) throw conflict(refusalCode(win, l.campaign, l.now, spinsRemaining), step.reasons[0]);

      const unchosen = await countUnchosenByTier(tx, { clientId: actor.clientId, campaignId: l.campaign.id, tierId: win.tierId, now: l.now });
      const unit = checkChooseUnit({ prizes: l.prizes, prizeId, currentPrizeId: win.prizeId, unchosen: unchosen.get(win.tierId) ?? 0 });
      if (!unit.ok) throw conflict('GIFT_GONE', unit.reasons[0]);
      if (unit.changes.length === 0) return;
      for (const c of unit.changes) await tx.spinPrize.update({ where: { id: c.prizeId }, data: { reserved: { increment: c.delta } } });
      const gift = l.prizes.find((p) => p.id === prizeId)!;
      await tx.spinWin.update({
        where: { id: win.id },
        data: { claimStatus: step.next, prizeId, prizeName: gift.name, prizeImageKey: gift.imageKey, prizeValuePaise: gift.valuePaise, chosenAt: l.now, version: { increment: 1 } },
      });
    });
    return this.freshView(actor, entryId);
  }

  /**
   * First submission, or a correction after Gifsy sent it back. The photo is stored before the transaction and proven to be
   * there, so a claim never points at a missing file; if the claim is then refused, the unused file is removed.
   */
  async submitClaim(actor: SpinActor, entryId: string, dto: SpinClaimDto, file?: Express.Multer.File) {
    const now = await readDbClock(this.prisma);
    const entry = await ownedEntry(this.prisma, actor, entryId, now);
    const wheelOn = await this.requireOpen(this.prisma, entry.campaign, now);

    const check = (win: SpinWin, e: Pick<SpinEntry, 'termsHash' | 'termsMobile' | 'termsAcceptedAt'>, campaign: SpinCampaign, on: boolean, at: Date, details: SpinClaimDetails) => {
      const status = effectiveClaimStatus(win.claimStatus, campaign, at);
      const canSubmit = status === 'CHOSEN' || status === 'SENT_BACK';
      if (canSubmit && win.version !== Number(dto.version)) throw detailsChanged();
      const step = checkClaimStep({ action: 'OUTLET_SUBMIT', wheelOn: on, details, claimStatus: win.claimStatus, fulfilmentStatus: win.fulfilmentStatus, campaign, now: at });
      if (step.ok) return { next: step.next, terms: acceptTerms(e, campaign, actor.mobile, dto.termsHash, at) };
      if (canSubmit) throw new SpinRefusal(HttpStatus.BAD_REQUEST, 'DETAILS_MISSING', step.reasons[0], { missing: missingClaimDetails(details) });
      throw conflict(refusalCode(win, campaign, at, 0), step.reasons[0]);
    };
    const details = (win: SpinWin, kyc: ApprovedPan | null, panImageKey: string | null): SpinClaimDetails => ({
      claimantName: dto.name,
      address: dto.address,
      panNumber: kyc?.panNumber ?? dto.panNumber ?? win.panNumber,
      panImageKey: panImageKey ?? win.panImageKey,
    });

    // Refuse everything that can be refused before a file is stored.
    const first = entry.win ?? noWin();
    const kyc = usesKycPan(first) ? await this.pan.usablePan(this.prisma, actor.clientId, entry.outletId) : null;
    const newFile = kyc || file;
    check(first, entry, entry.campaign, wheelOn, now, details(first, kyc, newFile ? 'to be stored' : null));
    // The page asked for a PAN because the KYC was not approved yet. Never swap what the outlet typed without telling it.
    if (kyc && (dto.panNumber || file)) throw detailsChanged();
    const source = kyc ?? (file ? this.pan.checkPhoto(file) : null);
    const newKey = source && (await this.pan.store({ clientId: actor.clientId, campaignId: entry.campaignId, winId: first.id }, source));

    let messageId: string;
    try {
      messageId = await this.write(actor, entry, {}, async (tx, l, owned) => {
        const on = await this.requireOpen(tx, l.campaign, l.now);
        const win = l.win ?? noWin();
        const d = details(win, kyc, newKey);
        const { next, terms: { isNew, ...terms } } = check(win, l.entry!, l.campaign, on, l.now, d);
        if (kyc) {
          const again = await this.pan.approvedPan(tx, actor.clientId, owned.outletId);
          if (again?.kycSubmissionId !== kyc.kycSubmissionId || again.panNumber !== kyc.panNumber || again.fileKey !== kyc.fileKey) throw detailsChanged();
        }
        const data = { ...d, city: dto.city ?? null, state: dto.state ?? null, pincode: dto.pincode ?? null };
        if (isNew) {
          await tx.spinEntry.update({ where: { id: entryId }, data: terms });
          await this.recordReplacedTerms(tx, actor, l.entry!, terms, l.now);
        }
        /** The full terms, exactly as ticked. */
        const consent = { consentAt: terms.termsAcceptedAt, consentText: termsOf(l.campaign).terms };
        const source = kyc ? { panSource: 'KYC' as const, kycSubmissionId: kyc.kycSubmissionId } : dto.panNumber || newKey ? { panSource: 'OUTLET' as const, kycSubmissionId: null } : {};
        await tx.spinWin.update({
          where: { id: win.id },
          data: {
            ...data,
            ...consent,
            ...source,
            claimStatus: next,
            detailsSource: 'OUTLET',
            detailsUpdatedAt: l.now,
            submittedAt: l.now,
            piiPurgedAt: null, // a PAN given after a clean-up must be cleaned up again later
            version: { increment: 1 },
          },
        });
        // Sent back, or Gifsy had already entered something.
        if (win.claimantName || win.address || win.panNumber || win.panImageKey) await this.recordReplaced(tx, actor, win, { ...data, ...consent, panSource: source.panSource ?? win.panSource }, l.now);
        return this.messenger.queue(tx, {
          kind: 'CLAIM_SUBMITTED',
          clientId: actor.clientId,
          campaignId: l.campaign.id,
          entryId,
          winId: win.id,
          eventId: win.version + 1,
          mobile: actor.mobile,
        });
      });
    } catch (e) {
      if (newKey) {
        // Any other refusal means it was rolled back.
        const maybeSaved = e instanceof InternalServerErrorException || (e instanceof SpinBusyError && e.maybeSaved);
        if (maybeSaved) await this.recordKeptFile(actor, entry, newKey);
        else await this.pan.discard(newKey);
      }
      throw e;
    }
    this.messenger.sweep('now'); // others left behind; not waited for
    await this.messenger.deliver(messageId);
    return this.freshView(actor, entryId);
  }

  // ── shared ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * One outlet write: lock in the fixed order, then check again that this actor may act for the outlet. Refusals pass
   * through; any other error is logged without values (it could hold a PAN) and answered plainly.
   */
  private async write<T>(
    actor: SpinActor,
    entry: SpinOwnedEntry,
    rows: Pick<SpinLockRequest, 'rules' | 'prizes'>,
    fn: (tx: Tx, l: SpinLockedRows, owned: SpinOwnedEntry) => Promise<T>,
  ): Promise<T> {
    try {
      return await withSpinTx(this.prisma, async (tx) => {
        const l = await lockSpinRows(tx, { clientId: actor.clientId, campaignId: entry.campaignId, mode: 'SHARE', entryId: entry.id, ...rows });
        return fn(tx, l, await ownedEntry(tx, actor, entry.id, l.now));
      }, { outletOf: actor.clientId });
    } catch (e) {
      if (e instanceof HttpException) throw e;
      if (e instanceof SpinLockTargetMissingError) throw outletNotFound();
      this.logger.error(`Wheel write failed for entry ${entry.id}: ${scrub((e as { code?: unknown })?.code ?? (e as Error)?.name)}`);
      throw new InternalServerErrorException('Something went wrong. Please reload the page and check before trying again.');
    }
  }

  /** Throws unless outlets may use the campaign now. */
  private async requireOpen(db: Pick<Tx, 'client'>, c: SpinCampaign, now: Date): Promise<true> {
    const switches = await wheelSwitches(db, c.clientId);
    if (!switches) throw campaignNotFound();
    requireLive(c, switches.wheelOn, now);
    return true;
  }

  /** The entry holds one acceptance. The one it replaces stays in the history: earlier spins and details were given under it. */
  private async recordReplacedTerms(tx: Tx, actor: SpinActor, old: SpinEntry, now: Pick<SpinEntry, 'termsHash' | 'termsMobile' | 'termsAcceptedAt'>, at: Date): Promise<void> {
    if (!old.termsAcceptedAt) return;
    const { termsHash, termsMobile, termsAcceptedAt } = old;
    await tx.spinChange.create({
      data: {
        clientId: old.clientId,
        campaignId: old.campaignId,
        action: 'TERMS_REPLACED' satisfies SpinChangeAction,
        entityType: 'ENTRY',
        entityId: old.id,
        reason: termsMobile === now.termsMobile ? 'The terms had changed; the outlet agreed to the new ones.' : 'The mobile number had changed; the new person agreed to the terms.',
        before: { termsHash, termsMobile, termsAcceptedAt },
        after: now,
        actorUserId: actor.door === 'PORTAL' ? actor.userId : null,
        createdAt: at,
      },
    });
  }

  /** The outlet saved over earlier details: keep the old ones in the history, and the old photo until clean-up. */
  private async recordReplaced(tx: Tx, actor: SpinActor, old: SpinWin, now: Record<keyof SpinClaimDetails | 'city' | 'state' | 'pincode' | 'panSource' | 'consentText', string | null> & Pick<SpinWin, 'consentAt'>, at: Date): Promise<void> {
    const replaced = old.panImageKey && old.panImageKey !== now.panImageKey ? [old.panImageKey] : [];
    const { claimantName, address, city, state, pincode, panNumber, panImageKey, panSource, consentAt, consentText } = old;
    await tx.spinChange.create({
      data: {
        clientId: old.clientId,
        campaignId: old.campaignId,
        action: 'CLAIM_EDIT',
        entityType: 'WIN',
        entityId: old.id,
        winId: old.id,
        reason: old.claimStatus === 'SENT_BACK' ? 'Corrected by the outlet after it was sent back.' : 'Submitted by the outlet over details entered earlier.',
        before: { claimantName, address, city, state, pincode, panNumber, panImageKey, panSource, consentAt, consentText },
        after: now,
        replacedFileKeys: replaced,
        // Also without a file: `before` holds a PAN number that must be cleaned up too.
        filesDeleteAfter: new Date(at.getTime() + SPIN_PII_RETENTION_MS),
        actorUserId: actor.door === 'PORTAL' ? actor.userId : null,
        createdAt: at,
      },
    });
  }

  /**
   * The database did not say whether a claim was saved, so its file is kept. The locks here wait until that transaction is
   * over; then the claim either uses the file, or the file goes into the history with a clean-up date. If this fails too, the
   * file is still named in the log and by its folder, `…/pan/<win id>/`. Never throws.
   */
  private async recordKeptFile(actor: SpinActor, entry: SpinOwnedEntry, key: string): Promise<void> {
    this.logger.error(`A claim for entry ${entry.id} may or may not be saved; its PAN card file was kept: ${key}`);
    try {
      await withSpinTx(this.prisma, async (tx) => {
        const l = await lockSpinRows(tx, { clientId: actor.clientId, campaignId: entry.campaignId, mode: 'SHARE', entryId: entry.id });
        if (!l.win || l.win.panImageKey === key) return;
        await tx.spinChange.create({
          data: {
            clientId: actor.clientId,
            campaignId: entry.campaignId,
            action: 'CLAIM_FILE_KEPT' satisfies SpinChangeAction,
            entityType: 'WIN',
            entityId: l.win.id,
            winId: l.win.id,
            reason: 'The outlet tried to submit, but the claim was not saved. Its PAN card photo is not used and waits for clean-up.',
            replacedFileKeys: [key],
            filesDeleteAfter: new Date(l.now.getTime() + SPIN_PII_RETENTION_MS),
            createdAt: l.now,
          },
        });
      }, { outletOf: actor.clientId });
    } catch (e) {
      this.logger.error(`The kept PAN card file could not be recorded for clean-up: ${key}: ${scrub(e)}`);
    }
  }

  /** After a saved write: shown even if the campaign stopped a moment later. */
  private async freshView(actor: SpinActor, entryId: string) {
    const now = await readDbClock(this.prisma);
    return this.view(await ownedEntry(this.prisma, actor, entryId, now), now);
  }

  private async view(e: SpinOwnedEntry, now: Date) {
    const step = stepOf(e, now);
    const { win } = e;
    const showForm = step === 'CLAIM';
    const canChoose = step === 'CHOOSE_GIFT' || (showForm && win?.claimStatus === 'CHOSEN');
    const showClaim = win != null && win.prizeId != null && step !== 'SPIN';
    return {
      entryId: e.id,
      outletName: e.name,
      outletCode: e.outletCode,
      tierName: e.tier.name,
      tierColours: e.tier.colours,
      zoneName: e.zoneName,
      casesPurchased: e.casesPurchased?.toString() ?? null,
      spinsTotal: e.spinsTotal,
      spinsUsed: e.spinsUsed,
      spinsRemaining: e.spinsTotal - e.spinsUsed,
      hasWon: win != null,
      spins: await this.spins(e),
      step,
      gifts: canChoose ? await this.gifts(e) : null,
      claim: showClaim ? await this.claimView(e, win, showForm) : null,
    };
  }

  /** This outlet's results so far, oldest first, as `spin` answered them. ⚠️ Never the loss reason, chance or time. */
  private async spins(e: SpinOwnedEntry): Promise<Pick<SpinAnswer, 'spinNumber' | 'result'>[]> {
    const plays = await this.prisma.spinPlay.findMany({
      where: { entryId: e.id, clientId: e.clientId, campaignId: e.campaignId },
      orderBy: { seq: 'asc' },
      take: e.spinsUsed, // the list agrees with spinsUsed even if another spin is saved right now
      select: { seq: true, result: true },
    });
    return plays.map((p) => ({ spinNumber: p.seq, result: p.result }));
  }

  /** Gifts that can be chosen now, plus the one already chosen. No counts. */
  private async gifts(e: SpinOwnedEntry) {
    const rows = await this.prisma.spinPrize.findMany({
      where: { clientId: e.clientId, campaignId: e.campaignId, tierId: e.tierId },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    });
    return rows
      .filter((p) => p.id === e.win?.prizeId || (p.retiredAt == null && freeUnits(p) >= 1))
      .map((p) => ({ prizeId: p.id, name: p.name, description: p.description, imageKey: p.imageKey }));
  }

  private async claimView(e: SpinOwnedEntry, win: SpinWin, showForm: boolean) {
    const kyc = showForm && usesKycPan(win) ? await this.pan.usablePan(this.prisma, e.clientId, e.outletId) : null;
    const status = win.claimStatus === 'CHECKED' ? 'SUBMITTED' : win.claimStatus;
    const { outlet } = e;
    return {
      status,
      version: win.version,
      prizeId: win.prizeId,
      giftName: win.prizeName,
      giftImageKey: win.prizeImageKey,
      submittedAt: win.submittedAt,
      // Who completed the details, for a page whose own submission got no clear answer. Confirming them as they are moves
      // only `submittedAt`: that was Gifsy, too.
      detailsBy:
        status !== 'SUBMITTED'
          ? null
          : win.detailsSource === 'OUTLET' && win.detailsUpdatedAt?.getTime() === win.submittedAt?.getTime()
            ? ('OUTLET' as const)
            : ('GIFSY' as const),
      sentBackReason: win.claimStatus === 'SENT_BACK' ? win.sentBackReason : null,
      // The PAN itself is never sent back, only whether it is still needed.
      panNumberNeeded: showForm && !kyc && !win.panNumber,
      panPhotoNeeded: showForm && !kyc && !win.panImageKey,
      details: showForm
        ? {
            name: win.claimantName ?? (outlet?.partner?.ownerName?.trim() || e.name),
            address: win.address ?? (outlet ? [outlet.addressLine1, outlet.addressLine2].filter(Boolean).join(', ') || null : null),
            city: win.city ?? outlet?.city ?? null,
            state: win.state ?? outlet?.state ?? e.state,
            pincode: win.pincode ?? outlet?.pincode ?? null,
          }
        : null,
    };
  }
}

/** The approved KYC PAN is used for a first submission, unless Gifsy already entered a PAN on this claim. */
const usesKycPan = (w: SpinWin): boolean => w.claimStatus === 'CHOSEN' && !w.panNumber && !w.panImageKey;

function refusalCode(win: SpinWin, c: SpinCampaign, now: Date, spinsRemaining: number): string {
  switch (effectiveClaimStatus(win.claimStatus, c, now)) {
    case 'WON':
      return spinsRemaining > 0 ? 'SPINS_REMAIN' : 'CHOOSE_GIFT_FIRST';
    case 'CHOSEN':
      return 'SPINS_REMAIN';
    case 'FORFEITED':
    case 'CANCELLED':
      return 'CLAIM_CLOSED';
    default:
      return 'ALREADY_SUBMITTED';
  }
}

function noWin(): never {
  throw conflict('NO_WIN', 'This outlet has not won a gift.');
}
