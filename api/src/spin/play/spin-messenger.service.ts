import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Prisma, SpinMessageKind, SpinMessageStatus } from '@prisma/client';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { currentMobileOf, isCampaignStopped, readDbClock, SPIN_ENTRY_LINKS } from '../core';
import { hidePan, maskMobile, scrub, sha256, templateOf } from './play-rules';
import { wheelSwitches } from './spin-actor';

type Outcome = { status: SpinMessageStatus; error?: string | null; templateRef?: string; providerRequestId?: string | null; receiptId?: string | null };

const DRAIN_MS = 60_000;

export type SpinOutletMessageKind = 'CLAIM_SUBMITTED' | 'SENT_BACK' | 'DISPATCHED';
const TEMPLATES: Record<SpinOutletMessageKind, { key: 'claimSubmitted' | 'sentBack' | 'dispatched'; label: string }> = {
  CLAIM_SUBMITTED: { key: 'claimSubmitted', label: 'claim submitted' },
  SENT_BACK: { key: 'sentBack', label: 'sent back' },
  DISPATCHED: { key: 'dispatched', label: 'dispatched' },
};
/** Outlet messages never tried. An OTP is never among them. */
export const WAITING = { status: 'QUEUED', attemptedAt: null, kind: { in: Object.keys(TEMPLATES) as SpinOutletMessageKind[] } } satisfies Prisma.SpinMessageWhereInput;
const SENDERS = 3;
/** More than one `sendWaiting` can send in its time. */
const WAITING_BATCH = 5_000;
/**
 * A campaign's messages of one kind pause for PAUSE_MS when, since the last one that went out, FAILURES failed for a reason that
 * is not about one phone number, or ANY_FAILURES failed whatever the reason says (a fault of ours can sound like one of a phone).
 */
const FAILURES = 3;
const ANY_FAILURES = 10;
const PAUSE_MS = 10 * 60_000;
/** A message never tried is kept this long; later it would only puzzle the outlet. */
const KEEP_MS = 3 * 24 * 60 * 60_000;
const KEPT = 'It is kept for 3 days.';

