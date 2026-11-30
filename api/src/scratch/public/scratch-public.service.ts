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
 *
 * Rate limiting: behind the Next rewrite req.ip is one value for every outlet, so the controller uses @SkipThrottle
 * and abuse is capped per token in the DB (publicAttempts) — design §5.3.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CAMPAIGN_LIVE_MESSAGES, CampaignLiveState, campaignLiveState } from '../campaign-live';
import type { ScratchCampaignSettings } from '../scratch.types';
import { hashLinkToken, isLinkTokenShaped } from './link-token';
import { isValidScratchUpi, maskUpi, upiKeyOf } from './scratch-upi';

export const PUBLIC_UPI_ATTEMPT_LIMIT = 10;
export const DEFAULT_SCRATCH_GRADIENT = { from: '#F8BBD0', to: '#D1C4E9' } as const; // pink → lavender (D23)
export const SCRATCH_GRID_SIZE = 6; // D16

export const PUBLIC_MESSAGES = {
  INVALID: 'This link is not valid. Please check that you opened the full link from your message.',
  REPLACED: 'This link has been replaced by a newer one. Please open the latest message we sent you.',
  LOCKED: 'Too many failed attempts on this link. Please contact your sales representative for help.',
  NO_UPI: 'Please confirm your UPI ID before scratching your cards.',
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
  club: string;
  casesBought: string;
  cardCount: number;
  gridSize: number;
  progress: string;
  upi: PublicUpi;
  revealed: PublicCard[];
  totalRevealedPaise: number;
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
  campaign: { select: { name: true, redemptionOn: true, startsAt: true, endsAt: true, settings: true } },
  outlet: { select: { id: true, outletCode: true, name: true, upiId: true, upiKey: true } },
  club: { select: { name: true } },
  cards: { select: { slot: true, revealedAt: true, amountPaise: true }, orderBy: { slot: 'asc' } },
} satisfies Prisma.ScratchRedemptionSelect;

type LoadedRedemption = Prisma.ScratchRedemptionGetPayload<{ select: typeof REDEMPTION_SELECT }>;

type Resolved =
  | { kind: 'INVALID' }
  | { kind: 'REPLACED' }
  | { kind: 'FOUND'; red: LoadedRedemption; live: CampaignLiveState };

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

function normHost(host: string | undefined | null): string {
  return (host ?? '').trim().toLowerCase();
}

