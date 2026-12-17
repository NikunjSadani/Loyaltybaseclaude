/**
 * Gifsy "Edit / Delete an unpaid redemption" (owner-approved 2026-12-15) — TENANT-SCOPED (tenant = the assumed JWT
 * clientId; the campaign and the redemption are loaded by (id, clientId)). Rules: redemption-admin.rules.ts.
 *
 *   GET  /scratch/campaigns/:cid/redemptions/:rid/manage   what the Edit / Delete dialogs show (incl. the lock state)
 *   POST /scratch/campaigns/:cid/redemptions/:rid/delete   { reason, requestId } — ONE transaction (soft delete)
 *   POST /scratch/campaigns/:cid/redemptions/:rid/edit     { reason, requestId, mobile?, outletId? | outletCode? |
 *                                                           newOutletName + newOutletBeat? } — ONE transaction
 *
 * Concurrency (money-adjacent + destructive):
 *  - lock order = the redeem submit's, with the payouts writer lock in the middle: campaign FOR SHARE → outlet-upload
 *    lock SHARED → payouts writer advisory lock (`scratch:payouts:<cid>`, hashtext — the SAME lock the payment-file
 *    export / result import / UPI correction take first, so an export and a delete can never both win) → the outlet +
 *    mobile advisory keys of every outlet / mobile involved (+ the once-only shop keys when that switch is on), ONE
 *    sorted order → the redemption row FOR UPDATE → outlet row(s) FOR UPDATE → cards FOR UPDATE → the club's
 *    denominations FOR UPDATE (draw undo, same order as the draw);
 *  - "not in a payment file" is re-checked INSIDE the transaction under those locks;
 *  - idempotent: the client request id (one per opened dialog) is stored on the change row (unique per campaign + actor);
 *    a repeat returns the first result (checked before, after the locks, and on a unique-violation race).
 */
import { measureOf } from '../measure';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { loadSalesHierarchy } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import { SCRATCH_ASSUME_FIRST_MESSAGE } from '../scratch-feature.guard';
import type { ScratchCampaignSettings } from '../scratch.types';
import { exportCodeOf } from '../payouts/payouts.rules';
import { campaignLiveState } from '../campaign-live';
import { mintLinkToken } from '../public/link-token';
import { maskUpi, upiKeyOf } from '../public/scratch-upi';
import { loadScratchLinkPrefix } from '../setup/link-prefix';
import { UNZONED } from '../draw/pick-denominations';
import { checkOutletIdFormat, compileOutletIdFormat, OUTLET_ID_MAX_CHARS, outletCodeKeyOf } from '../outlets/scratch-outlets.parse';
import {
  checkBeatName,
  coversWholeTenant,
  mappingForNewOutlet,
  mayRedeemOutlet,
  newBlankIdOutletKey,
  OUTLET_ALREADY_IN_LIST_MESSAGE,
  OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE,
  outletIdDisplay,
  outletKeysFor,
  outletNameKey,
  outletMappingEnabledFrom,
  outletTextKey,
  pendingNewOutletKey,
  PICK_FROM_SEARCH_MESSAGE,
} from '../outlets/outlet-mapping';
import {
  centsToCases,
  checkOutletName,
  scratchFreeOutletNameOn,
  maskMobile,
  normaliseOutletMobile,
  phoneHashOf,
  SCRATCH_STAFF_ROLES,
  STAFF_MOBILE_MESSAGE,
  staffPhoneVariants,
  toCents,
} from '../redeem/redeem.rules';
import {
  ONE_REDEMPTION_PER_OUTLET_MESSAGE,
  oneRedemptionNameLockKey,
  oneRedemptionRootLockKey,
  scratchOneRedemptionPerOutletOn,
} from '../redeem/one-redemption-per-outlet';
import { LINK_MESSAGE_KINDS, ScratchMessengerService } from '../redeem/scratch-messenger.service';
import { SCRATCH_ACCEPTED_STATUSES } from '../redeem/scratch-delivery-status';
import {
  adminLockKeys,
  AdminField,
  cardResetData,
  checkReason,
  deleteConfirmLines,
  deletePreviewText,
  drawToUndo,
  isRequestIdShaped,
  LIVE_REDEMPTION,
  lockVerdict,
  LockVerdict,
  outletAfterRemoval,
  RemainingRedemptions,
  REDEMPTION_ADMIN_ROLE,
  REDEMPTION_ADMIN_ROLE_MESSAGE,
  scratchPayoutsLockKey,
} from './redemption-admin.rules';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;
type Channel = 'WHATSAPP' | 'SMS';

const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000, maxWait: 10_000 };

export const DELETED_MESSAGE_ERROR = 'Not sent — the redemption was deleted by Gifsy.';
export const MOBILE_CHANGED_MESSAGE_ERROR = 'Not sent — the outlet mobile was changed by Gifsy; a new link went to the new number.';
export const ALREADY_DELETED_MESSAGE = 'This redemption was already deleted — nothing was changed.';
export const NOTHING_TO_CHANGE_MESSAGE = 'Nothing to change — change the mobile or the outlet, or close the form.';
export const REQUEST_ID_MESSAGE = 'This form could not be sent — reload the page and try again.';
export const REQUEST_REUSED_MESSAGE = 'This form was already used for a different change. Nothing new was saved — close it and open the action again.';

/** A refusal with `details.field` (the dialog shows it next to that field; null = at the top). */
function adminError<T extends HttpException>(Ctor: new (body: Record<string, unknown>) => T, message: string, field: AdminField): T {
  return new Ctor({ message, details: { field } });
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const settingsOf = (raw: unknown): ScratchCampaignSettings => (isObj(raw) ? (raw as ScratchCampaignSettings) : {});

const RED_SELECT = {
  id: true,
  clientId: true,
  campaignId: true,
  ref: true,
  createdAt: true,
  outletId: true,
  clubId: true,
  outletMobile: true,
  casesBefore: true,
  casesAfter: true,
  cardCount: true,
  outletProgress: true,
  upiIdSnapshot: true,
  upiCapturedAt: true,
  linkSendCount: true,
  redeemedBySalesUserId: true,
  redeemedByUserId: true,
  deletedAt: true,
  deletedById: true,
  deleteReason: true,
  club: { select: { id: true, name: true, capPerOutlet: true } },
  outlet: {
    select: {
      id: true,
      outletCode: true,
      outletCodeKey: true,
      name: true,
      beatName: true,
      tdsSameAsOutletId: true,
      upiId: true,
    },
  },
  redeemedBySalesUser: { select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true, role: true } } } },
} satisfies Prisma.ScratchRedemptionSelect;
type RedRow = Prisma.ScratchRedemptionGetPayload<{ select: typeof RED_SELECT }>;

const OUTLET_SELECT = {
  id: true,
  outletCode: true,
  outletCodeKey: true,
  name: true,
  nameSource: true,
  beatName: true,
  inList: true,
  uploadMobile: true,
  boundMobile: true,
  clubId: true,
  cumulativeCases: true,
  cardsIssued: true,
  mappedSalesUserId: true,
  tdsSameAsOutletId: true,
  upiId: true,
  upiKey: true,
  upiCaptureMethod: true,
  upiCapturedAt: true,
} satisfies Prisma.ScratchOutletSelect;
type OutletRow = Prisma.ScratchOutletGetPayload<{ select: typeof OUTLET_SELECT }>;

const LOCK_CARD_SELECT = {
  id: true,
  cardNumber: true,
  slot: true,
  clubId: true,
  status: true,
  amountPaise: true,
  zoneKey: true,
  revealedAt: true,
  approvalStatus: true,
  payoutStatus: true,
  currentExportId: true,
  offPortalPaymentId: true,
  tdsRecordedAt: true,
  tdsVoidedAt: true,
  utr: true,
  paidAt: true,
} satisfies Prisma.ScratchCardSelect;
type LockCard = Prisma.ScratchCardGetPayload<{ select: typeof LOCK_CARD_SELECT }>;

export interface DeleteDto {
  reason?: unknown;
  requestId?: unknown;
}
export interface EditDto extends DeleteDto {
  mobile?: string;
  outletId?: string;
  outletCode?: string;
  newOutletName?: string;
  newOutletBeat?: string;
}

export interface RedemptionDeleteResult {
  replayed: boolean;
  ref: string;
  cardsReturned: number;
  returnedTo: string;
  messagesCancelled: number;
  /** Messages already claimed by the sender when the delete ran — re-checked at send time, may still go out; said in `message`. */
  messagesInFlight?: number;
  message: string;
}

export interface RedemptionEditResult {
  replayed: boolean;
  ref: string;
  changed: { mobile?: { from: string; to: string }; outlet?: { from: string; to: string } };
  /** null = no new link (no mobile change); otherwise the send outcome of the new link (never hidden). */
  link: null | { channels: Channel[]; allSent: boolean; failures: Array<{ channel: string; status: string; error: string | null }> };
  /** A mobile change whose new link was NOT sent (campaign closed / every card already scratched) — said in `message`. */
  linkNotSent: null | 'CAMPAIGN_CLOSED' | 'ALL_SCRATCHED';
  /**
   * true = the new link was queued but its send outcome is NOT known yet (a replay during the send, or the process died
   * before recording it) — `message` says so; never "not sent" (re-audit 2026-12-15). The screen shows it as amber.
   */
  linkPending?: boolean;
  message: string;
}

