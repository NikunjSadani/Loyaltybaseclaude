import { timingSafeEqual } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { SpinCampaign, SpinMessageStatus } from '@prisma/client';
import { isFixedOtpAllowed } from '../../common/fixed-otp';
import { generateNumericOtp } from '../../common/otp';
import { claimOtpAttempt, markOtpUsed } from '../../common/otp-attempt';
import { Msg91Service } from '../../notifications/msg91.service';
import { captureOtpDeliveryHandle } from '../../notifications/otp-delivery';
import { PrismaService } from '../../prisma/prisma.service';
import { entryIdsForMobile, effectiveCampaignState, normaliseCampaignCode, normaliseSpinMobile, readDbClock, withOutletSlot, withSpinTx } from '../core';
import {
  campaignNotFound,
  campaignView,
  maskMobile,
  networkOf,
  requireLive,
  scrub,
  sessionEnded,
  sha256,
  SPIN_LIMITS,
  SPIN_OTP_MAX_ATTEMPTS,
  SPIN_OTP_RESEND_MS,
  SPIN_OTP_TTL_MS,
  SPIN_SESSION_MS,
  SpinRefusal,
  templateOf,
} from './play-rules';
import { outletSummaries } from './outlet-summary';
import { wheelSwitches, type SpinActor } from './spin-actor';
import type { SpinVerifyOtpDto } from './spin-play.dto';
import { SpinRateLimitService, type SpinHit } from './spin-rate-limit.service';
import { newSessionToken, readSessionToken } from './spin-session';

export type SpinLinkActor = Extract<SpinActor, { door: 'LINK' }>;
const PURPOSE = 'SPIN_OUTLET' as const;

/**
 * The link door: /spin/<code> on the client's own domain, mobile + OTP, then a wheel-only session
 * (SPIN-WHEEL-MODULE-PLAN.md §4.3, §10). The client comes from the host only. Every step before the session needs a visitor
 * IP stamped by our edge; without one it refuses.
 */
@Injectable()
export class SpinLinkService {
  private readonly logger = new Logger(SpinLinkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: SpinRateLimitService,
    private readonly msg91: Msg91Service,
  ) {}

  /** Before sign-in, and in every state: the page shows "paused", "not started" or "closed" from it. */
  async campaign(host: string | undefined, code: string) {
    const { c, wheelOn, now } = await this.find(host, code);
    const state = effectiveCampaignState(c, wheelOn, now);
    if (state === 'DRAFT') throw campaignNotFound();
    return campaignView(c, state);
  }

  /** S15: an unlisted number is told at once. Nothing is sent. */
  async checkMobile(host: string | undefined, code: string, rawMobile: string, ip: string | null): Promise<{ listed: true }> {
    const { c } = await this.live(host, code);
    const network = requireNetwork(ip);
    await this.requireListed(c, mobileOf(rawMobile), network);
    return { listed: true };
  }

