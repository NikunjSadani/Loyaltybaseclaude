import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { isFixedOtpAllowed } from '../common/fixed-otp';
import { scrubSecrets } from './scrub-secrets';

/** Reason used when MSG91 answers with a body that isn't JSON (an HTML error page, a proxy page…). */
/** sendEmail outcome — see sendEmail's doc. Addresses lowercased. */
export interface SendEmailResult {
  skipped: boolean;
  accepted: string[];
  rejected: string[];
}

/**
 * Thrown by sendEmail on an SMTP failure (message unchanged for existing callers). `deliveryAmbiguous` = the connection
 * was lost AFTER the DATA command (timeout / socket error), so the relay MAY have accepted the message — a caller must
 * not auto-resend. False = definitely not handed over (or explicitly refused).
 */
export class EmailSendError extends Error {
  constructor(message: string, readonly deliveryAmbiguous: boolean, readonly smtpCode?: string) {
    super(message);
    this.name = 'EmailSendError';
  }
}

/** A file attached to an email sent by Msg91Service.sendEmail (passed to nodemailer unchanged). */
export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

/**
 * Why a WhatsApp template send failed — carried on the thrown error (message text unchanged) so a caller that may
 * RETRY can tell a certain non-send from an ambiguous one:
 *   - TIMEOUT          no answer within 10 s — MSG91 may have accepted it (AMBIGUOUS: never auto-retry);
 *   - TRANSPORT_REFUSED connection refused / DNS / unreachable — the request never reached MSG91 (certain non-send);
 *   - TRANSPORT_OTHER  the connection broke mid-request (reset / closed) — AMBIGUOUS;
 *   - HTTP             MSG91 answered with a non-2xx status (`status` set) — not accepted;
 *   - PROVIDER         HTTP 2xx with {type:'error'} — MSG91 rejected it (not accepted);
 *   - UNREADABLE       HTTP 2xx whose body is not JSON — it may have been accepted (AMBIGUOUS).
 */
export type Msg91FailureKind = 'TIMEOUT' | 'TRANSPORT_REFUSED' | 'TRANSPORT_OTHER' | 'HTTP' | 'PROVIDER' | 'UNREADABLE';
export class Msg91SendError extends Error {
  constructor(message: string, readonly kind: Msg91FailureKind, readonly status: number | null = null) {
    super(message);
    this.name = 'Msg91SendError';
  }
}
const REFUSED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
/** The network error code of a failed fetch (undici puts it on `cause`). */
function transportCode(e: unknown): string | null {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' ? code : null;
}

export const msg91NonJsonReason =(status: number) => `MSG91 returned a non-JSON response (HTTP ${status})`;

/**
 * Parse an MSG91 response body. A non-JSON body is mapped to an error-shaped object carrying a
 * GENERIC reason — never the parser's message, which embeds a snippet of the body (and a provider
 * body can echo template values such as a voucher code / PIN).
 */
async function readMsg91Json(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return { type: 'error', message: msg91NonJsonReason(res.status) };
  }
}

/**
 * Shared MSG91 OTP provider. Sends OTPs synchronously via the MSG91 v5 OTP API.
 * Logic is byte-identical to the original AuthService.sendViaMSG91 — same dev
 * bypasses (FIXED_OTP, missing authKey) and the same "HTTP 200 + {type:'error'}"
 * failure check. Used by AuthService (login) and RewardsService (redemption OTP).
 */
@Injectable()
export class Msg91Service {
  private readonly logger = new Logger(Msg91Service.name);

  constructor(private readonly config: ConfigService) {}

  /**
   * True iff MSG91 is wired in this environment (MSG91_AUTH_KEY set). Every send path
   * above treats a missing auth key as the DEV bypass (log + no-op), so a caller that
   * wants to REPORT dormancy rather than silently no-op (e.g. the scheme "send a test
   * WhatsApp" admin flow) can gate on this first. `.trim()` mirrors the auth-key reads
   * above (a BOM/whitespace-only value is treated as unconfigured).
   */
  isWhatsappConfigured(): boolean {
    return !!this.config.get<string>('MSG91_AUTH_KEY')?.trim();
  }

