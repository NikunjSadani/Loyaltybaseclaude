/**
 * ScratchCampaign.settings validation (SCRATCH-CARD-MODULE-DESIGN.md §2.3, D20, D23, M2/M2b, §5.1, §8.1) — TENANT-SCOPED.
 *
 * parseCampaignSettings — STRICT shape check at save (unknown keys refused; every key optional; the link / link-resend
 *   templates — WhatsApp and SMS — may not carry `totalAmount` / `amountNumber`, D1′). Validated by hand
 *   rather than nested class-validator because `sms.link.vars` is a free-key map and the messages must be human.
 * switchOnSettingsGaps — what switch-on REFUSES on (all listed at once): OTP template, the WhatsApp link /
 *   link-resend / amount-revealed templates, the SMS link template, outlet-page gradient + product label + T&C +
 *   payout promise, and link prefix ≠ the DLT-registered prefix.
 * switchOnSettingsWarnings — the Phase-1b APPROVED / CREDITED templates: not needed to go live (approvals are 1b),
 *   so they are returned as loud warnings instead of refusals.
 */
import {
  SCRATCH_AMOUNT_TOKENS,
  SCRATCH_LINK_KINDS,
  SCRATCH_TEMPLATE_TOKENS,
  SCRATCH_WHATSAPP_KINDS,
  ScratchCampaignSettings,
  ScratchTemplateToken,
  ScratchWhatsappKind,
  ScratchWhatsappTemplate,
} from '../scratch.types';

const HEX = /^#[0-9a-fA-F]{6}$/;
const TEMPLATE_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const VAR_NAME = /^[A-Za-z0-9_]{1,30}$/;

const KIND_LABEL: Record<ScratchWhatsappKind, string> = {
  link: 'WhatsApp link message',
  linkResend: 'WhatsApp link-resend message',
  amountRevealed: 'WhatsApp amount-revealed message',
  approved: 'WhatsApp approved message',
  credited: 'WhatsApp credited message',
};
const REQUIRED_WA: ScratchWhatsappKind[] = ['link', 'linkResend', 'amountRevealed'];
const PHASE_1B_WA: ScratchWhatsappKind[] = ['approved', 'credited'];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function onlyKeys(obj: Record<string, unknown>, allowed: string[], where: string, errors: string[]): void {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`${where}: unknown setting "${k}".`);
}

function str(v: unknown, where: string, errors: string[], max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !v.trim()) {
    errors.push(`${where} must be non-empty text.`);
    return undefined;
  }
  const t = v.trim();
  if (t.length > max) errors.push(`${where} is longer than ${max} characters.`);
  return t;
}

function httpsUrl(v: string | undefined, where: string, errors: string[]): void {
  if (v === undefined) return;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:') errors.push(`${where} must start with https://.`);
  } catch {
    errors.push(`${where} is not a valid web address.`);
  }
}

function tokenOk(t: unknown): t is ScratchTemplateToken {
  return typeof t === 'string' && (SCRATCH_TEMPLATE_TOKENS as readonly string[]).includes(t);
}

/** D1′: any token that carries the amount (`totalAmount`, `amountNumber`) — never in a link / link-resend template. */
const isAmountToken = (t: unknown): boolean => typeof t === 'string' && (SCRATCH_AMOUNT_TOKENS as readonly string[]).includes(t);
const AMOUNT_TOKENS_LABEL = SCRATCH_AMOUNT_TOKENS.join(' / ');