  async sendOtp(host: string | undefined, code: string, rawMobile: string, ip: string | null) {
    const { c } = await this.live(host, code);
    const network = requireNetwork(ip);
    const mobile = mobileOf(rawMobile);
    await this.requireListed(c, mobile, network);

    // Before anything is written, so repeated requests cannot fill the message list.
    const hit = this.hits(c);
    await this.limits.take({ ...hit('OTP_SEND_MOBILE', `${mobile}|${network}`, SPIN_LIMITS.OTP_SEND_PAIR), coolOffMs: SPIN_OTP_RESEND_MS });
    await this.limits.take(hit('OTP_SEND_IP', network, SPIN_LIMITS.OTP_SEND_IP));
    await this.limits.take(hit('OTP_SEND_MOBILE', mobile, SPIN_LIMITS.OTP_SEND_MOBILE));
    await this.limits.take(hit('OTP_SEND_CAMPAIGN', '*', SPIN_LIMITS.OTP_SEND_CAMPAIGN));

    // Checked here, because the shared sender would write the number and the OTP to the log when it is not configured.
    const fixedOtp = fixedTestOtp();
    const templateId = templateOf(c, 'otp');
    const gap = !templateId ? 'The OTP template is not set in the campaign.' : !fixedOtp && !this.msg91.isWhatsappConfigured() ? 'MSG91 is not configured on this server.' : null;
    if (gap || !templateId) {
      await this.recordOtp(c, mobile, templateId, 'NOT_CONFIGURED', gap);
      throw new SpinRefusal(HttpStatus.SERVICE_UNAVAILABLE, 'OTP_NOT_AVAILABLE', 'The OTP cannot be sent right now. Please contact support.');
    }

    // Earlier codes stay valid until they expire. Guesses need the code's own otpRef, so a stranger who asks for an OTP for
    // this number can neither cancel the outlet's code nor use up its guesses.
    const otp = generateNumericOtp();
    const row = await this.prisma.otpCode.create({
      data: { phone: mobile, code: otp, purpose: PURPOSE, referenceId: c.id, expiresAt: new Date(Date.now() + SPIN_OTP_TTL_MS), maxAttempts: SPIN_OTP_MAX_ATTEMPTS },
      select: { id: true },
    });
    const answer = (sent: boolean) => ({ sent, otpRef: row.id, expiresInSeconds: SPIN_OTP_TTL_MS / 1000, resendAfterSeconds: SPIN_OTP_RESEND_MS / 1000 });
    if (fixedOtp) {
      await this.recordOtp(c, mobile, templateId, 'NOT_CONFIGURED', 'Test server (fixed test OTP): no SMS was sent.');
      return answer(false);
    }

    let sent: { requestId: string | null };
    try {
      sent = await this.msg91.sendOtp(mobile, otp, 'SMS', templateId);
    } catch (e) {
      await this.prisma.otpCode.updateMany({ where: { id: row.id }, data: { expiresAt: new Date() } });
      await this.recordOtp(c, mobile, templateId, 'FAILED', scrub(e));
      throw new SpinRefusal(HttpStatus.BAD_GATEWAY, 'OTP_NOT_SENT', 'The OTP could not be sent. Please try again in a moment.');
    }
    await captureOtpDeliveryHandle(this.prisma, row.id, sent);
    await this.recordOtp(c, mobile, templateId, 'SENT', null, sent.requestId);
    return answer(true);
  }

  /** The token goes into the cookie only; the database gets its hash. */
  async verifyOtp(host: string | undefined, code: string, dto: SpinVerifyOtpDto, ip: string | null, userAgent?: string) {
    const { c, now } = await this.live(host, code);
    const network = requireNetwork(ip);
    const mobile = mobileOf(dto.mobile);

    const hit = this.hits(c);
    await this.limits.take(hit('OTP_GUESS_IP', network, SPIN_LIMITS.OTP_GUESS_IP));
    const rec = await this.prisma.otpCode.findFirst({
      where: { id: dto.otpRef, phone: mobile, purpose: PURPOSE, referenceId: c.id },
      select: { id: true, code: true, maxAttempts: true },
    });
    const pair = `${mobile}|${network}`;
    if (!rec) {
      // An invented otpRef, or one of another mobile. It gets every answer a real one would, from counters of its own, so it
      // neither shows that the ref is unknown nor uses up anything of the outlet.
      await this.limits.take(hit('OTP_GUESS_MOBILE', `unknown|${pair}`, SPIN_LIMITS.OTP_GUESS_PAIR));
      const n = await this.limits.take({ ...hit('OTP_GUESS_MOBILE', `unknown|${pair}|${dto.otpRef}`, SPIN_LIMITS.OTP_GUESS_PAIR), limit: Infinity });
      throw n > SPIN_OTP_MAX_ATTEMPTS ? otpExpired() : otpWrong(SPIN_OTP_MAX_ATTEMPTS - n);
    }
    await this.limits.take(hit('OTP_GUESS_MOBILE', pair, SPIN_LIMITS.OTP_GUESS_PAIR));
    // The guess is counted before it is compared, so parallel guesses cannot exceed the limit. Null = used, expired or no tries left.
    const attempt = await claimOtpAttempt(this.prisma, rec);
    if (attempt == null) throw otpExpired();
    const fixedOtp = fixedTestOtp();
    if (!same(rec.code, dto.otp) && !(fixedOtp && same(fixedOtp, dto.otp))) throw otpWrong(Math.max(0, rec.maxAttempts - attempt));
    if ((await entryIdsForMobile(this.prisma, { clientId: c.clientId, campaignId: c.id, mobile })).length === 0) throw notListed();

    const token = newSessionToken();
    const expiresAt = new Date(now.getTime() + SPIN_SESSION_MS);
    await withSpinTx(this.prisma, async (tx) => {
      if (!(await markOtpUsed(tx, rec.id))) throw otpExpired();
      await tx.spinSession.create({
        data: { clientId: c.clientId, campaignId: c.id, tokenHash: sha256(token), mobile, otpCodeId: rec.id, expiresAt, lastSeenAt: now, ipHash: sha256(network), userAgent: userAgent?.slice(0, 200) ?? null },
      });
    }, { outletOf: c.clientId });
    return { code: c.code, token, answer: { verified: true as const, sessionExpiresAt: expiresAt } };
  }

