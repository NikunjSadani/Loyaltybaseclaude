import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { Msg91Service } from '../../notifications/msg91.service';
import { captureOtpDeliveryHandle } from '../../notifications/otp-delivery';
import { generateNumericOtp } from '../../common/otp';
import { claimOtpAttempt, markOtpUsed, refundOtpAttempt, whyOtpClaimRefused } from '../../common/otp-attempt';
import { isFixedOtpAllowed } from '../../common/fixed-otp';
import { startOfIstDay } from '../../common/ist-date';
import { loadSalesHierarchy } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import { CAMPAIGN_LIVE_MESSAGES, campaignLiveState, CampaignLiveState } from '../campaign-live';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_SALES_ROLES, ScratchCampaignSettings } from '../scratch.types';
import { checkOutletIdFormat, compileOutletIdFormat, OUTLET_ID_MAX_CHARS, outletCodeKeyOf } from '../outlets/scratch-outlets.parse';
import { mintLinkToken } from '../public/link-token';
import { loadScratchLinkPrefix } from '../setup/link-prefix';
import { ScratchDrawService } from '../draw/draw.service';
import { LINK_MESSAGE_KINDS, ScratchMessageOutcome, ScratchMessengerService } from './scratch-messenger.service';
import { carriesCurrentLink } from '../reports/reports.rules';
import { hidesTierFor, neutralCode, refusalFor, TIER_HIDDEN_ROLE } from '../tier-visibility';
import { fillOutletKeys } from '../outlets/outlet-keys';
import { measureOf, parseMeasure, type ScratchMeasure } from '../measure';
import {
  checkBeatName,
  mappingForNewOutlet,
  mayRedeemOutlet,
  newBlankIdOutletKey,
  OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE,
  OUTLET_ALREADY_IN_LIST_MESSAGE,
  OUTLET_CHANGED_MESSAGE,
  PICK_FROM_SEARCH_MESSAGE,
  coversWholeTenant,
  outletKeysFor,
  outletNameKey,
  outletTextKey,
  outletIdDisplay,
  outletMappingEnabledFrom,
  pendingNewOutletKey,
} from '../outlets/outlet-mapping';
import { fieldError, fieldHttpError, type RedeemField } from './redeem-field-errors';
import {
  ONCE_CHECK_FAILED_MESSAGE,
  ONE_REDEMPTION_PER_OUTLET_MESSAGE,
  oneRedemptionNameLockKey,
  oneRedemptionRootLockKey,
  scratchOneRedemptionPerOutletOn,
} from './one-redemption-per-outlet';
import { effectiveDelivery, loadReceiptStates, persistDeliveryFailures, SCRATCH_ACCEPTED_STATUSES, ScratchReceiptState } from './scratch-delivery-status';
import {
  centsToCases,
  checkOutletName,
  ClubRule,
  scratchFreeOutletNameOn,
  computeEntitlement,
  idempotencyMismatch,
  SCRATCH_MAX_LINK_RESENDS_PER_DAY,
  SCRATCH_MAX_OTPS_PER_REP_PER_DAY,
  SCRATCH_STAFF_ROLES,
  STAFF_MOBILE_MESSAGE,
  staffPhoneVariants,
  maskMobile,
  normaliseOutletMobile,
  otpReferenceOf,
  phoneHashOf,
  redeemLockKeys,
  redemptionRef,
  SCRATCH_NEVER_SENT_AFTER_MS,
  SCRATCH_OTP_COOLDOWN_MS,
  SCRATCH_OTP_MAX_ATTEMPTS,
  SCRATCH_OTP_MAX_SENDS_PER_WINDOW,
  SCRATCH_OTP_SEND_WINDOW_MS,
  SCRATCH_OTP_TTL_MS,
  SCRATCH_OTP_VERIFIED_WINDOW_MS,
  toCents,
  zonalRedeemRefusal,
} from './redeem.rules';
import { isZonalLevel, loadZonalByUser, ZONAL_ADMIN_ROLE } from '../../sales/zonal';
import type {
  ScratchMyRedemptionsQueryDto,
  ScratchQuoteDto,
  ScratchRedeemDto,
  ScratchResendDto,
  ScratchSendOtpDto,
  ScratchVerifyOtpDto,
} from './dto/scratch-redeem.dto';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;
type Channel = 'WHATSAPP' | 'SMS';

const OTP_PURPOSE = 'SCRATCH_OUTLET' as const;

/** The form field an entitlement refusal is shown next to (one-screen redeem, 2026-12-09). */
const ENTITLEMENT_FIELD: Record<string, RedeemField> = {
  CASES_DOWN: 'cases',
  BELOW_LOWEST_CLUB: 'cases',
  OTHER_CLUB: 'cases',
  NOTHING_NEW: 'cases',
  NO_BAND: 'campaign',
  OUTLET_CAP_REACHED: 'outlet',
  MOBILE_CAP_REACHED: 'mobile',
};

/** Redemptions Gifsy deleted (redemptions-admin, owner 2026-12-15). */
export const RESEND_DELETED_MESSAGE = 'This redemption was deleted by Gifsy — no new link can be sent.';
export const REDEEM_DELETED_MESSAGE = 'This redemption was deleted by Gifsy — start a new redemption.';

const OTP_NOT_FOUND_MESSAGE = 'OTP not found or expired — send a new OTP.';
const OTP_LOCKED_MESSAGE = 'OTP locked after too many wrong attempts. Send a new OTP.';
const wrongOtpMessage = (remaining: number) => `Wrong OTP. ${remaining} attempt(s) left.`;
/** The OTP box format (same rule + text as the verify-otp DTO). */
const OTP_FORMAT = /^\d{4,8}$/;
const OTP_ENTER_MESSAGE = 'Enter the OTP the outlet received.';
const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 };

const CAMPAIGN_SELECT = {
  id: true,
  clientId: true,
  code: true,
  name: true,
  startsAt: true,
  endsAt: true,
  redemptionOn: true,
  outletIdPattern: true,
  outletIdMinLen: true,
  outletIdMaxLen: true,
  settings: true,
} satisfies Prisma.ScratchCampaignSelect;
type CampaignRow = Prisma.ScratchCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

const OUTLET_SELECT = {
  id: true,
  outletCode: true,
  outletCodeKey: true,
  name: true,
  nameSource: true,
  inList: true,
  uploadMobile: true,
  boundMobile: true,
  clubId: true,
  cumulativeCases: true,
  cardsIssued: true,
  beatName: true,
  mappedSalesUserId: true,
} satisfies Prisma.ScratchOutletSelect;
type OutletRow = Prisma.ScratchOutletGetPayload<{ select: typeof OUTLET_SELECT }>;