/**
 * The edit's success line — built AFTER the link send, so it never claims a send that did not happen (audit 2026-12-15).
 */
export function editMessage(a: {
  ref: string;
  lines: string[];
  mobileChanged: boolean;
  linkNotSent: RedemptionEditResult['linkNotSent'];
  link: RedemptionEditResult['link'];
  upiMoved: boolean;
  linkPending?: boolean;
  /** Masked UPI that was entered through the old link and cleared by this mobile change (owner 2026-12-15). */
  upiCleared?: string | null;
}): string {
  let m = `${a.ref} updated: ${a.lines.join('; ')}.`;
  if (a.mobileChanged) {
    if (a.linkPending) {
      m +=
        ' A new link is being sent to the new number — the outcome is not known yet. Check the link’s delivery on this redemption (Transactions) before pressing Resend. The old link no longer works.';
    } else if (a.linkNotSent === 'CAMPAIGN_CLOSED') m += ' Mobile updated. No link sent — the campaign is closed. The old link no longer works.';
    else if (a.linkNotSent === 'ALL_SCRATCHED') m += ' Mobile updated. No link sent — the outlet has already scratched every card. The old link no longer works.';
    else if (a.link?.allSent) m += ' A new link was sent to the new number; the old link no longer works.';
    else if (a.link && a.link.failures.length < a.link.channels.length) {
      m += ` A new link went to the new number on ${a.link.channels.filter((ch) => !a.link!.failures.some((f) => f.channel === ch)).join(' / ')} only — ${a.link.failures.map((f) => `${f.channel} NOT sent (${f.error ?? f.status})`).join('; ')}. The old link no longer works.`;
    } else m += ' The new link could NOT be sent — use Resend on this redemption. The old link no longer works.';
  }
  if (a.upiMoved) m += ' The UPI ID the outlet gave moved with it.';
  if (a.upiCleared) m += ` ${upiClearedText(a.upiCleared, 'was')}`;
  return m;
}

/** Owner 2026-12-15: a mobile edit clears the UPI entered through the old link — said in the confirm and the result. */
export function upiClearedText(masked: string, tense: 'will be' | 'was'): string {
  return `The UPI ID entered through the old link (${masked}) ${tense} cleared; the new number will be asked for UPI.`;
}

/** Fingerprint of a request (a reused request id with a different payload ⇒ 409, never a replay of another change). */
export function payloadHashOf(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  return createHash('sha256').update(JSON.stringify(keys.map((k) => [k, payload[k] ?? null]))).digest('hex');
}

/** The target outlet of an edit, resolved before the transaction (for the lock keys) and re-read under the locks. */
type Target =
  | { kind: 'ID'; outletId: string; key: string }
  | { kind: 'CODE'; code: string; key: string }
  | { kind: 'NEW'; name: string; beatName: string; key: string };

const outletLabel = (o: { outletCode: string; name: string | null }): string => (o.outletCode ? `${o.outletCode}${o.name ? ` ${o.name}` : ''}` : `${outletIdDisplay(o.outletCode)}${o.name ? ` ${o.name}` : ''}`);

const big = (v: unknown): string => (typeof v === 'bigint' ? v.toString() : v == null ? '' : String(v));

@Injectable()
export class ScratchRedemptionAdminService {
  private readonly logger = new Logger(ScratchRedemptionAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly messenger: ScratchMessengerService,
  ) {}

  // ── access ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** An ASSUMED GIFSY_ADMIN only; tenant = the JWT clientId (defence in depth behind @Roles + ScratchFeatureGuard). */
  clientOf(user: JwtPayload): string {
    if (user.role !== REDEMPTION_ADMIN_ROLE) throw new ForbiddenException(REDEMPTION_ADMIN_ROLE_MESSAGE);
    if (user.assumed !== true || !user.clientId || user.clientId === REPORTS_CLIENT_ID) throw new BadRequestException(SCRATCH_ASSUME_FIRST_MESSAGE);
    return user.clientId;
  }

  private async load(db: Db, clientId: string, campaignId: string, redemptionId: string): Promise<RedRow> {
    const r = await db.scratchRedemption.findFirst({ where: { id: redemptionId, clientId, campaignId }, select: RED_SELECT });
    if (!r) throw new NotFoundException('Redemption not found in this campaign.');
    return r;
  }