  /** The session behind a request, or 401. The campaign may be stopped: a repeated spin still gets its saved result. */
  async actorFor(host: string | undefined, code: string, cookieHeader: unknown): Promise<SpinLinkActor> {
    const token = readSessionToken(cookieHeader);
    const { c, now } = await this.find(host, code);
    const s =
      token &&
      (await this.prisma.spinSession.findFirst({
        where: { tokenHash: sha256(token), clientId: c.clientId, campaignId: c.id, revokedAt: null, expiresAt: { gt: now } },
        select: { id: true, mobile: true },
      }));
    if (!s) throw sessionEnded();
    return { door: 'LINK', clientId: c.clientId, campaignId: c.id, mobile: s.mobile, sessionId: s.id };
  }

  /** The "choose your outlet" step. A session whose mobile no longer belongs to any outlet is ended. */
  async outlets(actor: SpinLinkActor) {
    const now = await readDbClock(this.prisma);
    const c = await this.prisma.spinCampaign.findFirst({ where: { id: actor.campaignId, clientId: actor.clientId } });
    const switches = await wheelSwitches(this.prisma, actor.clientId);
    if (!c || !switches) throw campaignNotFound();
    requireLive(c, switches.wheelOn, now);
    const ids = await entryIdsForMobile(this.prisma, actor);
    if (ids.length === 0) {
      await this.revoke(actor, 'MOBILE_CHANGED');
      throw sessionEnded();
    }
    return { campaign: campaignView(c, 'LIVE'), outlets: await outletSummaries(this.prisma, ids, actor.mobile, now) };
  }

  /** `code` is the stored campaign code, for the cookie path. Also works after the stop and without a session. */
  async logout(host: string | undefined, code: string, cookieHeader: unknown): Promise<{ code: string }> {
    const { c } = await this.find(host, code);
    const token = readSessionToken(cookieHeader);
    if (token) {
      await this.prisma.spinSession.updateMany({
        where: { tokenHash: sha256(token), clientId: c.clientId, campaignId: c.id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'LOGOUT' },
      });
    }
    return { code: c.code };
  }

  private async revoke(actor: SpinLinkActor, reason: string): Promise<void> {
    await this.prisma.spinSession.updateMany({ where: { id: actor.sessionId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: reason } });
  }

  // ── shared ────────────────────────────────────────────────────────────────────────────────────────────────────────

  private async find(host: string | undefined, rawCode: string): Promise<{ c: SpinCampaign; wheelOn: boolean; now: Date }> {
    const clientId = host?.trim();
    const code = normaliseCampaignCode(rawCode);
    if (!clientId || 'error' in code) throw campaignNotFound();
    const switches = await wheelSwitches(this.prisma, clientId);
    const c = switches && (await this.prisma.spinCampaign.findUnique({ where: { clientId_code: { clientId, code: code.code } } }));
    if (!switches || !c) throw campaignNotFound();
    return { c, wheelOn: switches.wheelOn, now: await readDbClock(this.prisma) };
  }

  private async live(host: string | undefined, code: string) {
    const found = await this.find(host, code);
    requireLive(found.c, found.wheelOn, found.now);
    return found;
  }

  private hits(c: SpinCampaign) {
    return (scope: SpinHit['scope'], subject: string, l: { limit: number; windowMs: number }): SpinHit => ({ clientId: c.clientId, campaignId: c.id, scope, subject, ...l });
  }