/** Why a message that was never tried cannot go out now. */
export type SpinHold = { waitingFor: 'WHATSAPP' | 'TEMPLATE' | 'PROVIDER'; reason: string };
export type SpinHolds = Partial<Record<SpinMessageKind, SpinHold>>;
type CampaignIn = { id: string; clientId: string } & Parameters<typeof templateOf>[0];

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
 * Every attempt ends as SENT, FAILED or INVALID_RECIPIENT with the reason (NOT_CONFIGURED: only if the template or WhatsApp was
 * taken away at that very moment). A row still QUEUED was not confirmed: with `attemptedAt` null it was never tried and `drain`
 * sends it; with `attemptedAt` set the server stopped while sending, so the outlet MAY have it, and it is never sent again by
 * itself.
 *
 * A row is not even tried while it cannot go out (`holdOf`): WhatsApp is not set up, its template is missing, or the last sends
 * of its kind in this campaign failed (`pauseOf`). After PAUSE_MS one is tried again, and a success ends the pause. A row not
 * tried within KEEP_MS ends as FAILED (`expire`), held or not.
 *
 * Cloud Run may pause a server between requests, so the timer cannot be relied on. Every claim, and at most once a minute any
 * opened outlet page or Gifsy's claims, delivery uploads or messages page, therefore starts `sweep`: it sends waiting rows
 * while the server is awake, and nobody waits for it. A row is taken only just before it is sent, so a pause leaves the rest
 * QUEUED and untouched for the next sweep.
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

  /** Sends one QUEUED row, unless another sender has it or it cannot go out now: then it stays untried. Never throws. */
  async deliver(id: string): Promise<void> {
    try {
      await this.expire({ id });
      const m = await this.prisma.spinMessage.findUnique({ where: { id }, select: { kind: true, campaign: { select: { id: true, clientId: true, templates: true } } } });
      if (!m || (await this.holdOf(m.campaign, m.kind as SpinOutletMessageKind))) return;
    } catch (e) {
      this.logger.error(`Wheel message ${id} could not be read for sending: ${scrub(e)}`);
      return;
    }
    if (await this.take(id)) await this.sendTaken(id);
  }

  /** Ends what was never tried within KEEP_MS. `take` refuses such a row too, so none can slip through. */
  private async expire(where: Prisma.SpinMessageWhereInput): Promise<void> {
    await this.prisma.spinMessage.updateMany({
      where: { AND: [where, WAITING, { createdAt: { lt: new Date(Date.now() - KEEP_MS) } }] },
      data: { status: 'FAILED', error: 'Not sent: it waited too long (more than 3 days).' },
    });
  }

  /** What keeps this campaign's untried messages waiting now, by kind. The ONE rule: for sending, and for what Gifsy is told. */
  async holdsOf(campaign: CampaignIn): Promise<SpinHolds> {
    const holds: SpinHolds = {};
    for (const kind of WAITING.kind.in) {
      const hold = await this.holdOf(campaign, kind);
      if (hold) holds[kind] = hold;
    }
    return holds;
  }

  private async holdOf(campaign: CampaignIn, kind: SpinOutletMessageKind): Promise<SpinHold | null> {
    const template = TEMPLATES[kind];
    if (!template) return null; // `attempt` refuses it
    if (!this.msg91.isWhatsappConfigured()) return { waitingFor: 'WHATSAPP', reason: `WhatsApp is not set up on this server. The message waits until it is. ${KEPT}` };
    if (!templateOf(campaign, template.key)) return { waitingFor: 'TEMPLATE', reason: `The "${template.label}" template is not set in the campaign. The message waits until it is. ${KEPT}` };
    const pause = await this.pauseOf(campaign, kind);
    if (!pause || Date.now() - pause.at >= PAUSE_MS) return null;
    return { waitingFor: 'PROVIDER', reason: `Sending is paused, because the last ${pause.n} "${template.label}" messages failed: ${pause.error} One is tried again after 10 minutes. ${KEPT}` };
  }

  /**
   * Set while the newest `n` sends failed and that is reason to pause (FAILURES, ANY_FAILURES). `at` = the newest one, so another
   * failure of any sort prolongs the pause. A corrected template name starts afresh.
   */
  private async pauseOf(campaign: CampaignIn, kind: SpinOutletMessageKind): Promise<{ at: number; n: number; error: string } | null> {
    const last = await this.prisma.spinMessage.findMany({
      // What was refused here ("Not sent: …") never reached MSG91 and says nothing about it.
      where: { clientId: campaign.clientId, campaignId: campaign.id, kind, attemptedAt: { not: null }, OR: [{ status: 'SENT' }, { status: 'FAILED', NOT: { error: { startsWith: 'Not sent:' } } }] },
      orderBy: [{ attemptedAt: 'desc' }, { id: 'desc' }],
      take: ANY_FAILURES,
      select: { status: true, error: true, templateRef: true, attemptedAt: true },
    });
    const template = templateOf(campaign, TEMPLATES[kind].key);
    const end = last.findIndex((m) => m.status === 'SENT' || (m.templateRef && m.templateRef !== template));
    const failed = end < 0 ? last : last.slice(0, end);
    const general = failed.filter((m) => !isAboutPhone(m.error));
    if (general.length < FAILURES && failed.length < ANY_FAILURES) return null;
    const { error } = general.length >= FAILURES ? general[0] : failed[0];
    return { at: failed[0].attemptedAt!.getTime(), n: failed.length, error: `${reasonOf(error).replace(/[.\s]+$/, '')}.` };
  }

  /** Whoever stamps `attemptedAt` first sends the row, so it is never sent twice. Never throws. */
  private async take(id: string): Promise<boolean> {
    try {
      const taken = await this.prisma.spinMessage.updateMany({
        where: { id, status: 'QUEUED', attemptedAt: null, createdAt: { gte: new Date(Date.now() - KEEP_MS) } },
        data: { attemptedAt: new Date(), attempts: { increment: 1 } },
      });
      return taken.count === 1;
    } catch (e) {
      this.logger.error(`Wheel message ${id} could not be taken for sending: ${scrub(e)}`);
      return false;
    }
  }

  /** The recorded outcome; QUEUED = it could not be recorded. Never throws. */
  private async sendTaken(id: string): Promise<SpinMessageStatus> {
    try {
      const { status, error, ...rest } = await this.attempt(id).catch((e): Outcome => ({ status: 'FAILED', error: scrub(e) }));
      const record = () =>
        this.prisma.spinMessage.update({
          where: { id },
          data: { status, error: error ? scrub(error) : null, sentAt: status === 'SENT' ? new Date() : null, ...rest },
        });
      // The provider has answered: one more try, so a brief database fault does not lose the outcome.
      await record().catch(record);
      if (status !== 'SENT') this.logger.warn(`Wheel message ${id} ${status}: ${error ? scrub(error) : ''}`);
      return status;
    } catch (e) {
      this.logger.error(`Wheel message ${id} could not be recorded: ${scrub(e)}`);
      return 'QUEUED';
    }
  }

  /** `sendWaiting` starts none after this time, then waits this long for those already started. The site's edge gives up at 100 s. */
  private waitingMs = 40_000;
  private graceMs = 15_000; // MSG91 gives up after 10 s

  /** Which of the waiting kinds can go out now, and in plain words why the others cannot (null = all can). */
  canSendNow(campaign: Parameters<typeof templateOf>[0], waiting: readonly { kind: SpinOutletMessageKind; n: number }[]): { ready: SpinOutletMessageKind[]; leftReason: string | null } {
    if (!this.msg91.isWhatsappConfigured()) {
      const n = waiting.reduce((sum, w) => sum + w.n, 0);
      return { ready: [], leftReason: `WhatsApp is not set up on this server, so ${n === 1 ? 'the waiting message' : `the ${n} waiting messages`} cannot be sent.` };
    }
    const left = waiting.filter((w) => !templateOf(campaign, TEMPLATES[w.kind].key));
    const why = left.map((w) => `The "${TEMPLATES[w.kind].label}" template is not set in the campaign, so ${w.n} waiting message${w.n === 1 ? '' : 's'} cannot be sent.`);
    return { ready: waiting.filter((w) => !left.includes(w)).map((w) => w.kind), leftReason: why.join(' ') || null };
  }

  /**
   * After `sendWaiting`: in plain words, why these still wait (null = only the time was up). `stopped` = MSG91 kept failing and
   * no other kind that can go out is left, so calling again is of no use.
   */
  async whyLeft(campaign: CampaignIn, waiting: readonly { kind: SpinOutletMessageKind; n: number }[]): Promise<{ leftReason: string | null; stopped: boolean }> {
    const { ready, leftReason } = this.canSendNow(campaign, waiting);
    const failing: string[] = [];
    for (const { kind, n } of waiting.filter((w) => ready.includes(w.kind))) {
      const pause = await this.pauseOf(campaign, kind);
      if (pause) failing.push(`Sending stopped, because the last ${pause.n} "${TEMPLATES[kind].label}" messages failed: ${pause.error} ${n} waiting message${n === 1 ? ' was' : 's were'} not tried.`);
    }
    return { leftReason: [...(leftReason ? [leftReason] : []), ...failing].join(' ') || null, stopped: failing.length > 0 && failing.length === ready.length };
  }

  /**
   * Sends a campaign's waiting rows of these kinds, oldest first, SENDERS at a time, also those just saved. `tried` counts the
   * rows taken here; one without an outcome yet is in neither `sent` nor `failed`, and its row records the outcome when it comes.
   *
   * A kind that cannot go out is left, and one that keeps failing is stopped. A kind that failed before is tried with one
   * message first, because the person pressing may have just repaired it.
   */
  async sendWaiting(clientId: string, campaignId: string, kinds: SpinOutletMessageKind[]): Promise<{ tried: number; sent: number; failed: number }> {
    const until = Date.now() + this.waitingMs;
    const done = { tried: 0, sent: 0, failed: 0 };
    const campaign = await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true, clientId: true, templates: true } });
    if (!campaign) return done;
    await this.expire({ clientId, campaignId });
    const { ready } = this.canSendNow(campaign, kinds.map((kind) => ({ kind, n: 0 })));
    const rows = await this.prisma.spinMessage.findMany({
      where: { clientId, campaignId, ...WAITING, kind: { in: ready } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: WAITING_BATCH,
      select: { id: true, kind: true },
    });
    const send = async (id: string): Promise<SpinMessageStatus | null> => {
      if (!(await this.take(id))) return null;
      done.tried++;
      const status = await this.sendTaken(id);
      if (status === 'SENT') done.sent++;
      else if (status !== 'QUEUED') done.failed++;
      return status;
    };
    const stopped = new Set<SpinMessageKind>();
    /** One by one until MSG91 has answered about one: a message refused here says nothing. */
    const probe = async (kind: SpinOutletMessageKind) => {
      const before = await this.pauseOf(campaign, kind);
      if (!before) return;
      for (const r of rows.filter((x) => x.kind === kind)) {
        if (Date.now() >= until) break;
        await send(r.id);
        const now = await this.pauseOf(campaign, kind);
        if (!now) return;
        if (now.at > before.at) break;
      }
      stopped.add(kind);
    };
    let next = 0;
    const sender = async () => {
      while (next < rows.length && Date.now() < until) {
        const { id, kind } = rows[next++];
        if (stopped.has(kind)) continue;
        if ((await send(id)) === 'FAILED' && (await this.pauseOf(campaign, kind as SpinOutletMessageKind))) stopped.add(kind);
      }
    };
    const run = async () => {
      await Promise.all(ready.map(probe));
      await Promise.all(Array.from({ length: SENDERS }, sender));
    };
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<void>((ok) => (timer = setTimeout(ok, until + this.graceMs - Date.now())));
    await Promise.race([run(), timeUp]);
    clearTimeout(timer);
    return { ...done };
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

  /** Sends rows that were saved but never tried, oldest first. Those that cannot go out do not use up `limit`. Never throws. */
  async drain(limit: number): Promise<void> {
    try {
      await this.expire({});
      const old = { ...WAITING, createdAt: { lt: new Date(Date.now() - DRAIN_MS) } };
      const groups = await this.prisma.spinMessage.groupBy({ by: ['campaignId', 'kind'], where: old });
      if (!groups.length) return;
      const campaigns = await this.prisma.spinCampaign.findMany({ where: { id: { in: groups.map((g) => g.campaignId) } }, select: { id: true, clientId: true, templates: true } });
      const open: Prisma.SpinMessageWhereInput[] = [];
      for (const { campaignId, kind } of groups) {
        const campaign = campaigns.find((c) => c.id === campaignId);
        if (campaign && !(await this.holdOf(campaign, kind as SpinOutletMessageKind))) open.push({ campaignId, kind });
      }
      if (!open.length) return;
      const rows = await this.prisma.spinMessage.findMany({
        where: { AND: [old, { OR: open }] },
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
      include: { campaign: true, win: { select: { prizeName: true, claimStatus: true, sentBackReason: true, dispatches: { select: { id: true }, take: 1 }, messages: { select: { kind: true, dedupeKey: true } } } }, entry: { include: SPIN_ENTRY_LINKS } },
    });
    if (!m.entry || !m.win) return { status: 'FAILED', error: 'Not sent: the message has no claim.' };
    const switches = await wheelSwitches(this.prisma, m.clientId);
    if (!switches?.wheelOn) return { status: 'FAILED', error: 'Not sent: Spin the Wheel is switched off for this client.' };
    const kind = m.kind as SpinOutletMessageKind;
    const template = TEMPLATES[kind];
    if (!template) return { status: 'FAILED', error: 'Not sent: this kind of message does not go to outlets.' };
    const templateRef = templateOf(m.campaign, template.key);
    if (!templateRef) return { status: 'NOT_CONFIGURED', error: `Not sent: the "${template.label}" template is not set in the campaign.` };

    // A late send must still be true: about the claim as it is now, and about its newest submission or send-back.
    const extra: string[] = [];
    if (kind === 'CLAIM_SUBMITTED') {
      if (m.win.claimStatus !== 'SUBMITTED' && m.win.claimStatus !== 'CHECKED') return { status: 'FAILED', templateRef, error: 'Not sent: the claim is no longer submitted.' };
      if (m.win.dispatches.length) return { status: 'FAILED', templateRef, error: 'Not sent: a parcel was already sent for this claim.' };
    }
    if (kind === 'SENT_BACK') {
      if (m.win.claimStatus !== 'SENT_BACK') return { status: 'FAILED', templateRef, error: 'Not sent: the claim is no longer waiting for a correction.' };
      if (isCampaignStopped(m.campaign, await readDbClock(this.prisma))) return { status: 'FAILED', templateRef, error: 'Not sent: the campaign has stopped, so the outlet can no longer correct the details.' };
      extra.push(hidePan(m.win.sentBackReason ?? ''));
    }
    if (kind !== 'DISPATCHED' && m.win.messages.some((x) => x.kind === kind && versionOf(x.dedupeKey) > versionOf(m.dedupeKey))) {
      return { status: 'FAILED', templateRef, error: 'Not sent: there is a newer message of this kind for this claim.' };
    }
    if (kind === 'DISPATCHED') {
      const { dispatchId } = m.bodyVarsRef as { dispatchId?: string };
      const parcel = dispatchId && (await this.prisma.spinDispatch.findFirst({ where: { id: dispatchId, winId: m.winId!, clientId: m.clientId } }));
      if (!parcel) return { status: 'FAILED', templateRef, error: 'Not sent: the parcel was not found.' };
      if (parcel.outcome) return { status: 'FAILED', templateRef, error: 'Not sent: the parcel is no longer on its way.' };
      extra.push(hidePan(parcel.courier ?? ''), hidePan(parcel.trackingNumber ?? ''));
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

/** The provider's own words, without "Failed to send WhatsApp template <name>:" in front (msg91.service.ts). */
const reasonOf = (error: string | null): string => (error ?? 'no reason given').replace(/^(?:\w*Error: )*Failed to send WhatsApp template .*?: /, '');
/** Refused because of the outlet's number, so the next message may well go out. Not our own sending number. */
const isAboutPhone = (error: string | null): boolean => {
  const reason = reasonOf(error);
  return /recipient|mobile|phone|not (?:on|a) whatsapp/i.test(reason) && !/integrated|sender|business/i.test(reason);
};

/** The win's version in `<kind>:<winId>:<version>[:again:<n>]`: the event of a submission or a send-back. A resend keeps it. */
const versionOf = (dedupeKey: string | null): number => Number(dedupeKey?.split(':')[2] ?? 0);

/** WhatsApp refuses empty values, line breaks and runs of spaces in a template value. */
const oneLine = (v: string): string => v.replace(/\s+/g, ' ').trim() || '-';