export function parseCampaignSettings(raw: unknown): { settings: ScratchCampaignSettings; errors: string[] } {
  const errors: string[] = [];
  const out: ScratchCampaignSettings = {};
  if (!isObj(raw)) return { settings: out, errors: ['Campaign settings must be an object.'] };
  // `outletIdSamples` is accepted but IGNORED here: it is server-owned (set by the outlet-ID format save, F-c), so a
  // settings screen that echoes the stored object back never fails on it and can never overwrite it.
  // `measure` likewise (scratch/measure.ts): set only through the campaign's own `measure` field (locked once cards
  // exist) and carried over by the setup service on every settings save — an echoed copy can never change it.
  onlyKeys(raw, ['gradient', 'productLabel', 'termsUrl', 'payoutPromiseText', 'otp', 'whatsapp', 'sms', 'outletIdSamples', 'measure'], 'Settings', errors);

  if (raw.gradient !== undefined) {
    if (!isObj(raw.gradient)) errors.push('Gradient must have "from" and "to" colours.');
    else {
      onlyKeys(raw.gradient, ['from', 'to'], 'Gradient', errors);
      const { from, to } = raw.gradient;
      if (typeof from !== 'string' || !HEX.test(from) || typeof to !== 'string' || !HEX.test(to)) {
        errors.push('Gradient colours must be written as #RRGGBB (e.g. #E53935).');
      } else out.gradient = { from: from.toUpperCase(), to: to.toUpperCase() };
    }
  }
  const productLabel = str(raw.productLabel, 'Product label', errors, 60);
  if (productLabel !== undefined) out.productLabel = productLabel;
  const termsUrl = str(raw.termsUrl, 'Terms & conditions link', errors, 500);
  httpsUrl(termsUrl, 'Terms & conditions link', errors);
  if (termsUrl !== undefined) out.termsUrl = termsUrl;
  const promise = str(raw.payoutPromiseText, 'Payout promise text', errors, 300);
  if (promise !== undefined) out.payoutPromiseText = promise;

  if (raw.otp !== undefined) {
    if (!isObj(raw.otp)) errors.push('OTP settings must be an object.');
    else {
      onlyKeys(raw.otp, ['msg91TemplateId'], 'OTP', errors);
      const id = str(raw.otp.msg91TemplateId, 'OTP template id', errors, 100);
      if (id !== undefined && !TEMPLATE_ID.test(id)) errors.push('OTP template id may not contain spaces or symbols.');
      if (id !== undefined) out.otp = { msg91TemplateId: id };
    }
  }

  if (raw.whatsapp !== undefined) {
    if (!isObj(raw.whatsapp)) errors.push('WhatsApp templates must be an object.');
    else {
      onlyKeys(raw.whatsapp, [...SCRATCH_WHATSAPP_KINDS], 'WhatsApp', errors);
      const wa: Partial<Record<ScratchWhatsappKind, ScratchWhatsappTemplate>> = {};
      for (const kind of SCRATCH_WHATSAPP_KINDS) {
        const t = raw.whatsapp[kind];
        if (t === undefined) continue;
        const label = KIND_LABEL[kind];
        if (!isObj(t)) {
          errors.push(`${label} must have a template name and variables.`);
          continue;
        }
        onlyKeys(t, ['templateName', 'bodyVars'], label, errors);
        const name = str(t.templateName, `${label} template name`, errors, 100);
        if (name !== undefined && !TEMPLATE_ID.test(name)) errors.push(`${label} template name may not contain spaces.`);
        const vars = Array.isArray(t.bodyVars) ? t.bodyVars : null;
        if (!vars) {
          errors.push(`${label}: the variables must be a list.`);
          continue;
        }
        const bad = vars.filter((v) => !tokenOk(v));
        if (bad.length) errors.push(`${label}: unknown variable(s) ${bad.map((b) => `"${String(b)}"`).join(', ')}.`);
        const hasLink = vars.includes('link');
        if (SCRATCH_LINK_KINDS.includes(kind) && !hasLink) errors.push(`${label} must include the link variable (the link goes in the message text).`);
        if (!SCRATCH_LINK_KINDS.includes(kind) && hasLink) errors.push(`${label} cannot carry the link — only the link and link-resend messages can.`);
        // D1′: the link goes out BEFORE the outlet scratches — the amount is secret until revealed (W5 refuses at send too).
        const leaksAmount = SCRATCH_LINK_KINDS.includes(kind) && vars.some(isAmountToken);
        if (leaksAmount) errors.push(`${label} cannot carry the amount (${AMOUNT_TOKENS_LABEL}) — the outlet must not see it before scratching.`);
        if (name !== undefined && !bad.length && !leaksAmount) wa[kind] = { templateName: name, bodyVars: vars as ScratchTemplateToken[] };
      }
      out.whatsapp = wa;
    }
  }

  if (raw.sms !== undefined) {
    if (!isObj(raw.sms)) errors.push('SMS settings must be an object.');
    else {
      onlyKeys(raw.sms, ['link'], 'SMS', errors);
      const l = raw.sms.link;
      if (l !== undefined) {
        if (!isObj(l)) errors.push('SMS link template must be an object.');
        else {
          onlyKeys(l, ['dltTemplateId', 'registeredUrlPrefix', 'vars'], 'SMS link template', errors);
          const id = str(l.dltTemplateId, 'SMS link template id', errors, 100);
          if (id !== undefined && !TEMPLATE_ID.test(id)) errors.push('SMS link template id may not contain spaces.');
          const prefix = str(l.registeredUrlPrefix, 'DLT-registered link prefix', errors, 200);
          if (prefix !== undefined) {
            httpsUrl(prefix, 'DLT-registered link prefix', errors);
            if (!prefix.endsWith('/sc/')) errors.push('DLT-registered link prefix must end with /sc/ (e.g. https://pladisindia.gifsy.in/sc/).');
          }
          const vars: Record<string, ScratchTemplateToken> = {};
          let smsLeaksAmount = false;
          if (!isObj(l.vars)) errors.push('SMS link template variables must map each DLT variable name to a value.');
          else {
            for (const [k, v] of Object.entries(l.vars)) {
              if (!VAR_NAME.test(k)) errors.push(`SMS variable name "${k}" may only use letters, digits and _.`);
              if (!tokenOk(v)) errors.push(`SMS variable "${k}": unknown value "${String(v)}".`);
              else vars[k] = v;
            }
            if (!Object.values(l.vars).includes('link')) errors.push('SMS link template must include the link variable.');
            if (Object.values(l.vars).some(isAmountToken)) {
              smsLeaksAmount = true;
              errors.push(`SMS link template cannot carry the amount (${AMOUNT_TOKENS_LABEL}) — the outlet must not see it before scratching.`);
            }
          }
          if (id !== undefined && prefix !== undefined && !smsLeaksAmount) out.sms = { link: { dltTemplateId: id, registeredUrlPrefix: prefix, vars } };
        }
      }
    }
  }
  return { settings: out, errors };
}

