/**
 * Spin-the-Wheel — sending gifts, one claim at a time (SPIN-WHEEL-MODULE-PLAN.md §8.1, §8.2, §14.2 to §14.4, §15).
 *
 * `saveDispatch` and `saveOutcome` are also used by the Excel upload, so both ways follow the same rules and locks.
 * The gift's units move in two places only: LOST raises `lostUnits`, and re-sending after a loss raises `reserved`.
 */
import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinDispatch, SpinEntry, SpinWin } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istDateKey } from '../../common/ist-date';
import { PrismaService } from '../../prisma/prisma.service';
import { SpinClaimDetailService } from '../claims/claim-detail.service';
import { checkFulfilmentStep, countUnchosenByTier, entryMobile, lockSpinRows, SPIN_ENTRY_LINKS, SpinBusyError, type SpinLockedRows } from '../core';
import { cleanText } from '../list/spin-list.parse';
import { scrub, sha256, SPIN_PII_RETENTION_MS } from '../play/play-rules';
import { SpinMessengerService } from '../play/spin-messenger.service';
import { SpinPanService } from '../play/spin-pan.service';
import { assertFresh, diffOf, gifsyClientOf, must, needsConfirmation, refuseAll, spinChangeRow, spinWrite, toJson, type SpinChangeInput, type Tx } from '../setup/spin-write';
import { checkDispatch, checkEditParcel, checkOutcome, checkUndoOutcome, dayStart, dispatchActionOf } from './delivery-rules';
import type { SpinDispatchDto, SpinDispatchEditDto, SpinOutcomeDto, SpinParcelDto, SpinTaxDto, SpinUndoOutcomeDto } from './dto/spin-delivery.dto';

type Locked = SpinLockedRows & { win: SpinWin; entry: SpinEntry; latest: SpinDispatch | null };

export interface DispatchInput {
  version: number;
  requestKey: string;
  courier: string;
  trackingNumber: string | null;
  /** India day. */
  on: string;
  uploadId?: string;
  /** Hash of the mobile the preview showed. A linked outlet's mobile can change without changing the claim's version. */
  mobileHash?: string;
}
export interface OutcomeInput {
  version: number;
  outcome: 'DELIVERED' | 'FAILED';
  on: string;
  note: string | null;
  proofKeys: string[];
  uploadId?: string;
  /** SpinChange.requestKey: a repeat writes nothing. */
  requestKey?: string;
}

const NO_MESSAGE = 'Saved, but the outlet gets no message.';

@Injectable()
export class SpinDeliveryService {
  private readonly logger = new Logger(SpinDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly claims: SpinClaimDetailService,
    private readonly messenger: SpinMessengerService,
    private readonly files: SpinPanService,
  ) {}

  private async answer(user: JwtPayload, campaignId: string, winId: string, warnings: string[] = []) {
    return { claim: await this.claims.detail(user, campaignId, winId), warnings };
  }

  // ── The locked part of every step ───────────────────────────────────────────────────────────

  /** The entry of a win never changes, so it may be read before the locks, which need it. */
  private async entryIdOf(clientId: string, campaignId: string, winId: string): Promise<string> {
    const w = await this.prisma.spinWin.findFirst({ where: { id: winId, clientId, campaignId }, select: { entryId: true } });
    if (!w) throw new NotFoundException('Claim not found.');
    return w.entryId;
  }

  private async onWin<T>(user: JwtPayload, campaignId: string, winId: string, stockMoves: boolean, fn: (tx: Tx, l: Locked) => Promise<T>): Promise<T> {
    const clientId = gifsyClientOf(user);
    const entryId = await this.entryIdOf(clientId, campaignId, winId);
    return spinWrite(this.prisma, clientId, async (tx) => {
      const l = await lockSpinRows(tx, { clientId, campaignId, mode: 'SHARE', entryId, winId, ...(stockMoves ? { prizes: 'TIER' as const } : {}) });
      const latest = await tx.spinDispatch.findFirst({ where: { winId, clientId }, orderBy: { attemptNo: 'desc' } });
      return fn(tx, { ...l, win: l.win!, entry: l.entry!, latest });
    });
  }