  /**
   * @returns `{ requestId }` — MSG91's returned OTP request id (the ~24-char handle used by the
   *   OTP delivery-status query API / callback). Best-effort: null when the FIXED_OTP or
   *   missing-authKey DEV bypass fires, or when the response body carries no id. Send behaviour
   *   is UNCHANGED — existing callers (AuthService, RewardsService) ignore the return value, so
   *   this is backward-compatible (additive). See DELIVERY-STATUS-REPORTING-SCOPE.md §6 (D1).
   */
  async sendOtp(
    phone: string,
    otp: string,
    channel: 'SMS' | 'WHATSAPP' = 'SMS',
    templateId?: string,
  ): Promise<{ requestId: string | null }> {
    // `.trim()` defends against secrets saved with a leading UTF-8 BOM (U+FEFF) or
    // stray whitespace/newline — a BOM on MSG91_AUTH_KEY made `fetch` throw a
    // ByteString error ("character … value 65279") when set as the authkey header.
    const authKey    = this.config.get<string>('MSG91_AUTH_KEY')?.trim();
    // Per-tenant, per-purpose template override: use the caller-supplied templateId when
    // it's a non-empty string, else fall back to the global env template (prior behaviour,
    // so platform + unconfigured tenants are byte-identical to before).
    const override   = templateId?.trim();
    const resolvedTemplateId = override || this.config.get<string>('MSG91_OTP_TEMPLATE_ID')?.trim();
    // FIXED_OTP is a dev/staging convenience only, gated by isFixedOtpAllowed (non-prod
    // NODE_ENV, or an explicit ALLOW_FIXED_OTP opt-in; always refused on the prod DB). On
    // prod we fall through to the real MSG91 call so a stray env var can't suppress real SMS.
    const fixedOtp = isFixedOtpAllowed() ? this.config.get<string>('FIXED_OTP') : undefined;

    // FIXED_OTP mode — skip MSG91, log OTP to console (dev/staging only)
    if (fixedOtp) {
      this.logger.warn(`[FIXED_OTP MODE] OTP for ${phone} is always: ${fixedOtp} — MSG91 not called`);
      return { requestId: null };
    }

    if (!authKey) {
      this.logger.warn(`[DEV] MSG91 not configured — OTP for ${phone}: ${otp}`);
      return { requestId: null };
    }

    // MSG91 OTP API v5 — authkey goes in the header, not the body.
    // Sender ID is configured on the template inside the MSG91 dashboard,
    // so it is NOT passed here. Both SMS and WhatsApp use the same endpoint;
    // routing is determined by the template type registered in MSG91.
    const url  = 'https://control.msg91.com/api/v5/otp';
    const body = { template_id: resolvedTemplateId, mobile: `91${phone}`, otp };

    // Never hang the OTP request on an unresponsive MSG91 (e.g. egress/IP-whitelist issues):
    // a 10s timeout makes the send fail fast with a clear error instead of an endless spinner.
    let res: Response;
    try {
      res = await fetch(url, {
        method:  'POST',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
        signal:  AbortSignal.timeout(10_000),
      });
    } catch (e) {
      const reason = (e as Error)?.name === 'TimeoutError'
        ? 'MSG91 did not respond within 10s (timeout — check MSG91 IP whitelisting / egress)'
        : String(e);
      this.logger.error(`MSG91 OTP request failed for ${phone} (${channel}): ${reason}`);
      throw new Error(`Failed to send OTP via ${channel}: ${reason}`);
    }

    // MSG91 can return HTTP 200 with {"type":"error"} — check the body too.
    // ⚠️ RUNTIME-VERIFY (requestId): the MSG91 v5 OTP API returns a request id in the response
    // body; the exact field name varies across docs (`request_id` / `requestId`, sometimes the
    // ~24-char handle is carried in `message` on the success body). We read the common shapes and
    // store whatever is present. Best-effort correlation aid — null if absent (never affects send).
    const json = (await readMsg91Json(res)) as {
      type?: string;
      /** Usually a string, but a provider can send an object / array / null — scrub handles any. */
      message?: unknown;
      request_id?: string;
      requestId?: string;
      data?: { request_id?: string; requestId?: string };
    };
    if (!res.ok || json?.type === 'error') {
      const reason = json?.message ?? `HTTP ${res.status}`;
      this.logger.error(`MSG91 OTP failed for ${phone} (${channel}): ${reason}`);
      throw new Error(`Failed to send OTP via ${channel}: ${reason}`);
    }

    // On the OTP success body MSG91 echoes the request id in `message` (a bare ~24-char handle).
    // Only treat `message` as an id when it is NOT the human "success" string — hence the
    // request_id/requestId/data.* fields take precedence, and `message` is the last-resort source.
    const requestId =
      json.request_id ??
      json.requestId ??
      json.data?.request_id ??
      json.data?.requestId ??
      (typeof json.message === 'string' && /^[A-Za-z0-9]{20,}$/.test(json.message.trim())
        ? json.message.trim()
        : null);
    return { requestId };
  }