function invalid(): NotFoundException {
  return new NotFoundException({ message: PUBLIC_MESSAGES.INVALID, details: { state: 'INVALID' } });
}
function replaced(): GoneException {
  return new GoneException({ message: PUBLIC_MESSAGES.REPLACED, details: { state: 'REPLACED' } });
}
function closed(reason: ClosedReason): ForbiddenException {
  return new ForbiddenException({ message: CAMPAIGN_LIVE_MESSAGES[reason], details: { state: 'CLOSED', reason } });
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

  constructor(private readonly prisma: PrismaService) {}

  // ── resolution ──────────────────────────────────────────────────────────────────────────────────────────────────

  private async resolve(token: string, host: string | undefined | null): Promise<Resolved> {
    if (!isLinkTokenShaped(token)) return { kind: 'INVALID' };
    const slug = normHost(host);
    if (!slug) return { kind: 'INVALID' };
    const hash = hashLinkToken(token);
    const red = await this.prisma.scratchRedemption.findUnique({
      where: { linkTokenHash: hash },
      select: REDEMPTION_SELECT,
    });
    if (!red) {
      // OQ-7: only the CURRENT hash is on the redemption; the link messages record the hash each send carried, so a
      // rotated link is recognised as REPLACED (and only on its own tenant's host).
      const old = await this.prisma.scratchMessage.findFirst({
        where: { kind: { in: ['LINK', 'LINK_RESEND'] }, bodyVarsRef: { path: ['linkTokenHash'], equals: hash } },
        select: { id: true, clientId: true },
      });
      return old && old.clientId === slug ? { kind: 'REPLACED' } : { kind: 'INVALID' };
    }
    if (red.clientId !== slug) return { kind: 'INVALID' };
    const client = await this.prisma.client.findUnique({
      where: { id: red.clientId },
      select: { features: true, status: true },
    });
    const features = client && client.status !== 'INACTIVE' ? client.features : {};
    return { kind: 'FOUND', red, live: campaignLiveState(red.campaign, features) };
  }

  /** Resolve for a WRITE: anything but a live campaign is refused with a typed, honest error. */
  private async resolveLive(token: string, host: string | undefined | null): Promise<LoadedRedemption> {
    const r = await this.resolve(token, host);
    if (r.kind === 'INVALID') throw invalid();
    if (r.kind === 'REPLACED') throw replaced();
    if (r.live !== 'LIVE') throw closed(r.live);
    return r.red;
  }

  // ── GET ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  async view(token: string, host: string | undefined | null): Promise<PublicView | PublicClosed | PublicReplaced> {
    const r = await this.resolve(token, host);
    if (r.kind === 'INVALID') throw invalid();
    if (r.kind === 'REPLACED') return { state: 'REPLACED', message: PUBLIC_MESSAGES.REPLACED };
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
      outletCode: red.outlet.outletCode,
      outletName: red.outlet.name,
      maskedMobile: maskMobile(red.outletMobile),
      club: red.club.name,
      casesBought: new Prisma.Decimal(red.casesAfter).minus(red.casesBefore).toString(),
      cardCount: red.cardCount,
      gridSize: SCRATCH_GRID_SIZE,
      progress: red.outletProgress,
      upi: this.upiView(red.upiIdSnapshot, red.outlet.upiId),
      revealed,
      totalRevealedPaise: revealed.reduce((a, c) => a + c.amountPaise, 0),
    };
  }

  private upiView(snapshot: string | null, outletUpi: string | null): PublicUpi {
    return { present: snapshot !== null, maskedUpi: maskUpi(snapshot ?? outletUpi), locked: outletUpi !== null };
  }

  // ── POST /opened ───────────────────────────────────────────────────────────────────────────────────────────────

  async opened(token: string, host: string | undefined | null): Promise<{ progress: string }> {
    const red = await this.resolveLive(token, host);
    const now = new Date();
    await this.prisma.scratchRedemption.updateMany({ where: { id: red.id, firstOpenedAt: null }, data: { firstOpenedAt: now } });
    const moved = await this.prisma.scratchRedemption.updateMany({
      where: { id: red.id, outletProgress: 'LINK_SENT' },
      data: { outletProgress: 'OPENED' },
    });
    return { progress: moved.count === 1 ? 'OPENED' : red.outletProgress };
  }

  // ── POST /upi ──────────────────────────────────────────────────────────────────────────────────────────────────

  async captureUpi(token: string, host: string | undefined | null, input: UpiCaptureInput): Promise<{ upi: PublicUpi; progress: string }> {
    const red = await this.resolveLive(token, host);
    if (red.publicAttempts >= PUBLIC_UPI_ATTEMPT_LIMIT) {
      throw new HttpException({ message: PUBLIC_MESSAGES.LOCKED, details: { state: 'LOCKED' } }, HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      return await this.captureUpiChecked(red, input);
    } catch (e) {
      if (e instanceof CountedRefusal) {
        await this.prisma.scratchRedemption.update({ where: { id: red.id }, data: { publicAttempts: { increment: 1 } } });
        throw e.inner;
      }
      throw e;
    }
  }

  private async captureUpiChecked(red: LoadedRedemption, input: UpiCaptureInput): Promise<{ upi: PublicUpi; progress: string }> {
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

  async reveal(token: string, host: string | undefined | null): Promise<RevealResult> {
    const red = await this.resolveLive(token, host);
    if (red.upiIdSnapshot === null) {
      throw new ConflictException({ message: PUBLIC_MESSAGES.NO_UPI, details: { state: 'NO_UPI' } });
    }

    let claimed = await this.claimNext(red.id);
    if (!claimed) {
      const remaining = await this.prisma.scratchCard.count({ where: { redemptionId: red.id, revealedAt: null } });
      if (remaining > 0) {
        // Another tap holds the row lock (SKIP LOCKED skipped it) — one short retry, then answer with the list.
        if (this.retryDelayMs > 0) await new Promise((res) => setTimeout(res, this.retryDelayMs));
        claimed = await this.claimNext(red.id);
      }
    }

    if (claimed) {
      await this.prisma.scratchRedemption.updateMany({
        where: { id: red.id, outletProgress: 'UPI_CAPTURED' },
        data: { outletProgress: 'SCRATCHING' },
      });
    }
    // Completion runs AFTER this request's claim committed, so whichever reveal commits last always sees every card
    // revealed — two concurrent final taps can't both miss it, and the conditional update lets only one win.
    await this.completeIfAllRevealed(red);

    const rows = await this.prisma.scratchCard.findMany({
      where: { redemptionId: red.id, revealedAt: { not: null } },
      select: { slot: true, amountPaise: true },
      orderBy: { slot: 'asc' },
    });
    const revealed = rows.map(toCard);
    return {
      card: claimed,
      revealed,
      cardCount: red.cardCount,
      done: revealed.length >= red.cardCount,
      totalPaise: revealed.reduce((a, c) => a + c.amountPaise, 0),
    };
  }

  private async claimNext(redemptionId: string): Promise<PublicCard | null> {
    const rows = await this.prisma.$queryRaw<{ slot: number; amountPaise: bigint }[]>`
      UPDATE "scratch_cards" SET "revealedAt" = NOW(), "updatedAt" = NOW()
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
        WHERE "id" = ${red.id} AND "scratchCompletedAt" IS NULL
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