const RESULT_SELECT = {
  id: true,
  // For the tenant-scoped delivery-receipt read only — never put in the view.
  clientId: true,
  ref: true,
  createdAt: true,
  cardCount: true,
  casesBefore: true,
  casesAfter: true,
  outletMobile: true,
  outletProgress: true,
  linkIssuedAt: true,
  linkSendCount: true,
  redeemedBySalesUserId: true,
  // For the idempotency same-request check only — never put in the view.
  otpCodeId: true,
  // Only to pick the messages that carried the CURRENT link (carriesCurrentLink) — never put in the view.
  linkTokenHash: true,
  // Replay guard only (a redemption Gifsy deleted is never replayed) — never put in the view.
  deletedAt: true,
  outlet: { select: { id: true, outletCode: true, outletCodeKey: true, name: true, inList: true, beatName: true } },
  club: { select: { id: true, name: true } },
  // Only for the campaign's measure (scratch/measure.ts) — never put in the view.
  campaign: { select: { settings: true } },
  messages: {
    // bodyVarsRef: only its linkTokenHash is read (current-link test) — never put in the view.
    select: { id: true, kind: true, channel: true, status: true, error: true, createdAt: true, sentAt: true, attemptedAt: true, receiptId: true, bodyVarsRef: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.ScratchRedemptionSelect;
type ResultRow = Prisma.ScratchRedemptionGetPayload<{ select: typeof RESULT_SELECT }>;

/** A SALES-safe view of one redemption: NEVER an amount (D1′ scope, §8.2) and never the link or its hash. */
export interface ScratchRedemptionView {
  id: string;
  ref: string;
  createdAt: Date;
  /** '' for a rep-added outlet with no ID yet ("Outlet beats + ISR mapping") — shown as "— (new, no ID yet)". */
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  /** Present (true) only for an outlet with no ID yet. */
  noIdYet?: true;
  /** In FULL — owner decision 2026-11-30 (plan §2, walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  mobile: string;
  /** null when the tier is hidden from this caller (SALES_ISR + "Hide the tier", owner 2026-12-07). */
  club: { id: string; name: string } | null;
  cardCount: number;
  /** Plain numbers in integer-hundredths precision ("14.5" / "100000.5") — shown in the campaign's `measure`. */
  casesBefore: string;
  casesAfter: string;
  /** The campaign's measure (scratch/measure.ts): CASES ⇒ cases; VALUE_INR ⇒ total purchase value in rupees. */
  measure: ScratchMeasure;
  outletProgress: string;
  linkIssuedAt: Date;
  linkSendCount: number;
  /**
   * Latest message per channel for the current link (LINK / LINK_RESEND) — "never sent" = QUEUED > 2 min. `status` is
   * the EFFECTIVE delivery status (scratch-delivery-status.ts): SENT = accepted, waiting for the delivery report;
   * NO_REPORT = still no report after 24 h (a problem); SENT_UNTRACKED / SENT_REPORT_GONE = accepted, no report to
   * show; DELIVERED / READ / FAILED come from the delivery receipt (§10A).
   * null for SALES (owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team") —
   * the rep sees only the outlet's progress.
   */
  delivery: Array<{ channel: Channel; status: string; error: string | null; at: Date; neverSent: boolean; deliveryFailed: boolean }> | null;
}

/** True for every SALES_* role — they never get WhatsApp / SMS delivery status (owner 2026-12-07). */
const isSalesRole = (role: string): boolean => (SCRATCH_SALES_ROLES as readonly string[]).includes(role);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const settingsOf = (raw: unknown): ScratchCampaignSettings => (isObj(raw) ? (raw as ScratchCampaignSettings) : {});

/**
 * Outlet redemption (SCRATCH-CARD-MODULE-DESIGN.md §4.2–4.3, §5.2, §6) — TENANT-SCOPED, SALES only (OQ-3).
 * Tenant = JWT clientId; every read/write filters by it; the campaign is loaded by (id, clientId).
 */
@Injectable()
export class ScratchRedeemService {
  private readonly logger = new Logger(ScratchRedeemService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly msg91: Msg91Service,
    private readonly draw: ScratchDrawService,
    private readonly messenger: ScratchMessengerService,
  ) {}

  /**
   * "Hide the tier from reps and outlets" (scratch/tier-visibility.ts): true for a SALES_ISR caller on a tenant with
   * the switch ON — every reply then leaves the club out and refusals never name it. One read, only for SALES_ISR.
   */
  private async tierHidden(user: JwtPayload, clientId: string): Promise<boolean> {
    if (user.role !== TIER_HIDDEN_ROLE) return false;
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    return hidesTierFor(user.role, client?.features);
  }

  // ── shared guards ─────────────────────────────────────────────────────────────────────────────────────────────────

  private async salesClient(user: JwtPayload): Promise<string> {
    // The zonal admin (ZTMSE) never redeems — refused in plain words, in the client's own name for it.
    if (user.role === ZONAL_ADMIN_ROLE) {
      const z = user.clientId ? await loadZonalByUser(this.prisma, user.clientId, user.sub) : null;
      throw new ForbiddenException(zonalRedeemRefusal(z?.label));
    }
    if (!(SCRATCH_SALES_ROLES as readonly string[]).includes(user.role)) {
      throw new ForbiddenException('Only sales team members holding cards can redeem to outlets.');
    }
    if (!user.clientId) throw new ForbiddenException('Forbidden');
    return user.clientId;
  }

  private async salesUserOf(db: Db, user: JwtPayload, clientId: string): Promise<{ id: string }> {
    const su = await db.salesUser.findFirst({
      where: { userId: user.sub, clientId, deletedAt: null },
      select: { id: true, isActive: true, hierarchyLevel: { select: { code: true, name: true } } },
    });
    if (!su || su.isActive === false) {
      throw new ForbiddenException('Your sales profile is not active for this brand — only reps holding cards can redeem.');
    }
    // A zonal (ZTMSE) POSITION never redeems, whatever its login role (defence in depth behind salesClient).
    if (isZonalLevel(su.hierarchyLevel?.code)) throw new ForbiddenException(zonalRedeemRefusal(su.hierarchyLevel?.name));
    return { id: su.id };
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  /** The client's features as the live check sees them ({} for an INACTIVE client) — ONE read. */
  private async liveFeatures(db: Db, clientId: string): Promise<unknown> {
    const client = await db.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    return client && client.status !== 'INACTIVE' ? client.features : {};
  }

  private async liveState(db: Db, clientId: string, c: CampaignRow): Promise<CampaignLiveState> {
    return campaignLiveState(c, await this.liveFeatures(db, clientId));
  }

  /** Refuses a campaign that is not live; returns the features it read (the submit transaction reuses them). */
  private async assertLive(db: Db, clientId: string, c: CampaignRow): Promise<unknown> {
    const features = await this.liveFeatures(db, clientId);
    const s = campaignLiveState(c, features);
    if (s !== 'LIVE') throw fieldError(ConflictException, `${CAMPAIGN_LIVE_MESSAGES[s]} Redemption is closed.`, 'campaign');
    return features;
  }

  private mobileOf(raw: string): string {
    const m = normaliseOutletMobile(raw);
    if ('error' in m) throw fieldError(BadRequestException, m.error, 'mobile');
    return m.mobile;
  }

  private outletCodeOf(raw: string): { code: string; key: string } {
    const code = (raw ?? '').trim();
    if (!code) throw fieldError(BadRequestException, 'Enter the outlet ID.', 'outlet');
    if (code.length > OUTLET_ID_MAX_CHARS) throw fieldError(BadRequestException, `Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters.`, 'outlet');
    return { code, key: outletCodeKeyOf(code) };
  }

  /**
   * Which outlet the request is about. Switch OFF: the typed `outletCode` only (exactly as before). Switch ON
   * ("Outlet beats + ISR mapping", outlet-mapping.ts): `outletId` (dropdown pick — its stored key, synthetic for a no-ID
   * outlet), or `newOutletName` + `newOutletBeat` (a NEW outlet with no ID: a stable pending key until it is saved), or
   * still a typed `outletCode`. Every later step keys on `key` exactly as for a typed ID.
   */
  private async targetOf(
    db: Db,
    clientId: string,
    campaignId: string,
    dto: { outletCode?: string; outletId?: string; newOutletName?: string; newOutletBeat?: string },
    mapping: boolean,
    free: boolean,
  ): Promise<{ code: string; key: string; newOutlet: { name: string; beatName: string } | null; byId: boolean }> {
    if (mapping && dto.outletId?.trim()) {
      const o = await db.scratchOutlet.findFirst({ where: { clientId, campaignId, id: dto.outletId.trim() }, select: { outletCode: true, outletCodeKey: true } });
      if (!o) throw fieldError(NotFoundException, 'Outlet not found in this campaign — search for it again.', 'outlet');
      return { code: o.outletCode, key: o.outletCodeKey, newOutlet: null, byId: true };
    }
    if (mapping && !dto.outletCode?.trim() && (dto.newOutletName?.trim() || dto.newOutletBeat?.trim())) {
      const n = checkOutletName(dto.newOutletName, { free });
      if ('error' in n) throw fieldError(UnprocessableEntityException, n.error, 'newOutletName');
      if (!n.name) throw fieldError(BadRequestException, 'Enter the outlet name.', 'newOutletName');
      const b = checkBeatName(dto.newOutletBeat);
      if ('error' in b) throw fieldError(BadRequestException, b.error, 'newOutletBeat');
      return { code: '', key: pendingNewOutletKey(n.name, b.beatName), newOutlet: { name: n.name, beatName: b.beatName }, byId: false };
    }
    const { code, key } = this.outletCodeOf(dto.outletCode ?? '');
    // Re-audit N7: "NOID-…" is the internal 194R reference of a new outlet, never an Outlet ID.
    if (mapping && /^NOID-/i.test(code)) throw fieldError(BadRequestException, PICK_FROM_SEARCH_MESSAGE, 'outlet');
    return { code, key, newOutlet: null, byId: false };
  }

  /**
   * Pre-migration outlet rows get their canonical name keys in their OWN short transaction, before any check reads them
   * (outlet-keys.ts — never inside the redemption transaction). A no-op once the campaign is filled.
   */
  private async ensureKeys(clientId: string, campaignId: string): Promise<void> {
    await this.prisma.$transaction((tx) => fillOutletKeys(tx, clientId, campaignId), { timeout: 30_000, maxWait: 10_000 });
  }

  /**
   * The client's redeem switches from ONE features read (uncached — turning a switch on / off is immediate): "Outlet
   * beats + ISR mapping" and "One redemption per outlet per campaign". Same single read as the mapping switch alone
   * before (no extra round trip). On a DB error nothing is guessed: the once-only rule can't be checked, so the step is
   * refused with plain words (the rep tries again) — never treated as OFF.
   */
  private async switchesOf(db: Db, clientId: string): Promise<{ mapping: boolean; once: boolean; free: boolean }> {
    let features: unknown;
    try {
      features = (await db.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features;
    } catch (e) {
      this.logger.error(`[scratch-redeem] could not read the client switches of ${clientId}: ${String(e)}`);
      throw fieldError(ServiceUnavailableException, ONCE_CHECK_FAILED_MESSAGE, 'outlet');
    }
    return { mapping: outletMappingEnabledFrom(features), once: scratchOneRedemptionPerOutletOn(features), free: scratchFreeOutletNameOn(features) };
  }

  /**
   * "One redemption per outlet per campaign" (one-redemption-per-outlet.ts) — has THIS shop already been given cards in
   * this campaign? ONE query (an EXISTS), over the whole shop:
   *  - the target outlet(s): an existing outlet row (`outletId`), or — for a NEW no-ID outlet — every outlet of the
   *    campaign with the same canonical name key under the same beat key or under no beat (`nameBeat`; no row cap, so a
   *    match beyond the duplicate check's first 5 rows still counts);
   *  - each target's "same shop" group (Gifsy "This new outlet is the same shop as X", `tdsSameAsOutletId`): the outlet
   *    it points to, and every outlet pointing to the same shop (siblings / dependants). ONE level is the whole model:
   *    only a no-ID outlet can be marked, and only as the same shop as an outlet WITH an ID, which itself can never be
   *    marked (scratch-outlets.service.ts sameShop) — so there are no chains; root = tdsSameAsOutletId ?? id;
   *  - `idTwin`: for an outlet WITH an ID, any rep-added NO-ID outlet of the campaign with exactly the same name + beat
   *    keys (head office uploaded the shop under its ID without its "New outlet ref" — still the same shop).
   *
   * A redemption Gifsy deleted (soft delete, redemptions-admin) never counts (`r."deletedAt" IS NULL` — the ONE
   * redemption row of the EXISTS, so it covers the outlet, its same-shop group and the ID twins alike): after a delete
   * the outlet can redeem again.
   */
  private async onceAlreadyGiven(
    db: Db,
    clientId: string,
    campaignId: string,
    q: { outletId: string; idTwin: { nameKey: string; beatKey: string | null } | null } | { nameBeat: { nameKey: string; beatKey: string | null } },
  ): Promise<boolean> {
    const targets =
      'outletId' in q
        ? Prisma.sql`id = ${q.outletId}`
        : Prisma.sql`"nameKey" = ${q.nameBeat.nameKey} AND ("beatKey" = ${q.nameBeat.beatKey ?? ''} OR "beatKey" IS NULL OR "beatKey" = '')`;
    const twin =
      'outletId' in q && q.idTwin
        ? Prisma.sql`OR (o."outletCode" = '' AND o."nameKey" = ${q.idTwin.nameKey} AND o."beatKey" IS NOT DISTINCT FROM ${q.idTwin.beatKey})`
        : Prisma.empty;
    const rows = await db.$queryRaw<{ given: boolean }[]>`
      WITH t AS (
        SELECT id, COALESCE("tdsSameAsOutletId", id) AS root FROM scratch_outlets
        WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND ${targets}
      )
      SELECT EXISTS (
        SELECT 1 FROM scratch_redemptions r JOIN scratch_outlets o ON o.id = r."outletId"
        WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId} AND r."deletedAt" IS NULL
          AND (o.id IN (SELECT id FROM t) OR o.id IN (SELECT root FROM t) OR o."tdsSameAsOutletId" IN (SELECT root FROM t) ${twin})
      ) AS given`;
    return rows?.[0]?.given === true;
  }

  /**
   * Switch "One redemption per outlet per campaign" ON: an existing outlet (by outlet ID, or a no-ID outlet picked by id)
   * whose shop was already given cards in this campaign (onceAlreadyGiven: same-shop group + no-ID name/beat twins) is
   * refused, next to Outlet. Checked at send-OTP, quote and inside the submit transaction under the locks. A no-op for a
   * new outlet (no row yet — its name + beat are checked in assertMappedTarget).
   */
  private async assertOncePerOutlet(db: Db, clientId: string, campaignId: string, outlet: OutletRow | null): Promise<void> {
    if (!outlet) return;
    const nameKey = outlet.outletCode ? outletNameKey(outlet.name) : null;
    const idTwin = nameKey ? { nameKey, beatKey: outletTextKey(outlet.beatName) } : null;
    if (await this.onceAlreadyGiven(db, clientId, campaignId, { outletId: outlet.id, idTwin })) {
      throw fieldError(ConflictException, ONE_REDEMPTION_PER_OUTLET_MESSAGE, 'outlet');
    }
  }

  /**
   * Switch ON: an outlet mapped to an ISR may be redeemed only by that ISR or someone above them (downline built with
   * removed reps included — outlet-mapping.ts). 403 with the owner's plain refusal. Unmapped / new ⇒ allowed.
   */
  /** The caller's reach for the mapped-outlet rule — the tenant's hierarchy is read ONCE per check (audit nit 2026-12-08). */
  private async reachOf(db: Db, clientId: string, role: string, salesUserId: string) {
    const edges = await loadSalesHierarchy(db, clientId);
    const downline = descendantSalesUserIds(salesUserId, edges, { includeDeleted: true });
    return { downline, wholeTenant: coversWholeTenant(role, downline, edges) };
  }

  /**
   * Switch ON — every outlet target is checked the same way at send-OTP, quote and inside the submit transaction
   * (audit 2026-12-08):
   *  - a picked outlet (outletId) that is gone / got its ID meanwhile ⇒ 409 "The outlet changed — search again" (never
   *    created again);
   *  - a typed outlet ID that is not in the list ⇒ 400 "Pick the outlet from the search, or add it as a new outlet";
   *  - a NEW outlet whose canonical name key (outletTextKey: NFKC, punctuation / Unicode spaces ignored, any case) is
   *    already in the campaign under the same beat key — or under NO beat — ⇒ refused: the mapped-to-another-ISR message
   *    when the caller may not redeem that outlet, else "already in the list — pick it from the search" (closes the "add
   *    it again as new to dodge the mapping" bypass);
   *  - a mapped outlet outside the caller's downline ⇒ 403 (head of sales: every outlet).
   */
  private async assertMappedTarget(
    db: Db,
    a: {
      clientId: string;
      campaignId: string;
      role: string;
      salesUserId: string;
      outlet: OutletRow | null;
      byId: boolean;
      newOutlet: { name: string; beatName: string } | null;
      /** "One redemption per outlet per campaign" ON: a name + beat match that already has a redemption ⇒ the once-only refusal. */
      oncePerOutlet?: boolean;
    },
  ): Promise<void> {
    if (a.byId && !a.outlet) throw fieldError(ConflictException, OUTLET_CHANGED_MESSAGE, 'outlet');
    if (!a.byId && !a.newOutlet && !a.outlet) throw fieldError(BadRequestException, PICK_FROM_SEARCH_MESSAGE, 'outlet');
    let reach: { downline: Set<string>; wholeTenant: boolean } | null = null;
    const mayRedeem = async (o: { mappedSalesUserId: string | null } | null) => {
      if (!o?.mappedSalesUserId || o.mappedSalesUserId === a.salesUserId) return true;
      reach ??= await this.reachOf(db, a.clientId, a.role, a.salesUserId);
      return mayRedeemOutlet({ salesUserId: a.salesUserId, wholeTenant: reach.wholeTenant }, o, reach.downline);
    };
    if (a.newOutlet) {
      const nameKey = outletNameKey(a.newOutlet.name);
      const beatKey = outletTextKey(a.newOutlet.beatName);
      if (nameKey) {
        // Keys of pre-migration rows were filled BEFORE this check, in their own short transaction (ensureKeys).
        const same = await db.scratchOutlet.findMany({
          where: { clientId: a.clientId, campaignId: a.campaignId, nameKey, OR: [{ beatKey }, { beatKey: null }, { beatKey: '' }] },
          select: { id: true, mappedSalesUserId: true },
          take: 5,
        });
        if (Array.isArray(same) && same.length) {
          for (const o of same) if (!(await mayRedeem(o))) throw fieldError(ForbiddenException, OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE, 'newOutletName');
          // "One redemption per outlet per campaign" ON (owner 2026-12-15): a no-ID outlet is the same outlet by name +
          // beat — when the match was already given cards in this campaign, say so (not "pick it from the search").
          // The EXISTS covers every name + beat match (not just the 5 read above) and each match's same-shop group.
          if (a.oncePerOutlet === true && (await this.onceAlreadyGiven(db, a.clientId, a.campaignId, { nameBeat: { nameKey, beatKey } }))) {
            throw fieldError(ConflictException, ONE_REDEMPTION_PER_OUTLET_MESSAGE, 'outlet');
          }
          // 'outlet': the screen shows it next to Outlet with "Search again" (2026-12-09).
          throw fieldError(ConflictException, OUTLET_ALREADY_IN_LIST_MESSAGE, 'outlet');
        }
      }
    }
    if (!(await mayRedeem(a.outlet))) throw fieldError(ForbiddenException, OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE, 'outlet');
  }

  /** OQ-8 — only a NEW outlet (created on the spot, D6) is checked: listed outlets passed the check at upload. */
  private assertFormat(c: CampaignRow, code: string): void {
    let reason: string | null;
    try {
      reason = checkOutletIdFormat(code, compileOutletIdFormat(c));
    } catch (e) {
      reason = (e as Error).message;
    }
    if (reason) throw fieldError(UnprocessableEntityException, `${reason}. Check the outlet ID.`, 'outlet');
  }

  /**
   * Outlet ↔ mobile rules (D4, M4) — 409 with the reason. Used at send-otp / quote (fast feedback) and re-checked
   * inside the submit transaction under the outlet + mobile locks.
   */
  private async assertBinding(db: Db, clientId: string, campaignId: string, outletKey: string, outlet: OutletRow | null, mobile: string) {
    if (outlet?.uploadMobile && outlet.uploadMobile !== mobile) {
      throw fieldError(ConflictException, `This outlet's registered mobile is ${outlet.uploadMobile} — the OTP must go to that number.`, 'mobile');
    }
    if (outlet?.boundMobile && outlet.boundMobile !== mobile) {
      throw fieldError(ConflictException, `This outlet is already linked to mobile ${outlet.boundMobile} for this campaign — use that number.`, 'mobile');
    }
    const other = await db.scratchOutlet.findFirst({
      where: { clientId, campaignId, outletCodeKey: { not: outletKey }, OR: [{ boundMobile: mobile }, { uploadMobile: mobile }] },
      select: { outletCode: true, boundMobile: true, name: true },
    });
    if (other) {
      // A no-ID outlet is named by its name ("— (new, no ID yet) Ravi Kirana"), never by its internal key.
      const label = other.outletCode ? other.outletCode : `${outletIdDisplay(other.outletCode)}${other.name ? ` ${other.name}` : ''}`;
      throw fieldError(
        ConflictException,
        other.boundMobile === mobile
          ? `This mobile is already linked to outlet ${label} for this campaign — one mobile per outlet.`
          : `This mobile is the registered mobile of outlet ${label} in the outlet list — one mobile per outlet.`,
        'mobile',
      );
    }
  }

  /**
   * Self-dealing (owner decision, audit 2026-11-30): REFUSE when the outlet mobile is the phone of any ACTIVE staff user
   * of this client — the redeeming rep included. Staff = SCRATCH_STAFF_ROLES (not outlet / stockist / vendor logins).
   * The message never says whose number it is. Inactive / removed staff are FLAGGED in the reports instead.
   */
  private async assertNotStaffMobile(db: Db, clientId: string, mobile: string): Promise<void> {
    const hit = await db.user.findFirst({
      where: {
        clientId,
        status: 'ACTIVE',
        deletedAt: null,
        role: { in: SCRATCH_STAFF_ROLES as unknown as UserRole[] },
        phone: { in: staffPhoneVariants(mobile) },
      },
      select: { id: true },
    });
    if (hit) throw fieldError(UnprocessableEntityException, STAFF_MOBILE_MESSAGE, 'mobile');
  }

  private async findOutlet(db: Db, clientId: string, campaignId: string, key: string): Promise<OutletRow | null> {
    return db.scratchOutlet.findFirst({ where: { clientId, campaignId, outletCodeKey: key }, select: OUTLET_SELECT });
  }

  private async clubRules(db: Db, clientId: string, campaignId: string): Promise<ClubRule[]> {
    const clubs = await db.scratchClub.findMany({
      where: { clientId, campaignId },
      select: { id: true, name: true, sortOrder: true, minCases: true, capPerOutlet: true, bands: { select: { minCases: true, cards: true } } },
    });
    return clubs.map((c) => ({
      id: c.id,
      name: c.name,
      sortOrder: c.sortOrder,
      minCasesCents: toCents(c.minCases),
      capPerOutlet: c.capPerOutlet,
      bands: c.bands.map((b) => ({ minCasesCents: toCents(b.minCases), cards: b.cards })),
    }));
  }

  private async mobileIssued(db: Db, clientId: string, campaignId: string, mobile: string): Promise<Map<string, number>> {
    const rows = await db.scratchRedemption.groupBy({
      by: ['clubId'],
      // A deleted redemption's cards went back to the rep — they no longer count against this mobile's cap.
      where: { clientId, campaignId, outletMobile: mobile, deletedAt: null },
      _sum: { cardCount: true },
    });
    return new Map(rows.map((r) => [r.clubId, r._sum.cardCount ?? 0]));
  }

  private async heldCount(db: Db, clientId: string, campaignId: string, salesUserId: string, clubId?: string): Promise<number> {
    return db.scratchCard.count({ where: { clientId, campaignId, status: 'HELD', holderSalesUserId: salesUserId, ...(clubId ? { clubId } : {}) } });
  }

  // ── campaigns picker ──────────────────────────────────────────────────────────────────────────────────────────────

  /** GET /scratch/redeem/campaigns — the tenant's campaigns with live state + the caller's held cards per club. */
  async campaigns(user: JwtPayload) {
    const clientId = await this.salesClient(user);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    const features = client && client.status !== 'INACTIVE' ? client.features : {};
    const rows = await this.prisma.scratchCampaign.findMany({
      where: { clientId },
      orderBy: [{ endsAt: 'desc' }],
      select: { ...CAMPAIGN_SELECT, clubs: { select: { id: true, name: true, minCases: true, capPerOutlet: true, sortOrder: true }, orderBy: { sortOrder: 'asc' } } },
    });
    const held = await this.prisma.scratchCard.groupBy({
      by: ['clubId'],
      where: { clientId, status: 'HELD', holderSalesUserId: su.id },
      _count: { _all: true },
    });
    const heldBy = new Map(held.map((h) => [h.clubId, h._count._all]));
    const hideTier = hidesTierFor(user.role, features);
    const mapping = outletMappingEnabledFrom(features);
    const freeName = scratchFreeOutletNameOn(features);
    return {
      campaigns: rows.map((c) => {
        const cardsInHand = c.clubs.reduce((n, k) => n + (heldBy.get(k.id) ?? 0), 0);
        const state = campaignLiveState(c, features);
        let hint: string | null = null;
        try {
          hint = compileOutletIdFormat(c).hint;
        } catch {
          hint = null;
        }
        return {
          id: c.id,
          code: c.code,
          name: c.name,
          startsAt: c.startsAt,
          endsAt: c.endsAt,
          /** What the rep types (scratch/measure.ts): CASES = cumulative cases; VALUE_INR = total purchase value in ₹. */
          measure: measureOf(c.settings),
          live: state === 'LIVE',
          closedReason: state === 'LIVE' ? null : CAMPAIGN_LIVE_MESSAGES[state],
          outletIdHint: hint,
          /** Every card the rep holds in this campaign, all clubs together. */
          cardsInHand,
          /** true ⇒ `clubs` is empty: the tier is hidden from this rep (owner 2026-12-07) — show `cardsInHand` only. */
          tierHidden: hideTier,
          // "Outlet beats + ISR mapping" ON: the form picks the outlet from the search list (present only when ON).
          ...(mapping ? { outletMapping: true as const } : {}),
          // "Outlet name is free text" ON (owner 2026-12-16, Pladis): the form allows 100 characters, any symbols (present only when ON).
          ...(freeName ? { freeOutletName: true as const } : {}),
          clubs: hideTier
            ? []
            : c.clubs.map((k) => ({
                id: k.id,
                name: k.name,
                minCases: centsToCases(toCents(k.minCases)),
                capPerOutlet: k.capPerOutlet,
                held: heldBy.get(k.id) ?? 0,
              })),
        };
      }),
    };
  }

  // ── OTP (§4.2) ────────────────────────────────────────────────────────────────────────────────────────────────────

  async sendOtp(user: JwtPayload, campaignId: string, dto: ScratchSendOtpDto) {
    const clientId = await this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    await this.assertLive(this.prisma, clientId, c);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    if ((await this.heldCount(this.prisma, clientId, campaignId, su.id)) === 0) {
      throw new ForbiddenException('You hold no cards for this campaign — ask your manager to allocate cards before redeeming.');
    }
    const mobile = this.mobileOf(dto.mobile);
    const { mapping, once, free } = await this.switchesOf(this.prisma, clientId);
    const { code, key, newOutlet, byId } = await this.targetOf(this.prisma, clientId, campaignId, dto, mapping, free);
    // Once-only ON: the name / beat keys of no-ID outlets are read (twins), so pre-migration rows are keyed first.
    if ((mapping && newOutlet) || once) await this.ensureKeys(clientId, campaignId);
    const outlet = await this.findOutlet(this.prisma, clientId, campaignId, key);
    if (mapping) await this.assertMappedTarget(this.prisma, { clientId, campaignId, role: user.role, salesUserId: su.id, outlet, byId, newOutlet, oncePerOutlet: once });
    if (once) await this.assertOncePerOutlet(this.prisma, clientId, campaignId, outlet);
    if (!outlet && !newOutlet) this.assertFormat(c, code);
    await this.assertBinding(this.prisma, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(this.prisma, clientId, mobile);

    const templateId = settingsOf(c.settings).otp?.msg91TemplateId?.trim();
    if (!templateId) {
      throw fieldError(ConflictException, 'The OTP message template is not set for this campaign — ask Gifsy to complete the campaign setup.', 'campaign');
    }
    const fixedOtpActive = isFixedOtpAllowed() && !!process.env.FIXED_OTP;
    if (!fixedOtpActive && !this.msg91.isWhatsappConfigured()) {
      await this.recordOtpMessage(clientId, campaignId, mobile, templateId, user.sub, 'NOT_CONFIGURED', 'SMS is not configured on this server (no MSG91 auth key).');
      throw new ServiceUnavailableException('The OTP could not be sent: SMS is not configured on this server. Tell Gifsy.');
    }

    // Caps (AF-10 pattern + audit 2026-11-30) — ALWAYS on, FIXED_OTP included, so a test server can't be used to spam:
    //  - per rep: SCRATCH_MAX_OTPS_PER_REP_PER_DAY per IST day (counted on otp_codes by userId — indexed);
    //  - per phone: SCRATCH_OTP_MAX_SENDS_PER_WINDOW per hour + SCRATCH_OTP_COOLDOWN_MS between sends.
    // Count + create run under advisory locks on the rep and the phone so parallel taps can't slip past a cap.
    // Superseded codes are EXPIRED, not deleted, so they keep counting.
    const now = Date.now();
    const referenceId = otpReferenceOf(campaignId, key);
    const otp = generateNumericOtp();
    const row = await this.prisma.$transaction(async (tx) => {
      for (const k of [`scratch:otp-rep:${user.sub}`, `scratch:otp-phone:${mobile}`].sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
      }
      const today = await tx.otpCode.count({
        where: { userId: user.sub, purpose: OTP_PURPOSE, createdAt: { gte: startOfIstDay(new Date(now)) } },
      });
      if (today >= SCRATCH_MAX_OTPS_PER_REP_PER_DAY) {
        throw new HttpException(
          `You have sent ${SCRATCH_MAX_OTPS_PER_REP_PER_DAY} outlet OTPs today — the most allowed per day. Try again tomorrow; if you need more, tell your manager or Gifsy.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const recent = await tx.otpCode.findMany({
        where: { phone: mobile, purpose: OTP_PURPOSE, createdAt: { gte: new Date(now - SCRATCH_OTP_SEND_WINDOW_MS) } },
        select: { createdAt: true },
        orderBy: { createdAt: 'desc' },
      });
      if (recent.length >= SCRATCH_OTP_MAX_SENDS_PER_WINDOW) {
        throw new HttpException(
          `Too many OTPs sent to ${mobile} in the last hour (${SCRATCH_OTP_MAX_SENDS_PER_WINDOW}). Try again later.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const last = recent[0]?.createdAt.getTime();
      if (last && now - last < SCRATCH_OTP_COOLDOWN_MS) {
        const wait = Math.ceil((SCRATCH_OTP_COOLDOWN_MS - (now - last)) / 1000);
        throw new HttpException(`An OTP was just sent to ${mobile}. Wait ${wait} seconds before sending another.`, HttpStatus.TOO_MANY_REQUESTS);
      }
      await tx.otpCode.updateMany({
        where: { phone: mobile, purpose: OTP_PURPOSE, referenceId, verifiedAt: null, expiresAt: { gt: new Date(now) } },
        data: { expiresAt: new Date(now) },
      });
      return tx.otpCode.create({
        data: {
          userId: user.sub,
          phone: mobile,
          code: otp,
          purpose: OTP_PURPOSE,
          referenceId,
          expiresAt: new Date(now + SCRATCH_OTP_TTL_MS),
          maxAttempts: SCRATCH_OTP_MAX_ATTEMPTS,
        },
        select: { id: true },
      });
    }, TX_OPTS);

    if (fixedOtpActive) {
      // Audit 2026-11-30: with the fixed test OTP on (local / staging only — never prod, see isFixedOtpAllowed) MSG91 is
      // NOT called at all, so a test server can't send real SMS to arbitrary numbers. Said loudly in the answer + log.
      await this.recordOtpMessage(clientId, campaignId, mobile, templateId, user.sub, 'NOT_CONFIGURED', 'Test server (fixed test OTP) — no SMS was sent.');
      return {
        sent: false,
        testMode: true,
        message: 'Test server: no SMS was sent. Enter the fixed test OTP.',
        mobile,
        expiresInSeconds: SCRATCH_OTP_TTL_MS / 1000,
        resendAfterSeconds: SCRATCH_OTP_COOLDOWN_MS / 1000,
      };
    }

    let sendRes: { requestId: string | null };
    try {
      sendRes = await this.msg91.sendOtp(mobile, otp, 'SMS', templateId);
    } catch (e) {
      const reason = String((e as Error)?.message ?? e).slice(0, 400);
      await this.prisma.otpCode.updateMany({ where: { id: row.id }, data: { expiresAt: new Date() } });
      await this.recordOtpMessage(clientId, campaignId, mobile, templateId, user.sub, 'FAILED', reason);
      throw new BadGatewayException(`The OTP could not be sent to ${mobile}: ${reason}`);
    }
    await captureOtpDeliveryHandle(this.prisma, row.id, sendRes);
    await this.recordOtpMessage(clientId, campaignId, mobile, templateId, user.sub, 'SENT', null, sendRes.requestId);
    return {
      sent: true,
      mobile,
      expiresInSeconds: SCRATCH_OTP_TTL_MS / 1000,
      resendAfterSeconds: SCRATCH_OTP_COOLDOWN_MS / 1000,
    };
  }

  private async recordOtpMessage(
    clientId: string,
    campaignId: string,
    mobile: string,
    templateRef: string,
    userId: string,
    status: 'SENT' | 'FAILED' | 'NOT_CONFIGURED',
    error: string | null,
    requestId: string | null = null,
  ): Promise<void> {
    try {
      const at = new Date();
      await this.prisma.scratchMessage.create({
        data: {
          clientId,
          campaignId,
          kind: 'OTP',
          channel: 'SMS',
          phoneMasked: maskMobile(mobile),
          phoneHash: phoneHashOf(mobile),
          templateRef,
          bodyVarsRef: {},
          status,
          attemptedAt: at,
          sentAt: status === 'SENT' ? at : null,
          providerRequestId: requestId,
          error,
          triggeredByUserId: userId,
        },
      });
    } catch (e) {
      // The send outcome is still returned to the rep; the missing log row is itself logged loudly.
      this.logger.error(`[scratch-redeem] could not record the OTP message (${status}) for ${maskMobile(mobile)}: ${String(e)}`);
    }
  }

  async verifyOtp(user: JwtPayload, campaignId: string, dto: ScratchVerifyOtpDto) {
    const clientId = await this.salesClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const mobile = this.mobileOf(dto.mobile);
    // Same single switch read as send-OTP / quote / submit: a failed read refuses (503), never guesses strict (audit m5).
    const { mapping, free } = await this.switchesOf(this.prisma, clientId);
    const { key } = await this.targetOf(this.prisma, clientId, campaignId, dto, mapping, free);
    const r = await this.checkOtp(user, campaignId, key, mobile, dto.otp);
    if (!r.ok) {
      if (r.why === 'LOCKED') throw fieldHttpError(OTP_LOCKED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS, 'otp');
      throw fieldError(BadRequestException, r.why === 'WRONG' ? wrongOtpMessage(r.remaining) : OTP_NOT_FOUND_MESSAGE, 'otp');
    }
    if (!(await markOtpUsed(this.prisma, r.rec.id))) throw fieldError(BadRequestException, OTP_NOT_FOUND_MESSAGE, 'otp');
    return { verified: true, otpRef: r.rec.id, mobile, validForSeconds: SCRATCH_OTP_VERIFIED_WINDOW_MS / 1000 };
  }

  /** The live (unverified, unexpired) outlet OTP of this rep for (campaign, outlet target, mobile) — newest first. */
  private findLiveOtp(db: Db, userId: string, campaignId: string, key: string, mobile: string) {
    return db.otpCode.findFirst({
      where: {
        phone: mobile,
        purpose: OTP_PURPOSE,
        referenceId: otpReferenceOf(campaignId, key),
        userId,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** The typed code against the stored one (or the fixed test OTP where it is allowed — never prod). */
  private otpMatches(stored: string, typed: string): boolean {
    const fixedOtp = isFixedOtpAllowed() ? process.env.FIXED_OTP : undefined;
    return stored === typed || (!!fixedOtp && typed === fixedOtp);
  }

  /**
   * THE outlet-OTP check — verify-otp AND redeem-with-otp (one-screen redeem, 2026-12-09) both go through it, so there
   * is ONE counter and ONE lockout: the newest live OTP row of this rep for (campaign, outlet target, mobile); attempts
   * capped at its maxAttempts (SCRATCH_OTP_MAX_ATTEMPTS); claim-before-compare (common/otp-attempt.ts) so parallel
   * guesses can never compare more than maxAttempts times. The claim is committed ON ITS OWN (this.prisma, never a
   * redemption transaction), so a wrong guess counts even though nothing else is saved. Does NOT mark the OTP used —
   * verify-otp marks it at once; redeem marks it inside the redemption transaction.
   */
  private async checkOtp(
    user: JwtPayload,
    campaignId: string,
    key: string,
    mobile: string,
    typed: string,
  ): Promise<{ ok: true; rec: { id: string; maxAttempts: number } } | { ok: false; why: 'NOT_FOUND' | 'LOCKED' } | { ok: false; why: 'WRONG'; remaining: number }> {
    const rec = await this.findLiveOtp(this.prisma, user.sub, campaignId, key, mobile);
    if (!rec) return { ok: false, why: 'NOT_FOUND' };
    if (rec.attempts >= rec.maxAttempts) return { ok: false, why: 'LOCKED' };
    const claimed = await claimOtpAttempt(this.prisma, rec);
    if (claimed === null) {
      const why = await whyOtpClaimRefused(this.prisma, rec.id);
      return { ok: false, why: why === 'SPENT' ? 'LOCKED' : 'NOT_FOUND' };
    }
    if (!this.otpMatches(rec.code, typed)) return { ok: false, why: 'WRONG', remaining: Math.max(0, rec.maxAttempts - claimed) };
    return { ok: true, rec: { id: rec.id, maxAttempts: rec.maxAttempts } };
  }

  // ── Quote (entitlement preview) ───────────────────────────────────────────────────────────────────────────────────

  async quote(user: JwtPayload, campaignId: string, dto: ScratchQuoteDto) {
    const clientId = await this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    await this.assertLive(this.prisma, clientId, c);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    const mobile = this.mobileOf(dto.mobile);
    const { mapping, once, free } = await this.switchesOf(this.prisma, clientId);
    const { code, key, newOutlet, byId } = await this.targetOf(this.prisma, clientId, campaignId, dto, mapping, free);
    const measure = measureOf(c.settings);
    const cases = parseMeasure(dto.cumulativeCases, measure);
    if ('error' in cases) throw fieldError(BadRequestException, cases.error, 'cases');
    if ((mapping && newOutlet) || once) await this.ensureKeys(clientId, campaignId);
    const outlet = await this.findOutlet(this.prisma, clientId, campaignId, key);
    if (mapping) await this.assertMappedTarget(this.prisma, { clientId, campaignId, role: user.role, salesUserId: su.id, outlet, byId, newOutlet, oncePerOutlet: once });
    // Switch ON: an already-redeemed outlet gets the once-only refusal — never a quote (and never "NOTHING_NEW").
    if (once) await this.assertOncePerOutlet(this.prisma, clientId, campaignId, outlet);
    if (!outlet && !newOutlet) this.assertFormat(c, code);
    await this.assertBinding(this.prisma, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(this.prisma, clientId, mobile);
    const e = computeEntitlement({
      clubs: await this.clubRules(this.prisma, clientId, campaignId),
      outlet: outlet ? { clubId: outlet.clubId, casesCents: toCents(outlet.cumulativeCases), cardsIssued: outlet.cardsIssued } : null,
      casesCents: cases.cents,
      mobileIssuedByClub: await this.mobileIssued(this.prisma, clientId, campaignId, mobile),
      measure,
    });
    const hideTier = await this.tierHidden(user, clientId);
    const clubView = e.club && !hideTier ? { id: e.club.id, name: e.club.name, capPerOutlet: e.club.capPerOutlet } : null;
    if (!e.ok) return { ok: false as const, code: hideTier ? neutralCode(e.code) : e.code, message: refusalFor(e.code, e.message, hideTier, measure), club: clubView, measure };
    const youHold = await this.heldCount(this.prisma, clientId, campaignId, su.id, e.club.id);
    const short = youHold < e.net;
    if (hideTier) {
      // Tier hidden (owner 2026-12-07, audit 2026-12-08): nothing per club — no club, cap, per-club entitlement / holding
      // or per-mobile count. Only the cards for this outlet now and the rep's TOTAL in hand (all clubs together).
      return {
        ok: !short,
        code: short ? ('NOT_ENOUGH_CARDS' as const) : null,
        message: short ? refusalFor('NOT_ENOUGH_CARDS', '', true, measure) : null,
        club: null,
        cardCount: e.net,
        limitedBy: e.limitedBy,
        casesBefore: centsToCases(outlet ? toCents(outlet.cumulativeCases) : 0),
        casesAfter: centsToCases(cases.cents),
        measure,
        cardsInHand: await this.heldCount(this.prisma, clientId, campaignId, su.id),
      };
    }
    return {
      ok: !short,
      code: short ? ('NOT_ENOUGH_CARDS' as const) : null,
      message: short
        ? refusalFor('NOT_ENOUGH_CARDS', `This outlet gets ${e.net} ${e.club.name} card(s) but you hold only ${youHold}. Ask your manager for more cards.`, hideTier)
        : null,
      club: clubView,
      cardCount: e.net,
      entitlement: e.entitlement,
      alreadyIssued: e.outletIssued,
      mobileIssued: e.mobileIssued,
      limitedBy: e.limitedBy,
      casesBefore: centsToCases(outlet ? toCents(outlet.cumulativeCases) : 0),
      casesAfter: centsToCases(cases.cents),
      measure,
      youHold,
    };
  }

  // ── Submit (§4.3) ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Submit (§4.3). The outlet mobile is proven by EITHER `otpRef` (verified earlier through verify-otp — the older
   * two-step form) OR `otp` (one-screen redeem, owner 2026-12-09: the typed code is checked HERE and the cards are given
   * in one go). Exactly one of them (400 otherwise).
   *
   * `otp` path — all or nothing:
   *  - the code is checked by THE same check as verify-otp (checkOtp: same OTP row, same attempt counter / lockout); the
   *    attempt claim commits on its own, so a wrong / expired / locked code gives NOTHING but still counts;
   *  - a correct code is marked used INSIDE the redemption transaction (markOtpUsed, conditional) — a refusal or crash
   *    rolls it back with everything else (and the attempt a correct code took is given back: refundOtpAttempt, only
   *    reachable with the right code, so it never buys guesses);
   *  - the same idempotencyKey replays the first result (double Submit), checked before the code is looked at — and
   *    again after a refused check, for a parallel double tap whose twin just committed.
   */
  async redeem(user: JwtPayload, campaignId: string, dto: ScratchRedeemDto, callerOrigin = '') {
    const clientId = await this.salesClient(user);
    const otpRef = typeof dto.otpRef === 'string' ? dto.otpRef.trim() : '';
    const otpTyped = typeof dto.otp === 'string' ? dto.otp.trim() : '';
    if (otpRef && otpTyped) throw fieldError(BadRequestException, 'Send the OTP or a verified OTP reference, not both.', 'otp');
    if (!otpRef && !otpTyped) throw fieldError(BadRequestException, OTP_ENTER_MESSAGE, 'otp');
    if (otpTyped && !OTP_FORMAT.test(otpTyped)) throw fieldError(BadRequestException, OTP_ENTER_MESSAGE, 'otp');
    const mobile = this.mobileOf(dto.mobile);
    const { mapping, once: onceAtStart, free } = await this.switchesOf(this.prisma, clientId);
    const { code, key, newOutlet, byId } = await this.targetOf(this.prisma, clientId, campaignId, dto, mapping, free);
    // The campaign's measure decides how the typed value is read (cases vs rupees) — tenant-scoped read (404 if not ours).
    // It can't change under us: the measure is locked once the campaign has cards, and a redemption needs cards.
    const measure = measureOf((await this.campaign(this.prisma, clientId, campaignId)).settings);
    const cases = parseMeasure(dto.cumulativeCases, measure);
    if ('error' in cases) throw fieldError(BadRequestException, cases.error, 'cases');
    const named = checkOutletName(newOutlet ? newOutlet.name : dto.outletName, { free });
    if ('error' in named) throw fieldError(UnprocessableEntityException, named.error, 'newOutletName');
    const typedName = named.name;
    // A new no-ID outlet is saved under a fresh key — the same request is recognised by the outlet's name + beat.
    // OTP: the otpRef path compares the reference; the otp path compares the typed code with the code of the OTP the
    // first submit used (a different code ⇒ "different OTP").
    const sameFor = async (row: ResultRow) => ({
      outletCodeKey:
        newOutlet && !row.outlet.outletCode && row.outlet.name === newOutlet.name && (row.outlet.beatName ?? '') === newOutlet.beatName
          ? row.outlet.outletCodeKey
          : key,
      mobile,
      casesCents: cases.cents,
      otpRef: otpTyped ? await this.otpRefOfTypedCode(row.otpCodeId, user.sub, otpTyped) : otpRef,
    });
    const hideTier = await this.tierHidden(user, clientId);
    if ((mapping && newOutlet) || onceAtStart) await this.ensureKeys(clientId, campaignId);

    // 1. Idempotency fast path — only for the SAME request (audit 2026-11-30: a reused key for different details ⇒ 409).
    const prior = await this.findByKey(clientId, campaignId, user.sub, dto.idempotencyKey);
    if (prior) return this.replayChecked(prior, await sameFor(prior), hideTier);

    // 1b. `otp` path: check the typed code (THE verify-otp check — same counter). Nothing is given on a refusal.
    let otpRec: { id: string } | null = null;
    if (otpTyped) {
      await this.campaign(this.prisma, clientId, campaignId); // tenant check before an attempt is spent
      const r = await this.checkOtp(user, campaignId, key, mobile, otpTyped);
      if (!r.ok) {
        // A parallel double tap whose twin committed first (and used the OTP) ⇒ the twin's result, not a refusal.
        const twin = await this.findByKey(clientId, campaignId, user.sub, dto.idempotencyKey);
        if (twin) return this.replayChecked(twin, await sameFor(twin), hideTier);
        if (r.why === 'LOCKED') throw fieldHttpError(OTP_LOCKED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS, 'otp');
        throw fieldError(UnprocessableEntityException, r.why === 'WRONG' ? wrongOtpMessage(r.remaining) : OTP_NOT_FOUND_MESSAGE, 'otp');
      }
      otpRec = { id: r.rec.id };
    }

    const { token, hash } = mintLinkToken();
    const { prefix } = await loadScratchLinkPrefix(this.prisma, clientId, callerOrigin);

    let created: { redemptionId: string; messageIds: string[] } | { replayId: string };
    try {
      created = await this.prisma.$transaction(
        (tx) =>
          this.redeemTx(tx, { user, clientId, campaignId, mobile, code, key, casesCents: cases.cents, typedName, dto, otpRef, otpRecId: otpRec?.id ?? null, hash, hideTier, mapping, newOutlet, byId }),
        TX_OPTS,
      );
    } catch (e) {
      // Nothing was saved (the transaction rolled back — the OTP is unused again): give back the attempt the CORRECT
      // code took, so fixing e.g. the cases and submitting again does not eat into the wrong-guess allowance.
      if (otpRec) await this.refundAttempt(otpRec.id);
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const target = JSON.stringify(e.meta?.target ?? '');
        if (target.includes('idempotencyKey')) {
          const again = await this.findByKey(clientId, campaignId, user.sub, dto.idempotencyKey);
          if (again) return this.replayChecked(again, await sameFor(again), hideTier);
        }
        if (target.includes('otpCodeId')) throw fieldError(ConflictException, 'This OTP was already used for a redemption — verify the outlet mobile again.', 'otp');
        if (target.includes('boundMobile')) throw fieldError(ConflictException, 'This mobile was just linked to another outlet for this campaign — one mobile per outlet.', 'mobile');
        throw fieldError(ConflictException, 'Another redemption was saved at the same moment — nothing was saved. Submit again.', null);
      }
      throw e;
    }
    if ('replayId' in created) {
      const r = await this.prisma.scratchRedemption.findFirst({ where: { id: created.replayId, clientId }, select: RESULT_SELECT });
      return this.replayChecked(r!, await sameFor(r!), hideTier);
    }

    // 11. After commit: send the link messages (never rolls the redemption back).
    await this.sendLinks(created.messageIds, `${prefix}${token}`);
    const row = await this.prisma.scratchRedemption.findFirst({ where: { id: created.redemptionId, clientId }, select: RESULT_SELECT });
    // Redeem is SALES-only: no delivery outcome in the reply (owner 2026-12-07) — only the channels the link went to.
    return { replayed: false, redemption: this.view(row!, null, hideTier), channels: ['WHATSAPP', 'SMS'] as Channel[], deliveryHidden: true as const };
  }

  /**
   * Idempotency check of the `otp` path: the OTP row the first submit used, when its code is the typed one (same rep);
   * otherwise a value that never equals an otpCodeId, so the replay check reports "different OTP".
   */
  private async otpRefOfTypedCode(otpCodeId: string, userId: string, typed: string): Promise<string> {
    const rec = await this.prisma.otpCode.findFirst({ where: { id: otpCodeId, userId, purpose: OTP_PURPOSE }, select: { id: true, code: true } });
    return rec && this.otpMatches(rec.code, typed) ? rec.id : '';
  }

  /** Give back one attempt after a correct code whose redemption was not saved (logged, never masks the real error). */
  private async refundAttempt(otpId: string): Promise<void> {
    try {
      await refundOtpAttempt(this.prisma, otpId);
    } catch (e) {
      this.logger.error(`[scratch-redeem] could not give back the OTP attempt of ${otpId}: ${String(e)}`);
    }
  }

  private async redeemTx(
    tx: Tx,
    a: {
      user: JwtPayload;
      clientId: string;
      campaignId: string;
      mobile: string;
      code: string;
      key: string;
      casesCents: number;
      typedName: string | null;
      dto: ScratchRedeemDto;
      /** The older path: an OTP verified earlier through verify-otp ('' on the `otp` path). */
      otpRef?: string;
      /** The `otp` path: the OTP row whose typed code was just checked — marked used HERE, inside this transaction. */
      otpRecId?: string | null;
      hash: string;
      /** Tier hidden from this rep — refusals never name the club. */
      hideTier?: boolean;
      /** "Outlet beats + ISR mapping" switch ON for this client. */
      mapping?: boolean;
      /** Switch ON: a NEW outlet with no ID (name + beat), created by this redemption. */
      newOutlet?: { name: string; beatName: string } | null;
      /** Switch ON: the outlet was picked by id — if it is gone under the lock, refuse (never create it again). */
      byId?: boolean;
    },
  ): Promise<{ redemptionId: string; messageIds: string[] } | { replayId: string }> {
    const { user, clientId, campaignId, mobile, key } = a;

    // 2. Campaign gate — FOR SHARE (switch-off takes FOR UPDATE on the same row).
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM scratch_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
    if (!locked.length) throw new NotFoundException('Campaign not found');
    const c = await this.campaign(tx, clientId, campaignId);
    // The live check's own features read (no extra round trip) — "One redemption per outlet per campaign" is read from it.
    const once = scratchOneRedemptionPerOutletOn(await this.assertLive(tx, clientId, c));
    const measure = measureOf(c.settings);

    // 3. Locks in a fixed order. First the campaign's outlet-upload lock in SHARED mode (owner decision
    //    2026-12-01, option B): an outlet-list upload confirm holds it EXCLUSIVELY, so a redemption waits the
    //    few seconds a confirm runs instead of racing it (otherwise one mobile could end up bound to two
    //    outlets). Redemptions don't block each other on it. Deadlock-free: confirm never locks the campaign
    //    row, and both sides take this lock before any outlet/mobile lock. Then outlet + mobile advisory locks,
    //    then the outlet row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
    // "One redemption per outlet per campaign" ON (owner 2026-12-15): the SHOP is locked, not just the outlet row — so two
    // parallel redemptions of one shop under different rows wait for each other:
    //  - its canonical name + beat (a NEW no-ID outlet's typed name + beat, or the existing row's) — "Ravi-Kirana" vs
    //    "Ravi Kirana", and a no-ID outlet vs the same shop uploaded under an ID;
    //  - its same-shop root (tdsSameAsOutletId ?? id) — a no-ID outlet vs the ID outlet Gifsy marked it the same shop as.
    // Read AFTER the shared upload lock: uploads and Gifsy "same shop" hold it exclusively, so name / beat / same-shop
    // can't change under us. All advisory keys are taken in ONE sorted order (deadlock-free).
    const lockKeys = redeemLockKeys(campaignId, key, mobile);
    if (once) {
      const row = a.newOutlet
        ? null
        : await tx.scratchOutlet.findFirst({
            where: { clientId, campaignId, outletCodeKey: key },
            select: { id: true, name: true, beatName: true, tdsSameAsOutletId: true },
          });
      const nk = outletNameKey(a.newOutlet ? a.newOutlet.name : row?.name);
      if (nk) lockKeys.push(oneRedemptionNameLockKey(campaignId, nk, outletTextKey(a.newOutlet ? a.newOutlet.beatName : row?.beatName)));
      if (row) lockKeys.push(oneRedemptionRootLockKey(campaignId, row.tdsSameAsOutletId ?? row.id));
      lockKeys.sort();
    }
    for (const k of lockKeys) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
    }

    // 4. Idempotency re-check after the locks (a concurrent retry that committed while we waited).
    const again = await tx.scratchRedemption.findUnique({
      where: { campaignId_redeemedByUserId_idempotencyKey: { campaignId, redeemedByUserId: user.sub, idempotencyKey: a.dto.idempotencyKey } },
      select: { id: true },
    });
    if (again) return { replayId: again.id };

    const su = await this.salesUserOf(tx, user, clientId);

    // 5. OTP.
    let otp: { id: string };
    if (a.otpRecId) {
      // `otp` path: the code was checked just before (checkOtp). Mark it used HERE — conditional, so of two parallel
      // submits only one can; rolled back with everything else if anything below refuses.
      const live = await this.findLiveOtp(tx, user.sub, campaignId, key, mobile);
      if (!live || live.id !== a.otpRecId || !(await markOtpUsed(tx, a.otpRecId))) {
        throw fieldError(UnprocessableEntityException, OTP_NOT_FOUND_MESSAGE, 'otp');
      }
      otp = { id: a.otpRecId };
    } else {
      // otpRef path: verified for THIS phone + outlet + rep within 15 min, never used by another redemption.
      // Never an id-less lookup (Prisma would drop an undefined `id` and match ANY verified OTP).
      const ref = (a.otpRef ?? a.dto.otpRef ?? '').trim();
      if (!ref) throw fieldError(BadRequestException, OTP_ENTER_MESSAGE, 'otp');
      const found = await tx.otpCode.findFirst({
        where: {
          id: ref,
          phone: mobile,
          purpose: OTP_PURPOSE,
          referenceId: otpReferenceOf(campaignId, key),
          userId: user.sub,
          verifiedAt: { gte: new Date(Date.now() - SCRATCH_OTP_VERIFIED_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (!found) throw fieldError(ConflictException, 'The outlet mobile is not verified (or the OTP is older than 15 minutes) — verify the OTP again.', 'otp');
      otp = found;
    }
    const used = await tx.scratchRedemption.findUnique({ where: { otpCodeId: otp.id }, select: { id: true } });
    if (used) throw fieldError(ConflictException, 'This OTP was already used for a redemption — verify the outlet mobile again.', 'otp');

    // 6. Outlet: lock the row, or create it (D6 "not in list"; format checked — OQ-8).
    await tx.$queryRaw`
      SELECT id FROM scratch_outlets WHERE "campaignId" = ${campaignId} AND "outletCodeKey" = ${key} FOR UPDATE`;
    let outlet = await this.findOutlet(tx, clientId, campaignId, key);
    if (a.mapping) {
      await this.assertMappedTarget(tx, { clientId, campaignId, role: user.role, salesUserId: su.id, outlet, byId: a.byId === true, newOutlet: a.newOutlet ?? null, oncePerOutlet: once });
    }
    // Switch ON: re-checked HERE, under the outlet + mobile locks and the outlet row lock — of two parallel redemptions
    // for the same outlet, the second waits on the lock, then sees the first's redemption and is refused.
    if (once) await this.assertOncePerOutlet(tx, clientId, campaignId, outlet);
    if (!outlet && !a.newOutlet) this.assertFormat(c, a.code);
    await this.assertBinding(tx, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(tx, clientId, mobile);

    // 7. Entitlement.
    const e = computeEntitlement({
      clubs: await this.clubRules(tx, clientId, campaignId),
      outlet: outlet ? { clubId: outlet.clubId, casesCents: toCents(outlet.cumulativeCases), cardsIssued: outlet.cardsIssued } : null,
      casesCents: a.casesCents,
      mobileIssuedByClub: await this.mobileIssued(tx, clientId, campaignId, mobile),
      measure,
    });
    if (!e.ok) throw fieldError(UnprocessableEntityException, refusalFor(e.code, e.message, a.hideTier === true, measure), ENTITLEMENT_FIELD[e.code] ?? null);
    const club = e.club;
    const net = e.net;

    // 8. Claim the rep's own held cards of that club (OQ-3 — never the pool).
    const claimed = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM scratch_cards
      WHERE "campaignId" = ${campaignId} AND "clientId" = ${clientId} AND "clubId" = ${club.id}
        AND status = 'HELD' AND "holderSalesUserId" = ${su.id}
      ORDER BY "cardNumber"
      LIMIT ${net}
      FOR UPDATE SKIP LOCKED`;
    if (claimed.length < net) {
      const held = await this.heldCount(tx, clientId, campaignId, su.id, club.id);
      throw new ConflictException(
        held < net
          ? a.hideTier === true
            ? `${refusalFor('NOT_ENOUGH_CARDS', '', true, measure)} Nothing was saved.`
            : `This outlet gets ${net} ${club.name} card(s) but you hold only ${held}. Nothing was saved — ask your manager for more cards.`
          : refusalFor('CARDS_MOVING', `Some of your ${club.name} cards are being moved right now. Nothing was saved — try again in a moment.`, a.hideTier === true),
      );
    }
    const cardIds = claimed.map((r) => r.id);

    // 9. Draw values at link-share (D1′, D2′ — balanced for the rep's zone).
    const zoneKey = await this.draw.resolveZoneKey(tx, clientId, su.id);
    const drawn = await this.draw
      .assignValuesToCards(tx, { clientId, campaignId, clubId: club.id, zoneKey, cardIds })
      .catch((e: unknown) => {
        // Tier hidden (audit 2026-12-08): the pool-exhausted refusal names "the club" and carries its id — a tier-hidden
        // rep gets the same refusal without the club (nothing was saved either way).
        if (a.hideTier === true && e instanceof ConflictException) {
          const body = e.getResponse() as { details?: Record<string, unknown> };
          const { clubId: _clubId, ...details } = body?.details ?? {};
          throw new ConflictException({ message: 'Your cards could not be given right now — ask your manager to check with Gifsy. Nothing was saved.', details });
        }
        throw e;
      });

    // 10. Write: ref, redemption, cards → ISSUED, outlet, outbox, audit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`scratch:ref:${campaignId}`}, 0))`;
    // Counts DELETED redemptions too, on purpose: refs stay unique (SC-<code>-<seq>) after a Gifsy soft delete.
    const seq = (await tx.scratchRedemption.count({ where: { campaignId } })) + 1;
    const now = new Date();

    if (!outlet) {
      const createdOutlet = await tx.scratchOutlet.create({
        data: {
          clientId,
          campaignId,
          // Switch ON + new outlet: NO ID (blank code, fresh synthetic key — outlet-mapping.ts); identity = its id.
          outletCode: a.newOutlet ? '' : a.code,
          outletCodeKey: a.newOutlet ? newBlankIdOutletKey() : key,
          name: a.typedName,
          nameSource: a.typedName ? 'REP' : 'NONE',
          inList: false,
          createdByUserId: user.sub,
          // Canonical keys on EVERY write, all clients (re-audit S6 — cheap columns, never stale).
          ...outletKeysFor({ name: a.typedName, ...(a.mapping ? { beatName: a.newOutlet?.beatName ?? null } : {}) }),
          // Owner 2026-12-08: mapped to the creator only when the creator is an ISR; a manager leaves it unmapped.
          ...(a.mapping ? { beatName: a.newOutlet?.beatName ?? null, mappedSalesUserId: mappingForNewOutlet(user.role, su.id) } : {}),
        },
        select: OUTLET_SELECT,
      });
      outlet = createdOutlet;
    }
    const casesBefore = outlet.cumulativeCases;
    const redemption = await tx.scratchRedemption.create({
      data: {
        clientId,
        campaignId,
        outletId: outlet.id,
        clubId: club.id,
        ref: redemptionRef(c.code, seq),
        redeemedByUserId: user.sub,
        redeemedBySalesUserId: su.id,
        zoneKey: drawn.zoneKey,
        outletMobile: mobile,
        casesBefore,
        casesAfter: centsToCases(a.casesCents),
        cardCount: net,
        totalAmountPaise: drawn.totalPaise,
        otpCodeId: otp.id,
        idempotencyKey: a.dto.idempotencyKey,
        linkTokenHash: a.hash,
        linkIssuedAt: now,
        linkSendCount: 1,
        outletProgress: 'LINK_SENT',
      },
      select: { id: true, ref: true },
    });
    await tx.scratchLinkToken.create({
      data: { hash: a.hash, clientId, campaignId, redemptionId: redemption.id, source: 'REDEEM', createdById: user.sub },
    });
    for (let i = 0; i < cardIds.length; i++) {
      const n = await tx.scratchCard.updateMany({
        where: { id: cardIds[i], clientId, status: 'HELD', holderSalesUserId: su.id },
        data: { status: 'ISSUED', redemptionId: redemption.id, slot: i + 1, approvalStatus: 'PENDING' },
      });
      if (n.count !== 1) throw new ConflictException('A card changed while it was being issued. Nothing was saved — try again.');
    }
    const renameAllowed = outlet.nameSource !== 'UPLOAD' && a.typedName && a.typedName !== outlet.name;
    await tx.scratchOutlet.update({
      where: { id: outlet.id },
      data: {
        boundMobile: mobile,
        clubId: club.id,
        cumulativeCases: centsToCases(a.casesCents),
        cardsIssued: { increment: net },
        ...(renameAllowed ? { name: a.typedName, nameSource: 'REP' as const, ...outletKeysFor({ name: a.typedName }) } : {}),
      },
    });
    const messageIds = await this.writeLinkOutbox(tx, {
      clientId,
      campaignId,
      redemptionId: redemption.id,
      mobile,
      hash: a.hash,
      kind: 'LINK',
      channels: ['WHATSAPP', 'SMS'],
      settings: settingsOf(c.settings),
      userId: user.sub,
    });
    await tx.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'CREATE',
        entityType: 'ScratchRedemption',
        entityId: redemption.id,
        newValues: {
          ref: redemption.ref,
          outletCode: outlet.outletCode,
          outletId: outlet.id,
          outletInList: outlet.inList,
          ...(a.newOutlet ? { newOutletNoId: true, beatName: a.newOutlet.beatName, mappedSalesUserId: outlet.mappedSalesUserId } : {}),
          clubId: club.id,
          cardCount: net,
          cardIds,
          casesBefore: casesBefore.toString(),
          casesAfter: centsToCases(a.casesCents),
          totalAmountPaise: drawn.totalPaise.toString(),
        },
        metadata: {
          clientId,
          campaignId,
          zoneKey: drawn.zoneKey,
          forcedOffRatio: drawn.forcedOffRatio,
          limitedBy: e.limitedBy,
          mobile: maskMobile(mobile),
          salesUserId: su.id,
        },
      },
    });
    return { redemptionId: redemption.id, messageIds };
  }

  private async writeLinkOutbox(
    tx: Tx,
    a: {
      clientId: string;
      campaignId: string;
      redemptionId: string;
      mobile: string;
      hash: string;
      kind: 'LINK' | 'LINK_RESEND';
      channels: Channel[];
      settings: ScratchCampaignSettings;
      userId: string;
    },
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const channel of a.channels) {
      const templateRef =
        channel === 'WHATSAPP'
          ? (a.settings.whatsapp?.[a.kind === 'LINK' ? 'link' : 'linkResend']?.templateName ?? null)
          : (a.settings.sms?.link?.dltTemplateId ?? null);
      const row = await tx.scratchMessage.create({
        data: {
          clientId: a.clientId,
          campaignId: a.campaignId,
          redemptionId: a.redemptionId,
          kind: a.kind,
          channel,
          phoneMasked: maskMobile(a.mobile),
          phoneHash: phoneHashOf(a.mobile),
          templateRef,
          bodyVarsRef: { redemptionId: a.redemptionId, linkTokenHash: a.hash, kind: a.kind === 'LINK' ? 'link' : 'linkResend' },
          status: 'QUEUED',
          triggeredByUserId: a.userId,
        },
        select: { id: true },
      });
      ids.push(row.id);
    }
    return ids;
  }

  private async sendLinks(ids: string[], link: string): Promise<ScratchMessageOutcome[]> {
    try {
      return await this.messenger.sendLinkMessages(ids, link);
    } catch (e) {
      this.logger.error(`[scratch-redeem] link messages could not be sent: ${String(e).replace(link, '[link]')}`);
      return ids.map((id) => ({
        id,
        kind: 'LINK' as const,
        channel: 'WHATSAPP' as const,
        status: 'FAILED' as const,
        error: 'The send step failed unexpectedly — the message shows as "never sent"; use Resend.',
      }));
    }
  }

  /**
   * Response banner (§6 rule 3): success only when MSG91 accepted every channel; any failure is named. `allSent` /
   * `anySent` mean "accepted by MSG91" — the outcome `status` says whether delivery is confirmed (§10A).
   */
  private banner(outcomes: Array<{ channel: Channel; status: string; error: string | null }>) {
    const sent = outcomes.filter((o) => SCRATCH_ACCEPTED_STATUSES.includes(o.status));
    const failed = outcomes.filter((o) => !SCRATCH_ACCEPTED_STATUSES.includes(o.status));
    return {
      allSent: failed.length === 0 && outcomes.length > 0,
      anySent: sent.length > 0,
      failures: failed.map((o) => ({ channel: o.channel, status: o.status, error: o.error })),
    };
  }

  /**
   * Delivery receipts of these rows' messages — one batched read per call, tenant-scoped by the rows' clientId (every
   * caller passes rows of ONE tenant). A terminal FAILED receipt is then persisted onto its scratch row (§10A —
   * survives receipt retention; guarded + idempotent, never throws).
   */
  private async receiptsOf(rows: ResultRow[]): Promise<Map<string, ScratchReceiptState>> {
    const clientId = rows[0]?.clientId;
    if (!clientId) return new Map();
    const messages = rows.filter((r) => r.clientId === clientId).flatMap((r) => r.messages);
    const receipts = await loadReceiptStates(this.prisma, clientId, messages.map((m) => m.receiptId));
    await persistDeliveryFailures(this.prisma, clientId, messages, receipts);
    return receipts;
  }

  /** The send outcomes with the delivery receipt applied (status SENT ⇒ waiting / delivered / not delivered). */
  private effectiveOutcomes(outcomes: ScratchMessageOutcome[], row: ResultRow, receipts: Map<string, ScratchReceiptState>) {
    const byId = new Map(row.messages.map((m) => [m.id, m]));
    return outcomes.map((o) => {
      const m = byId.get(o.id);
      const eff = effectiveDelivery({ status: o.status, error: o.error, receiptId: m?.receiptId ?? null }, m?.receiptId ? receipts.get(m.receiptId) : null);
      return { ...o, status: eff.status, error: eff.error };
    });
  }

  private async findByKey(clientId: string, campaignId: string, userId: string, key: string): Promise<ResultRow | null> {
    return this.prisma.scratchRedemption.findFirst({
      where: { clientId, campaignId, redeemedByUserId: userId, idempotencyKey: key },
      select: RESULT_SELECT,
    });
  }

  /** Replay only when the reused key describes the same redemption; otherwise a loud 409 (never a silent replay). */
  private async replayChecked(row: ResultRow, now: { outletCodeKey: string; mobile: string; casesCents: number; otpRef: string }, hideTier = false) {
    // Gifsy deleted the redemption this form created (redemptions-admin) — never replay it as if it stood.
    if (row.deletedAt) throw fieldError(ConflictException, REDEEM_DELETED_MESSAGE, null);
    const diff = idempotencyMismatch(
      { outletCodeKey: row.outlet.outletCodeKey, outletMobile: row.outletMobile, casesAfterCents: toCents(row.casesAfter), otpCodeId: row.otpCodeId },
      now,
    );
    if (diff) {
      throw fieldError(
        ConflictException,
        // A purchase-value campaign (scratch/measure.ts) names the field in its own words, never "cases".
        `This form was already submitted for redemption ${row.ref} with a different ${diff
          .map((d) => (d === 'cases' && measureOf(row.campaign?.settings) === 'VALUE_INR' ? 'purchase value' : d))
          .join(', ')}. Nothing new was saved — reload the page and start a new redemption.`,
        null,
      );
    }
    return this.replay(row, hideTier);
  }

  /** The same-request replay (SALES — redeem is SALES-only): no delivery outcome (owner 2026-12-07). */
  private replay(row: ResultRow, hideTier = false) {
    return { replayed: true, redemption: this.view(row, null, hideTier), channels: ['WHATSAPP', 'SMS'] as Channel[], deliveryHidden: true as const };
  }

  /** `receipts` null = a SALES reader: `delivery: null` (no WhatsApp / SMS delivery status, owner 2026-12-07). */
  private view(r: ResultRow, receipts: Map<string, ScratchReceiptState> | null, hideTier = false): ScratchRedemptionView {
    const delivery: NonNullable<ScratchRedemptionView['delivery']> | null = receipts ? [] : null;
    for (const ch of delivery ? (['WHATSAPP', 'SMS'] as const) : []) {
      // Only a message that carried the CURRENT link — after an SMS-only resend the older WhatsApp message is a dead link.
      const m = r.messages.find((x) => x.channel === ch && LINK_MESSAGE_KINDS.includes(x.kind) && carriesCurrentLink(x.bodyVarsRef, r.linkTokenHash));
      if (!m) continue;
      const neverSent = m.status === 'QUEUED' && Date.now() - m.createdAt.getTime() > SCRATCH_NEVER_SENT_AFTER_MS;
      const eff = effectiveDelivery(m, m.receiptId ? receipts!.get(m.receiptId) : null);
      delivery!.push({
        channel: ch,
        status: neverSent ? 'NEVER_SENT' : eff.status,
        error: neverSent ? 'Never sent (the send step did not finish). Use Resend to send a new link.' : eff.error,
        at: m.sentAt ?? m.attemptedAt ?? m.createdAt,
        neverSent,
        deliveryFailed: eff.deliveryFailed,
      });
    }
    return {
      id: r.id,
      ref: r.ref,
      createdAt: r.createdAt,
      outletCode: r.outlet.outletCode,
      outletName: r.outlet.name,
      inList: r.outlet.inList,
      ...(r.outlet.outletCode ? {} : { noIdYet: true as const }),
      mobile: r.outletMobile,
      club: hideTier ? null : r.club,
      cardCount: r.cardCount,
      casesBefore: centsToCases(toCents(r.casesBefore)),
      casesAfter: centsToCases(toCents(r.casesAfter)),
      measure: measureOf(r.campaign?.settings),
      outletProgress: r.outletProgress,
      linkIssuedAt: r.linkIssuedAt,
      linkSendCount: r.linkSendCount,
      delivery,
    };
  }

  // ── Resend / rotate (OQ-7: new link, old link stops) ──────────────────────────────────────────────────────────────

  /**
   * Rotation in one transaction: lock, live check, permission, daily cap, new hash (+ history row), close stale QUEUED.
   * `RESEND` (staff Resend button): at most SCRATCH_MAX_LINK_RESENDS_PER_DAY per redemption per IST day and does NOT
   * reset publicAttempts (owner: the UPI wrong-attempt lock is a lifetime counter). `ROTATE` (Gifsy hand-issued link):
   * not capped and DOES reset publicAttempts — Gifsy is the human escape hatch for a locked link.
   */
  private async rotate(
    user: JwtPayload,
    redemptionId: string,
    channels: Channel[],
    mode: 'RESEND' | 'ROTATE',
  ): Promise<{ redemptionId: string; clientId: string; token: string; messageIds: string[] }> {
    const isSales = (SCRATCH_SALES_ROLES as readonly string[]).includes(user.role);
    const isHo = (SCRATCH_HO_ROLES as readonly string[]).includes(user.role);
    const isGifsy = (SCRATCH_GIFSY_ROLES as readonly string[]).includes(user.role) && user.assumed === true;
    // The zonal admin (ZTMSE) sees its zone's unclaimed links but never sends one (view-only Unclaimed).
    if (user.role === ZONAL_ADMIN_ROLE) await this.salesClient(user);
    if (!isSales && !isHo && !isGifsy) throw new ForbiddenException('Forbidden');
    const clientId = user.clientId;
    if (!clientId) throw new ForbiddenException('Forbidden');
    const { token, hash } = mintLinkToken();
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM scratch_redemptions WHERE id = ${redemptionId} AND "clientId" = ${clientId} FOR UPDATE`;
      if (!locked.length) throw new NotFoundException('Redemption not found');
      const red = await tx.scratchRedemption.findFirst({
        where: { id: redemptionId, clientId },
        select: { id: true, campaignId: true, outletMobile: true, outletProgress: true, redeemedBySalesUserId: true, ref: true, linkSendCount: true, deletedAt: true },
      });
      if (!red) throw new NotFoundException('Redemption not found');
      if (red.deletedAt) throw new ConflictException(RESEND_DELETED_MESSAGE);
      if (isSales) {
        const su = await this.salesUserOf(tx, user, clientId);
        const edges = await loadSalesHierarchy(tx, clientId);
        // includeDeleted: a redemption by a rep who was removed since stays with the managers above them (owner:
        // "team = everyone below the person, incl. removed reps") — same scope as the W7 transactions list.
        if (!descendantSalesUserIds(su.id, edges, { includeDeleted: true }).has(red.redeemedBySalesUserId)) {
          throw new ForbiddenException('Only the rep who redeemed this outlet, their managers, HO or Gifsy can send a new link.');
        }
      }
      const c = await this.campaign(tx, clientId, red.campaignId);
      await this.assertLive(tx, clientId, c);
      if (red.outletProgress === 'SCRATCHED') {
        throw new ConflictException('The outlet has already scratched every card — no new link is needed.');
      }
      if (mode === 'RESEND') {
        const today = await tx.scratchLinkToken.count({
          where: { redemptionId: red.id, source: 'RESEND', createdAt: { gte: startOfIstDay(new Date()) } },
        });
        if (today >= SCRATCH_MAX_LINK_RESENDS_PER_DAY) {
          throw new HttpException(
            `A new link was already sent ${today} times today for ${red.ref} — the most allowed per day is ${SCRATCH_MAX_LINK_RESENDS_PER_DAY}. ` +
              'Try again tomorrow, or ask Gifsy to issue a link by hand.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }
      await tx.scratchRedemption.update({
        where: { id: red.id },
        data: {
          linkTokenHash: hash,
          linkIssuedAt: new Date(),
          linkSendCount: { increment: 1 },
          ...(mode === 'ROTATE' ? { publicAttempts: 0 } : {}),
        },
      });
      await tx.scratchLinkToken.create({
        data: { hash, clientId, campaignId: red.campaignId, redemptionId: red.id, source: mode, createdById: user.sub },
      });
      const closed = await tx.scratchMessage.updateMany({
        where: { redemptionId: red.id, kind: { in: LINK_MESSAGE_KINDS }, status: 'QUEUED' },
        data: { status: 'FAILED', error: 'Not sent — replaced by a newer link before it went out.' },
      });
      const messageIds = channels.length
        ? await this.writeLinkOutbox(tx, {
            clientId,
            campaignId: red.campaignId,
            redemptionId: red.id,
            mobile: red.outletMobile,
            hash,
            kind: 'LINK_RESEND',
            channels,
            settings: settingsOf(c.settings),
            userId: user.sub,
          })
        : [];
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'UPDATE',
          entityType: 'ScratchRedemption',
          entityId: red.id,
          oldValues: { linkSendCount: red.linkSendCount },
          newValues: { linkRotated: true, mode, linkSendCount: red.linkSendCount + 1, channels, publicAttemptsReset: mode === 'ROTATE' },
          metadata: { clientId, campaignId: red.campaignId, ref: red.ref, staleQueuedClosed: closed.count, linkTokenHash: hash },
        },
      });
      return { redemptionId: red.id, clientId, token, messageIds };
    }, TX_OPTS);
  }

  /** POST /scratch/redemptions/:id/resend — the redeemer, their upline, HO, Gifsy (design §5.2). */
  async resend(user: JwtPayload, redemptionId: string, dto: ScratchResendDto, callerOrigin = '') {
    const channels: Channel[] = dto.channels?.length ? [...new Set(dto.channels)] : ['WHATSAPP', 'SMS'];
    const r = await this.rotate(user, redemptionId, channels, 'RESEND');
    const { prefix } = await loadScratchLinkPrefix(this.prisma, r.clientId, callerOrigin);
    const outcomes = await this.sendLinks(r.messageIds, `${prefix}${r.token}`);
    const row = await this.prisma.scratchRedemption.findFirst({ where: { id: r.redemptionId, clientId: r.clientId }, select: RESULT_SELECT });
    // SALES: only which channel(s) the new link went to — no delivery outcome (owner 2026-12-07). HO / Gifsy: the
    // real per-channel outcome.
    if (isSalesRole(user.role)) {
      return { redemption: this.view(row!, null, await this.tierHidden(user, r.clientId)), channels, deliveryHidden: true as const };
    }
    const receipts = await this.receiptsOf([row!]);
    const effective = this.effectiveOutcomes(outcomes, row!, receipts);
    return { redemption: this.view(row!, receipts), channels, deliveryHidden: false as const, messages: effective, ...this.banner(effective) };
  }

  /** POST /scratch/campaigns/:cid/redemptions/:id/link — Gifsy only: rotates and returns the new link ONCE (M6). */
  async rotateLink(user: JwtPayload, campaignId: string, redemptionId: string, callerOrigin = '') {
    if (!((SCRATCH_GIFSY_ROLES as readonly string[]).includes(user.role) && user.assumed === true)) {
      throw new ForbiddenException('Only Gifsy can issue a link by hand.');
    }
    const own = await this.prisma.scratchRedemption.findFirst({ where: { id: redemptionId, campaignId, clientId: user.clientId }, select: { id: true } });
    if (!own) throw new NotFoundException('Redemption not found');
    const r = await this.rotate(user, redemptionId, [], 'ROTATE');
    const { prefix } = await loadScratchLinkPrefix(this.prisma, r.clientId, callerOrigin);
    return {
      link: `${prefix}${r.token}`,
      warning: "The outlet's previous link has stopped working. This link is shown only once — copy it now.",
    };
  }

  // ── The rep's own transactions ────────────────────────────────────────────────────────────────────────────────────

  async mine(user: JwtPayload, campaignId: string, q: ScratchMyRedemptionsQueryDto) {
    const clientId = await this.salesClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    const limit = q.limit ?? 25;
    const rows = await this.prisma.scratchRedemption.findMany({
      // A redemption Gifsy deleted is not the rep's any more (its cards are back in their hand).
      where: { clientId, campaignId, redeemedBySalesUserId: su.id, deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: RESULT_SELECT,
    });
    const page = rows.slice(0, limit);
    // The rep's own list (SALES-only): outlet progress only — no delivery status (owner 2026-12-07).
    const hideTier = await this.tierHidden(user, clientId);
    return { items: page.map((r) => this.view(r, null, hideTier)), nextCursor: rows.length > limit ? page[page.length - 1].id : null };
  }
}
