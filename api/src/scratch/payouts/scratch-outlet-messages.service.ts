/**
 * Scratch cards — outlet messages that did not go out + Gifsy "Send now" (SCRATCH-CARD-MODULE-DESIGN.md §6 rule 4).
 * TENANT-SCOPED, assumed GIFSY_ADMIN only.
 *
 *   GET  /scratch/campaigns/:id/messages/unsent                     APPROVED / CREDITED messages not sent
 *   POST /scratch/campaigns/:id/messages/:messageId/send-now        re-drive one of them through the messenger
 *
 * Scope: the APPROVED and CREDITED outlet messages (no secret in the body). Link messages are re-driven by the existing
 * Resend / "issue a link" actions (they must rotate the link — the token is never stored), so they are not here.
 *
 * Never duplicates a SENT message: under the redemption row lock, "Send now" refuses when a SENT message of that kind
 * already exists for the redemption, and only the LATEST attempt of that kind can be re-driven (two clicks ⇒ the second
 * sees the first's new attempt and is refused). The re-send is a NEW ScratchMessage row (every attempt stays on record)
 * sent through `ScratchMessengerService.sendQueuedMessages` — the same claim the 30-second drain uses, so the drain and
 * "Send now" can never both send one row.
 *  - FAILED / NOT_CONFIGURED / INVALID_RECIPIENT ⇒ new QUEUED row, sent now.
 *  - QUEUED, never attempted (waiting for the drain) ⇒ that row is sent now (no new row).
 *  - QUEUED, attempted ≥ 2 min ago with no outcome (process stopped mid-send — "never sent") ⇒ closed as FAILED
 *    "interrupted" and a new row is sent. The provider MAY have received the first one; the screen says so.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ScratchMessageKind } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchMessengerService, type ScratchMessageOutcome } from '../redeem/scratch-messenger.service';
import { PAYOUTS_ROLE_MESSAGE } from './scratch-payouts.service';

export const RESENDABLE_KINDS: ScratchMessageKind[] = ['APPROVED', 'CREDITED'];
/** Same "never sent" threshold as the dashboard (§6 rule 4). */
export const STUCK_AFTER_MS = 2 * 60 * 1000;
const LIST_MAX = 500;
const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 };
const KIND_WORD: Record<string, string> = { APPROVED: '"approved"', CREDITED: '"credited"' };