  /**
   * Send a WhatsApp TEMPLATE message via the MSG91 v5 bulk WhatsApp API.
   *
   * Mirrors sendOtp's conventions exactly:
   *   - authkey from MSG91_AUTH_KEY (.trim() — defends against a BOM/whitespace
   *     that would make `fetch` throw a ByteString error on the header).
   *   - DEV bypass: when no authKey is configured (non-prod without MSG91) we LOG
   *     and RETURN so a tenant without MSG91 wiring never errors. (Unlike sendOtp
   *     there is no FIXED_OTP analogue — a template message has no code to fake —
   *     so the only bypass is the missing-authKey one.)
   *   - 10s AbortSignal timeout → fail fast with a clear error, never an endless hang.
   *   - "HTTP 200 + {type:'error'}" body check → throw on the MSG91-reported failure.
   *
   * @param phone        the recipient's 10-digit mobile (country code is prepended → `91<phone>`)
   * @param templateName the MSG91-registered template name (e.g. 'deoleo_kyc_approval')
   * @param bodyValues   ordered body variables → mapped to body_1, body_2, … in template order
   * @param opts         optional per-message extras:
   *   - `crqid`        a client reference id ECHOED back on the "On Outbound Report Received"
   *                    webhook → the correlation key the WhatsApp Broadcasts module uses to map
   *                    a status callback back to its recipient row. See the ⚠️ RUNTIME-VERIFY
   *                    note below on the exact field placement + response field name.
   *   - `languageCode` template language code (defaults to 'en'); a template registered in
   *                    another language must send its own code or MSG91 rejects the send.
   * @returns `{ requestId }` — MSG91's returned bulk request id (best-effort; null when the
   *   DEV bypass fires, the recipient is skipped, or the response carries no id). Existing
   *   callers (scheme broadcast) ignore the return value, so this is backward-compatible.
   */
  async sendWhatsappTemplate(
    phone: string,
    templateName: string,
    bodyValues: string[],
    opts?: { crqid?: string; languageCode?: string; secretValues?: string[] },
  ): Promise<{ requestId: string | null }> {
    // A provider error can echo template values back — scrub caller-flagged secrets (a voucher
    // code / PIN) from the logged + thrown reason: ANY match withholds the whole reason. Accepts any
    // value (a provider `message` may be an object / null). No secrets → text unchanged.
    const scrub = (t: unknown) => scrubSecrets(t, opts?.secretValues);
    const authKey = this.config.get<string>('MSG91_AUTH_KEY')?.trim();
    // The integrated WhatsApp number registered with MSG91 for this platform.
    // Configurable via MSG91_WHATSAPP_NUMBER; defaults to the Deoleo-integrated number.
    const integratedNumber =
      this.config.get<string>('MSG91_WHATSAPP_NUMBER')?.trim() || '917003202293';
    const languageCode = opts?.languageCode?.trim() || 'en';

    // DEV bypass — same shape as sendOtp's missing-authKey path: a non-prod env
    // without MSG91 configured logs and returns instead of throwing.
    if (!authKey) {
      // PII: never log the full recipient or the body values (owner name / outlet / form-field
      // values ride in bodyValues). Mask to the last 4 and record only the variable COUNT.
      this.logger.warn(
        `[DEV] MSG91 not configured — WhatsApp template "${templateName}" for ••••${phone.slice(-4)} not sent (${bodyValues.length} vars)`,
      );
      return { requestId: null };
    }

    // Recipient sanity guard: the body prepends `91` (country code), so the caller
    // must pass a bare 10-digit mobile. A malformed value (already-prefixed, +91…,
    // non-numeric, legacy import) would double-prefix into an invalid WhatsApp number
    // — drop it with a log rather than send to a bad address. No-op, never throws.
    if (!/^\d{10}$/.test(phone)) {
      this.logger.warn(
        `WhatsApp template "${templateName}" skipped — recipient is not a bare 10-digit mobile.`,
      );
      return { requestId: null };
    }

    // MSG91 v5 bulk WhatsApp outbound — template message. The payload is built in
    // ONE place (below) for readability; field names mirror the MSG91 docs so the
    // orchestrator can runtime-verify / tweak against the real API in one spot.
    //
    // ⚠️ RUNTIME-VERIFY (crqid): per the MSG91 v5 WhatsApp docs a client reference id
    // is carried on the per-recipient `to_and_components[]` entry as `crqid`, and is
    // echoed back on the "On Outbound Report Received" webhook. The exact key spelling
    // (`crqid`) + placement is per the current MSG91 docs — confirm against a real send +
    // a real webhook payload on staging. The Broadcasts webhook falls back to matching on
    // the returned requestId if the crqid echo differs, so a mismatch degrades gracefully.
    const to_and_component: Record<string, unknown> = {
      to: [`91${phone}`],
      components: Object.fromEntries(
        bodyValues.map((value, i) => [`body_${i + 1}`, { type: 'text', value }]),
      ),
    };
    if (opts?.crqid) to_and_component.crqid = opts.crqid;

    const url =
      'https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/';
    const body = {
      integrated_number: integratedNumber,
      content_type: 'template',
      payload: {
        messaging_product: 'whatsapp',
        type: 'template',
        template: {
          name: templateName,
          language: { code: languageCode, policy: 'deterministic' },
          to_and_components: [to_and_component],
        },
      },
    };

    // Never hang the request on an unresponsive MSG91 — 10s timeout, then fail fast.
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      const reason =
        (e as Error)?.name === 'TimeoutError'
          ? 'MSG91 did not respond within 10s (timeout — check MSG91 IP whitelisting / egress)'
          : scrub(e);
      this.logger.error(
        `MSG91 WhatsApp template "${templateName}" request failed for ••••${phone.slice(-4)}: ${reason}`,
      );
      const kind: Msg91FailureKind =
        (e as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : REFUSED_CODES.has(transportCode(e) ?? '') ? 'TRANSPORT_REFUSED' : 'TRANSPORT_OTHER';
      throw new Msg91SendError(`Failed to send WhatsApp template ${templateName}: ${reason}`, kind);
    }

    // MSG91 can return HTTP 200 with {"type":"error"} — check the body too.
    // ⚠️ RUNTIME-VERIFY (requestId): MSG91 returns the bulk request id in the response
    // body; the exact field name varies across docs (`request_id` / `requestId`, sometimes
    // nested under `data`). We read the common shapes and store whatever is present. This
    // is a best-effort correlation aid — the primary key is the crqid echoed on the webhook.
    const json = (await readMsg91Json(res)) as {
      type?: string;
      /** Usually a string, but a provider can send an object / array / null — scrub handles any. */
      message?: unknown;
      request_id?: string;
      requestId?: string;
      data?: { request_id?: string; requestId?: string };
    };
    if (!res.ok || json?.type === 'error') {
      const reason = scrub(json?.message ?? `HTTP ${res.status}`) || `HTTP ${res.status}`;
      this.logger.error(
        `MSG91 WhatsApp template "${templateName}" failed for ••••${phone.slice(-4)}: ${reason}`,
      );
      throw new Msg91SendError(
        `Failed to send WhatsApp template ${templateName}: ${reason}`,
        !res.ok ? 'HTTP' : json?.message === msg91NonJsonReason(res.status) ? 'UNREADABLE' : 'PROVIDER',
        res.ok ? null : res.status,
      );
    }

    const requestId =
      json.request_id ??
      json.requestId ??
      json.data?.request_id ??
      json.data?.requestId ??
      null;
    // Positive audit trail for a successful send — the success path was previously SILENT,
    // so a fired scheme confirmation (or any WhatsApp template) left NO log at all. Mirrors
    // the SMTP-success LOG line and is symmetric with the error/DEV-bypass/guard paths above,
    // so every WhatsApp send now leaves exactly one line. PII-safe: masked recipient + the
    // variable COUNT only (never the body values — they carry owner name / outlet / form-field
    // data) + the MSG91 request id for webhook correlation.
    this.logger.log(
      `MSG91 WhatsApp template "${templateName}" sent to ••••${phone.slice(-4)} (${bodyValues.length} vars${requestId ? `, req ${requestId}` : ''})`,
    );
    return { requestId };
  }

