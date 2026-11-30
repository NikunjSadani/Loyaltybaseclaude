import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { ScratchMessageChannel, ScratchMessageKind, ScratchMessageStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { formatINR } from '../../common/money';
import { formatDateIST } from '../../common/ist-date';
import { scratchFlagsOf } from '../campaign-live';
import type {
  ScratchCampaignSettings,
  ScratchTemplateToken,
  ScratchWhatsappKind,
  ScratchWhatsappTemplate,
} from '../scratch.types';

/**
 * ScratchMessenger (SCRATCH-CARD-MODULE-DESIGN.md §6) — TENANT-SCOPED. The ONLY place the scratch module sends
 * WhatsApp / SMS. Every message is first a `ScratchMessage{status:QUEUED}` row written inside the business
 * transaction (the outbox); this service sends it AFTER commit and ends every attempt as SENT / FAILED (with the
 * reason) / NOT_CONFIGURED / INVALID_RECIPIENT. Nothing is silent: msg91 would log-and-return on a missing auth key
 * or a malformed number, so those are pre-checked here and recorded.
 *
 * Trigger design (W5):
 *  - LINK / LINK_RESEND: sent INLINE right after the redemption / resend commits, with the link token held in memory
 *    only (the token is never stored — only its hash). If the process dies before that, the row stays QUEUED and is
 *    counted "never sent" after 2 minutes; the fix is Resend, which rotates the link (a stored token can't be
 *    re-sent). Superseded QUEUED link rows are closed as FAILED "replaced by a newer link" by the resend.
 *  - Every other kind (AMOUNT_REVEALED written by the outlet page; APPROVED / CREDITED later) carries no secret, so a
 *    drain sends it: `@Interval(30s)` over QUEUED rows not yet attempted. A row is CLAIMED (attemptedAt stamped
 *    conditionally) before sending, so two instances never both send it; a crash after the claim leaves it QUEUED
 *    with attemptedAt set — shown as "never sent", never re-sent automatically (no double message).
 */

export interface ScratchMessageOutcome {
  id: string;
  kind: ScratchMessageKind;
  channel: ScratchMessageChannel;
  status: ScratchMessageStatus;
  error: string | null;
}

/** Kinds whose body carries the outlet link (token only in memory). */
export const LINK_MESSAGE_KINDS: ScratchMessageKind[] = ['LINK', 'LINK_RESEND'];
/** Kinds the drain may send (no secret in the body). */
const DRAINABLE_KINDS: ScratchMessageKind[] = ['AMOUNT_REVEALED', 'APPROVED', 'CREDITED'];

const WA_KIND: Partial<Record<ScratchMessageKind, ScratchWhatsappKind>> = {
  LINK: 'link',
  LINK_RESEND: 'linkResend',
  AMOUNT_REVEALED: 'amountRevealed',
  APPROVED: 'approved',
  CREDITED: 'credited',
};

const DRAIN_INTERVAL_MS = 30_000;
const DRAIN_BATCH = 50;

const MSG = {
  moduleOff: 'Not sent — scratch cards are switched off for this brand.',
  notConfigured: 'Not sent — MSG91 is not configured on this server (no MSG91 auth key).',
  badRecipient: 'Not sent — the outlet mobile is not a 10-digit number.',
  noWaTemplate: (k: string) => `Not sent — the WhatsApp "${k}" template is not set in the campaign settings.`,
  noSmsTemplate: 'Not sent — the SMS link template is not set in the campaign settings.',
  smsKind: 'Not sent — only link messages go by SMS; this message has no SMS template.',
  smsPrefix: 'Not sent — the link does not start with the DLT-registered link prefix (link domain not DLT-registered).',
  secretAmount:
    'Not sent — the link template asks for the total amount, which must stay hidden until the outlet scratches. Remove it from the template.',
  emptyVar: (t: string) => `Not sent — the template variable "${t}" has no value.`,
  stale: 'Not sent — replaced by a newer link before it went out.',
  alreadySent: 'Not sent — the amount message was already sent for this redemption (sent once only).',
  noRedemption: 'Not sent — the message has no redemption.',
  missingLink: 'Not sent — the link was not available to the sender (it is never stored). Use Resend to issue a new link.',
};

type Row = {
  id: string;
  clientId: string;
  campaignId: string;
  kind: ScratchMessageKind;
  channel: ScratchMessageChannel;
  bodyVarsRef: unknown;
  redemptionId: string | null;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

@Injectable()
export class ScratchMessengerService {
  private readonly logger = new Logger(ScratchMessengerService.name);
  private draining = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly msg91: Msg91Service,
  ) {}

  /**
   * Send the given QUEUED link rows with `link` (held in memory only). Returns one outcome per row, in order.
   * Never throws: an unexpected error leaves the row QUEUED (→ "never sent") and is reported as FAILED in the outcome.
   */
  async sendLinkMessages(messageIds: string[], link: string): Promise<ScratchMessageOutcome[]> {
    const out: ScratchMessageOutcome[] = [];
    for (const id of messageIds) out.push(await this.deliverOne(id, link));
    return out;
  }

  @Interval(DRAIN_INTERVAL_MS)
  async drainTick(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.drainQueued();
    } catch (e) {
      this.logger.error(`[scratch-messenger] drain failed: ${String(e)}`);
    } finally {
      this.draining = false;
    }
  }

  /** Send every QUEUED, not-yet-attempted drainable row (oldest first, bounded batch). */
  async drainQueued(limit = DRAIN_BATCH): Promise<ScratchMessageOutcome[]> {
    const rows = await this.prisma.scratchMessage.findMany({
      where: { status: 'QUEUED', attemptedAt: null, kind: { in: DRAINABLE_KINDS } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    const out: ScratchMessageOutcome[] = [];
    for (const r of rows) out.push(await this.deliverOne(r.id, null));
    return out;
  }

  // ── one message ───────────────────────────────────────────────────────────────────────────────────────────────────

  private async deliverOne(id: string, link: string | null): Promise<ScratchMessageOutcome> {
    let row: Row | null = null;
    try {
      // Claim: only a QUEUED, never-attempted row is sent, and only by one caller.
      const now = new Date();
      const claimed = await this.prisma.scratchMessage.updateMany({
        where: { id, status: 'QUEUED', attemptedAt: null },
        data: { attemptedAt: now },
      });
      row = await this.prisma.scratchMessage.findUnique({
        where: { id },
        select: { id: true, clientId: true, campaignId: true, kind: true, channel: true, bodyVarsRef: true, redemptionId: true, status: true, error: true },
      });
      if (!row) return { id, kind: 'LINK', channel: 'WHATSAPP', status: 'FAILED', error: 'Message row not found.' };
      if (claimed.count !== 1) {
        const cur = row as Row & { status: ScratchMessageStatus; error: string | null };
        return { id, kind: row.kind, channel: row.channel, status: cur.status, error: cur.error ?? (cur.status === 'QUEUED' ? 'Already being sent by another request.' : null) };
      }
      const r = await this.attempt(row, link);
      await this.finish(row.id, r);
      return { id, kind: row.kind, channel: row.channel, ...r.outcome };
    } catch (e) {
      const reason = this.scrub(String((e as Error)?.message ?? e), link);
      this.logger.error(`[scratch-messenger] message ${id} could not be processed: ${reason}`);
      // Best effort to record the failure; if even that fails the row stays QUEUED and shows as "never sent".
      try {
        await this.prisma.scratchMessage.updateMany({
          where: { id, status: 'QUEUED' },
          data: { status: 'FAILED', error: `Send error: ${reason}`.slice(0, 500) },
        });
      } catch {
        /* recorded via the never-sent counter */
      }
      return { id, kind: row?.kind ?? 'LINK', channel: row?.channel ?? 'WHATSAPP', status: 'FAILED', error: `Send error: ${reason}`.slice(0, 500) };
    }
  }

  private async attempt(
    row: Row,
    link: string | null,
  ): Promise<{ outcome: { status: ScratchMessageStatus; error: string | null }; requestId?: string | null; receiptId?: string | null; templateRef?: string | null }> {
    const fail = (status: ScratchMessageStatus, error: string) => ({ outcome: { status, error } });
    if (!row.redemptionId) return fail('FAILED', MSG.noRedemption);

    const red = await this.prisma.scratchRedemption.findFirst({
      where: { id: row.redemptionId, clientId: row.clientId },
      select: {
        id: true,
        ref: true,
        outletMobile: true,
        cardCount: true,
        linkTokenHash: true,
        amountMessageSentAt: true,
        outlet: { select: { outletCode: true, name: true } },
        club: { select: { name: true } },
        campaign: { select: { name: true, endsAt: true, settings: true } },
        cards: { select: { amountPaise: true, approvalStatus: true, payoutStatus: true } },
      },
    });
    if (!red) return fail('FAILED', MSG.noRedemption);

    const client = await this.prisma.client.findUnique({ where: { id: row.clientId }, select: { features: true, status: true } });
    if (!client || client.status === 'INACTIVE' || !scratchFlagsOf(client.features).scratchCards) return fail('FAILED', MSG.moduleOff);

    const isLink = LINK_MESSAGE_KINDS.includes(row.kind);
    const ref = isObj(row.bodyVarsRef) ? row.bodyVarsRef : {};
    if (isLink) {
      if (!link) return fail('FAILED', MSG.missingLink);
      if (ref.linkTokenHash !== red.linkTokenHash) return fail('FAILED', MSG.stale);
    }
    if (row.kind === 'AMOUNT_REVEALED' && red.amountMessageSentAt) return fail('FAILED', MSG.alreadySent);

    if (!this.msg91.isWhatsappConfigured()) return fail('NOT_CONFIGURED', MSG.notConfigured);
    if (!/^\d{10}$/.test(red.outletMobile)) return fail('INVALID_RECIPIENT', MSG.badRecipient);

    const settings: ScratchCampaignSettings = isObj(red.campaign.settings) ? (red.campaign.settings as ScratchCampaignSettings) : {};
    const cards = red.cards;
    const sum = (pred: (c: (typeof cards)[number]) => boolean) =>
      cards.filter(pred).reduce((a, c) => a + (c.amountPaise ?? 0n), 0n);
    const total =
      row.kind === 'APPROVED'
        ? sum((c) => c.approvalStatus === 'APPROVED')
        : row.kind === 'CREDITED'
          ? sum((c) => c.payoutStatus === 'PAID')
          : sum(() => true);
    const values: Record<ScratchTemplateToken, string> = {
      outletName: (red.outlet.name ?? '').trim() || red.outlet.outletCode,
      outletCode: red.outlet.outletCode,
      campaignName: red.campaign.name,
      productLabel: (settings.productLabel ?? '').trim(),
      club: red.club.name,
      cardCount: String(red.cardCount),
      ref: red.ref,
      endDate: formatDateIST(red.campaign.endsAt),
      totalAmount: isLink ? '' : formatINR(total),
      link: link ?? '',
    };
    const fill = (tokens: ScratchTemplateToken[]): { vals: string[] } | { error: string } => {
      if (isLink && tokens.includes('totalAmount')) return { error: MSG.secretAmount };
      const vals: string[] = [];
      for (const t of tokens) {
        const v = values[t];
        if (v === undefined || v === '') return { error: MSG.emptyVar(t) };
        vals.push(v);
      }
      return { vals };
    };

    if (row.channel === 'WHATSAPP') {
      const waKind = WA_KIND[row.kind];
      const tpl: ScratchWhatsappTemplate | undefined = waKind ? settings.whatsapp?.[waKind] : undefined;
      if (!waKind || !tpl?.templateName?.trim()) return fail('NOT_CONFIGURED', MSG.noWaTemplate(waKind ?? row.kind));
      const f = fill(tpl.bodyVars ?? []);
      if ('error' in f) return { ...fail('FAILED', f.error), templateRef: tpl.templateName };
      const res = await this.notifications.sendTrackedWhatsappTemplate({
        clientId: row.clientId,
        eventKey: `scratch.${waKind}`,
        phone: red.outletMobile,
        templateName: tpl.templateName,
        bodyValues: f.vals,
        secretValues: link ? [link] : [],
      });
      if (res.error) return { outcome: { status: 'FAILED', error: this.scrub(res.error, link) }, receiptId: res.receiptId, templateRef: tpl.templateName };
      return { outcome: { status: 'SENT', error: null }, requestId: res.requestId, receiptId: res.receiptId, templateRef: tpl.templateName };
    }

    // SMS — link kinds only (the DLT template carries the link).
    if (!isLink) return fail('FAILED', MSG.smsKind);
    const sms = settings.sms?.link;
    if (!sms?.dltTemplateId?.trim()) return fail('NOT_CONFIGURED', MSG.noSmsTemplate);
    const prefix = (sms.registeredUrlPrefix ?? '').trim();
    if (!prefix || !link!.startsWith(prefix)) return { ...fail('FAILED', MSG.smsPrefix), templateRef: sms.dltTemplateId };
    const vars: Record<string, string> = {};
    const tokens = Object.values(sms.vars ?? {});
    const f = fill(tokens);
    if ('error' in f) return { ...fail('FAILED', f.error), templateRef: sms.dltTemplateId };
    for (const [name, token] of Object.entries(sms.vars ?? {})) vars[name] = values[token];
    try {
      const res = await this.msg91.sendSms(red.outletMobile, sms.dltTemplateId, vars, { secretValues: [link!] });
      return { outcome: { status: 'SENT', error: null }, requestId: res?.requestId ?? null, templateRef: sms.dltTemplateId };
    } catch (e) {
      return { outcome: { status: 'FAILED', error: this.scrub(String((e as Error)?.message ?? e), link) }, templateRef: sms.dltTemplateId };
    }
  }

  private async finish(
    id: string,
    r: { outcome: { status: ScratchMessageStatus; error: string | null }; requestId?: string | null; receiptId?: string | null; templateRef?: string | null },
  ): Promise<void> {
    const now = new Date();
    const row = await this.prisma.scratchMessage.update({
      where: { id },
      data: {
        status: r.outcome.status,
        error: r.outcome.error ? r.outcome.error.slice(0, 500) : null,
        sentAt: r.outcome.status === 'SENT' ? now : null,
        providerRequestId: r.requestId ?? null,
        receiptId: r.receiptId ?? null,
        ...(r.templateRef ? { templateRef: r.templateRef } : {}),
      },
      select: { kind: true, redemptionId: true },
    });
    if (r.outcome.status === 'SENT' && row.redemptionId && row.kind === 'AMOUNT_REVEALED') {
      await this.prisma.scratchRedemption.updateMany({
        where: { id: row.redemptionId, amountMessageSentAt: null },
        data: { amountMessageSentAt: now },
      });
    }
    if (r.outcome.status !== 'SENT') {
      this.logger.warn(`[scratch-messenger] message ${id} ${r.outcome.status}: ${r.outcome.error ?? ''}`);
    }
  }

  /** The link token must never be stored or logged — strip the link (and the bare token) from any reason. */
  private scrub(text: string, link: string | null): string {
    if (!link) return text.slice(0, 500);
    const token = link.slice(link.lastIndexOf('/') + 1);
    let t = text.split(link).join('[link]');
    if (token.length >= 16) t = t.split(token).join('[token]');
    return t.slice(0, 500);
  }
}
