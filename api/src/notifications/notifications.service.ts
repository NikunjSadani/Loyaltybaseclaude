import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { scrubSecrets } from './scrub-secrets';
import { ModuleRef } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import { NotificationChannel, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91SendError, Msg91Service, type Msg91FailureKind } from './msg91.service';
import { NotificationTemplatesService } from '../notification-templates/notification-templates.service';
import { EventKey, VARIABLE_CONTRACTS, defaultConfig } from '../notification-templates/notification-templates.config';

export interface EnqueueNotificationParams {
  userId: string;
  channel: NotificationChannel;
  body: string;
  subject?: string;
  recipientPhone?: string;
  recipientEmail?: string;
  recipientFcm?: string;
  templateId?: string;
  variables?: Record<string, unknown>;
  scheduledAt?: Date;
}

/** Write an IN_APP bell-feed row directly (status SENT). */
export interface WriteInAppParams {
  userId: string;
  body: string;
  subject?: string;
  /** Deep-link stored in variables.url so the bell feed can navigate on tap. */
  url?: string;
  variables?: Record<string, unknown>;
}

/** Fan a user-facing event out to BOTH the in-app bell feed and PUSH. */
export interface NotifyUserParams {
  userId: string;
  body: string;
  subject?: string;
  url?: string;
  /** Optional domain event tag, folded into variables (mirrors existing push sites). */
  event?: string;
  variables?: Record<string, unknown>;
}

/**
 * Fan a user-facing event out to the free channels (IN_APP + PUSH, unchanged) PLUS the
 * config-driven PAID channels (SMS enqueue + WhatsApp direct), resolved per-tenant from
 * NotificationTemplatesService.getChannelConfig(clientId, eventKey).
 */
export interface NotifyUserWithChannelsParams {
  /** The tenant whose notification-templates config decides the paid-channel routing. */
  clientId: string;
  /** The recipient's login user id (for IN_APP + PUSH). */
  userId: string;
  /** One of the canonical EVENT_KEYS — selects the config row + the variable contract. */
  eventKey: EventKey;
  /** The recipient's bare 10-digit mobile (for SMS + WhatsApp). Missing → paid channels skipped. */
  recipientPhone?: string | null;
  /**
   * NAMED variable values for this event. The method maps them onto the SMS + WhatsApp ordered
   * variable contracts (VARIABLE_CONTRACTS[eventKey]); an absent name resolves to ''.
   */
  vars?: Record<string, string | number | null | undefined>;
  /**
   * Values used INSTEAD of `vars[name]` in every PERSISTED copy of the vars — the IN_APP/PUSH
   * variables blob and the SMS queue row (the SMS drainer sends from that row, so the SMS carries
   * the masked value). The WhatsApp SEND still uses `vars`. Use for a var that must never be stored
   * in clear (e.g. a gift-card PIN).
   */
  maskedVars?: Record<string, string>;
  /**
   * Secret strings (e.g. a voucher code, its PIN, a combined "code | PIN" value) scrubbed to "••••"
   * from anything this method stores or logs about a failed send — MessageDeliveryReceipt.failureReason
   * (shown to CLIENT_ADMIN in the delivery report) and the warn log. Never alters what is sent.
   */
  secretValues?: (string | null | undefined)[];
  subject?: string;
  body: string;
  url?: string;
  /** Optional domain event tag folded into the IN_APP/PUSH variables (mirrors notifyUser). */
  event?: string;
  /**
   * Whether to ALSO write the free channels (IN_APP feed + PUSH). Default true. Set false for an
   * event that is paid-channel-only today (e.g. KYC_SUBMITTED, which historically sent ONLY the
   * owner WhatsApp and no bell-feed/push row) so routing it here stays behaviour-neutral.
   */
  includeFreeChannels?: boolean;
}

export { scrubSecrets };

/** What each leg of notifyUserWithChannelsOutcome did (the paid legs; free channels are best-effort DB writes). */
export interface ChannelsOutcome {
  /** Whether the bell + push legs were attempted. */
  free: boolean;
  /** When attempted: whether the bell (IN_APP) row was actually written (the push row is best-effort). */
  inApp?: boolean;
  sms: 'QUEUED' | 'FAILED' | 'NOT_SENT';
  smsError?: string;
  whatsapp: 'SENT' | 'FAILED' | 'NOT_SENT';
  whatsappError?: string;
  /**
   * How the WhatsApp leg failed: a Msg91FailureKind from the provider call (+ HTTP status), 'BLOCKED' when it was
   * deliberately not attempted (invalid template-variable settings / missing value), or 'UNKNOWN' (a non-provider
   * error after the send was attempted — treated as ambiguous).
   */
  whatsappFailure?: { kind: Msg91FailureKind | 'BLOCKED' | 'UNKNOWN'; status: number | null };
  /** Set when the tenant's channel config couldn't be resolved (paid channels not attempted). */
  configError?: string;
  /** Why no paid channel applied (switched off / no phone) — when nothing was sent and nothing failed. */
  notSentReason?: string;
}