@Injectable()
export class ScratchOutletMessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messenger: ScratchMessengerService,
  ) {}

  private clientOf(user: JwtPayload): string {
    if (user.role !== 'GIFSY_ADMIN' || user.assumed !== true || !user.clientId) throw new ForbiddenException(PAYOUTS_ROLE_MESSAGE);
    return user.clientId;
  }

  private async campaign(clientId: string, campaignId: string) {
    const c = await this.prisma.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true, code: true, name: true } });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  /** The latest APPROVED / CREDITED attempt per redemption that is not SENT (and has no SENT sibling). */
  async listUnsent(user: JwtPayload, campaignId: string) {
    const clientId = this.clientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const stuckBefore = new Date(Date.now() - STUCK_AFTER_MS);
    const rows = await this.prisma.$queryRaw<
      { id: string; redemptionId: string; kind: string; status: string; error: string | null; createdAt: Date; attemptedAt: Date | null; ref: string; outletCode: string; outletName: string | null; phoneMasked: string; attempts: number }[]
    >`
      WITH latest AS (
        SELECT DISTINCT ON (m."redemptionId", m.kind) m.id, m."redemptionId", m.kind::text AS kind, m.status::text AS status, m.error,
          m."createdAt", m."attemptedAt", m."phoneMasked"
        FROM scratch_messages m
        WHERE m."clientId" = ${clientId} AND m."campaignId" = ${campaignId} AND m.kind IN ('APPROVED', 'CREDITED') AND m."redemptionId" IS NOT NULL
        ORDER BY m."redemptionId", m.kind, m."createdAt" DESC, m.id DESC
      )
      SELECT l.id, l."redemptionId", l.kind, l.status, l.error, l."createdAt", l."attemptedAt", l."phoneMasked", r.ref, o."outletCode", o.name AS "outletName",
        (SELECT COUNT(*)::int FROM scratch_messages x WHERE x."redemptionId" = l."redemptionId" AND x.kind::text = l.kind AND x."clientId" = ${clientId}) AS attempts
      FROM latest l
      JOIN scratch_redemptions r ON r.id = l."redemptionId" AND r."clientId" = ${clientId} AND r."deletedAt" IS NULL
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}
      WHERE (l.status IN ('FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT') OR (l.status = 'QUEUED' AND l."createdAt" <= ${stuckBefore}))
        AND NOT EXISTS (SELECT 1 FROM scratch_messages s WHERE s."redemptionId" = l."redemptionId" AND s.kind::text = l.kind AND s.status = 'SENT' AND s."clientId" = ${clientId})
      ORDER BY l."createdAt" ASC
      LIMIT ${LIST_MAX}`;
    return {
      campaign: c,
      items: rows.map((r) => ({
        messageId: r.id,
        redemptionId: r.redemptionId,
        ref: r.ref,
        outletCode: r.outletCode,
        outletName: r.outletName,
        phoneMasked: r.phoneMasked,
        kind: r.kind as 'APPROVED' | 'CREDITED',
        status: r.status,
        error: r.status === 'QUEUED' ? 'Never sent — still waiting after 2 minutes (the server may have stopped mid-send).' : r.error,
        createdAt: r.createdAt,
        attempts: Number(r.attempts),
        mayHaveGoneOut: r.status === 'QUEUED' && r.attemptedAt != null,
      })),
      truncated: rows.length >= LIST_MAX,
    };
  }

  async sendNow(user: JwtPayload, campaignId: string, messageId: string): Promise<{ outcome: ScratchMessageOutcome; message: string }> {
    const clientId = this.clientOf(user);
    await this.campaign(clientId, campaignId);
    const toSend = await this.prisma.$transaction(async (tx) => {
      const m = await tx.scratchMessage.findFirst({
        where: { id: messageId, clientId, campaignId },
        select: { id: true, redemptionId: true, kind: true, channel: true, status: true, attemptedAt: true, createdAt: true, phoneMasked: true, phoneHash: true, bodyVarsRef: true },
      });
      if (!m || !m.redemptionId) throw new NotFoundException('Message not found');
      if (!RESENDABLE_KINDS.includes(m.kind)) {
        throw new BadRequestException('Only the "approved" and "credited" messages are re-sent here. Use Resend on the redemption to send a new link.');
      }
      const red = await tx.$queryRaw<{ deletedAt: Date | null }[]>`
        SELECT "deletedAt" FROM scratch_redemptions WHERE id = ${m.redemptionId} AND "clientId" = ${clientId} FOR UPDATE`;
      // A redemption Gifsy deleted (redemptions-admin) gets no more messages.
      if (red[0]?.deletedAt) throw new ConflictException('This redemption was deleted by Gifsy — no message is sent for it.');
      const sent = await tx.scratchMessage.findFirst({
        where: { clientId, redemptionId: m.redemptionId, kind: m.kind, status: 'SENT' },
        select: { sentAt: true },
      });
      if (sent) throw new ConflictException(`The ${KIND_WORD[m.kind]} message of this redemption was already sent — it is not sent twice.`);
      const latest = await tx.scratchMessage.findFirst({
        where: { clientId, redemptionId: m.redemptionId, kind: m.kind },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      if (latest?.id !== m.id) throw new ConflictException('A newer attempt of this message exists — reload the list.');
      if (m.kind === 'CREDITED') {
        const paid = await tx.scratchCard.count({ where: { clientId, redemptionId: m.redemptionId, payoutStatus: 'PAID' } });
        if (!paid) throw new ConflictException('No card of this redemption is paid any more (a bank return) — the "credited" message is not sent.');
      }
      if (m.status === 'SENT') throw new ConflictException('This message was already sent.');
      if (m.status === 'QUEUED' && m.attemptedAt == null) return m.id; // waiting for the drain — send it now
      if (m.status === 'QUEUED') {
        if (Date.now() - m.attemptedAt!.getTime() < STUCK_AFTER_MS) throw new ConflictException('This message is being sent right now — wait a minute and reload.');
        await tx.scratchMessage.updateMany({
          where: { id: m.id, status: 'QUEUED' },
          data: { status: 'FAILED', error: 'Interrupted — the server stopped while sending; replaced by a manual re-send (the outlet may have received it).' },
        });
      }
      const ref = m.bodyVarsRef && typeof m.bodyVarsRef === 'object' && !Array.isArray(m.bodyVarsRef) ? (m.bodyVarsRef as Record<string, unknown>) : {};
      const fresh = await tx.scratchMessage.create({
        data: {
          clientId,
          campaignId,
          redemptionId: m.redemptionId,
          kind: m.kind,
          channel: m.channel,
          phoneMasked: m.phoneMasked,
          phoneHash: m.phoneHash,
          bodyVarsRef: { ...ref, resendOf: m.id } as Prisma.InputJsonValue,
          status: 'QUEUED',
          triggeredByUserId: user.sub,
        },
        select: { id: true },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'CREATE',
          entityType: 'ScratchMessage',
          entityId: fresh.id,
          newValues: { kind: m.kind, resendOf: m.id, previousStatus: m.status },
          metadata: { clientId, campaignId, redemptionId: m.redemptionId, source: 'gifsy-send-now' } as Prisma.InputJsonValue,
        },
      });
      return fresh.id;
    }, TX_OPTS);
    const [outcome] = await this.messenger.sendQueuedMessages([toSend]);
    const o = outcome ?? { id: toSend, kind: 'APPROVED' as ScratchMessageKind, channel: 'WHATSAPP' as const, status: 'QUEUED' as const, error: null };
    const word = KIND_WORD[o.kind] ?? 'outlet';
    const message =
      o.status === 'SENT'
        ? `The ${word} WhatsApp was sent to the outlet.`
        : o.status === 'QUEUED'
          ? `The ${word} message is queued and goes out within a minute.`
          : `The ${word} WhatsApp was NOT sent: ${o.error ?? o.status}`;
    return { outcome: o, message };
  }
}
