import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Prisma, SpinMessageStatus } from '@prisma/client';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { currentMobileOf, isCampaignStopped, readDbClock, SPIN_ENTRY_LINKS } from '../core';
import { maskMobile, scrub, sha256, templateOf } from './play-rules';
import { wheelSwitches } from './spin-actor';

type Outcome = { status: SpinMessageStatus; error?: string | null; templateRef?: string; providerRequestId?: string | null; receiptId?: string | null };

const DRAIN_MS = 60_000;

export type SpinOutletMessageKind = 'CLAIM_SUBMITTED' | 'SENT_BACK' | 'DISPATCHED';
const TEMPLATES: Record<SpinOutletMessageKind, { key: 'claimSubmitted' | 'sentBack' | 'dispatched'; label: string }> = {
  CLAIM_SUBMITTED: { key: 'claimSubmitted', label: 'claim submitted' },
  SENT_BACK: { key: 'sentBack', label: 'sent back' },
  DISPATCHED: { key: 'dispatched', label: 'dispatched' },
};

export interface SpinOutletMessage {
  kind: SpinOutletMessageKind;
  clientId: string;
  campaignId: string;
  entryId: string;
  winId: string;
  /** The win's new version, or the dispatch id. */
  eventId: string | number;
  mobile: string;
  /** DISPATCHED only. */
  dispatchId?: string;
  byUserId?: string;
}

/**
 * WhatsApp to the outlet when a claim is submitted, sent back, or its gift is dispatched (the pattern of
 * ScratchMessengerService). The row is written QUEUED inside the transaction of that step (`queue`) and sent within the same
 * request, right after the commit (`deliver`). Nothing here can fail the step.
 *
 * Every attempt ends as SENT, FAILED, NOT_CONFIGURED or INVALID_RECIPIENT with the reason. A row still QUEUED was not
 * confirmed: with `attemptedAt` null it was never tried and `drain` sends it; with `attemptedAt` set the server stopped while
 * sending, so the outlet MAY have it, and it is never sent again by itself.
 *
 * Cloud Run may pause a server between requests, so the timer cannot be relied on. Every claim, and at most once a minute any
 * opened outlet page, therefore starts `sweep`: it sends waiting rows while the server is awake, and nobody waits for it. A
 * row is taken only just before it is sent, so a pause leaves the rest QUEUED and untouched for the next sweep.
 *
 * Template values, in this order: {{1}} outlet name, {{2}} gift name, {{3}} campaign name; sent back adds {{4}} the reason;
 * dispatched adds {{4}} the courier and {{5}} the tracking number ("-" when there is none).
 */
@Injectable()
export class SpinMessengerService {
  private readonly logger = new Logger(SpinMessengerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly msg91: Msg91Service,
  ) {}

  /** Inside the step's transaction. `eventId` makes it one message per event; `mobile` = the outlet's current one. */
  async queue(tx: Prisma.TransactionClient, m: SpinOutletMessage): Promise<string> {
    const row = await tx.spinMessage.create({
      data: {
        clientId: m.clientId,
        campaignId: m.campaignId,
        entryId: m.entryId,
        winId: m.winId,
        kind: m.kind,
        channel: 'WHATSAPP',
        phoneMasked: maskMobile(m.mobile),
        phoneHash: sha256(m.mobile),
        dedupeKey: `${m.kind}:${m.winId}:${m.eventId}`,
        bodyVarsRef: m.dispatchId ? { dispatchId: m.dispatchId } : {},
        triggeredByUserId: m.byUserId ?? null,
      },
      select: { id: true },
    });
    return row.id;
  }

  /** Sends one QUEUED row. Whoever stamps `attemptedAt` first sends it, so it is never sent twice. Never throws. */
  async deliver(id: string): Promise<void> {
    try {
      const claimed = await this.prisma.spinMessage.updateMany({
        where: { id, status: 'QUEUED', attemptedAt: null },
        data: { attemptedAt: new Date(), attempts: { increment: 1 } },
      });
      if (claimed.count !== 1) return;
      const { status, error, ...rest } = await this.attempt(id).catch((e): Outcome => ({ status: 'FAILED', error: scrub(e) }));
      const record = () =>
        this.prisma.spinMessage.update({
          where: { id },
          data: { status, error: error ? scrub(error) : null, sentAt: status === 'SENT' ? new Date() : null, ...rest },
        });
      // The provider has answered: one more try, so a brief database fault does not lose the outcome.
      await record().catch(record);
      if (status !== 'SENT') this.logger.warn(`Wheel message ${id} ${status}: ${error ? scrub(error) : ''}`);
    } catch (e) {
      this.logger.error(`Wheel message ${id} could not be recorded: ${scrub(e)}`);
    }
  }

  private lastSweep = 0;

