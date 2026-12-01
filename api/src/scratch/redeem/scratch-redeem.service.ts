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
import { claimOtpAttempt, markOtpUsed, whyOtpClaimRefused } from '../../common/otp-attempt';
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
import { effectiveDelivery, loadReceiptStates, persistDeliveryFailures, SCRATCH_ACCEPTED_STATUSES, ScratchReceiptState } from './scratch-delivery-status';
import {
  centsToCases,
  checkOutletName,
  ClubRule,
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
  parseCases,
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
} from './redeem.rules';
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
  outlet: { select: { outletCode: true, outletCodeKey: true, name: true, inList: true } },
  club: { select: { id: true, name: true } },
  messages: {
    select: { id: true, kind: true, channel: true, status: true, error: true, createdAt: true, sentAt: true, attemptedAt: true, receiptId: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.ScratchRedemptionSelect;
type ResultRow = Prisma.ScratchRedemptionGetPayload<{ select: typeof RESULT_SELECT }>;

/** A SALES-safe view of one redemption: NEVER an amount (D1′ scope, §8.2) and never the link or its hash. */
export interface ScratchRedemptionView {
  id: string;
  ref: string;
  createdAt: Date;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  /** In FULL — owner decision 2026-11-30 (plan §2, walkthrough #2 F-e): staff see the outlet mobile unmasked. */
  mobile: string;
  club: { id: string; name: string };
  cardCount: number;
  casesBefore: string;
  casesAfter: string;
  outletProgress: string;
  linkIssuedAt: Date;
  linkSendCount: number;
  /**
   * Latest message per channel for the current link (LINK / LINK_RESEND) — "never sent" = QUEUED > 2 min. `status` is
   * the EFFECTIVE delivery status (scratch-delivery-status.ts): SENT = accepted, waiting for the delivery report;
   * NO_REPORT = still no report after 24 h (a problem); SENT_UNTRACKED / SENT_REPORT_GONE = accepted, no report to
   * show; DELIVERED / READ / FAILED come from the delivery receipt (§10A).
   */
  delivery: Array<{ channel: Channel; status: string; error: string | null; at: Date; neverSent: boolean; deliveryFailed: boolean }>;
}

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

  // ── shared guards ─────────────────────────────────────────────────────────────────────────────────────────────────

  private salesClient(user: JwtPayload): string {
    if (!(SCRATCH_SALES_ROLES as readonly string[]).includes(user.role)) {
      throw new ForbiddenException('Only sales team members holding cards can redeem to outlets.');
    }
    if (!user.clientId) throw new ForbiddenException('Forbidden');
    return user.clientId;
  }

  private async salesUserOf(db: Db, user: JwtPayload, clientId: string): Promise<{ id: string }> {
    const su = await db.salesUser.findFirst({ where: { userId: user.sub, clientId, deletedAt: null }, select: { id: true, isActive: true } });
    if (!su || su.isActive === false) {
      throw new ForbiddenException('Your sales profile is not active for this brand — only reps holding cards can redeem.');
    }
    return { id: su.id };
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  private async liveState(db: Db, clientId: string, c: CampaignRow): Promise<CampaignLiveState> {
    const client = await db.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    const features = client && client.status !== 'INACTIVE' ? client.features : {};
    return campaignLiveState(c, features);
  }

  private async assertLive(db: Db, clientId: string, c: CampaignRow): Promise<void> {
    const s = await this.liveState(db, clientId, c);
    if (s !== 'LIVE') throw new ConflictException(`${CAMPAIGN_LIVE_MESSAGES[s]} Redemption is closed.`);
  }

  private mobileOf(raw: string): string {
    const m = normaliseOutletMobile(raw);
    if ('error' in m) throw new BadRequestException(m.error);
    return m.mobile;
  }

  private outletCodeOf(raw: string): { code: string; key: string } {
    const code = (raw ?? '').trim();
    if (!code) throw new BadRequestException('Enter the outlet ID.');
    if (code.length > OUTLET_ID_MAX_CHARS) throw new BadRequestException(`Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters.`);
    return { code, key: outletCodeKeyOf(code) };
  }

  /** OQ-8 — only a NEW outlet (created on the spot, D6) is checked: listed outlets passed the check at upload. */
  private assertFormat(c: CampaignRow, code: string): void {
    let reason: string | null;
    try {
      reason = checkOutletIdFormat(code, compileOutletIdFormat(c));
    } catch (e) {
      reason = (e as Error).message;
    }
    if (reason) throw new UnprocessableEntityException(`${reason}. Check the outlet ID.`);
  }

  /**
   * Outlet ↔ mobile rules (D4, M4) — 409 with the reason. Used at send-otp / quote (fast feedback) and re-checked
   * inside the submit transaction under the outlet + mobile locks.
   */
  private async assertBinding(db: Db, clientId: string, campaignId: string, outletKey: string, outlet: OutletRow | null, mobile: string) {
    if (outlet?.uploadMobile && outlet.uploadMobile !== mobile) {
      throw new ConflictException(
        `This outlet's registered mobile is ${outlet.uploadMobile} — the OTP must go to that number.`,
      );
    }
    if (outlet?.boundMobile && outlet.boundMobile !== mobile) {
      throw new ConflictException(
        `This outlet is already linked to mobile ${outlet.boundMobile} for this campaign — use that number.`,
      );
    }
    const other = await db.scratchOutlet.findFirst({
      where: { clientId, campaignId, outletCodeKey: { not: outletKey }, OR: [{ boundMobile: mobile }, { uploadMobile: mobile }] },
      select: { outletCode: true, boundMobile: true },
    });
    if (other) {
      throw new ConflictException(
        other.boundMobile === mobile
          ? `This mobile is already linked to outlet ${other.outletCode} for this campaign — one mobile per outlet.`
          : `This mobile is the registered mobile of outlet ${other.outletCode} in the outlet list — one mobile per outlet.`,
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
    if (hit) throw new UnprocessableEntityException(STAFF_MOBILE_MESSAGE);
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
      where: { clientId, campaignId, outletMobile: mobile },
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
    const clientId = this.salesClient(user);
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
    return {
      campaigns: rows.map((c) => {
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
          live: state === 'LIVE',
          closedReason: state === 'LIVE' ? null : CAMPAIGN_LIVE_MESSAGES[state],
          outletIdHint: hint,
          clubs: c.clubs.map((k) => ({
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
    const clientId = this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    await this.assertLive(this.prisma, clientId, c);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    if ((await this.heldCount(this.prisma, clientId, campaignId, su.id)) === 0) {
      throw new ForbiddenException('You hold no cards for this campaign — ask your manager to allocate cards before redeeming.');
    }
    const mobile = this.mobileOf(dto.mobile);
    const { code, key } = this.outletCodeOf(dto.outletCode);
    const outlet = await this.findOutlet(this.prisma, clientId, campaignId, key);
    if (!outlet) this.assertFormat(c, code);
    await this.assertBinding(this.prisma, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(this.prisma, clientId, mobile);

    const templateId = settingsOf(c.settings).otp?.msg91TemplateId?.trim();
    if (!templateId) {
      throw new ConflictException('The OTP message template is not set for this campaign — ask Gifsy to complete the campaign setup.');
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
    const clientId = this.salesClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const mobile = this.mobileOf(dto.mobile);
    const { key } = this.outletCodeOf(dto.outletCode);
    const rec = await this.prisma.otpCode.findFirst({
      where: {
        phone: mobile,
        purpose: OTP_PURPOSE,
        referenceId: otpReferenceOf(campaignId, key),
        userId: user.sub,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!rec) throw new BadRequestException('OTP not found or expired — send a new OTP.');
    if (rec.attempts >= rec.maxAttempts) {
      throw new HttpException('OTP locked after too many wrong attempts. Send a new OTP.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const claimed = await claimOtpAttempt(this.prisma, rec);
    if (claimed === null) {
      const why = await whyOtpClaimRefused(this.prisma, rec.id);
      if (why !== 'SPENT') throw new BadRequestException('OTP not found or expired — send a new OTP.');
      throw new HttpException('OTP locked after too many wrong attempts. Send a new OTP.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const fixedOtp = isFixedOtpAllowed() ? process.env.FIXED_OTP : undefined;
    if (!(rec.code === dto.otp || (!!fixedOtp && dto.otp === fixedOtp))) {
      const remaining = Math.max(0, rec.maxAttempts - claimed);
      throw new BadRequestException(`Wrong OTP. ${remaining} attempt(s) left.`);
    }
    if (!(await markOtpUsed(this.prisma, rec.id))) throw new BadRequestException('OTP not found or expired — send a new OTP.');
    return { verified: true, otpRef: rec.id, mobile, validForSeconds: SCRATCH_OTP_VERIFIED_WINDOW_MS / 1000 };
  }

  // ── Quote (entitlement preview) ───────────────────────────────────────────────────────────────────────────────────

  async quote(user: JwtPayload, campaignId: string, dto: ScratchQuoteDto) {
    const clientId = this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    await this.assertLive(this.prisma, clientId, c);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    const mobile = this.mobileOf(dto.mobile);
    const { code, key } = this.outletCodeOf(dto.outletCode);
    const cases = parseCases(dto.cumulativeCases);
    if ('error' in cases) throw new BadRequestException(cases.error);
    const outlet = await this.findOutlet(this.prisma, clientId, campaignId, key);
    if (!outlet) this.assertFormat(c, code);
    await this.assertBinding(this.prisma, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(this.prisma, clientId, mobile);
    const e = computeEntitlement({
      clubs: await this.clubRules(this.prisma, clientId, campaignId),
      outlet: outlet ? { clubId: outlet.clubId, casesCents: toCents(outlet.cumulativeCases), cardsIssued: outlet.cardsIssued } : null,
      casesCents: cases.cents,
      mobileIssuedByClub: await this.mobileIssued(this.prisma, clientId, campaignId, mobile),
    });
    const clubView = e.club ? { id: e.club.id, name: e.club.name, capPerOutlet: e.club.capPerOutlet } : null;
    if (!e.ok) return { ok: false as const, code: e.code, message: e.message, club: clubView };
    const youHold = await this.heldCount(this.prisma, clientId, campaignId, su.id, e.club.id);
    const short = youHold < e.net;
    return {
      ok: !short,
      code: short ? ('NOT_ENOUGH_CARDS' as const) : null,
      message: short ? `This outlet gets ${e.net} ${e.club.name} card(s) but you hold only ${youHold}. Ask your manager for more cards.` : null,
      club: clubView,
      cardCount: e.net,
      entitlement: e.entitlement,
      alreadyIssued: e.outletIssued,
      mobileIssued: e.mobileIssued,
      limitedBy: e.limitedBy,
      casesBefore: centsToCases(outlet ? toCents(outlet.cumulativeCases) : 0),
      casesAfter: centsToCases(cases.cents),
      youHold,
    };
  }

  // ── Submit (§4.3) ─────────────────────────────────────────────────────────────────────────────────────────────────

  async redeem(user: JwtPayload, campaignId: string, dto: ScratchRedeemDto, callerOrigin = '') {
    const clientId = this.salesClient(user);
    const mobile = this.mobileOf(dto.mobile);
    const { code, key } = this.outletCodeOf(dto.outletCode);
    const cases = parseCases(dto.cumulativeCases);
    if ('error' in cases) throw new BadRequestException(cases.error);
    const named = checkOutletName(dto.outletName);
    if ('error' in named) throw new UnprocessableEntityException(named.error);
    const typedName = named.name;
    const same = { outletCodeKey: key, mobile, casesCents: cases.cents, otpRef: dto.otpRef };

    // 1. Idempotency fast path — only for the SAME request (audit 2026-11-30: a reused key for different details ⇒ 409).
    const prior = await this.findByKey(clientId, campaignId, user.sub, dto.idempotencyKey);
    if (prior) return this.replayChecked(prior, same);

    const { token, hash } = mintLinkToken();
    const { prefix } = await loadScratchLinkPrefix(this.prisma, clientId, callerOrigin);

    let created: { redemptionId: string; messageIds: string[] } | { replayId: string };
    try {
      created = await this.prisma.$transaction(
        (tx) => this.redeemTx(tx, { user, clientId, campaignId, mobile, code, key, casesCents: cases.cents, typedName, dto, hash }),
        TX_OPTS,
      );
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const target = JSON.stringify(e.meta?.target ?? '');
        if (target.includes('idempotencyKey')) {
          const again = await this.findByKey(clientId, campaignId, user.sub, dto.idempotencyKey);
          if (again) return this.replayChecked(again, same);
        }
        if (target.includes('otpCodeId')) throw new ConflictException('This OTP was already used for a redemption — verify the outlet mobile again.');
        if (target.includes('boundMobile')) throw new ConflictException('This mobile was just linked to another outlet for this campaign — one mobile per outlet.');
        throw new ConflictException('Another redemption was saved at the same moment — nothing was saved. Submit again.');
      }
      throw e;
    }
    if ('replayId' in created) {
      const r = await this.prisma.scratchRedemption.findFirst({ where: { id: created.replayId, clientId }, select: RESULT_SELECT });
      return this.replayChecked(r!, same);
    }

    // 11. After commit: send the link messages (never rolls the redemption back).
    const outcomes = await this.sendLinks(created.messageIds, `${prefix}${token}`);
    const row = await this.prisma.scratchRedemption.findFirst({ where: { id: created.redemptionId, clientId }, select: RESULT_SELECT });
    const receipts = await this.receiptsOf([row!]);
    const effective = this.effectiveOutcomes(outcomes, row!, receipts);
    return { replayed: false, redemption: this.view(row!, receipts), messages: effective, ...this.banner(effective) };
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
      hash: string;
    },
  ): Promise<{ redemptionId: string; messageIds: string[] } | { replayId: string }> {
    const { user, clientId, campaignId, mobile, key } = a;

    // 2. Campaign gate — FOR SHARE (switch-off takes FOR UPDATE on the same row).
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM scratch_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
    if (!locked.length) throw new NotFoundException('Campaign not found');
    const c = await this.campaign(tx, clientId, campaignId);
    await this.assertLive(tx, clientId, c);

    // 3. Locks in a fixed order. First the campaign's outlet-upload lock in SHARED mode (owner decision
    //    2026-12-01, option B): an outlet-list upload confirm holds it EXCLUSIVELY, so a redemption waits the
    //    few seconds a confirm runs instead of racing it (otherwise one mobile could end up bound to two
    //    outlets). Redemptions don't block each other on it. Deadlock-free: confirm never locks the campaign
    //    row, and both sides take this lock before any outlet/mobile lock. Then outlet + mobile advisory locks,
    //    then the outlet row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
    for (const k of redeemLockKeys(campaignId, key, mobile)) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
    }

    // 4. Idempotency re-check after the locks (a concurrent retry that committed while we waited).
    const again = await tx.scratchRedemption.findUnique({
      where: { campaignId_redeemedByUserId_idempotencyKey: { campaignId, redeemedByUserId: user.sub, idempotencyKey: a.dto.idempotencyKey } },
      select: { id: true },
    });
    if (again) return { replayId: again.id };

    const su = await this.salesUserOf(tx, user, clientId);

    // 5. OTP: verified for THIS phone + outlet + rep within 15 min, never used by another redemption.
    const otp = await tx.otpCode.findFirst({
      where: {
        id: a.dto.otpRef,
        phone: mobile,
        purpose: OTP_PURPOSE,
        referenceId: otpReferenceOf(campaignId, key),
        userId: user.sub,
        verifiedAt: { gte: new Date(Date.now() - SCRATCH_OTP_VERIFIED_WINDOW_MS) },
      },
      select: { id: true },
    });
    if (!otp) throw new ConflictException('The outlet mobile is not verified (or the OTP is older than 15 minutes) — verify the OTP again.');
    const used = await tx.scratchRedemption.findUnique({ where: { otpCodeId: otp.id }, select: { id: true } });
    if (used) throw new ConflictException('This OTP was already used for a redemption — verify the outlet mobile again.');

    // 6. Outlet: lock the row, or create it (D6 "not in list"; format checked — OQ-8).
    await tx.$queryRaw`
      SELECT id FROM scratch_outlets WHERE "campaignId" = ${campaignId} AND "outletCodeKey" = ${key} FOR UPDATE`;
    let outlet = await this.findOutlet(tx, clientId, campaignId, key);
    if (!outlet) this.assertFormat(c, a.code);
    await this.assertBinding(tx, clientId, campaignId, key, outlet, mobile);
    await this.assertNotStaffMobile(tx, clientId, mobile);

    // 7. Entitlement.
    const e = computeEntitlement({
      clubs: await this.clubRules(tx, clientId, campaignId),
      outlet: outlet ? { clubId: outlet.clubId, casesCents: toCents(outlet.cumulativeCases), cardsIssued: outlet.cardsIssued } : null,
      casesCents: a.casesCents,
      mobileIssuedByClub: await this.mobileIssued(tx, clientId, campaignId, mobile),
    });
    if (!e.ok) throw new UnprocessableEntityException(e.message);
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
          ? `This outlet gets ${net} ${club.name} card(s) but you hold only ${held}. Nothing was saved — ask your manager for more cards.`
          : `Some of your ${club.name} cards are being moved right now. Nothing was saved — try again in a moment.`,
      );
    }
    const cardIds = claimed.map((r) => r.id);

    // 9. Draw values at link-share (D1′, D2′ — balanced for the rep's zone).
    const zoneKey = await this.draw.resolveZoneKey(tx, clientId, su.id);
    const drawn = await this.draw.assignValuesToCards(tx, { clientId, campaignId, clubId: club.id, zoneKey, cardIds });

    // 10. Write: ref, redemption, cards → ISSUED, outlet, outbox, audit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`scratch:ref:${campaignId}`}, 0))`;
    const seq = (await tx.scratchRedemption.count({ where: { campaignId } })) + 1;
    const now = new Date();

    if (!outlet) {
      const createdOutlet = await tx.scratchOutlet.create({
        data: {
          clientId,
          campaignId,
          outletCode: a.code,
          outletCodeKey: key,
          name: a.typedName,
          nameSource: a.typedName ? 'REP' : 'NONE',
          inList: false,
          createdByUserId: user.sub,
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
        ...(renameAllowed ? { name: a.typedName, nameSource: 'REP' as const } : {}),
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
          outletInList: outlet.inList,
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
  private async replayChecked(row: ResultRow, now: { outletCodeKey: string; mobile: string; casesCents: number; otpRef: string }) {
    const diff = idempotencyMismatch(
      { outletCodeKey: row.outlet.outletCodeKey, outletMobile: row.outletMobile, casesAfterCents: toCents(row.casesAfter), otpCodeId: row.otpCodeId },
      now,
    );
    if (diff) {
      throw new ConflictException(
        `This form was already submitted for redemption ${row.ref} with a different ${diff.join(', ')}. Nothing new was saved — reload the page and start a new redemption.`,
      );
    }
    return this.replay(row, await this.receiptsOf([row]));
  }

  private replay(row: ResultRow, receipts: Map<string, ScratchReceiptState>) {
    const v = this.view(row, receipts);
    return {
      replayed: true,
      redemption: v,
      messages: v.delivery.map((d) => ({ id: null, kind: 'LINK', channel: d.channel, status: d.status, error: d.error })),
      ...this.banner(v.delivery),
    };
  }

  private view(r: ResultRow, receipts: Map<string, ScratchReceiptState>): ScratchRedemptionView {
    const delivery: ScratchRedemptionView['delivery'] = [];
    for (const ch of ['WHATSAPP', 'SMS'] as const) {
      const m = r.messages.find((x) => x.channel === ch && LINK_MESSAGE_KINDS.includes(x.kind));
      if (!m) continue;
      const neverSent = m.status === 'QUEUED' && Date.now() - m.createdAt.getTime() > SCRATCH_NEVER_SENT_AFTER_MS;
      const eff = effectiveDelivery(m, m.receiptId ? receipts.get(m.receiptId) : null);
      delivery.push({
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
      mobile: r.outletMobile,
      club: r.club,
      cardCount: r.cardCount,
      casesBefore: centsToCases(toCents(r.casesBefore)),
      casesAfter: centsToCases(toCents(r.casesAfter)),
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
        select: { id: true, campaignId: true, outletMobile: true, outletProgress: true, redeemedBySalesUserId: true, ref: true, linkSendCount: true },
      });
      if (!red) throw new NotFoundException('Redemption not found');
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
    const receipts = await this.receiptsOf([row!]);
    const effective = this.effectiveOutcomes(outcomes, row!, receipts);
    return { redemption: this.view(row!, receipts), messages: effective, ...this.banner(effective) };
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
    const clientId = this.salesClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const su = await this.salesUserOf(this.prisma, user, clientId);
    const limit = q.limit ?? 25;
    const rows = await this.prisma.scratchRedemption.findMany({
      where: { clientId, campaignId, redeemedBySalesUserId: su.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: RESULT_SELECT,
    });
    const page = rows.slice(0, limit);
    const receipts = await this.receiptsOf(page);
    return { items: page.map((r) => this.view(r, receipts)), nextCursor: rows.length > limit ? page[page.length - 1].id : null };
  }
}
