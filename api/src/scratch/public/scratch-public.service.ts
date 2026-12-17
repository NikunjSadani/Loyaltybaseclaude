/**
 * ScratchPublicService — the outlet microsite API, /v1/public/scratch (SCRATCH-CARD-MODULE-DESIGN.md §5.3, §8).
 * TENANT-SCOPED: every row it reads or writes belongs to the ONE redemption the token resolves to.
 *
 * Authority = the link token only (128-bit, stored as sha256 — §8.1). Tenant = the redemption's `clientId`, and it
 * must EQUAL the tenant the request host resolved to (`x-tenant-slug`, set by the Next proxy after stripping any
 * client-sent value). A mismatch or a missing host answers INVALID — a token never works on another tenant's host and
 * the answer never hints that it exists elsewhere.
 *
 * Every handler applies `campaignLiveState` incl. the tenant's `scratchCards` flag (read UNCACHED, like
 * ScratchFeatureGuard) — switching the module or the campaign off, or passing the end date, stops the link at once
 * (D14, D15, owner "module off ⇒ links stop").
 *
 *   view     GET  — READ-ONLY (M6: link-preview crawlers must not change anything). Never returns an unrevealed
 *                   amount, the redemption total, the full mobile, the full UPI or the token hash (D1′, §8.2).
 *   opened   POST — the outlet's first explicit tap: firstOpenedAt once + LINK_SENT → OPENED (conditional).
 *   captureUpi POST — conditional `upiKey IS NULL` update, per-campaign UPI uniqueness (P2002 ⇒ 409), shared regex,
 *                   terms + consent required; failures counted per token, ≥ PUBLIC_UPI_ATTEMPT_LIMIT ⇒ 429.
 *   reveal   POST — `FOR UPDATE SKIP LOCKED` on the next unrevealed slot + ONE short retry; idempotent when nothing is
 *                   left; returns ONLY the card it revealed plus the already-revealed list. The final reveal marks the
 *                   redemption SCRATCHED with a conditional update and queues ONE amount-revealed outbox message.
 *                   REVEAL KEY (2026-12-04): the page sends one key per opened scratch dialog (re-sent by "Try again");
 *                   it is stored on the card in the SAME UPDATE that reveals it (unique per redemption), so a repeat
 *                   with that key returns THAT card instead of revealing the next one — a lost reply never skips a card.
 *                   Two concurrent same-key requests: the loser's UPDATE hits the unique index (rolled back, its card
 *                   stays unrevealed) and it answers with the winner's card. No key ⇒ the old behaviour.
 *
 * Rate limiting: behind the Next rewrite req.ip is one value for every outlet, so the controller uses @SkipThrottle
 * and abuse is capped per token in the DB (publicAttempts — a LIFETIME counter: staff resends do not reset it, only a
 * Gifsy hand-issued link does) — design §5.3. Audit 2026-11-30 adds scratch-scoped limits (scratch-public-limits.ts):
 * /reveal and /opened per link (always on) and, when the trusted edge stamps the client IP, wrong-token lookups and
 * total writes per client IP. A REPLACED (old) link resolves by the indexed scratch_link_tokens.hash.
 */
import { measureOf, type ScratchMeasure } from '../measure';
import { scratchHideTierOn } from '../tier-visibility';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CAMPAIGN_LIVE_MESSAGES, CampaignLiveState, campaignLiveState } from '../campaign-live';
import type { ScratchCampaignSettings } from '../scratch.types';
import { hashLinkToken, isLinkTokenShaped } from './link-token';
import {
  SCRATCH_PUBLIC_LIMIT_MESSAGES,
  SCRATCH_PUBLIC_LIMITS,
  ScratchPublicLimit,
  ScratchPublicLimiter,
} from './scratch-public-limits';
import { isValidScratchUpi, maskUpi, upiKeyOf } from './scratch-upi';
import { outletIdDisplay } from '../outlets/outlet-mapping';

export const PUBLIC_UPI_ATTEMPT_LIMIT = 10;
/** Reveal key format (same shape as the module's other request keys — a UUID from the page). */
export const REVEAL_KEY_RE = /^[A-Za-z0-9_-]{8,100}$/;
export const isRevealKeyShaped = (k: unknown): k is string => typeof k === 'string' && REVEAL_KEY_RE.test(k);
export const DEFAULT_SCRATCH_GRADIENT = { from: '#F8BBD0', to: '#D1C4E9' } as const; // pink → lavender (D23)
export const SCRATCH_GRID_SIZE = 6; // D16