  private async record(tx: Tx, user: JwtPayload, l: Locked, c: SpinChangeInput, extra: Partial<Prisma.SpinChangeCreateManyInput> = {}): Promise<void> {
    await tx.spinChange.createMany({ data: [{ ...spinChangeRow(user, l.campaign.id, c), winId: l.win.id, ...extra }] });
  }

  private async bump(tx: Tx, l: Locked, data: Prisma.SpinWinUpdateInput = {}): Promise<void> {
    await tx.spinWin.update({ where: { id: l.win.id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── Send, or send again ─────────────────────────────────────────────────────────────────────

  async dispatch(user: JwtPayload, campaignId: string, winId: string, dto: SpinDispatchDto) {
    const saved = await this.saveDispatch(user, campaignId, winId, {
      version: dto.version,
      requestKey: dto.requestKey,
      courier: cleanText(dto.courier),
      trackingNumber: cleanText(dto.trackingNumber) || null,
      on: dto.dispatchedOn,
    });
    if (saved.messageId) await this.messenger.deliver(saved.messageId);
    const { claim, warnings } = await this.answer(user, campaignId, winId, saved.warnings);
    const waits = saved.messageId && claim.lastMessage?.waitingReason;
    return { claim, warnings: waits ? [...warnings, `Saved, but the message to the outlet waits. ${waits}`] : warnings };
  }

  /** The caller sends the message after this returns. `messageId` null = no message, because the mobile is blocked. */
  async saveDispatch(user: JwtPayload, campaignId: string, winId: string, x: DispatchInput): Promise<{ messageId: string | null; warnings: string[] }> {
    const clientId = gifsyClientOf(user);
    // Only a lost parcel moves stock. Were it marked lost after this read, the version or the check below refuses.
    const last = await this.prisma.spinDispatch.findFirst({ where: { winId, clientId, campaignId }, orderBy: { attemptNo: 'desc' }, select: { failedParcel: true } });
    const lost = last?.failedParcel === 'LOST';
    return this.onWin(user, campaignId, winId, lost, async (tx, l) => {
      const { campaign, win, entry, latest, now } = l;
      const done = await tx.spinDispatch.findUnique({ where: { winId_requestKey: { winId, requestKey: x.requestKey } }, select: { id: true } });
      if (done) {
        // The first answer may never have arrived. A message that was already tried is not sent again.
        const message = await tx.spinMessage.findFirst({
          where: { clientId, campaignId, winId, kind: 'DISPATCHED', bodyVarsRef: { path: ['dispatchId'], equals: done.id } },
          select: { id: true },
        });
        return { messageId: message?.id ?? null, warnings: message ? [] : [NO_MESSAGE] };
      }
      assertFresh(win.version, x.version);
      const unchosen = lost ? ((await countUnchosenByTier(tx, { clientId, campaignId, tierId: win.tierId, now })).get(win.tierId) ?? 0) : 0;
      const ok = must(checkDispatch({ win, latest, taxRecorded: campaign.taxRecordedAt != null, courier: x.courier, on: x.on, now, prizes: l.prizes, unchosen }));
      const links = await tx.spinEntry.findUniqueOrThrow({ where: { id: entry.id }, include: SPIN_ENTRY_LINKS });
      const mobile = entryMobile(links);
      const recipientMobile = mobile.state === 'BLOCKED' ? entry.mobile : mobile.mobile;
      if (x.mobileHash && x.mobileHash !== sha256(recipientMobile)) {
        refuseAll(["Not saved: the recipient's mobile number changed after the preview. Check where the parcel really went, then upload this row again."]);
      }

      for (const c of ok.changes) await tx.spinPrize.update({ where: { id: c.prizeId }, data: { reserved: { increment: c.delta } } });
      const parcel = await tx.spinDispatch.create({
        data: {
          clientId,
          campaignId,
          winId,
          attemptNo: (latest?.attemptNo ?? 0) + 1,
          prizeId: win.prizeId!,
          isReplacement: ok.isReplacement,
          courier: x.courier,
          trackingNumber: x.trackingNumber,
          dispatchedAt: dayStart(x.on)!,
          dispatchedById: user.sub,
          recipientName: win.claimantName!,
          recipientMobile,
          recipientAddress: win.address!,
          recipientCity: win.city,
          recipientState: win.state,
          recipientPincode: win.pincode,
          uploadId: x.uploadId ?? null,
          requestKey: x.requestKey,
        },
      });
      await this.bump(tx, l, { fulfilmentStatus: 'DISPATCHED' });
      await this.record(tx, user, l, {
        action: 'DISPATCH_CREATE',
        entityType: 'DISPATCH',
        entityId: parcel.id,
        before: { fulfilmentStatus: win.fulfilmentStatus },
        after: { fulfilmentStatus: 'DISPATCHED', attemptNo: parcel.attemptNo, giftName: win.prizeName, isReplacement: ok.isReplacement, courier: x.courier, trackingNumber: x.trackingNumber, dispatchedOn: x.on, uploadId: x.uploadId },
      });
      if (mobile.state === 'BLOCKED') return { messageId: null, warnings: [`${NO_MESSAGE} ${mobile.reason}`] };
      const messageId = await this.messenger.queue(tx, {
        kind: 'DISPATCHED',
        clientId,
        campaignId,
        entryId: entry.id,
        winId,
        eventId: parcel.id,
        dispatchId: parcel.id,
        mobile: mobile.mobile,
        byUserId: user.sub,
      });
      return { messageId, warnings: [] };
    });
  }

  async editDispatch(user: JwtPayload, campaignId: string, winId: string, dispatchId: string, dto: SpinDispatchEditDto) {
    const reason = reasonOf(dto.reason);
    const courier = dto.courier === undefined ? undefined : cleanText(dto.courier);
    if (courier === '') refuseAll(['Enter the courier.']);
    const trackingNumber = dto.trackingNumber === undefined ? undefined : cleanText(dto.trackingNumber) || null;
    await this.onWin(user, campaignId, winId, false, async (tx, l) => {
      const parcel = await tx.spinDispatch.findFirst({ where: { id: dispatchId, winId, clientId: l.campaign.clientId } });
      if (!parcel) throw new NotFoundException('Parcel not found.');
      assertFresh(l.win.version, dto.version);
      must(checkEditParcel({ claimStatus: l.win.claimStatus, isLatest: parcel.id === l.latest?.id }));
      const d = diffOf(parcel, { courier, trackingNumber });
      if (!d) refuseAll(['Nothing was changed.']);
      await tx.spinDispatch.update({ where: { id: parcel.id }, data: d.data });
      await this.bump(tx, l);
      await this.record(tx, user, l, { action: 'DISPATCH_EDIT', entityType: 'DISPATCH', entityId: parcel.id, before: d.before, after: d.data, reason });
    });
    return this.answer(user, campaignId, winId);
  }

  // ── Delivered or failed ─────────────────────────────────────────────────────────────────────

  async outcome(user: JwtPayload, campaignId: string, winId: string, dto: SpinOutcomeDto, files: Express.Multer.File[]) {
    const clientId = gifsyClientOf(user);
    const proofs = files.map((f) => this.files.checkPhoto(f, 'proof'));
    // Nothing is stored for a win that is not there.
    await this.entryIdOf(clientId, campaignId, winId);
    const proofKeys: string[] = [];
    try {
      for (const p of proofs) proofKeys.push(await this.files.store({ clientId, campaignId, winId }, p, 'proof'));
      await this.saveOutcome(user, campaignId, winId, { version: dto.version, outcome: dto.outcome, on: dto.outcomeOn, note: cleanText(dto.note) || null, proofKeys });
    } catch (e) {
      await this.dropProof(user, campaignId, winId, proofKeys, e);
      throw e;
    }
    return this.answer(user, campaignId, winId);
  }

  async saveOutcome(user: JwtPayload, campaignId: string, winId: string, x: OutcomeInput): Promise<void> {
    await this.onWin(user, campaignId, winId, false, async (tx, l) => {
      if (x.requestKey && (await tx.spinChange.findUnique({ where: { campaignId_requestKey: { campaignId, requestKey: x.requestKey } }, select: { id: true } }))) return;
      const { win, latest, now } = l;
      assertFresh(win.version, x.version);
      must(checkOutcome({ win, latest, outcome: x.outcome, on: x.on, note: x.note, now }));
      const parcel = latest!;
      await tx.spinDispatch.update({
        where: { id: parcel.id },
        data: { outcome: x.outcome, outcomeAt: dayStart(x.on)!, outcomeById: user.sub, outcomeNote: x.note, proofKeys: x.proofKeys, ...(x.uploadId ? { uploadId: x.uploadId } : {}) },
      });
      await this.bump(tx, l, { fulfilmentStatus: x.outcome });
      await this.record(
        tx,
        user,
        l,
        {
          action: 'DISPATCH_OUTCOME',
          entityType: 'DISPATCH',
          entityId: parcel.id,
          before: { fulfilmentStatus: win.fulfilmentStatus },
          after: { fulfilmentStatus: x.outcome, outcomeOn: x.on, outcomeNote: x.note, proofFiles: x.proofKeys.length, uploadId: x.uploadId },
        },
        { requestKey: x.requestKey ?? null },
      );
    });
  }

  /**
   * After a failed save. Files go only when the save surely did not happen; otherwise they are kept, and listed for clean-up
   * unless the parcel has them after all. Never throws.
   */
  private async dropProof(user: JwtPayload, campaignId: string, winId: string, keys: string[], cause: unknown): Promise<void> {
    if (!keys.length) return;
    const surelyNotSaved = cause instanceof SpinBusyError ? !cause.maybeSaved : cause instanceof HttpException;
    if (surelyNotSaved) {
      for (const key of keys) await this.files.discard(key);
      return;
    }
    try {
      await this.onWin(user, campaignId, winId, false, async (tx, l) => {
        if (l.latest?.proofKeys.includes(keys[0])) return;
        const reason = 'The outcome was not saved. Its proof files are not used and wait for clean-up.';
        await this.record(tx, user, l, { action: 'CLAIM_FILE_KEPT', entityType: 'WIN', entityId: winId, reason }, { replacedFileKeys: keys, filesDeleteAfter: new Date(l.now.getTime() + SPIN_PII_RETENTION_MS) });
      });
    } catch (e) {
      this.logger.error(`Kept proof files could not be recorded for clean-up: ${keys.join(', ')}: ${scrub(e)}`);
    }
  }

  async parcel(user: JwtPayload, campaignId: string, winId: string, dto: SpinParcelDto) {
    const lost = dto.failedParcel === 'LOST';
    await this.onWin(user, campaignId, winId, lost, async (tx, l) => {
      assertFresh(l.win.version, dto.version);
      const step = must(
        checkFulfilmentStep({ action: lost ? 'MARK_LOST' : 'MARK_RETURNED', claimStatus: l.win.claimStatus, fulfilmentStatus: l.win.fulfilmentStatus, failedParcel: l.latest?.failedParcel ?? null, taxRecorded: true }),
      );
      const parcel = l.latest!;
      await tx.spinDispatch.update({ where: { id: parcel.id }, data: { failedParcel: dto.failedParcel, failedParcelAt: l.now, failedParcelById: user.sub } });
      if (step.marksUnitLost) await tx.spinPrize.update({ where: { id: parcel.prizeId }, data: { lostUnits: { increment: 1 } } });
      await this.bump(tx, l);
      await this.record(tx, user, l, { action: 'DISPATCH_PARCEL', entityType: 'DISPATCH', entityId: parcel.id, after: { failedParcel: dto.failedParcel } });
    });
    return this.answer(user, campaignId, winId);
  }

  /** Back to "on its way". No unit moved with the outcome, so none moves here. */
  async undoOutcome(user: JwtPayload, campaignId: string, winId: string, dto: SpinUndoOutcomeDto) {
    const reason = reasonOf(dto.reason);
    await this.onWin(user, campaignId, winId, false, async (tx, l) => {
      assertFresh(l.win.version, dto.version);
      must(checkUndoOutcome({ fulfilmentStatus: l.win.fulfilmentStatus, failedParcel: l.latest?.failedParcel ?? null }));
      const p = l.latest!;
      await tx.spinDispatch.update({ where: { id: p.id }, data: { outcome: null, outcomeAt: null, outcomeById: null, outcomeNote: null, proofKeys: [] } });
      await this.bump(tx, l, { fulfilmentStatus: 'DISPATCHED' });
      await this.record(
        tx,
        user,
        l,
        {
          action: 'DISPATCH_EDIT',
          entityType: 'DISPATCH',
          entityId: p.id,
          before: { fulfilmentStatus: l.win.fulfilmentStatus, outcomeOn: p.outcomeAt && istDateKey(p.outcomeAt), outcomeNote: p.outcomeNote },
          after: { fulfilmentStatus: 'DISPATCHED', outcomeOn: null, outcomeNote: null },
          reason,
        },
        p.proofKeys.length ? { replacedFileKeys: p.proofKeys, filesDeleteAfter: new Date(l.now.getTime() + SPIN_PII_RETENTION_MS) } : {},
      );
    });
    return this.answer(user, campaignId, winId);
  }

  // ── Tax ─────────────────────────────────────────────────────────────────────────────────────

  /** Text only (§8.2). ⚠️ Nothing goes to the shared TDS registers before the CA has answered. */
  async tax(user: JwtPayload, campaignId: string, dto: SpinTaxDto) {
    const clientId = gifsyClientOf(user);
    const treatment = cleanText(dto.treatment);
    const note = dto.note.trim();
    if (!treatment || !note) refuseAll(['Enter the tax decision and a note.']);
    const saved = await spinWrite(this.prisma, clientId, async (tx) => {
      const { campaign: c, now } = await lockSpinRows(tx, { clientId, campaignId, mode: 'UPDATE' });
      assertFresh(c.version, dto.version);
      const old = (c.taxDetails ?? {}) as Prisma.JsonObject;
      const d = diffOf({ treatment: c.taxTreatment, note: old.note }, { treatment, note });
      if (!d) refuseAll(['Nothing was changed.']);
      if (dto.confirm !== true) {
        needsConfirmation(
          c.taxRecordedAt
            ? 'The tax decision of this campaign is already recorded. The change applies to gifts sent from now on and is kept in the history.'
            : 'After this is recorded, checked gifts of this campaign can be sent. Record it only when the CA has answered.',
          'confirm',
        );
      }
      const { version } = await tx.spinCampaign.update({
        where: { id: campaignId },
        data: { taxTreatment: treatment, taxDetails: toJson({ ...old, note }), taxRecordedAt: now, taxRecordedById: user.sub, version: { increment: 1 } },
        select: { version: true },
      });
      await tx.spinChange.createMany({ data: [spinChangeRow(user, campaignId, { action: 'CAMPAIGN_TAX', entityType: 'CAMPAIGN', entityId: campaignId, before: d.before, after: d.data })] });
      return { version, recordedAt: now };
    });
    const by = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { name: true } });
    return { version: saved.version, tax: { treatment, note, recordedAt: saved.recordedAt, recordedByName: by?.name ?? null }, warnings: [] as string[] };
  }
}

function reasonOf(raw: string): string {
  return raw.trim() || refuseAll(['A reason is needed.']);
}