/** Everything switch-on refuses on (settings part). `linkPrefix` = the prefix outlet links will really use. */
export function switchOnSettingsGaps(raw: unknown, linkPrefix: string): string[] {
  const s = (isObj(raw) ? raw : {}) as ScratchCampaignSettings;
  const gaps: string[] = [];
  if (!s.otp?.msg91TemplateId) gaps.push('OTP template is not set (the outlet OTP needs its own template).');
  for (const k of REQUIRED_WA) if (!s.whatsapp?.[k]?.templateName) gaps.push(`${KIND_LABEL[k]} template is not set.`);
  const sms = s.sms?.link;
  if (!sms?.dltTemplateId || !sms.registeredUrlPrefix) gaps.push('SMS link template (DLT template id + registered link prefix) is not set.');
  else if (sms.registeredUrlPrefix.toLowerCase() !== linkPrefix.toLowerCase()) {
    gaps.push(`Outlet links will start with ${linkPrefix} but the DLT-registered prefix is ${sms.registeredUrlPrefix} — SMS would be refused.`);
  }
  if (!s.gradient?.from || !s.gradient?.to) gaps.push('Outlet-page gradient colours are not set.');
  if (!s.productLabel) gaps.push('Product label is not set.');
  if (!s.termsUrl) gaps.push('Terms & conditions link is not set.');
  if (!s.payoutPromiseText) gaps.push('Payout promise text is not set.');
  return gaps;
}

/** Phase-1b templates — not required to go live, but reported loudly. */
export function switchOnSettingsWarnings(raw: unknown): string[] {
  const s = (isObj(raw) ? raw : {}) as ScratchCampaignSettings;
  return PHASE_1B_WA.filter((k) => !s.whatsapp?.[k]?.templateName).map(
    (k) => `${KIND_LABEL[k]} template is not set — that message cannot be sent until it is.`,
  );
}