export const PUBLIC_MESSAGES = {
  INVALID: 'This link is not valid. Please check that you opened the full link from your message.',
  REPLACED: 'This link has been replaced by a newer one. Please open the latest message we sent you.',
  LOCKED: 'Too many failed attempts on this link. Please contact your sales representative for help.',
  NO_UPI: 'Please confirm your UPI ID before scratching your cards.',
  BAD_REVEAL_KEY: 'This request could not be read. Please reload the page and try again.',
  /** Gifsy deleted the redemption, or changed its mobile (a new link went to the new number) — owner 2026-12-15. */
  NO_LONGER_VALID: 'This link is no longer valid.',
} as const;

type ClosedReason = Exclude<CampaignLiveState, 'LIVE'>;

export interface PublicCard {
  slot: number;
  amountPaise: number;
}

export interface PublicUpi {
  present: boolean;
  maskedUpi: string | null;
  locked: boolean;
}

export interface PublicView {
  state: 'OK';
  clientSlug: string;
  campaign: {
    name: string;
    productLabel: string | null;
    gradient: { from: string; to: string };
    termsUrl: string | null;
    payoutPromiseText: string | null;
    live: true;
    endsAt: string;
  };
  ref: string;
  outletCode: string;
  outletName: string | null;
  maskedMobile: string;
  /** null when the client hides the tier from outlets ("Hide the tier from reps and outlets", owner 2026-12-07). */
  club: string | null;
  casesBought: string;
  /** How `casesBought` reads (scratch/measure.ts): CASES = cases; VALUE_INR = purchase value in rupees. */
  measure: ScratchMeasure;
  cardCount: number;
  gridSize: number;
  progress: string;
  upi: PublicUpi;
  revealed: PublicCard[];
  totalRevealedPaise: number;
  /**
   * What has actually been PAID to the outlet (2026-12-04, owner): so the done screen can say "Paid to your UPI on …"
   * instead of repeating the "paid within N days" promise after the money went out. Paid cards only — approval /
   * rejection is never exposed on the public page. `lastPaidOn` = IST calendar day (YYYY-MM-DD) of the latest payment.
   */
  payout: { paidCards: number; paidPaise: number; lastPaidOn: string | null };
}

export interface PublicClosed {
  state: 'CLOSED';
  reason: ClosedReason;
  message: string;
  campaignName: string;
  gradient: { from: string; to: string };
}

export interface PublicReplaced {
  state: 'REPLACED';
  message: string;
}

/** The link was stopped for good by Gifsy (redemption deleted / mobile changed) — owner 2026-12-15. */
export interface PublicNoLongerValid {
  state: 'NO_LONGER_VALID';
  message: string;
}

export interface RevealResult {
  card: PublicCard | null;
  revealed: PublicCard[];
  cardCount: number;
  done: boolean;
  totalPaise: number;
}

export interface UpiCaptureInput {
  upiId?: string;
  method: 'QR' | 'MANUAL';
  acceptTerms: boolean;
  acceptConsent: boolean;
}

const REDEMPTION_SELECT = {
  id: true,
  clientId: true,
  campaignId: true,
  ref: true,
  outletMobile: true,
  casesBefore: true,
  casesAfter: true,
  cardCount: true,
  outletProgress: true,
  firstOpenedAt: true,
  upiIdSnapshot: true,
  publicAttempts: true,
  scratchCompletedAt: true,
  deletedAt: true,
  campaign: { select: { name: true, redemptionOn: true, startsAt: true, endsAt: true, settings: true } },
  outlet: { select: { id: true, outletCode: true, name: true, upiId: true, upiKey: true } },
  club: { select: { name: true } },
  cards: { select: { slot: true, revealedAt: true, amountPaise: true, payoutStatus: true, paidAt: true }, orderBy: { slot: 'asc' } },
} satisfies Prisma.ScratchRedemptionSelect;

type LoadedRedemption = Prisma.ScratchRedemptionGetPayload<{ select: typeof REDEMPTION_SELECT }>;

