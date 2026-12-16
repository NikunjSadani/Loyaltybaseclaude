import { CLUB_VARIABLE_HIDDEN_MESSAGE, scratchHideTierOn } from '../tier-visibility';
import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { ScratchMessageChannel, ScratchMessageKind, ScratchMessageStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { formatAmountNumber, formatINR } from '../../common/money';
import { formatDateIST } from '../../common/ist-date';
import { scratchFlagsOf } from '../campaign-live';
import { persistDeliveryFailures } from './scratch-delivery-status';
import { SCRATCH_AMOUNT_TOKENS } from '../scratch.types';
import type {
  ScratchCampaignSettings,
  ScratchTemplateToken,
  ScratchWhatsappKind,
  ScratchWhatsappTemplate,
} from '../scratch.types';
import { outletIdDisplay } from '../outlets/outlet-mapping';
import { cleanFreeText, smsOutletName } from './redeem.rules';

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
/** §10A delivery-failure sweep: hourly, bounded (the receipt retention it races is 90 days). */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_BATCH = 1000;

type AttemptResult = {
  outcome: { status: ScratchMessageStatus; error: string | null };
  requestId?: string | null;
  receiptId?: string | null;
  templateRef?: string | null;
};

const MSG = {
  moduleOff: 'Not sent — scratch cards are switched off for this brand.',
  notConfigured: 'Not sent — MSG91 is not configured on this server (no MSG91 auth key).',
  badRecipient: 'Not sent — the outlet mobile is not a 10-digit number.',
  noWaTemplate: (k: string) => `Not sent — the WhatsApp "${k}" template is not set in the campaign settings.`,
  noSmsTemplate: 'Not sent — the SMS link template is not set in the campaign settings.',
  smsKind: 'Not sent — only link messages go by SMS; this message has no SMS template.',
  smsPrefix: 'Not sent — the link does not start with the DLT-registered link prefix (link domain not DLT-registered).',
  secretAmount:
    'Not sent — the link template asks for the amount (totalAmount / amountNumber), which must stay hidden until the outlet scratches. Remove it from the template.',
  emptyVar: (t: string) => `Not sent — the template variable "${t}" has no value.`,
  stale: 'Not sent — replaced by a newer link before it went out.',
  alreadySent: 'Not sent — the amount message was already sent for this redemption (sent once only).',
  redemptionDeleted: 'Not sent — the redemption was deleted by Gifsy.',
  noRedemption: 'Not sent — the message has no redemption.',
  missingLink: 'Not sent — the link was not available to the sender (it is never stored). Use Resend to issue a new link.',
  /** Q8 (owner 2026-12-03): a CREDITED message whose paid total is ₹0 at send time is never sent. */
  nothingPaid: 'nothing is paid any more (bank return after queuing)',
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
  private sweeping = false;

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

  /**
   * Send the given QUEUED rows of a drainable kind (APPROVED / CREDITED / AMOUNT_REVEALED) now instead of waiting for
   * the drain (B1: a single approval shows its real outcome). Same claim as the drain — a row the drain already took
   * is reported, never sent twice. Non-drainable ids are skipped (no outcome). Never throws.
   */
  async sendQueuedMessages(messageIds: string[]): Promise<ScratchMessageOutcome[]> {
    if (!messageIds.length) return [];
    let rows: { id: string }[];
    try {
      rows = await this.prisma.scratchMessage.findMany({
        where: { id: { in: messageIds }, kind: { in: DRAINABLE_KINDS } },
        select: { id: true },
      });
    } catch (e) {
      // The rows stay QUEUED and the drain sends them within ~30 s.
      this.logger.error(`[scratch-messenger] queued messages could not be read for an immediate send: ${String(e)}`);
      return [];
    }
    const ok = new Set(rows.map((r) => r.id));
    const out: ScratchMessageOutcome[] = [];
    for (const id of messageIds) if (ok.has(id)) out.push(await this.deliverOne(id, null));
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
    // The provider call's result, once it exists — if the final write then throws, the catch must still record it
    // (an accepted send stays SENT with its receiptId; never a false FAILED with an orphan receipt, §10A).
    let attempted: AttemptResult | null = null;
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
      attempted = r;
      await this.finish(row.id, r);
      return { id, kind: row.kind, channel: row.channel, ...r.outcome };
    } catch (e) {
      const reason = this.scrub(String((e as Error)?.message ?? e), link);
      this.logger.error(`[scratch-messenger] message ${id} could not be processed: ${reason}`);
      const kind = row?.kind ?? 'LINK';
      const channel = row?.channel ?? 'WHATSAPP';
      if (attempted) {
        // The provider already answered — record THAT outcome (with its receiptId / requestId), not a send error.
        // Guarded on QUEUED: if `finish` got as far as the message write, this is a no-op.
        const r = attempted;
        try {
          await this.prisma.scratchMessage.updateMany({
            where: { id, status: 'QUEUED' },
            data: {
              status: r.outcome.status,
              error: r.outcome.error ? r.outcome.error.slice(0, 500) : null,
              sentAt: r.outcome.status === 'SENT' ? new Date() : null,
              providerRequestId: r.requestId ?? null,
              receiptId: r.receiptId ?? null,
              ...(r.templateRef ? { templateRef: r.templateRef } : {}),
            },
          });
        } catch {
          /* the row stays QUEUED ⇒ "never sent" (loud) — the receipt is then unreferenced; logged above */
        }
        return { id, kind, channel, ...r.outcome };
      }
      // Best effort to record the failure; if even that fails the row stays QUEUED and shows as "never sent".
      try {
        await this.prisma.scratchMessage.updateMany({
          where: { id, status: 'QUEUED' },
          data: { status: 'FAILED', error: `Send error: ${reason}`.slice(0, 500) },
        });
      } catch {
        /* recorded via the never-sent counter */
      }
      return { id, kind, channel, status: 'FAILED', error: `Send error: ${reason}`.slice(0, 500) };
    }
  }

  // ── §10A: delivery-failure sweep ──────────────────────────────────────────────────────────────────────────────────

  @Interval(SWEEP_INTERVAL_MS)
  async sweepTick(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.sweepDeliveryFailures();
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Copy terminal FAILED delivery receipts onto their ScratchMessage rows (still SENT) — every tenant, bounded batch.
   * The screens already do this for the rows they show; this sweep covers rows nobody opens before the shared
   * receipt-retention job deletes the receipt (which would turn "Not delivered" back into "Sent"). Tenant-safe: the
   * join only matches a receipt of the SAME client, and each write is scoped by that clientId + guarded on SENT.
   * Never throws. Returns rows changed.
   */
  async sweepDeliveryFailures(limit = SWEEP_BATCH): Promise<number> {
    try {
      const rows = await this.prisma.$queryRaw<{ id: string; clientId: string; receiptId: string; failureReason: string | null }[]>`
        SELECT m.id, m."clientId", m."receiptId", d."failureReason"
        FROM scratch_messages m
        JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = m."clientId"
        WHERE m.status = 'SENT' AND m."receiptId" IS NOT NULL AND d.status = 'FAILED'
        ORDER BY m."createdAt" ASC
        LIMIT ${limit}`;
      const byClient = new Map<string, typeof rows>();
      for (const r of rows) byClient.set(r.clientId, [...(byClient.get(r.clientId) ?? []), r]);
      let changed = 0;
      for (const [clientId, list] of byClient) {
        const receipts = new Map(list.map((r) => [r.receiptId, { status: 'FAILED', failureReason: r.failureReason }] as const));
        changed += await persistDeliveryFailures(
          this.prisma,
          clientId,
          list.map((r) => ({ id: r.id, status: 'SENT', receiptId: r.receiptId })),
          receipts,
        );
      }
      if (changed) this.logger.log(`[scratch-messenger] recorded ${changed} "not delivered" outcome(s) from delivery receipts`);
      return changed;
    } catch (e) {
      this.logger.error(`[scratch-messenger] delivery-failure sweep failed: ${String((e as Error)?.message ?? e)}`);
      return 0;
    }
  }

  /**
   * Q8 + audit 2026-12-03 (I): a CREDITED message whose paid total is ₹0 at send time is not sent — and the redemption's
   * "credited" claim (`creditedNotifiedAt`) is RELEASED, so a later payment of this redemption queues the message again
   * (once — the import's conditional claim). Done under the redemption row lock (the lock order of every payout writer),
   * re-reading the paid total there: if a card was paid meanwhile, that total is returned and the message is sent. The
   * claim is released only when no other CREDITED message of the redemption is queued or sent. Never throws (an error
   * keeps the old behaviour: not sent, claim kept). Returns the paid total (≤ 0 ⇒ not sent).
   */
  private async creditedNothingPaid(row: Row, redemptionId: string): Promise<bigint> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM scratch_redemptions WHERE id = ${redemptionId} AND "clientId" = ${row.clientId} FOR UPDATE`;
        const [p] = await tx.$queryRaw<{ paid: bigint | null }[]>`
          SELECT SUM(c."amountPaise") AS paid FROM scratch_cards c
          WHERE c."redemptionId" = ${redemptionId} AND c."clientId" = ${row.clientId} AND c."payoutStatus" = 'PAID'`;
        const paid = p?.paid != null ? BigInt(p.paid) : 0n;
        if (paid > 0n) return paid;
        await tx.$executeRaw`
          UPDATE scratch_redemptions AS r SET "creditedNotifiedAt" = NULL
          WHERE r.id = ${redemptionId} AND r."clientId" = ${row.clientId} AND r."creditedNotifiedAt" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM scratch_messages m WHERE m."redemptionId" = r.id AND m."clientId" = ${row.clientId}
                            AND m.kind = 'CREDITED' AND m.id <> ${row.id} AND m.status IN ('QUEUED', 'SENT'))`;
        return 0n;
      });
    } catch (e) {
      this.logger.error(`[scratch-messenger] CREDITED ₹0 claim release failed (message ${row.id}): ${String((e as Error)?.message ?? e)}`);
      return 0n;
    }
  }

  private async attempt(row: Row, link: string | null): Promise<AttemptResult> {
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
        deletedAt: true,
        outlet: { select: { outletCode: true, name: true } },
        club: { select: { name: true } },
        campaign: { select: { name: true, endsAt: true, settings: true } },
        cards: { select: { amountPaise: true, approvalStatus: true, payoutStatus: true } },
      },
    });
    if (!red) return fail('FAILED', MSG.noRedemption);
    // Gifsy deleted the redemption (redemptions-admin) — a row that was already claimed for sending when the delete ran
    // is NOT sent: checked here, at send time, and recorded as cancelled (re-audit 2026-12-15).
    if (red.deletedAt) return fail('FAILED', MSG.redemptionDeleted);

    const client = await this.prisma.client.findUnique({ where: { id: row.clientId }, select: { features: true, status: true } });
    if (!client || client.status === 'INACTIVE' || !scratchFlagsOf(client.features).scratchCards) return fail('FAILED', MSG.moduleOff);

    const isLink = LINK_MESSAGE_KINDS.includes(row.kind);
    const ref = isObj(row.bodyVarsRef) ? row.bodyVarsRef : {};
    if (isLink) {
      if (!link) return fail('FAILED', MSG.missingLink);
      if (ref.linkTokenHash !== red.linkTokenHash) return fail('FAILED', MSG.stale);
    }
    if (row.kind === 'AMOUNT_REVEALED' && red.amountMessageSentAt) return fail('FAILED', MSG.alreadySent);

    const cards = red.cards;
    const sum = (pred: (c: (typeof cards)[number]) => boolean) =>
      cards.filter(pred).reduce((a, c) => a + (c.amountPaise ?? 0n), 0n);
    let total =
      row.kind === 'APPROVED'
        ? sum((c) => c.approvalStatus === 'APPROVED')
        : row.kind === 'CREDITED'
          ? sum((c) => c.payoutStatus === 'PAID')
          : sum(() => true);
    // Q8: the paid total is read NOW (send time) — ₹0 (every paid card came back from the bank after the message was
    // queued) ⇒ never sent; FAILED with the plain reason, so it shows under "Outlet messages not sent".
    if (row.kind === 'CREDITED' && total <= 0n) {
      total = await this.creditedNothingPaid(row, red.id);
      if (total <= 0n) return fail('FAILED', MSG.nothingPaid);
    }

    if (!this.msg91.isWhatsappConfigured()) return fail('NOT_CONFIGURED', MSG.notConfigured);
    if (!/^\d{10}$/.test(red.outletMobile)) return fail('INVALID_RECIPIENT', MSG.badRecipient);

    const settings: ScratchCampaignSettings = isObj(red.campaign.settings) ? (red.campaign.settings as ScratchCampaignSettings) : {};
    const values: Record<ScratchTemplateToken, string> = {
      // cleanFreeText (owner 2026-12-16, free outlet names): never a line break, tab, invisible character or 4+ spaces in a
      // template variable (WhatsApp refuses those). Every write path already cleans the name — this is the send-side
      // backstop; for a strict-rule name it changes nothing (those can hold none of these characters).
      outletName: cleanFreeText(red.outlet.name) || outletIdDisplay(red.outlet.outletCode),
      // Never an empty template variable: a no-ID outlet reads "— (new, no ID yet)".
      outletCode: outletIdDisplay(red.outlet.outletCode),
      campaignName: red.campaign.name,
      productLabel: (settings.productLabel ?? '').trim(),
      club: red.club.name,
      cardCount: String(red.cardCount),
      ref: red.ref,
      endDate: formatDateIST(red.campaign.endsAt),
      totalAmount: isLink ? '' : formatINR(total),
      amountNumber: isLink ? '' : formatAmountNumber(total),
      link: link ?? '',
    };
    const hideTier = scratchHideTierOn(client.features);
    const fill = (tokens: ScratchTemplateToken[]): { vals: string[] } | { error: string } => {
      if (isLink && tokens.some((t) => SCRATCH_AMOUNT_TOKENS.includes(t))) return { error: MSG.secretAmount };
      // "Hide the tier from reps and outlets" (owner 2026-12-07): never send the club name to the outlet — refused
      // loudly (FAILED with the reason) instead; campaign setup refuses the variable while the switch is ON.
      if (hideTier && tokens.includes('club')) return { error: CLUB_VARIABLE_HIDDEN_MESSAGE };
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
    // Owner 2026-12-16 (all scratch clients, platform-wide approved): the outlet name is cut to 27 + "..." when over 30
    // characters in SMS only (DLT variables are ~30 characters each); WhatsApp keeps the full name.
    for (const [name, token] of Object.entries(sms.vars ?? {})) vars[name] = token === 'outletName' ? smsOutletName(values[token]) : values[token];
    // Delivery receipt (§10A, 2026-12-01): a module-local MessageDeliveryReceipt with a fresh crqid so the shared SMS
    // DLR webhook / fallback poll can record DELIVERED / FAILED for this message (same pattern as scheme-notify).
    const receipt = await this.createSmsReceipt(row.clientId, `scratch.${WA_KIND[row.kind] ?? row.kind}`, red.outletMobile);
    try {
      const res = await this.msg91.sendSms(red.outletMobile, sms.dltTemplateId, vars, {
        ...(receipt ? { crqid: receipt.crqid } : {}),
        secretValues: [link!],
      });
      const requestId = res?.requestId ?? null;
      await this.markReceiptSent(receipt, requestId);
      return { outcome: { status: 'SENT', error: null }, requestId, receiptId: receipt?.id ?? null, templateRef: sms.dltTemplateId };
    } catch (e) {
      const reason = this.scrub(String((e as Error)?.message ?? e), link);
      await this.markReceiptFailed(receipt, reason);
      return { outcome: { status: 'FAILED', error: reason }, receiptId: receipt?.id ?? null, templateRef: sms.dltTemplateId };
    }
  }

  // ── SMS delivery receipt (module-local copy of scheme-notify.service's best-effort, never-throwing pattern) ────────

  /**
   * QUEUED MessageDeliveryReceipt for a to-be-sent scratch SMS, or null when it can't be written. BEST-EFFORT: never
   * breaks the send. Same dormancy gate as every other producer (DELIVERY_RECEIPTS_ENABLED === 'true'); off ⇒ no row,
   * the SMS goes out without a crqid exactly as before, and the screens say "Sent — no delivery report".
   * crqid = 32 hex chars from node:crypto (alphanumeric, MSG91 CRQID-safe; no new npm dependency).
   */
  private async createSmsReceipt(clientId: string, eventKey: string, recipientPhone: string): Promise<{ id: string; crqid: string } | null> {
    if (process.env.DELIVERY_RECEIPTS_ENABLED !== 'true') return null;
    if (!clientId?.trim()) return null;
    const crqid = randomBytes(16).toString('hex');
    try {
      return await this.prisma.messageDeliveryReceipt.create({
        data: { clientId, channel: 'SMS', crqid, eventKey, recipientPhone, status: 'QUEUED' },
        select: { id: true, crqid: true },
      });
    } catch (e) {
      this.logger.warn(`[scratch-messenger] SMS delivery-receipt create skipped: ${e}`);
      return null;
    }
  }

  /** QUEUED→SENT (guarded, idempotent). Never throws and never writes FAILED for an accepted (billed) send. */
  private async markReceiptSent(receipt: { id: string } | null, requestId: string | null): Promise<void> {
    if (!receipt) return;
    try {
      await this.prisma.messageDeliveryReceipt.updateMany({
        where: { id: receipt.id, status: 'QUEUED' },
        data: { status: 'SENT', sentAt: new Date(), msg91RequestId: requestId ?? undefined },
      });
    } catch (e) {
      this.logger.warn(`[scratch-messenger] receipt ${receipt.id} SENT write failed: ${e}`);
    }
  }

  /** QUEUED→FAILED (guarded) — only for a send that threw. `reason` is already link-scrubbed. */
  private async markReceiptFailed(receipt: { id: string } | null, reason: string): Promise<void> {
    if (!receipt) return;
    try {
      await this.prisma.messageDeliveryReceipt.updateMany({
        where: { id: receipt.id, status: 'QUEUED' },
        data: { status: 'FAILED', failureReason: reason.slice(0, 500) },
      });
    } catch (e) {
      this.logger.warn(`[scratch-messenger] receipt ${receipt.id} FAILED write failed: ${e}`);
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