/** One item in the bell feed. */
export interface FeedItem {
  id: string;
  subject: string | null;
  body: string;
  url: string | null;
  createdAt: Date;
  readAt: Date | null;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
}

const FEED_DEFAULT_LIMIT = 25;
const FEED_MAX_LIMIT = 50;

/**
 * Notifications — the enqueue SEAM plus the in-app "bell feed" (Phase 1).
 *
 * The kept DB queue model (`NotificationQueue`) is the source of truth. Domains call
 * `enqueue()` to register an asynchronously-delivered notification (PUSH is drained by
 * push-delivery.worker; SMS/EMAIL delivery is Phase 2 — those rows sit QUEUED).
 *
 * IN_APP is different: it is not "delivered" by a worker — it IS the feed. `writeInApp()`
 * inserts a row already marked SENT (processedAt = now), so the PUSH drainer
 * (channel='PUSH' AND status='QUEUED') never touches it and it shows in the bell
 * immediately. `notifyUser()` is the fan-out helper domains call for a user-facing
 * event: it writes the IN_APP feed row AND enqueues the PUSH row (identical to the
 * existing hand-written push enqueues).
 */
@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);

  // Lazily-resolved via ModuleRef (NOT constructor-injected) to break the provider cycle
  // NotificationsService → NotificationTemplatesService → AdminCoreService →
  // SalesNotificationsService → NotificationsService. Resolved once at bootstrap; a resolution
  // failure leaves it null and paid-channel routing simply falls back to free channels only.
  private templates: NotificationTemplatesService | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly msg91: Msg91Service,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit(): void {
    try {
      // strict:false → resolve the exported provider from the global container without importing
      // its module here (which would re-introduce the cycle above).
      this.templates = this.moduleRef.get(NotificationTemplatesService, { strict: false });
    } catch (e) {
      this.logger.warn(`[notifications] NotificationTemplatesService unavailable; paid channels disabled: ${e}`);
      this.templates = null;
    }
  }

  /** Enqueue a notification for later delivery by the worker. Returns the queued row id. */
  async enqueue(params: EnqueueNotificationParams): Promise<{ id: string }> {
    const row = await this.prisma.notificationQueue.create({
      data: {
        userId: params.userId,
        channel: params.channel,
        status: 'QUEUED',
        body: params.body,
        subject: params.subject,
        recipientPhone: params.recipientPhone,
        recipientEmail: params.recipientEmail,
        recipientFcm: params.recipientFcm,
        templateId: params.templateId,
        variables: (params.variables ?? undefined) as Prisma.InputJsonValue | undefined,
        scheduledAt: params.scheduledAt,
      },
      select: { id: true },
    });
    return row;
  }

  /**
   * Write an IN_APP bell-feed row directly as SENT (never drained). Best-effort: a feed
   * write must NEVER fail the caller's money/KYC/domain path, so failures are swallowed.
   * The deep-link is stored in `variables.url` (mirrors the PUSH convention).
   */
  async writeInApp(params: WriteInAppParams): Promise<{ id: string } | null> {
    const variables = this.mergeVariables(params.variables, params.url);
    try {
      return await this.prisma.notificationQueue.create({
        data: {
          userId: params.userId,
          channel: 'IN_APP',
          status: 'SENT',
          processedAt: new Date(),
          body: params.body,
          subject: params.subject,
          variables: variables as Prisma.InputJsonValue | undefined,
        },
        select: { id: true },
      });
    } catch (e) {
      this.logger.warn(`[notifications] writeInApp failed for ${params.userId}: ${e}`);
      return null;
    }
  }

  /**
   * Fan a user-facing event out to the bell feed (IN_APP, immediate) AND PUSH (QUEUED,
   * drained by the push worker). Both are best-effort — neither ever throws into the
   * caller's domain path. Keeps the PUSH row shape identical to the hand-written sites.
   */
  async notifyUser(params: NotifyUserParams): Promise<void> {
    await this.notifyUserOutcome(params);
  }

  /** EXACTLY notifyUser, but reports whether the bell (IN_APP) row was written (for the notification outbox). */
  async notifyUserOutcome(params: NotifyUserParams): Promise<{ inApp: boolean }> {
    const variables = this.mergeVariables(
      params.event ? { event: params.event, ...(params.variables ?? {}) } : params.variables,
      params.url,
    );
    // (a) IN_APP feed row — SENT immediately.
    const feed = await this.writeInApp({
      userId: params.userId,
      subject: params.subject,
      body: params.body,
      variables,
    });
    // (b) PUSH row — QUEUED for the push-delivery worker.
    await this.enqueue({
      userId: params.userId,
      channel: 'PUSH',
      subject: params.subject,
      body: params.body,
      variables,
    }).catch((e) => this.logger.warn(`[notifications] notifyUser push enqueue failed for ${params.userId}: ${e}`));
    return { inApp: !!feed };
  }

  /**
   * The SINGLE canonical fan-out for a user-facing event across ALL channels:
   *   - IN_APP + PUSH exactly as notifyUser (unchanged, always attempted, best-effort);
   *   - the config-driven PAID channels resolved from getChannelConfig(clientId, eventKey):
   *       · SMS   → enqueue a channel='SMS' QUEUED row (drained by the push/SMS worker) when
   *                 masterSms && mode∈{SMS,BOTH} && smsTemplateId && a recipient phone exists;
   *       · WhatsApp → a DIRECT msg91.sendWhatsappTemplate when masterWhatsapp && mode∈{WHATSAPP,
   *                 BOTH} && whatsappTemplate && a recipient phone exists.
   *
   * FAIL-SAFE by construction: every leg is independently wrapped. A missing phone, a blank
   * template, a master/mode OFF, an unresolved config, or a delivery error each SKIPS that leg
   * with a log — never throws into, and never blocks, the caller's domain path. Callers invoke
   * this AFTER their own DB transaction commits (the SMS enqueue + WhatsApp send run on the base
   * client, never inside the domain tx).
   *
   * The paid-channel variable lists are mapped from the caller's NAMED `vars` onto the per-event
   * VARIABLE_CONTRACTS (ordered WhatsApp body values; named SMS variables), so a call site only
   * supplies values by name and the ordering/contract lives in one place.
   */
  async notifyUserWithChannels(params: NotifyUserWithChannelsParams): Promise<void> {
    await this.notifyUserWithChannelsOutcome(params);
  }

  /**
   * EXACTLY notifyUserWithChannels (same legs, same gates, same sends, same never-throws) — but returns what each paid
   * leg did, so a deferred caller (the notification outbox drain) can record and COUNT the result instead of logging
   * it only (owner rule: no silent pass-through). notifyUserWithChannels delegates here and discards the result.
   */
  async notifyUserWithChannelsOutcome(params: NotifyUserWithChannelsParams): Promise<ChannelsOutcome> {
    const outcome: ChannelsOutcome = { free: params.includeFreeChannels !== false, sms: 'NOT_SENT', whatsapp: 'NOT_SENT' };
    // (a) Free channels — IN_APP feed + PUSH (identical to notifyUser). Attempted unless the
    // caller opts out (a paid-channel-only event such as KYC_SUBMITTED).
    if (params.includeFreeChannels !== false) {
      ({ inApp: outcome.inApp } = await this.notifyUserOutcome({
        userId: params.userId,
        subject: params.subject,
        body: params.body,
        url: params.url,
        event: params.event,
        variables: params.vars ? this.stringifyVars({ ...params.vars, ...(params.maskedVars ?? {}) }) : undefined,
      }));
    }

    // (b) Resolve the per-tenant paid-channel config. Fail-safe: no resolver / a throw → skip paid.
    if (!this.templates) {
      // A null resolver silently skips ALL paid channels. For a tenant whose DEFAULTS would fire a
      // paid WhatsApp for this event (a WHATSAPP_KYC tenant like Deoleo, with masterWhatsapp + the
      // event defaulting to WHATSAPP), that is a SILENT DARK-OUT of a LIVE channel — surface it at
      // error level (with tenant + event) so it's observable. Behaviour is otherwise identical
      // (still return; never throw into the domain path).
      try {
        const def = defaultConfig(params.clientId);
        const ev = def.events[params.eventKey];
        const wouldHaveFiredWhatsapp =
          (def.masterWhatsapp || params.eventKey === 'VOUCHER_ISSUED') &&
          !!ev &&
          (ev.mode === 'WHATSAPP' || ev.mode === 'BOTH') &&
          !!ev.whatsappTemplate &&
          !!params.recipientPhone?.trim();
        if (wouldHaveFiredWhatsapp) {
          this.logger.error(
            `[notifications] NotificationTemplatesService unavailable — a LIVE WhatsApp for tenant "${params.clientId}" event "${params.eventKey}" was NOT sent (paid channels darked). Investigate resolver wiring.`,
          );
        }
      } catch {
        // Observability must never break the domain path.
      }
      outcome.configError = 'Notification settings service unavailable — WhatsApp/SMS not attempted';
      return outcome;
    }
    let cfg;
    try {
      cfg = await this.templates.getChannelConfig(params.clientId, params.eventKey);
    } catch (e) {
      this.logger.warn(
        `[notifications] getChannelConfig(${params.clientId}, ${params.eventKey}) failed; paid channels skipped: ${e}`,
      );
      outcome.configError = `Notification settings could not be read — WhatsApp/SMS not attempted (${String(e).slice(0, 200)})`;
      return outcome;
    }

    const phone = params.recipientPhone?.trim();
    const contract = VARIABLE_CONTRACTS[params.eventKey];
    const smsOn = !!(cfg.masterSms && (cfg.mode === 'SMS' || cfg.mode === 'BOTH') && cfg.smsTemplateId);
    const waOn = !!(
      (cfg.masterWhatsapp || params.eventKey === 'VOUCHER_ISSUED') &&
      (cfg.mode === 'WHATSAPP' || cfg.mode === 'BOTH') &&
      cfg.whatsappTemplate
    );
    if (!smsOn && !waOn) outcome.notSentReason = 'WhatsApp/SMS are not switched on for this message';
    else if (!phone) outcome.notSentReason = 'No mobile number on file';

    // (c) SMS leg — enqueue a QUEUED row for the drainer. Gated on master + mode + template + phone.
    if (cfg.masterSms && (cfg.mode === 'SMS' || cfg.mode === 'BOTH') && cfg.smsTemplateId && phone) {
      const smsVariables = this.mapNamedVars(
        contract?.sms ?? [],
        params.vars ? { ...params.vars, ...(params.maskedVars ?? {}) } : params.vars,
      );
      await this.enqueue({
        userId: params.userId,
        channel: 'SMS',
        subject: params.subject,
        body: params.body,
        recipientPhone: phone,
        templateId: cfg.smsTemplateId,
        variables: smsVariables,
      }).then(
        () => {
          outcome.sms = 'QUEUED';
        },
        (e) => {
          outcome.sms = 'FAILED';
          outcome.smsError = String(e).slice(0, 500);
          this.logger.warn(`[notifications] SMS enqueue failed for ${params.userId} (${params.eventKey}): ${e}`);
        },
      );
    }

    // (d) WhatsApp leg — DIRECT send. Gated on master + mode + template + phone. Never throws.
    // VOUCHER_ISSUED is a TRANSACTIONAL voucher-delivery message (the member just redeemed and needs
    // their code), so — like OTP — it is EXEMPT from the tenant-wide marketing master switch. It still
    // respects its own per-event mode (an operator can set it OFF), the template, and a recipient phone.
    const whatsappMasterOk = cfg.masterWhatsapp || params.eventKey === 'VOUCHER_ISSUED';
    if (
      whatsappMasterOk &&
      (cfg.mode === 'WHATSAPP' || cfg.mode === 'BOTH') &&
      cfg.whatsappTemplate &&
      phone
    ) {
      // A per-tenant override (validated at write + read) replaces the canonical order for a template
      // whose approved body differs. Absent ⇒ the canonical contract, byte-identical to before.
      // A stored-but-INVALID override (stale/malformed) BLOCKS this leg — never fall back to the
      // canonical order, since the approved template expects a different variable count.
      if (cfg.whatsappVariablesError) {
        await this.recordBlockedWhatsapp(
          params,
          phone,
          cfg.whatsappTemplate,
          `blocked — invalid whatsappVariables override: ${cfg.whatsappVariablesError}`,
        );
        outcome.whatsapp = 'FAILED';
        outcome.whatsappFailure = { kind: 'BLOCKED', status: null };
        outcome.whatsappError = `Not sent — the WhatsApp template's variable settings are invalid (${cfg.whatsappVariablesError})`;
        return outcome;
      }
      const override = cfg.whatsappVariables?.length ? cfg.whatsappVariables : null;
      const waNames = override ?? contract?.whatsapp ?? [];
      const orderedWhatsapp = waNames.map((name) => this.varToString(params.vars?.[name]));
      if (override) {
        // An override names an EXACT template body — never send it with a blank {{n}} (MSG91/Meta reject
        // or render a broken message). Skip LOUDLY. (The canonical path keeps its historical ''-fill.)
        const missing = override.filter((_, i) => orderedWhatsapp[i].trim() === '');
        if (missing.length) {
          await this.recordBlockedWhatsapp(
            params,
            phone,
            cfg.whatsappTemplate,
            `skipped — missing value for override variable(s) ${missing.join(', ')}`,
          );
          outcome.whatsapp = 'FAILED';
          outcome.whatsappFailure = { kind: 'BLOCKED', status: null };
          outcome.whatsappError = `Not sent — no value for template variable(s) ${missing.join(', ')}`;
          return outcome;
        }
      }
      const secrets = (params.secretValues ?? []).filter(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      );

      // ── Additive per-message delivery receipt (Wave 2 — DELIVERY-STATUS-REPORTING-SCOPE.md) ──
      // Create a MessageDeliveryReceipt QUEUED FIRST with a generated crqid, then pass {crqid} to
      // sendWhatsappTemplate so MSG91 echoes it back on the outbound-report webhook → the shared
      // MessageDeliveryStatusService correlates the callback to this receipt. BEST-EFFORT + billing-
      // safe, mirroring the SMS leg in push-delivery.worker: a receipt-write failure NEVER stops the
      // send (it still fires unchanged, with no crqid, if the receipt can't be written), and a billed
      // send is never left FAILED (the receipt is flipped SENT before the catch can run, and the
      // FAILED flip is guarded on status:'QUEUED'). Runs AFTER the caller's tx commit (unchanged).
      const receipt = await this.createWhatsappReceipt(
        params.clientId,
        params.eventKey,
        phone,
      );
      try {
        // crqid is passed ONLY when a receipt exists — a no-receipt call stays byte-identical to the
        // prior 3-arg send (so a pre-migration env / a receipt-write failure changes nothing).
        // Destructure defensively (`?? {}`) so a mock/return with no object never throws.
        const sendRes = receipt
          ? await this.msg91.sendWhatsappTemplate(phone, cfg.whatsappTemplate, orderedWhatsapp, {
              crqid: receipt.crqid,
              ...(secrets.length ? { secretValues: secrets } : {}),
            })
          : secrets.length
            ? await this.msg91.sendWhatsappTemplate(phone, cfg.whatsappTemplate, orderedWhatsapp, {
                secretValues: secrets,
              })
            : await this.msg91.sendWhatsappTemplate(phone, cfg.whatsappTemplate, orderedWhatsapp);
        const requestId = (sendRes ?? {}).requestId ?? null;
        outcome.whatsapp = 'SENT';
        // Send SUCCEEDED (billed). Flip QUEUED→SENT (best-effort, guarded, never throws) so a billed
        // message's receipt can never be downgraded to FAILED by the catch below.
        await this.markWhatsappReceiptSent(receipt, requestId);
      } catch (e) {
        // Non-critical: a WhatsApp delivery failure must NEVER fail the caller's domain path.
        // Scrubbed: a provider error can echo the template values back (a voucher code / PIN).
        const reason = scrubSecrets(String(e), secrets);
        this.logger.warn(
          `[notifications] WhatsApp send failed for ${params.userId} (${params.eventKey}, template ${cfg.whatsappTemplate}): ${reason}`,
        );
        // Guarded (QUEUED-only): only an UNBILLED send (the send itself threw, receipt still QUEUED)
        // flips to FAILED. A billed send is already SENT → no-op → never downgraded.
        await this.markWhatsappReceiptFailed(receipt, reason);
        // Only an UNBILLED send reaches here as FAILED (a throw after a successful send keeps 'SENT').
        if (outcome.whatsapp !== 'SENT') {
          outcome.whatsapp = 'FAILED';
          outcome.whatsappError = reason.slice(0, 500);
          outcome.whatsappFailure =
            e instanceof Msg91SendError ? { kind: e.kind, status: e.status } : { kind: 'UNKNOWN', status: null };
        }
      }
    }
    return outcome;
  }

  /**
   * Which PAID channels a tenant's config would use for an event right now (no phone check) — for an honest
   * "sending WhatsApp messages…" label. Never throws: an unreadable config → [] with `error`.
   */
  async paidChannelsFor(clientId: string, eventKey: EventKey): Promise<{ channels: ('WHATSAPP' | 'SMS')[]; error?: string }> {
    if (!this.templates) return { channels: [], error: 'Notification settings service unavailable' };
    try {
      const cfg = await this.templates.getChannelConfig(clientId, eventKey);
      const channels: ('WHATSAPP' | 'SMS')[] = [];
      if ((cfg.masterWhatsapp || eventKey === 'VOUCHER_ISSUED') && (cfg.mode === 'WHATSAPP' || cfg.mode === 'BOTH') && cfg.whatsappTemplate) channels.push('WHATSAPP');
      if (cfg.masterSms && (cfg.mode === 'SMS' || cfg.mode === 'BOTH') && cfg.smsTemplateId) channels.push('SMS');
      return { channels };
    } catch (e) {
      return { channels: [], error: String(e).slice(0, 200) };
    }
  }

  /**
   * A DIRECT, receipt-tracked transactional WhatsApp to a bare phone number that is NOT a login user
   * (Voucher Dispersal recipients). Same receipt mechanics as the WhatsApp leg of
   * notifyUserWithChannels (receipt QUEUED first with a crqid → send → SENT / FAILED, billing-safe), but
   * the caller names the template + ordered body values and gets the outcome back so it can be shown
   * per recipient. No bell / push / SMS legs, no per-tenant channel config (the caller decides).
   *
   * `clientId` scopes the receipt for the per-tenant delivery report and must be non-empty.
   * `secretValues` (e.g. the voucher code) are scrubbed from the stored/logged/returned failure reason.
   * NEVER throws. `receiptId` is null when tracking is off (DELIVERY_RECEIPTS_ENABLED !== 'true') or
   * the receipt could not be written — the send still fires.
   */
  async sendTrackedWhatsappTemplate(params: {
    clientId: string;
    eventKey: string;
    phone: string;
    templateName: string;
    bodyValues: string[];
    secretValues?: (string | null | undefined)[];
  }): Promise<{ receiptId: string | null; requestId: string | null; error: string | null }> {
    const secrets = (params.secretValues ?? []).filter(
      (v): v is string => typeof v === 'string' && v.trim() !== '',
    );
    const receipt = await this.createWhatsappReceipt(params.clientId, params.eventKey, params.phone);
    try {
      const sendRes = await this.msg91.sendWhatsappTemplate(params.phone, params.templateName, params.bodyValues, {
        ...(receipt ? { crqid: receipt.crqid } : {}),
        ...(secrets.length ? { secretValues: secrets } : {}),
      });
      const requestId = (sendRes ?? {}).requestId ?? null;
      await this.markWhatsappReceiptSent(receipt, requestId);
      return { receiptId: receipt?.id ?? null, requestId, error: null };
    } catch (e) {
      const reason = scrubSecrets(String(e), secrets);
      this.logger.warn(
        `[notifications] tracked WhatsApp send failed (${params.eventKey}, template ${params.templateName}, ••••${params.phone.slice(-4)}): ${reason}`,
      );
      await this.markWhatsappReceiptFailed(receipt, reason);
      return { receiptId: receipt?.id ?? null, requestId: null, error: reason.slice(0, 500) };
    }
  }

  /**
   * Create the additive MessageDeliveryReceipt (channel WHATSAPP, status QUEUED) for a to-be-sent
   * transactional WhatsApp. Returns `{ id, crqid }` or null when a receipt can't be written —
   * BEST-EFFORT: this must never break the send, so every failure (pre-migration table, transient DB
   * error) is swallowed with a log and returns null (the send then proceeds without a crqid, and
   * delivery tracking simply degrades for that one message).
   *
   * The crqid is the correlation key echoed back by MSG91 on the outbound-report webhook. It must be
   * alphanumeric + hyphen-free (MSG91 CRQID constraint): 32 hex chars from Node's built-in `crypto`
   * — NO external dependency (a new npm dep here would pass gates but crash at container boot).
   */
  private async createWhatsappReceipt(
    clientId: string,
    eventKey: string,
    recipientPhone: string,
  ): Promise<{ id: string; crqid: string } | null> {
    // M2 dormancy gate — the ENTIRE delivery-receipt feature (all three producers) is OFF unless
    // DELIVERY_RECEIPTS_ENABLED === 'true'. Returning null here makes the transactional-WhatsApp leg
    // byte-identical to pre-feature behaviour: the 3-arg send fires with NO crqid and NO receipt row
    // is written, so on a live-WhatsApp tenant (Deoleo post-cutover) receipts can't accumulate stuck
    // at SENT while the CONSUME side (webhook/reconcile/retention) is still off by default.
    // Go-live = set DELIVERY_RECEIPTS_ENABLED=true + NOTIFICATIONS_STATUS_SECRET +
    // NOTIFICATIONS_RETENTION_ENABLED=true, and wire the MSG91 callbacks.
    if (process.env.DELIVERY_RECEIPTS_ENABLED !== 'true') return null;
    // Parity with the SMS leg (push-delivery.worker): never write an unscoped receipt — an empty
    // clientId would mis-scope the row in the per-tenant (D4) delivery report.
    if (!clientId?.trim()) return null;
    const crqid = randomBytes(16).toString('hex');
    try {
      return await this.prisma.messageDeliveryReceipt.create({
        data: {
          clientId,
          channel: 'WHATSAPP',
          crqid,
          eventKey,
          recipientPhone,
          status: 'QUEUED',
        },
        select: { id: true, crqid: true },
      });
    } catch (e) {
      this.logger.warn(`[notifications] WhatsApp delivery-receipt create skipped: ${e}`);
      return null;
    }
  }

  /**
   * Flip a receipt QUEUED→SENT (guarded on status:'QUEUED' so it's idempotent and can never be
   * downgraded from a terminal state later). BEST-EFFORT + billing-safe: a billed send must persist
   * SENT if at all possible, so we NEVER throw and NEVER write FAILED here — a total failure logs.
   */
  private async markWhatsappReceiptSent(
    receipt: { id: string } | null,
    requestId: string | null,
  ): Promise<void> {
    if (!receipt) return;
    try {
      await this.prisma.messageDeliveryReceipt.updateMany({
        where: { id: receipt.id, status: 'QUEUED' },
        data: { status: 'SENT', sentAt: new Date(), msg91RequestId: requestId ?? undefined },
      });
    } catch (e) {
      this.logger.warn(
        `[notifications] WhatsApp receipt ${receipt.id} SENT write failed (left non-FAILED to avoid a false failure on a billed send): ${e}`,
      );
    }
  }

  /**
   * Flip a receipt QUEUED→FAILED (guarded on status:'QUEUED'). Only ever applies to a receipt that
   * was never marked SENT — i.e. the send genuinely threw (unbilled). A receipt already SENT (billed
   * message) does NOT match the guard, so a billed message's receipt is never downgraded to FAILED.
   */
  private async markWhatsappReceiptFailed(
    receipt: { id: string } | null,
    reason: string,
  ): Promise<void> {
    if (!receipt) return;
    try {
      await this.prisma.messageDeliveryReceipt.updateMany({
        where: { id: receipt.id, status: 'QUEUED' },
        data: { status: 'FAILED', failureReason: reason.slice(0, 500) },
      });
    } catch (e) {
      this.logger.warn(`[notifications] WhatsApp receipt ${receipt.id} FAILED write failed: ${e}`);
    }
  }

  /**
   * A WhatsApp leg that was deliberately NOT sent (invalid override / missing override value): log at
   * ERROR (tenant, event, template, reason) and — through the same receipt mechanism a failed send uses
   * — write a FAILED MessageDeliveryReceipt so it shows in the delivery report. The receipt is subject to
   * the same DELIVERY_RECEIPTS_ENABLED dormancy gate (off ⇒ log only). Never throws.
   */
  private async recordBlockedWhatsapp(
    params: NotifyUserWithChannelsParams,
    phone: string,
    template: string,
    reason: string,
  ): Promise<void> {
    this.logger.error(
      `[notifications] WhatsApp NOT sent for ${params.userId} (tenant "${params.clientId}", ${params.eventKey}, template ${template}): ${reason}`,
    );
    const receipt = await this.createWhatsappReceipt(params.clientId, params.eventKey, phone);
    await this.markWhatsappReceiptFailed(receipt, `NOT SENT: ${reason}`);
  }

  /** Map an ordered contract of variable NAMES to a named { name: value } object for the SMS row. */
  private mapNamedVars(
    names: string[],
    vars: Record<string, string | number | null | undefined> | undefined,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of names) out[name] = this.varToString(vars?.[name]);
    return out;
  }

  /** Coerce a single variable value to a template string ('' for null/undefined). */
  private varToString(v: string | number | null | undefined): string {
    return v === null || v === undefined ? '' : String(v);
  }

  /** Coerce every value of a named vars map to a string (for the IN_APP/PUSH variables blob). */
  private stringifyVars(
    vars: Record<string, string | number | null | undefined>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(vars)) out[k] = this.varToString(v);
    return out;
  }

  // ─── Bell feed (Phase 1) ──────────────────────────────────────────────────────

  /**
   * Page a user's IN_APP feed, newest first. Keyset pagination on (createdAt DESC, id
   * DESC) — stable under inserts. `nextCursor` is null when the page is the last one.
   */
  async listFeed(userId: string, cursor: string | undefined, limit: number): Promise<FeedPage> {
    const take = this.clampLimit(limit);
    const decoded = this.decodeCursor(cursor);

    const rows = await this.prisma.notificationQueue.findMany({
      where: {
        userId,
        channel: 'IN_APP',
        ...(decoded
          ? {
              OR: [
                { createdAt: { lt: decoded.createdAt } },
                { createdAt: decoded.createdAt, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1, // one extra row tells us whether another page exists
      select: { id: true, subject: true, body: true, variables: true, createdAt: true, readAt: true },
    });

    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const last = page[page.length - 1];

    return {
      items: page.map((r) => ({
        id: r.id,
        subject: r.subject,
        body: r.body,
        url: this.extractUrl(r.variables),
        createdAt: r.createdAt,
        readAt: r.readAt,
      })),
      nextCursor: hasMore && last ? this.encodeCursor(last.createdAt, last.id) : null,
    };
  }

  /** Count a user's unread IN_APP rows. */
  async unreadCount(userId: string): Promise<{ count: number }> {
    const count = await this.prisma.notificationQueue.count({
      where: { userId, channel: 'IN_APP', readAt: null },
    });
    return { count };
  }

  /**
   * Mark one IN_APP row read, scoped to the owner. 404 if the row does not exist or
   * belongs to another user (ownership isolation). Idempotent: an already-read row
   * keeps its original readAt and is returned unchanged.
   */
  async markRead(userId: string, id: string): Promise<{ id: string; readAt: Date }> {
    const row = await this.prisma.notificationQueue.findFirst({
      where: { id, userId, channel: 'IN_APP' },
      select: { id: true, readAt: true },
    });
    if (!row) throw new NotFoundException('Notification not found');
    if (row.readAt) return { id: row.id, readAt: row.readAt };

    const updated = await this.prisma.notificationQueue.update({
      where: { id: row.id },
      data: { readAt: new Date() },
      select: { id: true, readAt: true },
    });
    return { id: updated.id, readAt: updated.readAt as Date };
  }

  /** Mark ALL of a user's unread IN_APP rows read. Returns how many rows flipped. */
  async markAllRead(userId: string): Promise<{ updated: number }> {
    const res = await this.prisma.notificationQueue.updateMany({
      where: { userId, channel: 'IN_APP', readAt: null },
      data: { readAt: new Date() },
    });
    return { updated: res.count };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────────

  /** Merge caller variables with an optional deep-link url; undefined when empty. */
  private mergeVariables(
    variables: Record<string, unknown> | undefined,
    url: string | undefined,
  ): Record<string, unknown> | undefined {
    const merged = { ...(variables ?? {}), ...(url ? { url } : {}) };
    return Object.keys(merged).length ? merged : undefined;
  }

  /** Pull an optional deep-link `url` out of the stored variables JSON. */
  private extractUrl(variables: unknown): string | null {
    if (variables && typeof variables === 'object' && 'url' in variables) {
      const url = (variables as { url?: unknown }).url;
      if (typeof url === 'string') return url;
    }
    return null;
  }

  private clampLimit(limit: number | undefined): number {
    if (!limit || !Number.isFinite(limit) || limit < 1) return FEED_DEFAULT_LIMIT;
    return Math.min(Math.floor(limit), FEED_MAX_LIMIT);
  }

  /** Cursor = base64url("<ISO createdAt>|<id>"). Opaque to the client. */
  private encodeCursor(createdAt: Date, id: string): string {
    return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
  }

  private decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
    if (!cursor) return null;
    try {
      const raw = Buffer.from(cursor, 'base64url').toString('utf8');
      const sep = raw.indexOf('|');
      if (sep < 0) return null;
      const createdAt = new Date(raw.slice(0, sep));
      const id = raw.slice(sep + 1);
      if (Number.isNaN(createdAt.getTime()) || !id) return null;
      return { createdAt, id };
    } catch {
      return null; // a malformed cursor pages from the top rather than 500ing
    }
  }
}