type Resolved =
  | { kind: 'INVALID' }
  | { kind: 'REPLACED' }
  | { kind: 'NO_LONGER_VALID' }
  | { kind: 'FOUND'; red: LoadedRedemption; live: CampaignLiveState; hideTier: boolean };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function settingsOf(raw: unknown): ScratchCampaignSettings {
  return isObj(raw) ? (raw as ScratchCampaignSettings) : {};
}

function gradientOf(s: ScratchCampaignSettings): { from: string; to: string } {
  const g = s.gradient;
  const hex = /^#[0-9a-fA-F]{6}$/;
  return g && hex.test(g.from) && hex.test(g.to) ? { from: g.from, to: g.to } : { ...DEFAULT_SCRATCH_GRADIENT };
}

export function maskMobile(m: string): string {
  return '*'.repeat(Math.max(m.length - 4, 0)) + m.slice(-4);
}

function toCard(c: { slot: number | null; amountPaise: bigint | null }): PublicCard {
  return { slot: c.slot ?? 0, amountPaise: Number(c.amountPaise ?? 0n) };
}

/** IST calendar day (YYYY-MM-DD) of an instant — paidAt is stored as the start of an IST day. */
function istDayOf(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function normHost(host: string | undefined | null): string {
  return (host ?? '').trim().toLowerCase();
}

function invalid(): NotFoundException {
  return new NotFoundException({ message: PUBLIC_MESSAGES.INVALID, details: { state: 'INVALID' } });
}
function noLongerValid(): GoneException {
  return new GoneException({ message: PUBLIC_MESSAGES.NO_LONGER_VALID, details: { state: 'NO_LONGER_VALID' } });
}
function replaced(): GoneException {
  return new GoneException({ message: PUBLIC_MESSAGES.REPLACED, details: { state: 'REPLACED' } });
}
function rateLimited(message: string): HttpException {
  return new HttpException({ message, details: { state: 'RATE_LIMITED' } }, HttpStatus.TOO_MANY_REQUESTS);
}
function closed(reason: ClosedReason): ForbiddenException {
  return new ForbiddenException({ message: CAMPAIGN_LIVE_MESSAGES[reason], details: { state: 'CLOSED', reason } });
}

/** Postgres unique violation, from a model call (P2002) or a raw query (P2010 carrying SQLSTATE 23505). */
function isUniqueViolation(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (e.code === 'P2002') return true;
  const meta = (e.meta ?? {}) as Record<string, unknown>;
  return e.code === 'P2010' && (meta.code === '23505' || /23505|unique constraint/i.test(String(meta.message ?? e.message)));
}

/** A refusal caused by the caller's input — counts against the token's publicAttempts. */
class CountedRefusal extends Error {
  constructor(readonly inner: HttpException) {
    super(inner.message);
  }
}

@Injectable()
export class ScratchPublicService {
  /** Pause before the single reveal retry (§5.3). Tests set 0. */
  retryDelayMs = 150;
  /** Scratch-scoped, per-instance limiter (scratch-public-limits.ts). */
  limiter = new ScratchPublicLimiter();
  private static warnedNoEdgeIp = false;
  private readonly logger = new Logger(ScratchPublicService.name);

  constructor(private readonly prisma: PrismaService) {
    if (!(process.env.EDGE_SECRET ?? '').trim() && !ScratchPublicService.warnedNoEdgeIp) {
      ScratchPublicService.warnedNoEdgeIp = true;
      this.logger.warn(
        '[scratch-public] EDGE_SECRET is not set on the API — per-client-IP limits on the public outlet page (wrong links, ' +
          'writes per network) are INACTIVE; per-link limits still apply.',
      );
    }
  }

  // ── limits ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Refuse a lookup from an IP that already used up its wrong-token budget (before touching the DB). */
  private assertNotBlocked(ip: string | null | undefined): void {
    if (ip && this.limiter.exhausted(`wt:${ip}`, SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP)) {
      throw rateLimited(SCRATCH_PUBLIC_LIMIT_MESSAGES.WRONG_TOKEN);
    }
  }

  private countWrong(ip: string | null | undefined): void {
    if (ip) this.limiter.take(`wt:${ip}`, SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP);
  }

  /** Per-IP write cap + optional per-link cap (per-link only for a shaped token — junk never reaches the DB). */
  private takeWrite(token: string, perToken: ScratchPublicLimit | null, kind: string, ip: string | null | undefined): void {
    this.assertNotBlocked(ip);
    if (ip && !this.limiter.take(`w:${ip}`, SCRATCH_PUBLIC_LIMITS.WRITES_PER_IP)) throw rateLimited(SCRATCH_PUBLIC_LIMIT_MESSAGES.TOO_FAST);
    if (perToken && isLinkTokenShaped(token) && !this.limiter.take(`${kind}:${hashLinkToken(token)}`, perToken)) {
      throw rateLimited(SCRATCH_PUBLIC_LIMIT_MESSAGES.TOO_FAST);
    }
  }

  // ── resolution ──────────────────────────────────────────────────────────────────────────────────────────────────

  private async resolve(token: string, host: string | undefined | null, ip?: string | null): Promise<Resolved> {
    this.assertNotBlocked(ip);
    const r = await this.resolveRaw(token, host);
    if (r.kind === 'INVALID') this.countWrong(ip);
    return r;
  }

  private async resolveRaw(token: string, host: string | undefined | null): Promise<Resolved> {
    if (!isLinkTokenShaped(token)) return { kind: 'INVALID' };
    const slug = normHost(host);
    if (!slug) return { kind: 'INVALID' };
    const hash = hashLinkToken(token);
    const red = await this.prisma.scratchRedemption.findUnique({
      where: { linkTokenHash: hash },
      select: REDEMPTION_SELECT,
    });
    if (!red) {
      // OQ-7: only the CURRENT hash is on the redemption; every hash ever issued is in scratch_link_tokens (unique
      // index — audit 2026-11-30), so a rotated link is recognised as REPLACED (and only on its own tenant's host).
      // A link Gifsy stopped for good (redemption deleted / mobile changed — revokedAt) says "no longer valid".
      const old = await this.prisma.scratchLinkToken.findUnique({ where: { hash }, select: { clientId: true, revokedAt: true } });
      if (!old || old.clientId !== slug) return { kind: 'INVALID' };
      return old.revokedAt ? { kind: 'NO_LONGER_VALID' } : { kind: 'REPLACED' };
    }
    if (red.clientId !== slug) return { kind: 'INVALID' };
    if (red.deletedAt) return { kind: 'NO_LONGER_VALID' };
    const client = await this.prisma.client.findUnique({
      where: { id: red.clientId },
      select: { features: true, status: true },
    });
    const features = client && client.status !== 'INACTIVE' ? client.features : {};
    return { kind: 'FOUND', red, live: campaignLiveState(red.campaign, features), hideTier: scratchHideTierOn(features) };
  }

  /** Resolve for a WRITE: anything but a live campaign is refused with a typed, honest error. */
  private async resolveLive(token: string, host: string | undefined | null, ip?: string | null): Promise<LoadedRedemption> {
    const r = await this.resolve(token, host, ip);
    if (r.kind === 'INVALID') throw invalid();
    if (r.kind === 'REPLACED') throw replaced();
    if (r.kind === 'NO_LONGER_VALID') throw noLongerValid();
    if (r.live !== 'LIVE') throw closed(r.live);
    return r.red;
  }

  // ── GET ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  async view(token: string, host: string | undefined | null, ip?: string | null): Promise<PublicView | PublicClosed | PublicReplaced | PublicNoLongerValid> {
    const r = await this.resolve(token, host, ip);
    if (r.kind === 'INVALID') throw invalid();
    if (r.kind === 'REPLACED') return { state: 'REPLACED', message: PUBLIC_MESSAGES.REPLACED };
    if (r.kind === 'NO_LONGER_VALID') return { state: 'NO_LONGER_VALID', message: PUBLIC_MESSAGES.NO_LONGER_VALID };
    const { red } = r;
    const s = settingsOf(red.campaign.settings);
    if (r.live !== 'LIVE') {
      return {
        state: 'CLOSED',
        reason: r.live,
        message: CAMPAIGN_LIVE_MESSAGES[r.live],
        campaignName: red.campaign.name,
        gradient: gradientOf(s),
      };
    }
    const revealed = red.cards.filter((c) => c.revealedAt !== null).map(toCard);
    const paid = red.cards.filter((c) => c.revealedAt !== null && c.payoutStatus === 'PAID');
    const lastPaidAt = paid.reduce<Date | null>((m, c) => (c.paidAt && (!m || c.paidAt > m) ? c.paidAt : m), null);
    return {
      state: 'OK',
      clientSlug: red.clientId,
      campaign: {
        name: red.campaign.name,
        productLabel: s.productLabel ?? null,
        gradient: gradientOf(s),
        termsUrl: s.termsUrl ?? null,
        payoutPromiseText: s.payoutPromiseText ?? null,
        live: true,
        endsAt: red.campaign.endsAt.toISOString(),
      },
      ref: red.ref,
      // A rep-added outlet with no ID yet shows "— (new, no ID yet)" on its own page.
      outletCode: outletIdDisplay(red.outlet.outletCode),
      outletName: red.outlet.name,
      maskedMobile: maskMobile(red.outletMobile),
      club: r.hideTier ? null : red.club.name,
      casesBought: new Prisma.Decimal(red.casesAfter).minus(red.casesBefore).toString(),
      measure: measureOf(red.campaign.settings),
      cardCount: red.cardCount,
      gridSize: SCRATCH_GRID_SIZE,
      progress: red.outletProgress,
      upi: this.upiView(red.upiIdSnapshot, red.outlet.upiId),
      revealed,
      totalRevealedPaise: revealed.reduce((a, c) => a + c.amountPaise, 0),
      payout: {
        paidCards: paid.length,
        paidPaise: paid.reduce((a, c) => a + Number(c.amountPaise ?? 0n), 0),
        lastPaidOn: lastPaidAt ? istDayOf(lastPaidAt) : null,
      },
    };
  }

  private upiView(snapshot: string | null, outletUpi: string | null): PublicUpi {
    return { present: snapshot !== null, maskedUpi: maskUpi(snapshot ?? outletUpi), locked: outletUpi !== null };
  }

  // ── POST /opened ───────────────────────────────────────────────────────────────────────────────────────────────

  async opened(token: string, host: string | undefined | null, ip?: string | null): Promise<{ progress: string }> {
    this.takeWrite(token, SCRATCH_PUBLIC_LIMITS.OPENED_PER_TOKEN, 'op', ip);
    const red = await this.resolveLive(token, host, ip);
    const now = new Date();
    await this.prisma.scratchRedemption.updateMany({ where: { id: red.id, firstOpenedAt: null, deletedAt: null }, data: { firstOpenedAt: now } });
    const moved = await this.prisma.scratchRedemption.updateMany({
      where: { id: red.id, outletProgress: 'LINK_SENT', deletedAt: null },
      data: { outletProgress: 'OPENED' },
    });
    return { progress: moved.count === 1 ? 'OPENED' : red.outletProgress };
  }

  // ── POST /upi ──────────────────────────────────────────────────────────────────────────────────────────────────

  async captureUpi(
    token: string,
    host: string | undefined | null,
    input: UpiCaptureInput,
    ip?: string | null,
  ): Promise<{ upi: PublicUpi; progress: string }> {
    this.takeWrite(token, null, 'upi', ip); // per-link UPI failures are capped in the DB (publicAttempts)
    const red = await this.resolveLive(token, host, ip);
    if (red.publicAttempts >= PUBLIC_UPI_ATTEMPT_LIMIT) {
      throw new HttpException({ message: PUBLIC_MESSAGES.LOCKED, details: { state: 'LOCKED' } }, HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      return await this.captureUpiChecked(red, input, hashLinkToken(token));
    } catch (e) {
      if (e instanceof CountedRefusal) {
        await this.prisma.scratchRedemption.update({ where: { id: red.id }, data: { publicAttempts: { increment: 1 } } });
        throw e.inner;
      }
      throw e;
    }
  }

  private async captureUpiChecked(red: LoadedRedemption, input: UpiCaptureInput, hash: string): Promise<{ upi: PublicUpi; progress: string }> {
    const typed = typeof input.upiId === 'string' ? input.upiId.trim() : '';
    if (input.acceptTerms !== true || input.acceptConsent !== true) {
      throw new CountedRefusal(new BadRequestException('Please accept the terms and conditions and the UPI consent to continue.'));
    }
    if (input.method !== 'QR' && input.method !== 'MANUAL') {
      throw new CountedRefusal(new BadRequestException('Tell us whether the UPI ID was scanned or typed.'));
    }
    const outletUpi = red.outlet.upiId;

    // Already confirmed on THIS link (second tab / retry) — idempotent when it is the same UPI.
    if (red.upiIdSnapshot !== null) {
      if (typed && upiKeyOf(typed) !== upiKeyOf(red.upiIdSnapshot)) {
        throw new CountedRefusal(new ConflictException('A UPI ID is already confirmed for this link and cannot be changed here. Contact your sales representative if it is wrong.'));
      }
      return { upi: this.upiView(red.upiIdSnapshot, outletUpi), progress: red.outletProgress };
    }

    let upi: string;
    if (outletUpi !== null) {
      // Locked by an earlier redemption of this outlet (M5: only a Gifsy correction changes it).
      if (typed && upiKeyOf(typed) !== upiKeyOf(outletUpi)) {
        throw new CountedRefusal(new ConflictException(`Your outlet already saved the UPI ID ${maskUpi(outletUpi)} in this campaign. It cannot be changed here — contact your sales representative if it is wrong.`));
      }
      upi = outletUpi;
    } else {
      if (!typed) throw new CountedRefusal(new BadRequestException('Enter or scan your UPI ID.'));
      if (!isValidScratchUpi(typed)) {
        throw new CountedRefusal(new BadRequestException('Please enter a valid UPI ID (for example name@bank).'));
      }
      upi = typed;
    }

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      // The redemption row first (Gifsy edit / delete lock it too, then the outlet): a delete or an outlet move that
      // committed since the link was resolved wins — the UPI is never written onto a deleted redemption / old outlet.
      const live = await this.assertLinkStillCurrent(tx, red.id, hash, 'UPDATE');
      if (live.outletId !== red.outlet.id) {
        throw new ConflictException('This link changed a moment ago. Please reload the page.');
      }
      if (outletUpi === null) {
        let won: number;
        try {
          won = (
            await tx.scratchOutlet.updateMany({
              where: { id: red.outlet.id, upiKey: null },
              data: { upiId: upi, upiKey: upiKeyOf(upi), upiCaptureMethod: input.method, upiCapturedAt: now },
            })
          ).count;
        } catch (e) {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            throw new CountedRefusal(new ConflictException('This UPI ID is already registered to another outlet in this campaign. Please use your own UPI ID.'));
          }
          throw e;
        }
        if (won === 0) {
          const current = await tx.scratchOutlet.findUnique({ where: { id: red.outlet.id }, select: { upiId: true, upiKey: true } });
          if (!current?.upiKey || current.upiKey !== upiKeyOf(upi)) {
            throw new CountedRefusal(new ConflictException('A different UPI ID was saved for your outlet a moment ago (another window?). Reload the page to see it.'));
          }
          upi = current.upiId ?? upi;
        }
      }
      await tx.scratchRedemption.updateMany({
        where: { id: red.id, upiIdSnapshot: null },
        data: { upiIdSnapshot: upi, upiCapturedAt: now },
      });
      const moved = await tx.scratchRedemption.updateMany({
        where: { id: red.id, outletProgress: { in: ['LINK_SENT', 'OPENED'] } },
        data: { outletProgress: 'UPI_CAPTURED' },
      });
      await tx.auditLog.create({
        data: {
          actorId: null,
          action: 'UPDATE',
          entityType: 'ScratchRedemption',
          entityId: red.id,
          newValues: { upiCaptured: true, method: input.method, upiMasked: maskUpi(upi), reusedOutletUpi: outletUpi !== null },
          metadata: { source: 'outlet-link', redemptionId: red.id, clientId: red.clientId, acceptTerms: true, acceptConsent: true },
        },
      });
      return { upi: this.upiView(upi, upi), progress: moved.count === 1 ? 'UPI_CAPTURED' : red.outletProgress };
    });
  }

  // ── POST /reveal ───────────────────────────────────────────────────────────────────────────────────────────────

  async reveal(token: string, host: string | undefined | null, ip?: string | null, revealKey?: string | null): Promise<RevealResult> {
    this.takeWrite(token, SCRATCH_PUBLIC_LIMITS.REVEAL_PER_TOKEN, 'rv', ip);
    const key = revealKey === undefined || revealKey === null ? null : revealKey;
    if (key !== null && !isRevealKeyShaped(key)) {
      throw new BadRequestException({ message: PUBLIC_MESSAGES.BAD_REVEAL_KEY, details: { state: 'BAD_REQUEST' } });
    }
    const red = await this.resolveLive(token, host, ip);
    if (red.upiIdSnapshot === null) {
      throw new ConflictException({ message: PUBLIC_MESSAGES.NO_UPI, details: { state: 'NO_UPI' } });
    }

    // A repeat of a request whose reply was lost: answer with the card THAT key revealed — never claim another.
    const hash = hashLinkToken(token);
    let claimed = await this.claimWithKey(red.id, key, hash);
    if (!claimed) {
      const remaining = await this.prisma.scratchCard.count({ where: { redemptionId: red.id, revealedAt: null } });
      if (remaining > 0) {
        // Another tap holds the row lock (SKIP LOCKED skipped it) — one short retry, then answer with the list.
        // With a key the lock holder may have been our OWN earlier try: claimWithKey looks the key up first.
        if (this.retryDelayMs > 0) await new Promise((res) => setTimeout(res, this.retryDelayMs));
        claimed = await this.claimWithKey(red.id, key, hash);
      }
    }
    const replay = claimed?.replay ?? false;

    if (claimed && !replay) {
      await this.prisma.scratchRedemption.updateMany({
        where: { id: red.id, outletProgress: 'UPI_CAPTURED', deletedAt: null },
        data: { outletProgress: 'SCRATCHING' },
      });
    }
    // Completion runs AFTER this request's claim committed, so whichever reveal commits last always sees every card
    // revealed — two concurrent final taps can't both miss it, and the conditional update lets only one win. (A replay
    // runs it too: harmless — conditional — and it heals a first request that died between claim and completion.)
    await this.completeIfAllRevealed(red);

    const rows = await this.prisma.scratchCard.findMany({
      where: { redemptionId: red.id, revealedAt: { not: null } },
      select: { slot: true, amountPaise: true },
      orderBy: { slot: 'asc' },
    });
    const revealed = rows.map(toCard);
    return {
      card: claimed ? { slot: claimed.slot, amountPaise: claimed.amountPaise } : null,
      revealed,
      cardCount: red.cardCount,
      done: revealed.length >= red.cardCount,
      totalPaise: revealed.reduce((a, c) => a + c.amountPaise, 0),
    };
  }

  /** Key already used ⇒ its card (replay); else one claim attempt (storing the key). */
  private async claimWithKey(redemptionId: string, key: string | null, hash: string): Promise<(PublicCard & { replay: boolean }) | null> {
    if (key) {
      const prior = await this.cardByKey(redemptionId, key);
      if (prior) return { ...prior, replay: true };
    }
    return this.claimOnce(redemptionId, key, hash);
  }

  /**
   * Under the redemption row lock (UPDATE for the UPI write, SHARE for a reveal): the link this request came in on must
   * STILL be the redemption's link (re-audit 2026-12-15). The link was resolved before the lock — a Gifsy delete or
   * mobile edit (or a staff resend) that committed in between must win: deleted / revoked ⇒ NO_LONGER_VALID, rotated
   * by a resend ⇒ REPLACED — the same answers as for a link that was already stale when it was opened.
   */
  private async assertLinkStillCurrent(tx: Prisma.TransactionClient, redemptionId: string, hash: string, mode: 'UPDATE' | 'SHARE') {
    if (mode === 'UPDATE') await tx.$executeRaw`SELECT 1 FROM scratch_redemptions WHERE id = ${redemptionId} FOR UPDATE`;
    else await tx.$executeRaw`SELECT 1 FROM scratch_redemptions WHERE id = ${redemptionId} FOR SHARE`;
    const live = await tx.scratchRedemption.findUnique({ where: { id: redemptionId }, select: { outletId: true, deletedAt: true, linkTokenHash: true } });
    if (!live || live.deletedAt) throw noLongerValid();
    if (live.linkTokenHash !== hash) {
      const t = await tx.scratchLinkToken.findUnique({ where: { hash }, select: { revokedAt: true } });
      throw t?.revokedAt ? noLongerValid() : replaced();
    }
    return live;
  }

  /** The card this redemption revealed under `key`, if any. */
  private async cardByKey(redemptionId: string, key: string, db: Pick<Prisma.TransactionClient, 'scratchCard'> = this.prisma): Promise<PublicCard | null> {
    const row = await db.scratchCard.findFirst({
      where: { redemptionId, revealKey: key, revealedAt: { not: null } },
      select: { slot: true, amountPaise: true },
    });
    return row ? toCard(row) : null;
  }

  /**
   * One claim attempt.
   *
   * WITH a key (2026-12-15 fix — real-Postgres race): same-key requests are SERIALISED by a transaction advisory lock on
   * (redemption, key); under it the key is looked up again and only then is the next card claimed. Without the lock two
   * same-key requests ran their UPDATEs at once: the first locked slot 1, the second SKIPPED it and took slot 2, and
   * whichever reached the unique index (redemptionId, revealKey) FIRST won — so sometimes slot 2 was revealed under the
   * key and slot 1 stayed hidden (cards revealed out of order). Under the lock the second request waits, then finds the
   * first one's card. Different keys (different taps) and key-less calls are not serialised (as before).
   * The unique index stays the backstop: a unique violation means a same-key request won first — answer with its card.
   */
  private async claimOnce(redemptionId: string, key: string | null, hash: string): Promise<(PublicCard & { replay: boolean }) | null> {
    try {
      if (!key) {
        return await this.prisma.$transaction(async (tx) => {
          // The link must still be THE link under the redemption row lock (a Gifsy edit / delete committed meanwhile wins).
          await this.assertLinkStillCurrent(tx, redemptionId, hash, 'SHARE');
          const c = await this.claimNext(redemptionId, null, tx);
          return c ? { ...c, replay: false } : null;
        });
      }
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`scratch:reveal-key:${redemptionId}:${key}`}, 0))`;
        await this.assertLinkStillCurrent(tx, redemptionId, hash, 'SHARE');
        const prior = await this.cardByKey(redemptionId, key, tx);
        if (prior) return { ...prior, replay: true };
        const c = await this.claimNext(redemptionId, key, tx);
        return c ? { ...c, replay: false } : null;
      });
    } catch (e) {
      if (key && isUniqueViolation(e)) {
        const prior = await this.cardByKey(redemptionId, key);
        if (prior) return { ...prior, replay: true };
      }
      throw e;
    }
  }

  private async claimNext(redemptionId: string, key: string | null = null, db: Pick<Prisma.TransactionClient, '$queryRaw'> = this.prisma): Promise<PublicCard | null> {
    const rows = await db.$queryRaw<{ slot: number; amountPaise: bigint }[]>`
      UPDATE "scratch_cards" SET "revealedAt" = NOW(), "revealKey" = ${key}, "updatedAt" = NOW()
      WHERE "id" = (
        SELECT "id" FROM "scratch_cards"
        WHERE "redemptionId" = ${redemptionId} AND "status" = 'ISSUED' AND "revealedAt" IS NULL
        ORDER BY "slot" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "slot", "amountPaise"`;
    return rows.length ? toCard(rows[0]) : null;
  }

  private async completeIfAllRevealed(red: LoadedRedemption): Promise<void> {
    const s = settingsOf(red.campaign.settings);
    const template = s.whatsapp?.amountRevealed?.templateName ?? null;
    await this.prisma.$transaction(async (tx) => {
      const won = await tx.$executeRaw`
        UPDATE "scratch_redemptions"
        SET "outletProgress" = 'SCRATCHED', "scratchCompletedAt" = NOW(), "updatedAt" = NOW()
        WHERE "id" = ${red.id} AND "scratchCompletedAt" IS NULL AND "deletedAt" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "scratch_cards" WHERE "redemptionId" = ${red.id} AND "revealedAt" IS NULL
          )`;
      if (won !== 1) return;
      // Outbox (§6): written in the same transaction; the messenger drains QUEUED rows and stamps amountMessageSentAt.
      await tx.scratchMessage.create({
        data: {
          clientId: red.clientId,
          campaignId: red.campaignId,
          redemptionId: red.id,
          kind: 'AMOUNT_REVEALED',
          channel: 'WHATSAPP',
          phoneMasked: maskMobile(red.outletMobile),
          phoneHash: createHash('sha256').update(red.outletMobile).digest('hex'),
          templateRef: template,
          bodyVarsRef: { redemptionId: red.id, kind: 'amountRevealed' },
          status: template ? 'QUEUED' : 'NOT_CONFIGURED',
          error: template ? null : 'The amount-revealed WhatsApp template is not set in the campaign settings.',
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: null,
          action: 'UPDATE',
          entityType: 'ScratchRedemption',
          entityId: red.id,
          newValues: { outletProgress: 'SCRATCHED', revealComplete: true },
          metadata: { source: 'outlet-link', redemptionId: red.id, clientId: red.clientId },
        },
      });
    });
  }
}