  private async campaignCode(db: Db, clientId: string, campaignId: string) {
    const c = await db.scratchCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, code: true, settings: true, outletIdPattern: true, outletIdMinLen: true, outletIdMaxLen: true },
    });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  /** The lock state of a redemption's cards (every payment file they were ever in; 194R traces). */
  private async lockState(db: Db, clientId: string, campaignCode: string, redemptionId: string): Promise<{ verdict: LockVerdict; cards: LockCard[] }> {
    const cards = await db.scratchCard.findMany({ where: { clientId, redemptionId }, select: LOCK_CARD_SELECT, orderBy: { slot: 'asc' } });
    const ids = cards.map((c) => c.id);
    const lines = ids.length
      ? await db.scratchPayoutExportCard.findMany({ where: { clientId, cardId: { in: ids } }, select: { export: { select: { seq: true, createdAt: true } } } })
      : [];
    const tds = ids.length ? await db.scratchTdsEvent.count({ where: { clientId, cardId: { in: ids } } }) : 0;
    const files = lines.map((l) => ({ code: exportCodeOf(campaignCode, l.export.seq), createdAt: l.export.createdAt }));
    return { verdict: lockVerdict(cards, files, tds), cards };
  }

  private static repName(r: RedRow): string {
    const n = r.redeemedBySalesUser?.user?.name?.trim() || r.redeemedBySalesUser?.employeeCode || 'the rep';
    return r.redeemedBySalesUser?.deletedAt ? `${n} (removed)` : n;
  }

  // ── GET manage ────────────────────────────────────────────────────────────────────────────────────────────────────

  async manage(user: JwtPayload, campaignId: string, redemptionId: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaignCode(this.prisma, clientId, campaignId);
    const r = await this.load(this.prisma, clientId, campaignId, redemptionId);
    const { verdict, cards } = await this.lockState(this.prisma, clientId, c.code, r.id);
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    // What a delete would destroy (audit 2026-12-15) — shown in the confirm, line by line.
    const sum = (xs: LockCard[]) => xs.reduce((n, k) => n + Number(k.amountPaise ?? 0n), 0);
    const scratched = cards.filter((k) => k.revealedAt != null);
    const approved = cards.filter((k) => k.approvalStatus === 'APPROVED');
    const rejected = cards.filter((k) => k.approvalStatus === 'REJECTED');
    let bindingCleared = false;
    let upiCleared = false;
    let redeemAgainBlocked: string | null = null;
    let mobileEditUpiNotice: string | null = null;
    if (!r.deletedAt) {
      const db = this.prisma as unknown as Tx;
      const outletRow = await this.prisma.scratchOutlet.findFirst({ where: { id: r.outletId, clientId }, select: OUTLET_SELECT });
      const others = await ScratchRedemptionAdminService.liveOthers(db, clientId, r.outletId, r.id);
      if (outletRow) {
        const rm = ScratchRedemptionAdminService.outletRemovalData(outletRow, r, others);
        bindingCleared = rm.next.resetBinding;
        upiCleared = rm.clearUpi;
        redeemAgainBlocked = await this.redeemAgainBlock(db, clientId, campaignId, outletRow, r, others, scratchOneRedemptionPerOutletOn(client?.features));
        if (ScratchRedemptionAdminService.upiFromThisLink(outletRow, r)) mobileEditUpiNotice = upiClearedText(maskUpi(r.upiIdSnapshot) ?? '', 'will be');
      }
    }
    const impact = {
      scratched: { cards: scratched.length, amountPaise: sum(scratched) },
      approved: { cards: approved.length, amountPaise: sum(approved) },
      rejected: { cards: rejected.length },
      bindingCleared,
      upiCleared,
      /** null = the outlet can be given cards again after a delete; otherwise why not (said in the confirm). */
      redeemAgainBlocked,
    };
    const deletedBy = r.deletedById ? await this.prisma.user.findFirst({ where: { id: r.deletedById }, select: { name: true } }) : null;
    const repName = ScratchRedemptionAdminService.repName(r);
    return {
      redemption: {
        id: r.id,
        ref: r.ref,
        createdAt: r.createdAt,
        outlet: {
          id: r.outlet.id,
          outletCode: r.outlet.outletCode,
          name: r.outlet.name,
          beatName: r.outlet.beatName,
          noIdYet: !r.outlet.outletCode,
          display: outletLabel(r.outlet),
        },
        mobile: r.outletMobile,
        cardCount: r.cardCount,
        club: { id: r.club.id, name: r.club.name },
        outletProgress: r.outletProgress,
        rep: { salesUserId: r.redeemedBySalesUserId, name: repName, employeeCode: r.redeemedBySalesUser?.employeeCode ?? null },
        deleted: r.deletedAt ? { at: r.deletedAt, by: deletedBy?.name ?? (r.deletedById ? 'Unknown person' : null), reason: r.deleteReason ?? '' } : null,
      },
      locked: verdict.locked,
      lockedMessage: verdict.locked ? verdict.message : null,
      paymentFiles: verdict.locked ? verdict.files.map((f) => ({ code: f.code, createdAt: f.createdAt })) : [],
      outletMapping: outletMappingEnabledFrom(client?.features),
      /** The campaign's measure (scratch/measure.ts) — how this campaign's cases / purchase-value figures read. */
      measure: measureOf(c.settings),
      upiCorrection: { outletId: r.outlet.id, outletCode: r.outlet.outletCode, upiId: r.outlet.upiId },
      /** Owner 2026-12-15: shown in the Edit form when the mobile is changed — null when there is no link UPI to clear. */
      mobileEditUpiNotice,
      impact,
      deletePreview: {
        cardCount: r.cardCount,
        repName,
        text: deletePreviewText(r.cardCount, repName),
        lines: deleteConfirmLines({ cardCount: r.cardCount, repName, ...impact }),
      },
    };
  }

  // ── shared tx steps ───────────────────────────────────────────────────────────────────────────────────────────────

  private static reasonOf(raw: unknown): string {
    const r = checkReason(raw);
    if ('error' in r) throw adminError(BadRequestException, r.error, 'reason');
    return r.reason;
  }

  private static requestIdOf(raw: unknown): string {
    if (!isRequestIdShaped(raw)) throw adminError(BadRequestException, REQUEST_ID_MESSAGE, null);
    return raw;
  }

  private async findChange(db: Db, campaignId: string, actorUserId: string, requestKey: string) {
    return db.scratchRedemptionChange.findUnique({
      where: { campaignId_actorUserId_requestKey: { campaignId, actorUserId, requestKey } },
      select: { redemptionId: true, kind: true, after: true, payloadHash: true },
    });
  }

  /** A repeat of the SAME request returns its first result; the key reused for another change ⇒ a loud 409. */
  private replayOf<R extends { replayed: boolean }>(
    prior: { redemptionId: string; kind: string; after: Prisma.JsonValue; payloadHash: string },
    redemptionId: string,
    kind: 'DELETE' | 'EDIT',
    payloadHash: string,
  ): R {
    if (prior.redemptionId !== redemptionId || prior.kind !== kind || prior.payloadHash !== payloadHash) {
      throw adminError(ConflictException, REQUEST_REUSED_MESSAGE, null);
    }
    const resp = isObj(prior.after) && isObj(prior.after.response) ? prior.after.response : {};
    return { ...resp, replayed: true } as unknown as R;
  }

  /** Campaign FOR SHARE → outlet-upload lock SHARED → payouts writer lock → the sorted outlet / mobile / shop keys. */
  private async takeLocks(tx: Tx, clientId: string, campaignId: string, keys: string[]): Promise<void> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM scratch_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
    if (!locked.length) throw new NotFoundException('Campaign not found');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${scratchPayoutsLockKey(campaignId)}))`;
    for (const k of [...keys].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
  }

  /** The redemption row FOR UPDATE, re-read; refused when deleted meanwhile or when a card is in a payment file. */
  private async lockRedemption(tx: Tx, clientId: string, campaignId: string, campaignCode: string, redemptionId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM scratch_redemptions WHERE id = ${redemptionId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId} FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('Redemption not found in this campaign.');
    const r = await this.load(tx, clientId, campaignId, redemptionId);
    if (r.deletedAt) throw adminError(ConflictException, ALREADY_DELETED_MESSAGE, null);
    await tx.$queryRaw`SELECT id FROM scratch_cards WHERE "redemptionId" = ${redemptionId} AND "clientId" = ${clientId} ORDER BY id FOR UPDATE`;
    const { verdict, cards } = await this.lockState(tx, clientId, campaignCode, redemptionId);
    if (verdict.locked) throw adminError(ConflictException, verdict.message, null);
    if (cards.length !== r.cardCount) {
      throw adminError(ConflictException, `This redemption should have ${r.cardCount} card(s) but ${cards.length} were found — nothing was changed. Tell the Gifsy tech team.`, null);
    }
    return { r, cards };
  }

  private async lockOutletRow(tx: Tx, clientId: string, campaignId: string, outletId: string): Promise<OutletRow> {
    await tx.$queryRaw`SELECT id FROM scratch_outlets WHERE id = ${outletId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId} FOR UPDATE`;
    const o = await tx.scratchOutlet.findFirst({ where: { id: outletId, clientId, campaignId }, select: OUTLET_SELECT });
    if (!o) throw adminError(ConflictException, 'The outlet changed — reload and try again.', 'outlet');
    return o;
  }

  /** The outlet's OTHER live redemptions (read under the outlet lock — every redemption of an outlet takes it). */
  private static async liveOthers(tx: Tx, clientId: string, outletId: string, exceptRedemptionId: string): Promise<RemainingRedemptions> {
    const a = await tx.scratchRedemption.aggregate({
      where: { clientId, outletId, ...LIVE_REDEMPTION, id: { not: exceptRedemptionId } },
      _count: { _all: true },
      _max: { casesAfter: true },
      _sum: { cardCount: true },
    });
    return { count: a._count._all, maxCasesAfterCents: a._max.casesAfter == null ? null : toCents(a._max.casesAfter), cards: a._sum.cardCount ?? 0 };
  }

  /**
   * Was the outlet's UPI entered through THIS redemption's link? The link capture writes the outlet's UPI and the
   * redemption's snapshot in one transaction with the same timestamp (QR / MANUAL). A UPI the outlet already had (an
   * earlier link) or a Gifsy correction is NOT this link's — kept. (Outlet uploads carry no UPI in this module.)
   */
  static upiFromThisLink(
    o: { upiKey: string | null; upiCaptureMethod: string | null; upiCapturedAt: Date | null },
    red: { upiIdSnapshot: string | null; upiCapturedAt: Date | null },
  ): boolean {
    return (
      !!red.upiIdSnapshot &&
      !!o.upiKey &&
      upiKeyOf(red.upiIdSnapshot) === o.upiKey &&
      (o.upiCaptureMethod === 'QR' || o.upiCaptureMethod === 'MANUAL') &&
      !!o.upiCapturedAt &&
      !!red.upiCapturedAt &&
      o.upiCapturedAt.getTime() === red.upiCapturedAt.getTime()
    );
  }

  /** The outlet fields once `red` leaves it (delete / move). UPI: cleared only with the binding, and only when it is the UPI this redemption's link gave. */
  private static outletRemovalData(o: OutletRow, red: RedRow, others: RemainingRedemptions) {
    const next = outletAfterRemoval(others);
    const upiFromThisLink = ScratchRedemptionAdminService.upiFromThisLink(o, red);
    const clearUpi = next.resetBinding && upiFromThisLink;
    return {
      next,
      clearUpi,
      data: {
        cumulativeCases: centsToCases(next.casesCents),
        cardsIssued: next.cardsIssued,
        ...(next.resetBinding ? { boundMobile: null, clubId: null } : {}),
        ...(clearUpi ? { upiId: null, upiKey: null, upiCaptureMethod: null, upiCapturedAt: null } : {}),
      } satisfies Prisma.ScratchOutletUpdateInput,
    };
  }

  // ── DELETE ────────────────────────────────────────────────────────────────────────────────────────────────────────

  async remove(user: JwtPayload, campaignId: string, redemptionId: string, dto: DeleteDto): Promise<RedemptionDeleteResult> {
    const clientId = this.clientOf(user);
    const reason = ScratchRedemptionAdminService.reasonOf(dto.reason);
    const requestKey = ScratchRedemptionAdminService.requestIdOf(dto.requestId);
    const payloadHash = payloadHashOf({ kind: 'DELETE', redemptionId, reason });
    // Tenant + campaign + redemption FIRST (audit 2026-12-15), then the replay lookup.
    const c = await this.campaignCode(this.prisma, clientId, campaignId);
    const pre = await this.load(this.prisma, clientId, campaignId, redemptionId);
    const prior = await this.findChange(this.prisma, campaignId, user.sub, requestKey);
    if (prior) return this.replayOf<RedemptionDeleteResult>(prior, redemptionId, 'DELETE', payloadHash);
    if (pre.deletedAt) throw adminError(ConflictException, ALREADY_DELETED_MESSAGE, null);
    const once = scratchOneRedemptionPerOutletOn((await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features);
    const keys = adminLockKeys(campaignId, [pre.outlet.outletCodeKey], [pre.outletMobile], once ? this.shopKeys(campaignId, pre.outlet) : []);
    let result: RedemptionDeleteResult;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await this.takeLocks(tx, clientId, campaignId, keys);
        const again = await this.findChange(tx, campaignId, user.sub, requestKey);
        if (again) return this.replayOf<RedemptionDeleteResult>(again, redemptionId, 'DELETE', payloadHash);
        const { r, cards } = await this.lockRedemption(tx, clientId, campaignId, c.code, redemptionId);
        if (r.outletId !== pre.outletId || r.outletMobile !== pre.outletMobile) {
          throw adminError(ConflictException, 'This redemption was changed a moment ago — reload and try again. Nothing was deleted.', null);
        }
        const outlet = await this.lockOutletRow(tx, clientId, campaignId, r.outletId);
        if (once) this.assertShopKeysHeld(keys, campaignId, outlet);
        const now = new Date();

        // 1. Give the drawn values back to the pool (the draw's own lock order: the club's denominations, by amount).
        await this.undoDraw(tx, clientId, campaignId, r.clubId, cards);

        // 2. Cards back to the rep: HELD, unscratched, valueless, undecided, no redemption.
        const reset = await tx.scratchCard.updateMany({
          where: { id: { in: cards.map((k) => k.id) }, clientId, redemptionId: r.id, status: 'ISSUED', payoutStatus: 'NONE', currentExportId: null },
          data: cardResetData(r.redeemedBySalesUserId),
        });
        if (reset.count !== cards.length) throw adminError(ConflictException, 'A card of this redemption changed while it was being deleted. Nothing was deleted — reload and try again.', null);

        // 3. The outlet: cases + cards off; binding / club / its link's UPI reset when this was its only redemption.
        const others = await ScratchRedemptionAdminService.liveOthers(tx, clientId, outlet.id, r.id);
        const rm = ScratchRedemptionAdminService.outletRemovalData(outlet, r, others);
        await tx.scratchOutlet.update({ where: { id: outlet.id }, data: rm.data });
        const redeemAgainBlocked = await this.redeemAgainBlock(tx, clientId, campaignId, outlet, r, others, once);

        // 4. Soft delete + the link stops for good + unsent messages cancelled.
        await tx.scratchRedemption.update({ where: { id: r.id }, data: { deletedAt: now, deletedById: user.sub, deleteReason: reason } });
        await tx.scratchLinkToken.updateMany({ where: { redemptionId: r.id, clientId, revokedAt: null }, data: { revokedAt: now } });
        const cancelled = await tx.scratchMessage.updateMany({
          where: { redemptionId: r.id, clientId, status: 'QUEUED', attemptedAt: null },
          data: { status: 'FAILED', error: DELETED_MESSAGE_ERROR },
        });
        const inFlight = await tx.scratchMessage.count({ where: { redemptionId: r.id, clientId, status: 'QUEUED' } });

        const repName = ScratchRedemptionAdminService.repName(r);
        const response: RedemptionDeleteResult = {
          replayed: false,
          ref: r.ref,
          cardsReturned: cards.length,
          returnedTo: repName,
          messagesCancelled: cancelled.count,
          ...(inFlight ? { messagesInFlight: inFlight } : {}),
          message:
            `${r.ref} deleted. ${cards.length} card${cards.length === 1 ? '' : 's'} went back to ${repName}; the outlet's link no longer works; ` +
            (redeemAgainBlocked ?? `${outletLabel(outlet)} can be given cards again.`) +
            (cancelled.count ? ` ${cancelled.count} unsent message${cancelled.count === 1 ? ' was' : 's were'} cancelled.` : '') +
            // Already claimed by the sender: it checks the redemption again just before sending and skips a deleted one —
            // unless it was past that check when the delete committed. So "may", never "could not be stopped".
            (inFlight ? ` ${inFlight} message${inFlight === 1 ? ' was' : 's were'} already on the way at that moment — it is checked again just before sending and is normally stopped, but may still reach the outlet.` : ''),
        };
        const before = {
          ref: r.ref,
          outlet: { id: outlet.id, outletCode: outlet.outletCode, name: outlet.name, cumulativeCases: outlet.cumulativeCases.toString(), cardsIssued: outlet.cardsIssued, boundMobile: outlet.boundMobile, clubId: outlet.clubId, upiId: outlet.upiId },
          mobile: r.outletMobile,
          clubId: r.clubId,
          casesBefore: r.casesBefore.toString(),
          casesAfter: r.casesAfter.toString(),
          outletProgress: r.outletProgress,
          rep: { salesUserId: r.redeemedBySalesUserId, name: repName },
          redeemedAt: r.createdAt.toISOString(),
          cards: cards.map((k) => ({ id: k.id, cardNumber: k.cardNumber, slot: k.slot, amountPaise: big(k.amountPaise), zoneKey: k.zoneKey, revealedAt: k.revealedAt, approvalStatus: k.approvalStatus })),
        };
        const after = {
          outlet: { cumulativeCases: rm.data.cumulativeCases, cardsIssued: rm.data.cardsIssued, bindingReset: rm.next.resetBinding, upiCleared: rm.clearUpi },
          messagesCancelled: cancelled.count,
          response,
        };
        await tx.scratchRedemptionChange.create({
          data: {
            clientId,
            campaignId,
            redemptionId: r.id,
            kind: 'DELETE',
            reason,
            actorUserId: user.sub,
            requestKey,
            payloadHash,
            redeemedBySalesUserId: r.redeemedBySalesUserId,
            cardIds: cards.map((k) => k.id),
            before: before as Prisma.InputJsonValue,
            after: after as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'DELETE',
            entityType: 'ScratchRedemption',
            entityId: r.id,
            oldValues: before as Prisma.InputJsonValue,
            newValues: { deleted: true, reason, ...after, response: undefined } as Prisma.InputJsonValue,
            metadata: { clientId, campaignId, ref: r.ref, source: 'gifsy-redemption-delete', requestKey, assumed: user.assumed === true } as Prisma.InputJsonValue,
          },
        });
        return response;
      }, TX_OPTS);
    } catch (e) {
      const replay = await this.raceReplay<RedemptionDeleteResult>(e, campaignId, user.sub, requestKey, redemptionId, 'DELETE', payloadHash);
      if (replay) return replay;
      throw e;
    }
    if (!result.replayed) await this.outletNotice({ kind: 'DELETED', clientId, campaignId, redemptionId, ref: result.ref, mobile: pre.outletMobile });
    return result;
  }

  /**
   * THE one place a message to the outlet about a Gifsy delete / mobile change would go (after commit). Owner decision
   * PENDING (2026-12-15: tell the outlet on delete? tell the OLD number on a mobile change?) — until then NOTHING is
   * sent, on purpose; the outlet's link simply says "This link is no longer valid". Never throws.
   */
  private async outletNotice(_n: { kind: 'DELETED' | 'MOBILE_CHANGED'; clientId: string; campaignId: string; redemptionId: string; ref: string; mobile: string }): Promise<void> {
    return;
  }

  /** P2002 on the request key = a twin of this request committed first ⇒ its result. */
  private async raceReplay<R extends { replayed: boolean }>(
    e: unknown,
    campaignId: string,
    actor: string,
    requestKey: string,
    redemptionId: string,
    kind: 'DELETE' | 'EDIT',
    payloadHash: string,
  ): Promise<R | null> {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) return null;
    const target = JSON.stringify(e.meta?.target ?? '');
    if (!target.includes('requestKey') && !target.includes('scratch_redemption_changes')) return null;
    const prior = await this.findChange(this.prisma, campaignId, actor, requestKey);
    return prior ? this.replayOf<R>(prior, redemptionId, kind, payloadHash) : null;
  }

  /** Decrement ScratchDenomination.drawnCount + ScratchZoneDraw.count for the cards' values (guarded; never below 0). */
  private async undoDraw(tx: Tx, clientId: string, campaignId: string, clubId: string, cards: LockCard[]): Promise<void> {
    const undo = drawToUndo(cards, UNZONED);
    if (!undo.length) return;
    await tx.$queryRaw`
      SELECT id FROM scratch_denominations
      WHERE "clubId" = ${clubId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId}
      ORDER BY "amountPaise" FOR UPDATE`;
    const byAmount = new Map<bigint, number>();
    for (const u of undo) byAmount.set(u.amountPaise, (byAmount.get(u.amountPaise) ?? 0) + u.count);
    for (const [amount, n] of byAmount) {
      const d = await tx.$executeRaw`
        UPDATE scratch_denominations SET "drawnCount" = "drawnCount" - ${n}, "updatedAt" = now()
        WHERE "clubId" = ${clubId} AND "clientId" = ${clientId} AND "amountPaise" = ${amount} AND "drawnCount" >= ${n}`;
      if (d !== 1) throw adminError(ConflictException, `The card pool does not match these cards (₹${Number(amount) / 100}). Nothing was changed — tell the Gifsy tech team.`, null);
    }
    for (const u of undo) {
      const z = await tx.$executeRaw`
        UPDATE scratch_zone_draws SET count = count - ${u.count}
        WHERE "clubId" = ${clubId} AND "clientId" = ${clientId} AND "zoneKey" = ${u.zoneKey} AND "amountPaise" = ${u.amountPaise} AND count >= ${u.count}`;
      if (z !== 1) throw adminError(ConflictException, 'The zone tally does not match these cards. Nothing was changed — tell the Gifsy tech team.', null);
    }
  }

  /** "One redemption per outlet per campaign" shop keys of an outlet (the redeem submit's own key shapes). */
  private shopKeys(campaignId: string, o: { id: string; name: string | null; beatName: string | null; tdsSameAsOutletId: string | null }): string[] {
    const keys = [oneRedemptionRootLockKey(campaignId, o.tdsSameAsOutletId ?? o.id)];
    const nk = outletNameKey(o.name);
    if (nk) keys.push(oneRedemptionNameLockKey(campaignId, nk, outletTextKey(o.beatName)));
    return keys;
  }

  /** The once-only shop keys were read BEFORE the locks: refuse if the outlet's shop identity changed meanwhile. */
  private assertShopKeysHeld(keys: string[], campaignId: string, o: { id: string; name: string | null; beatName: string | null; tdsSameAsOutletId: string | null }): void {
    if (this.shopKeys(campaignId, o).some((k) => !keys.includes(k))) {
      throw adminError(ConflictException, 'The outlet changed a moment ago (name, beat or "same shop") — reload and try again. Nothing was changed.', 'outlet');
    }
  }

  // ── EDIT ──────────────────────────────────────────────────────────────────────────────────────────────────────────

  async edit(user: JwtPayload, campaignId: string, redemptionId: string, dto: EditDto, callerOrigin = ''): Promise<RedemptionEditResult> {
    const clientId = this.clientOf(user);
    const reason = ScratchRedemptionAdminService.reasonOf(dto.reason);
    const requestKey = ScratchRedemptionAdminService.requestIdOf(dto.requestId);
    const typedMobile = typeof dto.mobile === 'string' && dto.mobile.trim() ? normaliseOutletMobile(dto.mobile) : null;
    const payloadHash = payloadHashOf({
      kind: 'EDIT',
      redemptionId,
      reason,
      mobile: typedMobile && 'mobile' in typedMobile ? typedMobile.mobile : (dto.mobile ?? null),
      outletId: dto.outletId?.trim() || null,
      outletCode: dto.outletCode?.trim() || null,
      newOutletName: dto.newOutletName?.trim() || null,
      newOutletBeat: dto.newOutletBeat?.trim() || null,
    });
    // Tenant + campaign + redemption FIRST (audit 2026-12-15), then the replay lookup.
    const c = await this.campaignCode(this.prisma, clientId, campaignId);
    const pre = await this.load(this.prisma, clientId, campaignId, redemptionId);
    const prior = await this.findChange(this.prisma, campaignId, user.sub, requestKey);
    if (prior) return this.settlePending(clientId, prior, this.replayOf<RedemptionEditResult>(prior, redemptionId, 'EDIT', payloadHash));
    if (pre.deletedAt) throw adminError(ConflictException, ALREADY_DELETED_MESSAGE, null);
    const features = (await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features;
    const mapping = outletMappingEnabledFrom(features);
    const once = scratchOneRedemptionPerOutletOn(features);
    const free = scratchFreeOutletNameOn(features);

    let newMobile: string | null = null;
    if (typeof dto.mobile === 'string' && dto.mobile.trim()) {
      const m = normaliseOutletMobile(dto.mobile);
      if ('error' in m) throw adminError(BadRequestException, m.error, 'mobile');
      if (m.mobile !== pre.outletMobile) newMobile = m.mobile;
    }
    let target = await this.targetOf(clientId, campaignId, dto, mapping, free);
    if (target && target.key === pre.outlet.outletCodeKey) target = null; // same outlet = no move
    if (!newMobile && !target) throw adminError(BadRequestException, NOTHING_TO_CHANGE_MESSAGE, null);

    // Lock keys: every outlet + mobile involved (+ the once-only shop keys of both outlets when that switch is on).
    const targetRow =
      target?.kind === 'ID'
        ? await this.prisma.scratchOutlet.findFirst({ where: { id: target.outletId, clientId, campaignId }, select: OUTLET_SELECT })
        : target?.kind === 'CODE'
          ? await this.prisma.scratchOutlet.findFirst({ where: { clientId, campaignId, outletCodeKey: target.key }, select: OUTLET_SELECT })
          : null;
    const extra: string[] = [];
    if (once) {
      extra.push(...this.shopKeys(campaignId, pre.outlet));
      if (targetRow) extra.push(...this.shopKeys(campaignId, targetRow));
      if (target?.kind === 'NEW') {
        const nk = outletNameKey(target.name);
        if (nk) extra.push(oneRedemptionNameLockKey(campaignId, nk, outletTextKey(target.beatName)));
      }
    }
    const keys = adminLockKeys(campaignId, [pre.outlet.outletCodeKey, target?.key ?? ''], [pre.outletMobile, newMobile ?? ''], extra);
    const { token, hash } = mintLinkToken();

    let out:
      | { response: RedemptionEditResult; messageIds: string[]; lines: string[]; moveUpi: boolean; upiCleared: string | null; oldMobile: string | null }
      | { replay: RedemptionEditResult };
    try {
      out = await this.prisma.$transaction(async (tx) => {
        await this.takeLocks(tx, clientId, campaignId, keys);
        const again = await this.findChange(tx, campaignId, user.sub, requestKey);
        if (again) return { replay: this.replayOf<RedemptionEditResult>(again, redemptionId, 'EDIT', payloadHash) };
        const { r, cards } = await this.lockRedemption(tx, clientId, campaignId, c.code, redemptionId);
        if (r.outletId !== pre.outletId || r.outletMobile !== pre.outletMobile) {
          throw adminError(ConflictException, 'This redemption was changed a moment ago — reload and try again. Nothing was changed.', null);
        }
        const oldOutlet = await this.lockOutletRow(tx, clientId, campaignId, r.outletId);
        const othersOnOld = await ScratchRedemptionAdminService.liveOthers(tx, clientId, oldOutlet.id, r.id);
        const finalMobile = newMobile ?? r.outletMobile;
        const now = new Date();

        // ── target outlet (move) ──
        let dest: OutletRow | null = null;
        let createDest: Prisma.ScratchOutletUncheckedCreateInput | null = null;
        if (target) {
          const t = await this.resolveTargetTx(tx, clientId, campaignId, c, target, mapping, r);
          dest = t.row;
          createDest = t.create;
          if (dest && dest.id === oldOutlet.id) dest = null;
          if (dest || createDest) await this.assertMayMove(tx, clientId, campaignId, r, dest, createDest, { mapping, once });
        }
        if (once) for (const o of [oldOutlet, dest]) if (o) this.assertShopKeysHeld(keys, campaignId, o);
        const moving = !!(dest || createDest);
        if (!moving && !newMobile) throw adminError(BadRequestException, NOTHING_TO_CHANGE_MESSAGE, null);

        // ── mobile rules for the outlet the redemption ends up on ──
        const releasesOld = moving && othersOnOld.count === 0;
        if (newMobile && !moving && othersOnOld.count > 0) {
          throw adminError(
            ConflictException,
            `This outlet has ${othersOnOld.count} other redemption(s) on mobile ${r.outletMobile} — one mobile per outlet. The mobile can be changed only when this is the outlet's only redemption; delete and redo instead.`,
            'mobile',
          );
        }
        const finalOutletRow = dest ?? (moving ? null : oldOutlet);
        if (finalOutletRow?.uploadMobile && finalOutletRow.uploadMobile !== finalMobile) {
          throw adminError(ConflictException, `This outlet's registered mobile is ${finalOutletRow.uploadMobile} — the redemption must use that number.`, 'mobile');
        }
        if (dest?.boundMobile && dest.boundMobile !== finalMobile) {
          throw adminError(ConflictException, `That outlet is already linked to mobile ${dest.boundMobile} for this campaign — one mobile per outlet.`, moving && !newMobile ? 'outlet' : 'mobile');
        }
        const clash = await tx.scratchOutlet.findMany({
          where: { clientId, campaignId, OR: [{ boundMobile: finalMobile }, { uploadMobile: finalMobile }], ...(finalOutletRow ? { id: { not: finalOutletRow.id } } : {}) },
          select: { id: true, outletCode: true, name: true, boundMobile: true, uploadMobile: true },
        });
        for (const o of clash) {
          // The old outlet's binding goes away with this move (its only redemption) — unless the number is its UPLOADED one.
          if (o.id === oldOutlet.id && releasesOld && o.uploadMobile !== finalMobile) continue;
          const label = outletLabel(o);
          throw adminError(
            ConflictException,
            o.boundMobile === finalMobile
              ? `This mobile is already linked to outlet ${label} for this campaign — one mobile per outlet.`
              : `This mobile is the registered mobile of outlet ${label} in the outlet list — one mobile per outlet.`,
            'mobile',
          );
        }
        if (newMobile) {
          await this.assertNotStaffMobile(tx, clientId, newMobile);
          const issued = await tx.scratchRedemption.aggregate({
            where: { clientId, campaignId, clubId: r.clubId, outletMobile: newMobile, ...LIVE_REDEMPTION, id: { not: r.id } },
            _sum: { cardCount: true },
          });
          if ((issued._sum.cardCount ?? 0) + r.cardCount > r.club.capPerOutlet) {
            throw adminError(ConflictException, `This mobile already has ${issued._sum.cardCount ?? 0} ${r.club.name} card(s) — with these ${r.cardCount} it would pass the limit of ${r.club.capPerOutlet} per mobile.`, 'mobile');
          }
        }

        // ── UPI given through this redemption's link (payment goes to the outlet's UPI) ──
        // Owner 2026-12-15: a MOBILE change clears the UPI entered through the old link (the new number's owner confirms
        // their own UPI on the new link). Otherwise a move carries it along.
        const clearUpiOnMobile = !!newMobile && ScratchRedemptionAdminService.upiFromThisLink(oldOutlet, r);
        const upiClearedMasked = clearUpiOnMobile ? (maskUpi(r.upiIdSnapshot) ?? '') : null;
        const UPI_CLEAR = { upiId: null, upiKey: null, upiCaptureMethod: null, upiCapturedAt: null } as const;
        let moveUpi = false;
        if (moving && r.upiIdSnapshot && !clearUpiOnMobile) {
          const snapKey = upiKeyOf(r.upiIdSnapshot);
          const destKey = dest?.upiKey ?? null;
          if (destKey && destKey !== snapKey) {
            throw adminError(
              ConflictException,
              'The outlet you picked already has a different UPI ID from the one this outlet gave on its link. Correct the UPI ID first (Payments → UPI correction), or delete this redemption and redo it.',
              'outlet',
            );
          }
          if (!destKey) {
            if (oldOutlet.upiKey === snapKey && othersOnOld.count > 0) {
              throw adminError(
                ConflictException,
                "This outlet's UPI ID is also used by its other redemption(s) and one UPI ID can belong to one outlet only — delete this redemption and redo it on the right outlet instead.",
                'outlet',
              );
            }
            moveUpi = true;
          }
        }

        // ── apply ──
        const changes: RedemptionEditResult['changed'] = {};
        let link: { messageIds: string[] } | null = null;
        let linkNotSent: RedemptionEditResult['linkNotSent'] = null;
        const casesDeltaCents = Math.max(0, toCents(r.casesAfter) - toCents(r.casesBefore));
        let destOutlet: { id: string; outletCode: string; name: string | null } = oldOutlet;
        let casesBefore = r.casesBefore.toString();
        let casesAfter = r.casesAfter.toString();
        if (moving) {
          // Old outlet first (its UPI may move to the destination — upiKey is unique per campaign).
          const rm = ScratchRedemptionAdminService.outletRemovalData(oldOutlet, r, othersOnOld);
          // A link UPI cleared by a mobile change comes off the old outlet only when no other live redemption of it uses
          // it (one mobile per outlet ⇒ those were given by the same person — their payments keep it).
          const oldData = { ...rm.data, ...((moveUpi && oldOutlet.upiKey === upiKeyOf(r.upiIdSnapshot!)) || (clearUpiOnMobile && othersOnOld.count === 0) ? UPI_CLEAR : {}) };
          await tx.scratchOutlet.update({ where: { id: oldOutlet.id }, data: oldData });
          const upiData = moveUpi
            ? { upiId: r.upiIdSnapshot, upiKey: upiKeyOf(r.upiIdSnapshot!), upiCaptureMethod: oldOutlet.upiCaptureMethod ?? ('MANUAL' as const), upiCapturedAt: oldOutlet.upiCapturedAt ?? now }
            : {};
          if (createDest) {
            const created = await tx.scratchOutlet.create({
              data: { ...createDest, boundMobile: finalMobile, clubId: r.clubId, cumulativeCases: centsToCases(casesDeltaCents), cardsIssued: r.cardCount, ...upiData },
              select: OUTLET_SELECT,
            });
            casesBefore = '0';
            casesAfter = centsToCases(casesDeltaCents);
            destOutlet = created;
          } else {
            const d = dest!;
            const beforeCents = toCents(d.cumulativeCases);
            casesBefore = centsToCases(beforeCents);
            casesAfter = centsToCases(beforeCents + casesDeltaCents);
            await tx.scratchOutlet.update({
              where: { id: d.id },
              data: { boundMobile: finalMobile, clubId: r.clubId, cumulativeCases: casesAfter, cardsIssued: { increment: r.cardCount }, ...upiData },
            });
            destOutlet = d;
          }
          changes.outlet = { from: outletLabel(oldOutlet), to: outletLabel(destOutlet) };
        } else if (newMobile) {
          await tx.scratchOutlet.update({ where: { id: oldOutlet.id }, data: { boundMobile: newMobile, ...(clearUpiOnMobile ? UPI_CLEAR : {}) } });
        }

        const redData: Prisma.ScratchRedemptionUpdateInput = {
          ...(moving ? { outlet: { connect: { id: destOutlet.id } }, casesBefore, casesAfter } : {}),
          ...(newMobile ? { outletMobile: newMobile } : {}),
          // The new link asks for UPI again (the normal not-yet-confirmed path): no snapshot, and "UPI given" goes back.
          ...(clearUpiOnMobile
            ? { upiIdSnapshot: null, upiCapturedAt: null, ...(r.outletProgress === 'UPI_CAPTURED' ? { outletProgress: 'LINK_SENT' as const } : {}) }
            : {}),
        };
        if (newMobile) {
          changes.mobile = { from: r.outletMobile, to: newMobile };
          // A new link to the new number; every older link of this redemption stops for good ("no longer valid").
          Object.assign(redData, { linkTokenHash: hash, linkIssuedAt: now, linkSendCount: { increment: 1 }, publicAttempts: 0 });
          await tx.scratchLinkToken.updateMany({ where: { redemptionId: r.id, clientId, revokedAt: null }, data: { revokedAt: now } });
          await tx.scratchLinkToken.create({ data: { hash, clientId, campaignId, redemptionId: r.id, source: 'GIFSY_EDIT', createdById: user.sub } });
          await tx.scratchMessage.updateMany({
            where: { redemptionId: r.id, clientId, kind: { in: LINK_MESSAGE_KINDS }, status: 'QUEUED', attemptedAt: null },
            data: { status: 'FAILED', error: MOBILE_CHANGED_MESSAGE_ERROR },
          });
          // No link when it can't be used (audit 2026-12-15): the campaign is closed, or the outlet already scratched
          // every card. The mobile is still updated (and the old link still stops) — said plainly in the message.
          const camp = await tx.scratchCampaign.findFirstOrThrow({ where: { id: campaignId, clientId }, select: { settings: true, redemptionOn: true, startsAt: true, endsAt: true } });
          const cl = await tx.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
          const live = campaignLiveState(camp, cl && cl.status !== 'INACTIVE' ? cl.features : {});
          linkNotSent = live !== 'LIVE' ? 'CAMPAIGN_CLOSED' : r.outletProgress === 'SCRATCHED' ? 'ALL_SCRATCHED' : null;
          if (!linkNotSent) {
            link = { messageIds: await this.writeLinkOutbox(tx, { clientId, campaignId, redemptionId: r.id, mobile: newMobile, hash, settings: settingsOf(camp.settings), userId: user.sub }) };
          }
        }
        await tx.scratchRedemption.update({ where: { id: r.id }, data: redData });

        const lines = [changes.mobile ? `Mobile ${changes.mobile.from} → ${changes.mobile.to}` : null, changes.outlet ? `Outlet ${changes.outlet.from} → ${changes.outlet.to}` : null].filter(
          (x): x is string => !!x,
        );
        const response: RedemptionEditResult = {
          replayed: false,
          ref: r.ref,
          changed: changes,
          link: null,
          linkNotSent,
          // Stored as PENDING until the send outcome is recorded (below): a replay during the send — or after a crash
          // before the outcome was stored — says "being sent / not known yet", never a false "not sent".
          linkPending: !!link,
          message: editMessage({ ref: r.ref, lines, mobileChanged: !!newMobile, linkNotSent, link: null, upiMoved: moveUpi, linkPending: !!link, upiCleared: upiClearedMasked }),
        };
        const before = {
          ref: r.ref,
          mobile: r.outletMobile,
          outlet: { id: oldOutlet.id, outletCode: oldOutlet.outletCode, name: oldOutlet.name, label: outletLabel(oldOutlet) },
          casesBefore: r.casesBefore.toString(),
          casesAfter: r.casesAfter.toString(),
        };
        const after = {
          mobile: finalMobile,
          outlet: { id: destOutlet.id, outletCode: destOutlet.outletCode, name: destOutlet.name, label: outletLabel(destOutlet) },
          casesBefore,
          casesAfter,
          changes: lines,
          upiMoved: moveUpi,
          upiCleared: upiClearedMasked,
          /** The LINK_RESEND outbox rows — a replay while the outcome is pending reads their real status. */
          linkMessageIds: link?.messageIds ?? [],
          response,
        };
        await tx.scratchRedemptionChange.create({
          data: {
            clientId,
            campaignId,
            redemptionId: r.id,
            kind: 'EDIT',
            reason,
            actorUserId: user.sub,
            requestKey,
            payloadHash,
            redeemedBySalesUserId: r.redeemedBySalesUserId,
            cardIds: cards.map((k) => k.id),
            before: before as Prisma.InputJsonValue,
            after: after as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'UPDATE',
            entityType: 'ScratchRedemption',
            entityId: r.id,
            oldValues: before as Prisma.InputJsonValue,
            newValues: { reason, ...after, response: undefined, ...(newMobile ? { linkRotated: true } : {}) } as Prisma.InputJsonValue,
            metadata: { clientId, campaignId, ref: r.ref, source: 'gifsy-redemption-edit', requestKey, assumed: user.assumed === true, ...(newMobile ? { mobile: maskMobile(newMobile), linkTokenHash: hash } : {}) } as Prisma.InputJsonValue,
          },
        });
        return { response, messageIds: link?.messageIds ?? [], lines, moveUpi, upiCleared: upiClearedMasked, oldMobile: newMobile ? r.outletMobile : null };
      }, TX_OPTS);
    } catch (e) {
      const replay = await this.raceReplay<RedemptionEditResult>(e, campaignId, user.sub, requestKey, redemptionId, 'EDIT', payloadHash);
      if (replay) {
        const row = await this.findChange(this.prisma, campaignId, user.sub, requestKey);
        return row ? this.settlePending(clientId, row, replay) : replay;
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const target = JSON.stringify(e.meta?.target ?? '');
        if (target.includes('boundMobile')) throw adminError(ConflictException, 'This mobile was just linked to another outlet — one mobile per outlet. Nothing was changed.', 'mobile');
        if (target.includes('upiKey')) throw adminError(ConflictException, 'That UPI ID belongs to another outlet of this campaign — one UPI ID per outlet. Nothing was changed.', 'outlet');
        if (target.includes('outletCodeKey')) throw adminError(ConflictException, 'That outlet was just added by someone else — search again. Nothing was changed.', 'outlet');
        throw adminError(ConflictException, 'Something changed at the same moment — nothing was changed. Try again.', null);
      }
      throw e;
    }
    if ('replay' in out) {
      const row = await this.findChange(this.prisma, campaignId, user.sub, requestKey);
      return row ? this.settlePending(clientId, row, out.replay) : out.replay;
    }

    // After commit: send the new link (never rolls the edit back; every failure is reported).
    if (out.messageIds.length) {
      const { prefix } = await loadScratchLinkPrefix(this.prisma, clientId, callerOrigin);
      let outcomes: Array<{ channel: string; status: string; error: string | null }>;
      try {
        outcomes = await this.messenger.sendLinkMessages(out.messageIds, `${prefix}${token}`);
      } catch (e) {
        this.logger.error(`[scratch-redemption-admin] the new link could not be sent: ${String(e).replace(token, '[token]')}`);
        outcomes = [{ channel: 'WHATSAPP', status: 'FAILED', error: 'The send step failed unexpectedly — use Resend.' }];
      }
      const failures = outcomes.filter((o) => !SCRATCH_ACCEPTED_STATUSES.includes(o.status)).map((o) => ({ channel: o.channel, status: o.status, error: o.error }));
      const linkOut = { channels: outcomes.map((o) => o.channel as Channel), allSent: failures.length === 0 && outcomes.length > 0, failures };
      out.response.link = linkOut;
      out.response.linkPending = false;
      out.response.message = editMessage({ ref: out.response.ref, lines: out.lines, mobileChanged: true, linkNotSent: null, link: linkOut, upiMoved: out.moveUpi, upiCleared: out.upiCleared });
      // Store the link outcome on the change row so a replay reports it too (best effort, logged).
      try {
        const row = await this.prisma.scratchRedemptionChange.findUnique({ where: { campaignId_actorUserId_requestKey: { campaignId, actorUserId: user.sub, requestKey } }, select: { id: true, after: true } });
        if (row && isObj(row.after)) await this.prisma.scratchRedemptionChange.update({ where: { id: row.id }, data: { after: { ...row.after, response: out.response } as unknown as Prisma.InputJsonValue } });
      } catch (e) {
        this.logger.error(`[scratch-redemption-admin] could not store the link outcome: ${String(e)}`);
      }
    }
    if (out.oldMobile) await this.outletNotice({ kind: 'MOBILE_CHANGED', clientId, campaignId, redemptionId, ref: out.response.ref, mobile: out.oldMobile });
    return out.response;
  }

  /**
   * A replayed edit whose link outcome was still PENDING when stored: read the outbox rows' REAL status now. Every row
   * final ⇒ the true outcome (sent / which channel failed); any still being sent ⇒ stays "being sent — not known yet".
   * Never turns "unknown" into "not sent".
   */
  private async settlePending(clientId: string, row: { after: Prisma.JsonValue }, res: RedemptionEditResult): Promise<RedemptionEditResult> {
    if (!res.linkPending) return res;
    const ids = isObj(row.after) && Array.isArray(row.after.linkMessageIds) ? (row.after.linkMessageIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    if (!ids.length) return res;
    const msgs = await this.prisma.scratchMessage.findMany({ where: { id: { in: ids }, clientId }, select: { channel: true, status: true, error: true } });
    if (msgs.length !== ids.length || msgs.some((m) => m.status === 'QUEUED')) return res;
    const failures = msgs.filter((m) => !SCRATCH_ACCEPTED_STATUSES.includes(m.status)).map((m) => ({ channel: m.channel as string, status: m.status as string, error: m.error }));
    const link = { channels: msgs.map((m) => m.channel as Channel), allSent: failures.length === 0, failures };
    const lines = isObj(row.after) && Array.isArray(row.after.changes) ? (row.after.changes as unknown[]).map(String) : [];
    const upiMoved = isObj(row.after) && row.after.upiMoved === true;
    const upiCleared = isObj(row.after) && typeof row.after.upiCleared === 'string' ? row.after.upiCleared : null;
    return { ...res, link, linkPending: false, message: editMessage({ ref: res.ref, lines, mobileChanged: true, linkNotSent: null, link, upiMoved, upiCleared }) };
  }

  /** The edit target from the request (same inputs as the redeem form). null = no outlet change asked. */
  private async targetOf(clientId: string, campaignId: string, dto: EditDto, mapping: boolean, free: boolean): Promise<Target | null> {
    const id = dto.outletId?.trim();
    const code = dto.outletCode?.trim();
    const newName = dto.newOutletName?.trim();
    const newBeat = dto.newOutletBeat?.trim();
    if ([id, code, newName || newBeat].filter(Boolean).length > 1) throw adminError(BadRequestException, 'Pick ONE outlet: from the list, by outlet ID, or a new outlet.', 'outlet');
    if (id) {
      const o = await this.prisma.scratchOutlet.findFirst({ where: { id, clientId, campaignId }, select: { outletCodeKey: true } });
      if (!o) throw adminError(NotFoundException, 'Outlet not found in this campaign — search for it again.', 'outlet');
      return { kind: 'ID', outletId: id, key: o.outletCodeKey };
    }
    if (code) {
      if (code.length > OUTLET_ID_MAX_CHARS) throw adminError(BadRequestException, `Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters.`, 'outlet');
      if (/^NOID-/i.test(code)) throw adminError(BadRequestException, PICK_FROM_SEARCH_MESSAGE, 'outlet');
      return { kind: 'CODE', code, key: outletCodeKeyOf(code) };
    }
    if (newName || newBeat) {
      if (!mapping) throw adminError(BadRequestException, 'A new outlet with no ID needs "Outlet beats + ISR mapping" switched on — give the outlet ID instead.', 'outlet');
      const n = checkOutletName(newName, { free });
      if ('error' in n) throw adminError(UnprocessableEntityException, n.error, 'newOutletName');
      if (!n.name) throw adminError(BadRequestException, 'Enter the outlet name.', 'newOutletName');
      const b = checkBeatName(newBeat);
      if ('error' in b) throw adminError(BadRequestException, b.error, 'newOutletBeat');
      return { kind: 'NEW', name: n.name, beatName: b.beatName, key: pendingNewOutletKey(n.name, b.beatName) };
    }
    return null;
  }

  /** Under the locks: the destination row (FOR UPDATE) or what to create — same rules as the redeem submit. */
  private async resolveTargetTx(
    tx: Tx,
    clientId: string,
    campaignId: string,
    c: { outletIdPattern: string | null; outletIdMinLen: number | null; outletIdMaxLen: number | null },
    t: Target,
    mapping: boolean,
    r: RedRow,
  ): Promise<{ row: OutletRow | null; create: Prisma.ScratchOutletUncheckedCreateInput | null }> {
    if (t.kind === 'ID') return { row: await this.lockOutletRow(tx, clientId, campaignId, t.outletId), create: null };
    if (t.kind === 'CODE') {
      const found = await tx.scratchOutlet.findFirst({ where: { clientId, campaignId, outletCodeKey: t.key }, select: { id: true } });
      if (found) return { row: await this.lockOutletRow(tx, clientId, campaignId, found.id), create: null };
      if (mapping) throw adminError(BadRequestException, PICK_FROM_SEARCH_MESSAGE, 'outlet');
      let why: string | null;
      try {
        why = checkOutletIdFormat(t.code, compileOutletIdFormat(c));
      } catch (e) {
        why = (e as Error).message;
      }
      if (why) throw adminError(UnprocessableEntityException, `${why}. Check the outlet ID.`, 'outlet');
      // Created exactly as the redeem submit would have, for the ORIGINAL rep (createdByUserId = their login).
      return {
        row: null,
        create: { clientId, campaignId, outletCode: t.code, outletCodeKey: t.key, inList: false, nameSource: 'NONE', createdByUserId: r.redeemedByUserId, ...outletKeysFor({ name: null }) },
      };
    }
    // NEW no-ID outlet (mapping ON) — the redeem submit's check (assertMappedTarget), for the ORIGINAL rep: a same name +
    // beat outlet that is mapped to an ISR this rep may not redeem ⇒ "mapped to another ISR"; otherwise "already in the
    // list — pick it from the search" (closes "add it again as new to dodge the mapping").
    const nameKey = outletNameKey(t.name);
    const beatKey = outletTextKey(t.beatName);
    if (nameKey) {
      const same = await tx.scratchOutlet.findMany({
        where: { clientId, campaignId, nameKey, OR: [{ beatKey }, { beatKey: null }, { beatKey: '' }] },
        select: { id: true, mappedSalesUserId: true },
        take: 5,
      });
      if (same.length) {
        for (const o of same) {
          if (!(await this.repMayRedeem(tx, clientId, r, o))) {
            throw adminError(ForbiddenException, `${OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE} (${ScratchRedemptionAdminService.repName(r)} gave these cards.)`, 'newOutletName');
          }
        }
        throw adminError(ConflictException, OUTLET_ALREADY_IN_LIST_MESSAGE, 'outlet');
      }
    }
    return {
      row: null,
      create: {
        clientId,
        campaignId,
        outletCode: '',
        outletCodeKey: newBlankIdOutletKey(),
        name: t.name,
        nameSource: 'REP',
        inList: false,
        beatName: t.beatName,
        ...outletKeysFor({ name: t.name, beatName: t.beatName }),
        // Exactly as the redeem submit: created by the ORIGINAL rep, mapped to them only when they are an ISR.
        createdByUserId: r.redeemedByUserId,
        mappedSalesUserId: mappingForNewOutlet(r.redeemedBySalesUser?.user?.role ?? '', r.redeemedBySalesUserId),
      },
    };
  }

  /** May the redemption's ORIGINAL rep redeem this outlet ("Outlet beats + ISR mapping")? outlet-mapping.ts rule. */
  private async repMayRedeem(tx: Tx, clientId: string, r: RedRow, o: { mappedSalesUserId: string | null }): Promise<boolean> {
    if (!o.mappedSalesUserId || o.mappedSalesUserId === r.redeemedBySalesUserId) return true;
    const edges = await loadSalesHierarchy(tx, clientId);
    const downline = descendantSalesUserIds(r.redeemedBySalesUserId, edges, { includeDeleted: true });
    const role = r.redeemedBySalesUser?.user?.role ?? '';
    return mayRedeemOutlet({ salesUserId: r.redeemedBySalesUserId, wholeTenant: coversWholeTenant(role, downline, edges) }, o, downline);
  }

  /**
   * A move is checked like a redemption to that outlet: the REP's mapping reach (mapped to another ISR ⇒ refused), the
   * once-only rule (another LIVE redemption of that shop ⇒ refused), one club per outlet, and the per-outlet card cap.
   */
  private async assertMayMove(
    tx: Tx,
    clientId: string,
    campaignId: string,
    r: RedRow,
    dest: OutletRow | null,
    create: Prisma.ScratchOutletUncheckedCreateInput | null,
    sw: { mapping: boolean; once: boolean },
  ): Promise<void> {
    if (sw.mapping && dest && !(await this.repMayRedeem(tx, clientId, r, dest))) {
      throw adminError(ForbiddenException, `${OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE} (${ScratchRedemptionAdminService.repName(r)} gave these cards.)`, 'outlet');
    }
    if (sw.once && dest && (await this.onceGivenElsewhere(tx, clientId, campaignId, dest, r.id))) {
      throw adminError(ConflictException, ONE_REDEMPTION_PER_OUTLET_MESSAGE, 'outlet');
    }
    if (dest?.clubId && dest.clubId !== r.clubId) {
      const club = await tx.scratchClub.findFirst({ where: { id: dest.clubId, clientId }, select: { name: true } });
      throw adminError(ConflictException, `That outlet is already in ${club?.name ?? 'another club'} and these are ${r.club.name} cards — one club per outlet. Delete and redo instead.`, 'outlet');
    }
    const destIssued = dest ? dest.cardsIssued : 0;
    if (destIssued + r.cardCount > r.club.capPerOutlet) {
      throw adminError(ConflictException, `That outlet already has ${destIssued} card(s) — with these ${r.cardCount} it would pass the limit of ${r.club.capPerOutlet} per outlet.`, 'outlet');
    }
    void create;
  }

  /**
   * "One redemption per outlet per campaign" — has this SHOP another LIVE redemption (this one excluded)? The same shop
   * rule as the redeem submit (ScratchRedeemService.onceAlreadyGiven: the outlet, its same-shop group, and for an outlet
   * with an ID its no-ID name + beat twins), plus `deletedAt IS NULL`.
   */
  private async onceGivenElsewhere(tx: Tx, clientId: string, campaignId: string, o: OutletRow, exceptRedemptionId: string): Promise<boolean> {
    return (await this.onceBlocker(tx, clientId, campaignId, o, exceptRedemptionId)) != null;
  }

  /** The (first) outlet of this shop that still has a LIVE redemption (this one excluded) — null = none. */
  private async onceBlocker(
    tx: Tx,
    clientId: string,
    campaignId: string,
    o: Pick<OutletRow, 'id' | 'outletCode' | 'name' | 'beatName' | 'tdsSameAsOutletId'>,
    exceptRedemptionId: string,
  ): Promise<{ id: string; outletCode: string; name: string | null } | null> {
    const nameKey = o.outletCode ? outletNameKey(o.name) : null;
    const twin = nameKey
      ? Prisma.sql`OR (x."outletCode" = '' AND x."nameKey" = ${nameKey} AND x."beatKey" IS NOT DISTINCT FROM ${outletTextKey(o.beatName)})`
      : Prisma.empty;
    const root = o.tdsSameAsOutletId ?? o.id;
    const rows = await tx.$queryRaw<{ id: string; outletCode: string; name: string | null }[]>`
      SELECT x.id, x."outletCode", x.name FROM scratch_redemptions r JOIN scratch_outlets x ON x.id = r."outletId"
      WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId} AND r."deletedAt" IS NULL AND r.id <> ${exceptRedemptionId}
        AND (x.id = ${o.id} OR x.id = ${root} OR x."tdsSameAsOutletId" = ${root} ${twin})
      ORDER BY (x.id = ${o.id}) DESC, r."createdAt" ASC
      LIMIT 1`;
    return rows?.[0] ?? null;
  }

  /**
   * After this redemption leaves the outlet: can the outlet be given cards again in this campaign? (re-audit 2026-12-15 —
   * the confirm never promises it when it is not true). null = yes; otherwise the plain reason.
   *  - "One redemption per outlet" ON and the shop (the outlet, its same-shop group or its name + beat twin) still has a
   *    live redemption ⇒ no;
   *  - the outlet's remaining live cards already reach its club's per-outlet cap ⇒ no.
   */
  private async redeemAgainBlock(db: Tx, clientId: string, campaignId: string, o: OutletRow, r: RedRow, others: RemainingRedemptions, once: boolean): Promise<string | null> {
    if (once) {
      const b = await this.onceBlocker(db, clientId, campaignId, o, r.id);
      if (b) {
        return b.id === o.id
          ? `"One redemption per outlet" is on and this outlet has another redemption in this campaign — it still cannot be given cards again in this campaign.`
          : `"One redemption per outlet" is on and the same shop (${outletLabel(b)}) already has a redemption in this campaign — this outlet still cannot be given cards again in this campaign.`;
      }
    }
    if (others.count > 0 && others.cards >= r.club.capPerOutlet) {
      return `This outlet still has ${others.cards} ${r.club.name} card(s) from its other redemption(s) — the most an outlet can get — so it cannot be given more.`;
    }
    return null;
  }

  private async assertNotStaffMobile(tx: Tx, clientId: string, mobile: string): Promise<void> {
    const hit = await tx.user.findFirst({
      where: { clientId, status: 'ACTIVE', deletedAt: null, role: { in: SCRATCH_STAFF_ROLES as unknown as UserRole[] }, phone: { in: staffPhoneVariants(mobile) } },
      select: { id: true },
    });
    if (hit) throw adminError(UnprocessableEntityException, STAFF_MOBILE_MESSAGE, 'mobile');
  }

  /** LINK_RESEND outbox rows to the new number (the redeem resend's template choice). */
  private async writeLinkOutbox(
    tx: Tx,
    a: { clientId: string; campaignId: string; redemptionId: string; mobile: string; hash: string; settings: ScratchCampaignSettings; userId: string },
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const channel of ['WHATSAPP', 'SMS'] as Channel[]) {
      const templateRef = channel === 'WHATSAPP' ? (a.settings.whatsapp?.linkResend?.templateName ?? null) : (a.settings.sms?.link?.dltTemplateId ?? null);
      const row = await tx.scratchMessage.create({
        data: {
          clientId: a.clientId,
          campaignId: a.campaignId,
          redemptionId: a.redemptionId,
          kind: 'LINK_RESEND',
          channel,
          phoneMasked: maskMobile(a.mobile),
          phoneHash: phoneHashOf(a.mobile),
          templateRef,
          bodyVarsRef: { redemptionId: a.redemptionId, linkTokenHash: a.hash, kind: 'linkResend' },
          status: 'QUEUED',
          triggeredByUserId: a.userId,
        },
        select: { id: true },
      });
      ids.push(row.id);
    }
    return ids;
  }
}