  /**
   * Fallback status reconcile — query the MSG91 "status by requestID" API for a single
   * request id and return a coarse terminal/derived status. Used by the WhatsApp
   * Broadcasts fallback poll to catch recipients whose outbound-report webhook was
   * missed. FAIL-SAFE: never throws — returns `null` on any error / DEV-bypass / an
   * unrecognised body, so a reconcile pass can never crash the scheduler.
   *
   * ⚠️ RUNTIME-VERIFY: the MSG91 report/analytics-by-requestID endpoint URL + response
   * shape are per the current MSG91 v5 docs and MUST be confirmed against a real call on
   * staging. Implemented to the best-documented shape; wrong shape → null (no false
   * status flips), so this is safe to ship dormant behind the poll's gate.
   */
  async getWhatsappStatusByRequestId(
    requestId: string,
  ): Promise<{ status: string; raw: unknown } | null> {
    const authKey = this.config.get<string>('MSG91_AUTH_KEY')?.trim();
    if (!authKey || !requestId) return null;

    const base =
      this.config.get<string>('MSG91_WHATSAPP_REPORT_URL')?.trim() ||
      'https://control.msg91.com/api/v5/whatsapp/report/';
    const url = `${base}${encodeURIComponent(requestId)}`;

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const json = (await readMsg91Json(res)) as {
        type?: string;
        status?: string;
        data?: { status?: string };
      };
      if (json?.type === 'error') return null;
      const status = json.status ?? json.data?.status;
      if (typeof status !== 'string' || status.trim() === '') return null;
      return { status, raw: json };
    } catch (e) {
      this.logger.warn(
        `MSG91 WhatsApp status-by-requestId reconcile failed for ${requestId}: ${e}`,
      );
      return null;
    }
  }

  /**
   * Fallback status reconcile for SMS — query the MSG91 "status by requestID" API for a single
   * FLOW/bulk request id and return a coarse terminal/derived status. Used by the transactional
   * delivery-status reconcile poll to catch SMS receipts whose DLR webhook was missed. FAIL-SAFE:
   * never throws — returns `null` on any error / DEV-bypass / an unrecognised body, so a reconcile
   * pass can never crash the scheduler or produce a false status flip.
   *
   * ⚠️ RUNTIME-VERIFY: the MSG91 SMS report/analytics-by-requestID endpoint URL + response shape
   * are per the current MSG91 v5 docs and MUST be confirmed against a real call on staging. The SMS
   * report path may differ from the WhatsApp one (a distinct URL and/or a per-recipient array with a
   * DLR code rather than a single `status`). Implemented to the best-documented shape and fully
   * env-overridable via MSG91_SMS_REPORT_URL; a wrong/unknown shape → null (no false flips), so this
   * is safe to ship dormant behind the poll's gate. DO NOT trust the URL below until verified.
   */
  async getSmsStatusByRequestId(
    requestId: string,
  ): Promise<{ status: string; raw: unknown } | null> {
    const authKey = this.config.get<string>('MSG91_AUTH_KEY')?.trim();
    if (!authKey || !requestId) return null;

    // ⚠️ RUNTIME-VERIFY: placeholder URL — confirm the real SMS report-by-requestId endpoint before
    // relying on the reconcile. Kept env-overridable so it can be corrected without a code change.
    const base =
      this.config.get<string>('MSG91_SMS_REPORT_URL')?.trim() ||
      'https://control.msg91.com/api/v5/report/';
    const url = `${base}${encodeURIComponent(requestId)}`;

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const json = (await readMsg91Json(res)) as {
        type?: string;
        status?: string;
        data?: { status?: string } | Array<{ status?: string }>;
      };
      if (json?.type === 'error') return null;
      // Tolerate a top-level status, a nested data.status, or a first-element array status.
      const status =
        json.status ??
        (Array.isArray(json.data) ? json.data[0]?.status : json.data?.status);
      if (typeof status !== 'string' || status.trim() === '') return null;
      return { status, raw: json };
    } catch (e) {
      this.logger.warn(`MSG91 SMS status-by-requestId reconcile failed for ${requestId}: ${e}`);
      return null;
    }
  }

  /**
   * Send a transactional SMS via the MSG91 v5 FLOW API (DLT-registered template).
   *
   * Mirrors sendOtp's conventions EXACTLY:
   *   - authkey from MSG91_AUTH_KEY (.trim() — defends against a BOM/whitespace that
   *     would make `fetch` throw a ByteString error when set as the header).
   *   - DEV bypass: when no authKey is configured (non-prod without MSG91) we LOG and
   *     RETURN so a tenant without MSG91 wiring never errors. (There is no FIXED_OTP
   *     analogue — a transactional SMS has no code to fake — so the missing-authKey
   *     bypass is the only one.)
   *   - 10s AbortSignal timeout → fail fast with a clear error, never an endless hang.
   *   - "HTTP 200 + {type:'error'}" body check → throw on the MSG91-reported failure.
   *   - Bare-10-digit recipient guard (mirrors sendWhatsappTemplate): the body prepends
   *     `91`, so a malformed number is dropped with a log rather than double-prefixed.
   *
   * MSG91 v5 FLOW request shape (control.msg91.com/api/v5/flow/):
   *   body { template_id, recipients: [{ mobiles: '91'+phone, <VAR>: <value>, … }] }
   * The per-recipient object carries `mobiles` plus the DLT template's NAMED variables
   * (spread from `variables`). ⚠️ RUNTIME-VERIFY the exact variable KEY NAMES against the
   * DLT template registered in MSG91 — they must match the template's `##VAR##` names.
   *
   * @param phone     recipient's bare 10-digit mobile (country code prepended → `91<phone>`)
   * @param templateId the MSG91 flow/DLT template id
   * @param variables the template's named variables → spread into the recipient object
   * @param opts      optional per-message extras:
   *   - `crqid`      a client reference id sent on the FLOW recipient and ECHOED back on the SMS
   *                  DLR webhook → the correlation key the delivery-status ingestion uses to map a
   *                  DLR callback back to its MessageDeliveryReceipt row. See the ⚠️ RUNTIME-VERIFY
   *                  note below on the exact field placement + spelling.
   * @returns `{ requestId }` — MSG91's returned FLOW/bulk request id (best-effort; null when the
   *   DEV bypass fires, the recipient is skipped, or the response carries no id). Existing callers
   *   ignore the return value, so this is backward-compatible (additive).
   */
  async sendSms(
    phone: string,
    templateId: string,
    variables: Record<string, string> = {},
    opts?: { crqid?: string; secretValues?: string[] },
  ): Promise<{ requestId: string | null }> {
    const authKey = this.config.get<string>('MSG91_AUTH_KEY')?.trim();
    // Same secret handling as sendWhatsappTemplate: a provider error can echo template values (a
    // voucher code) — ANY caller-flagged secret in the reason withholds the whole reason.
    const scrub = (t: unknown) => scrubSecrets(t, opts?.secretValues);
    // PII: the recipient is logged masked to the last 4.
    const maskedPhone = `••••${phone.slice(-4)}`;

    // DEV bypass — same shape as sendOtp's missing-authKey path: a non-prod env without
    // MSG91 configured logs and returns instead of throwing. Only the variable NAMES are logged
    // (a value can be a voucher code).
    if (!authKey) {
      this.logger.warn(
        `[DEV] MSG91 not configured — SMS template "${templateId}" for ${maskedPhone} not sent (vars: ${Object.keys(variables).join(', ')})`,
      );
      return { requestId: null };
    }

    // Recipient sanity guard (mirrors sendWhatsappTemplate): the body prepends `91`, so a
    // malformed value (already-prefixed, +91…, non-numeric, legacy import) would become an
    // invalid number — drop it with a log rather than send to a bad address. No-op, no throw.
    if (!/^\d{10}$/.test(phone)) {
      this.logger.warn(
        `SMS template "${templateId}" skipped — recipient is not a bare 10-digit mobile.`,
      );
      return { requestId: null };
    }

    // MSG91 v5 flow API — authkey in the header (never the body), template_id + recipients
    // in the body. Each recipient carries `mobiles` plus the template's named variables.
    //
    // ⚠️ RUNTIME-VERIFY (crqid): per the MSG91 SMS DLR-webhook docs a custom client-reference id
    // (CRQID — alphanumeric, no spaces) is carried on the per-recipient object and echoed back on
    // the DLR callback. The exact key spelling (`crqid`) + placement is per the current MSG91 docs;
    // confirm against a real send + a real DLR payload on staging. The ingestion falls back to
    // matching on the returned requestId if the crqid echo differs, so a mismatch degrades gracefully.
    const recipient: Record<string, string> = { mobiles: `91${phone}`, ...variables };
    if (opts?.crqid) recipient.crqid = opts.crqid;

    const url = 'https://control.msg91.com/api/v5/flow/';
    const body = {
      template_id: templateId,
      recipients: [recipient],
    };

    // Never hang the request on an unresponsive MSG91 — 10s timeout, then fail fast.
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      const reason =
        (e as Error)?.name === 'TimeoutError'
          ? 'MSG91 did not respond within 10s (timeout — check MSG91 IP whitelisting / egress)'
          : scrub(e);
      this.logger.error(`MSG91 SMS template "${templateId}" request failed for ${maskedPhone}: ${reason}`);
      throw new Error(`Failed to send SMS template ${templateId}: ${reason}`);
    }

    // MSG91 can return HTTP 200 with {"type":"error"} — check the body too.
    // ⚠️ RUNTIME-VERIFY (requestId): MSG91 returns the FLOW/bulk request id in the response body;
    // the exact field name varies across docs (`request_id` / `requestId`, sometimes nested under
    // `data`). We read the common shapes and store whatever is present — best-effort correlation aid
    // for the status-by-requestID poll (the primary key is the crqid echoed on the DLR webhook).
    const json = (await readMsg91Json(res)) as {
      type?: string;
      /** Usually a string, but a provider can send an object / array / null — scrub handles any. */
      message?: unknown;
      request_id?: string;
      requestId?: string;
      data?: { request_id?: string; requestId?: string };
    };
    if (!res.ok || json?.type === 'error') {
      const reason = scrub(json?.message ?? `HTTP ${res.status}`) || `HTTP ${res.status}`;
      this.logger.error(`MSG91 SMS template "${templateId}" failed for ${maskedPhone}: ${reason}`);
      throw new Error(`Failed to send SMS template ${templateId}: ${reason}`);
    }

    const requestId =
      json.request_id ??
      json.requestId ??
      json.data?.request_id ??
      json.data?.requestId ??
      null;
    return { requestId };
  }

  /**
   * Send a transactional EMAIL via the MSG91 SMTP RELAY (Domain Settings → SMTP
   * Integration), using nodemailer. Used by the report runner to deliver generated
   * report HTML. NOT the MSG91 v5 email HTTP API — that path is TEMPLATE-only
   * (template_id + short variables) and can't carry our rich, dynamic-length report
   * tables; SMTP accepts the full rendered HTML unchanged.
   *
   * Conventions:
   *   - Credential = the MSG91_SMTP_PASS secret. Host/port/user default to MSG91's
   *     relay for the verified `notify.gifsy.in` domain (smtp.mailer91.com:587,
   *     emailer@notify.gifsy.in) and are env-overridable; from = REPORTS_FROM_EMAIL.
   *   - requireTLS (STARTTLS) on 587 so the password can never be sent in cleartext.
   *   - DEV bypass: when MSG91_SMTP_PASS is unset we LOG and RETURN so a non-prod env
   *     without SMTP wiring never errors (do NOT throw when unconfigured).
   *   - Bounded connection/greeting/socket timeouts → fail fast, never an endless hang.
   *
   * On success logs a single info line. On failure THROWS — the caller (report
   * runner) catches it so one failed report doesn't block the others. The password
   * is never logged.
   *
   * @param params.to      recipient email addresses (no-op when empty)
   * @param params.subject the email subject line
   * @param params.html    the email body (HTML)
   * @param params.cc      optional Cc addresses (one message, real `Cc:` header; omitted when empty)
   * @param params.text    optional plain-text part (omitted when absent)
   * @param params.attachments optional files (omitted when absent/empty). This method applies NO recipient-domain
   *                       rule — the internal-only rule lives in the callers (report-recipients.ts / fundAlertTarget).
   * @returns the SMTP envelope outcome: `rejected` = addresses the relay refused at RCPT time while
   *          others were accepted (nodemailer resolves on a partial accept and THROWS when every
   *          recipient is refused). `skipped` = not attempted (empty To / SMTP unconfigured).
   *          Acceptance by the relay is not inbox delivery — a later bounce is not visible here.
   */
  async sendEmail(params: {
    to: string[];
    cc?: string[];
    subject: string;
    html: string;
    /** Optional plain-text alternative part. Omitted from the message when absent (existing callers unchanged). */
    text?: string;
    /** Optional file attachments. Omitted from the message when absent/empty (existing callers unchanged). */
    attachments?: EmailAttachment[];
    /**
     * OPT-IN (payout-tracker sender only): record whether the DATA command went out, and throw an EmailSendError
     * carrying `deliveryAmbiguous`. Absent/false → the transport and the thrown error are exactly as before.
     */
    detectAmbiguousDelivery?: boolean;
  }): Promise<SendEmailResult> {
    const { to, subject, html } = params;
    const cc = params.cc ?? [];

    // Nothing to send — no-op (never errors on an empty recipient list).
    if (to.length === 0) {
      return { skipped: true, accepted: [], rejected: [] };
    }

    // MSG91 email sends over SMTP relay (Domain Settings → SMTP Integration), NOT the v5
    // HTTP API: the v5 API is TEMPLATE-based (template_id + short variables) and can't carry
    // our rich, dynamic-length report HTML. SMTP accepts the full rendered HTML unchanged.
    // Auth = the SMTP password (secret); host/port/user default to MSG91's relay for the
    // verified `notify.gifsy.in` domain and are env-overridable.
    const pass = this.config.get<string>('MSG91_SMTP_PASS')?.trim();

    // DEV bypass — mirrors the OTP path's missing-credential behavior: a non-prod env
    // without SMTP configured logs and returns instead of throwing (so local/CI never send).
    if (!pass) {
      this.logger.warn(
        `[DEV] MSG91 SMTP not configured — email "${subject}" to ${to.join(', ')}${cc.length ? ` (cc ${cc.join(', ')})` : ''} skipped`,
      );
      return { skipped: true, accepted: [], rejected: [] };
    }

    const host = this.config.get<string>('MSG91_SMTP_HOST')?.trim() || 'smtp.mailer91.com';
    const port = Number(this.config.get<string>('MSG91_SMTP_PORT')?.trim() || '587');
    const user = this.config.get<string>('MSG91_SMTP_USER')?.trim() || 'emailer@notify.gifsy.in';
    // The from-address must be on the MSG91-verified sending domain (notify.gifsy.in).
    const from =
      this.config.get<string>('REPORTS_FROM_EMAIL')?.trim() || 'reports@notify.gifsy.in';

    // Delivery-ambiguity tracking (OPT-IN via detectAmbiguousDelivery): nodemailer reports every timeout / socket error as command 'CONN', so the error
    // alone cannot tell "never handed over" (safe to retry) from "lost AFTER the DATA command" (the relay may already
    // have queued it). `transactionLog` makes nodemailer report each CLIENT COMMAND line (no message body — that needs
    // `debug`; AUTH lines are masked by nodemailer) to this in-memory recorder, which only notes whether DATA/BDAT went.
    const detect = params.detectAmbiguousDelivery === true;
    let dataSent = false;
    const noop = () => undefined;
    const recorder = {
      level: noop,
      trace: noop,
      info: noop,
      warn: noop,
      error: noop,
      fatal: noop,
      debug: (...params: unknown[]) => {
        const [entry, message] = params as [{ tnx?: string } | undefined, unknown];
        if (entry?.tnx === 'client' && typeof message === 'string' && /^(DATA|BDAT)\b/i.test(message.trim())) dataSent = true;
      },
    };
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465, // 465 = implicit TLS
      // 587 = STARTTLS: require it (not opportunistic) so the SMTP password can NEVER be sent
      // in cleartext if the relay/path fails to advertise STARTTLS — fail the send instead.
      requireTLS: port !== 465,
      auth: { user, pass },
      // Never hang the pipeline on an unresponsive relay — bound every phase.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      ...(detect ? { transactionLog: true, logger: recorder } : {}),
    });

    try {
      // `cc` / `text` / `attachments` only when present so every existing caller's message is byte-identical
      // (same keys, same order — asserted in msg91.service.spec.ts).
      const base = cc.length ? { from, to, cc, subject, html } : { from, to, subject, html };
      const attachments = params.attachments ?? [];
      const message = {
        ...base,
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(attachments.length
          ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })) }
          : {}),
      };
      const info = await transporter.sendMail(message);
      const asList = (v: unknown): string[] =>
        (Array.isArray(v) ? v : []).map((x) => (typeof x === 'string' ? x : String((x as { address?: string })?.address ?? x)).toLowerCase());
      const accepted = asList((info as { accepted?: unknown }).accepted);
      const rejected = asList((info as { rejected?: unknown }).rejected);
      this.logger.log(
        `Email "${subject}" sent to ${to.length + cc.length} recipient(s) via SMTP (id ${info.messageId})${rejected.length ? ` — relay REJECTED ${rejected.join(', ')}` : ''}`,
      );
      return { skipped: false, accepted, rejected };
    } catch (e) {
      const reason = (e as Error)?.message ?? String(e);
      if (!detect) {
        // Existing callers: exactly the previous log line + plain Error.
        this.logger.error(`MSG91 SMTP email "${subject}" failed: ${reason}`);
        throw new Error(`Failed to send email "${subject}": ${reason}`);
      }
      const code = (e as { code?: unknown })?.code;
      // After DATA, only an explicit relay refusal (EMESSAGE / EENVELOPE) is a definite "not sent"; anything else
      // (timeout, socket reset, connection closed) leaves delivery UNKNOWN — the caller must not auto-resend.
      const deliveryAmbiguous = dataSent && code !== 'EMESSAGE' && code !== 'EENVELOPE';
      this.logger.error(`MSG91 SMTP email "${subject}" failed: ${reason}${deliveryAmbiguous ? ' (after DATA — delivery UNKNOWN)' : ''}`);
      throw new EmailSendError(`Failed to send email "${subject}": ${reason}`, deliveryAmbiguous, typeof code === 'string' ? code : undefined);
    } finally {
      transporter.close();
    }
  }

  /**
   * Whether sendEmail will actually attempt an SMTP send (MSG91_SMTP_PASS set). sendEmail itself
   * silently returns when unconfigured (DEV bypass); callers that report "email sent" to a user
   * check this first so an unconfigured environment is never reported as delivered.
   */
  isEmailConfigured(): boolean {
    return !!this.config.get<string>('MSG91_SMTP_PASS')?.trim();
  }
}