  /**
   * Counts the look-up BEFORE it is answered and gives it back when the number is listed, so only misses use the allowance
   * and parallel guesses cannot slip past it. Once used up, listed numbers are refused too: answering them would show
   * which numbers are listed. A listed number refused by the campaign limit, or by an error, does not lose its own allowance.
   */
  private async requireListed(c: SpinCampaign, mobile: string, network: string): Promise<void> {
    const hit = this.hits(c);
    const at = new Date();
    const own = hit('LOOKUP_IP', network, SPIN_LIMITS.LOOKUP_IP);
    const campaign: SpinHit = {
      ...hit('LOOKUP_CAMPAIGN', '*', SPIN_LIMITS.LOOKUP_CAMPAIGN),
      alert: 'Too many mobile numbers that are not listed were tried. Outlets cannot sign in at the campaign link until the time is over.',
    };
    const isListed = async () => (await entryIdsForMobile(this.prisma, { clientId: c.clientId, campaignId: c.id, mobile })).length > 0;

    await this.limits.take(own, at);
    let campaignTaken = false;
    let listed: boolean;
    try {
      await this.limits.take(campaign, at);
      campaignTaken = true;
      listed = await isListed();
    } catch (e) {
      const giveBack = async () => {
        if (campaignTaken) await this.limits.giveBack(campaign, at);
        if (!(e instanceof SpinRefusal) || (await isListed())) await this.limits.giveBack(own, at);
      };
      await giveBack().catch((err: unknown) => this.logger.warn(`A wheel look-up was not given back: ${scrub(err)}`));
      throw e;
    }
    if (!listed) throw notListed();
    await this.limits.giveBack(own, at);
    await this.limits.giveBack(campaign, at);
  }

  private async recordOtp(c: SpinCampaign, mobile: string, templateRef: string | null, status: SpinMessageStatus, error: string | null, requestId: string | null = null): Promise<void> {
    const at = new Date();
    try {
      await withOutletSlot(this.prisma, c.clientId, () => this.prisma.spinMessage.create({
        data: {
          clientId: c.clientId,
          campaignId: c.id,
          kind: 'OTP',
          channel: 'SMS',
          phoneMasked: maskMobile(mobile),
          phoneHash: sha256(mobile),
          templateRef,
          status,
          error,
          attempts: 1,
          attemptedAt: at,
          sentAt: status === 'SENT' ? at : null,
          providerRequestId: requestId,
        },
      }));
    } catch (e) {
      this.logger.error(`Wheel OTP message (${status}) could not be recorded: ${scrub(e)}`);
    }
  }
}

function mobileOf(raw: string): string {
  const r = normaliseSpinMobile(raw);
  if ('error' in r) throw new SpinRefusal(HttpStatus.BAD_REQUEST, 'MOBILE_INVALID', 'Enter a valid 10-digit mobile number.', { field: 'mobile' });
  return r.mobile;
}

/** §10: the limits work only with an address we can trust, so without one the door stays shut. */
function requireNetwork(ip: string | null): string {
  const network = networkOf(ip);
  if (!network) throw new SpinRefusal(HttpStatus.SERVICE_UNAVAILABLE, 'VISITOR_IP_MISSING', 'Sign-in is not available right now. Please try again later.');
  return network;
}

const notListed = (): SpinRefusal => new SpinRefusal(HttpStatus.NOT_FOUND, 'NOT_LISTED', 'This mobile number is not registered for this campaign.');

const otpExpired = (): SpinRefusal => new SpinRefusal(HttpStatus.BAD_REQUEST, 'OTP_EXPIRED', 'This OTP is no longer valid. Please ask for a new one.');

function otpWrong(attemptsLeft: number): SpinRefusal {
  const next = attemptsLeft ? `${attemptsLeft} ${attemptsLeft === 1 ? 'try' : 'tries'} left.` : 'Please ask for a new one.';
  return new SpinRefusal(HttpStatus.BAD_REQUEST, 'OTP_WRONG', `This OTP is not correct. ${next}`, { attemptsLeft });
}

/** Local and staging only; `isFixedOtpAllowed` always refuses on the production database. */
const fixedTestOtp = (): string | null => (isFixedOtpAllowed() && process.env.FIXED_OTP) || null;

const same = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