  /** Starts sending rows left behind and returns at once. `now` = also when the last sweep was less than a minute ago. */
  sweep(when: 'now' | 'if due'): void {
    if (when === 'if due' && Date.now() - this.lastSweep < DRAIN_MS) return;
    this.lastSweep = Date.now();
    void this.drain(3); // never throws
  }

  @Interval(DRAIN_MS)
  drainTick(): Promise<void> {
    return this.drain(50);
  }

  /** Sends rows that were saved but never tried, oldest first. Never throws. */
  async drain(limit: number): Promise<void> {
    try {
      const rows = await this.prisma.spinMessage.findMany({
        where: { status: 'QUEUED', kind: { in: Object.keys(TEMPLATES) as SpinOutletMessageKind[] }, attemptedAt: null, createdAt: { lt: new Date(Date.now() - DRAIN_MS) } },
        orderBy: { createdAt: 'asc' },
        take: limit,
        select: { id: true },
      });
      for (const r of rows) await this.deliver(r.id);
    } catch (e) {
      this.logger.error(`Waiting wheel messages could not be read: ${scrub(e)}`);
    }
  }

  private async attempt(id: string): Promise<Outcome> {
    const m = await this.prisma.spinMessage.findUniqueOrThrow({
      where: { id },
      include: { campaign: true, win: { select: { prizeName: true, claimStatus: true, sentBackReason: true } }, entry: { include: SPIN_ENTRY_LINKS } },
    });
    if (!m.entry || !m.win) return { status: 'FAILED', error: 'Not sent: the message has no claim.' };
    const switches = await wheelSwitches(this.prisma, m.clientId);
    if (!switches?.wheelOn) return { status: 'FAILED', error: 'Not sent: Spin the Wheel is switched off for this client.' };
    const kind = m.kind as SpinOutletMessageKind;
    const template = TEMPLATES[kind];
    if (!template) return { status: 'FAILED', error: 'Not sent: this kind of message does not go to outlets.' };
    const templateRef = templateOf(m.campaign, template.key);
    if (!templateRef) return { status: 'NOT_CONFIGURED', error: `Not sent: the "${template.label}" template is not set in the campaign.` };

    const extra: string[] = [];
    if (kind === 'SENT_BACK') {
      // A late send must not ask for a correction that was already made.
      if (m.win.claimStatus !== 'SENT_BACK') return { status: 'FAILED', templateRef, error: 'Not sent: the claim is no longer waiting for a correction.' };
      if (isCampaignStopped(m.campaign, await readDbClock(this.prisma))) return { status: 'FAILED', templateRef, error: 'Not sent: the campaign has stopped, so the outlet can no longer correct the details.' };
      extra.push(hidePan(m.win.sentBackReason ?? ''));
    }
    if (kind === 'DISPATCHED') {
      const { dispatchId } = m.bodyVarsRef as { dispatchId?: string };
      const parcel = dispatchId && (await this.prisma.spinDispatch.findFirst({ where: { id: dispatchId, winId: m.winId!, clientId: m.clientId } }));
      if (!parcel) return { status: 'FAILED', templateRef, error: 'Not sent: the parcel was not found.' };
      if (parcel.outcome) return { status: 'FAILED', templateRef, error: 'Not sent: the parcel is no longer on its way.' };
      extra.push(parcel.courier ?? '', parcel.trackingNumber ?? '');
    }
    if (!this.msg91.isWhatsappConfigured()) return { status: 'NOT_CONFIGURED', templateRef, error: 'Not sent: MSG91 is not configured on this server.' };
    const phone = currentMobileOf(m.entry);
    // Only the number the claim was made from. If it changed before a late send, say so instead of telling someone else.
    if (!phone || sha256(phone) !== m.phoneHash) return { status: 'INVALID_RECIPIENT', templateRef, error: "Not sent: the outlet's mobile is missing or has changed." };

    const r = await this.notifications.sendTrackedWhatsappTemplate({
      clientId: m.clientId,
      eventKey: `spin.${template.key}`,
      phone,
      templateName: templateRef,
      bodyValues: [m.entry.name, m.win.prizeName ?? '', m.campaign.name, ...extra].map(oneLine),
    });
    return { status: r.error ? 'FAILED' : 'SENT', error: r.error, templateRef, providerRequestId: r.requestId, receiptId: r.receiptId };
  }
}

/** A reason typed by Gifsy could quote a PAN. */
const hidePan = (v: string): string => v.replace(/[A-Z]{5}\s*[0-9]{4}\s*[A-Z]/gi, '[PAN hidden]');

/** WhatsApp refuses empty values, line breaks and runs of spaces in a template value. */
const oneLine = (v: string): string => v.replace(/\s+/g, ' ').trim() || '-';
