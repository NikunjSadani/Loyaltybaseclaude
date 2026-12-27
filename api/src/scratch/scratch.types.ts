import type { ScratchMeasure } from './measure';
/**
 * Shared scratch-module types + constants (SCRATCH-CARD-MODULE-DESIGN.md §2.3, §5, §6). TENANT-SCOPED.
 * Every sub-module (setup, redeem, public, messenger, reports …) imports from here so the role sets,
 * the campaign-settings shape and the message-template vocabulary have ONE definition.
 */

/** Role sets (§5). GIFSY_STAFF is deliberately NOT in any scratch set except the landing read (OQ-4). */
export const SCRATCH_SALES_ROLES = [
  'SALES_HO',
  'SALES_STATE_HEAD',
  'SALES_ASM',
  'SALES_SO',
  'SALES_ISR',
] as const;
export const SCRATCH_GIFSY_ROLES = ['GIFSY_ADMIN'] as const;
export const SCRATCH_HO_ROLES = ['CLIENT_ADMIN'] as const;
export const SCRATCH_MIS_ROLES = ['MIS_USER'] as const;
/**
 * ZTMSE phase 1 (owner 2026-12-10, ⚠️ platform-wide): the "Zonal admin" login (Pladis calls it "ZTMSE"). A ZNM-like
 * VIEWER of their zone + a giver / taker-back of cards inside it — NEVER redeems, NEVER approves. Added ONLY to the
 * scratch @Roles listed in scratch-roles.pin.spec.ts (me / landing / summary / transactions / unclaimed (view) /
 * reports / card history / allocation) — nowhere else.
 */
export const SCRATCH_ZONAL_ROLES = ['ZONAL_ADMIN'] as const;
/** §5.0 — every staff role may read the landing flags (incl. MIS and un-assumed Gifsy staff). */
export const SCRATCH_LANDING_ROLES = [
  ...SCRATCH_SALES_ROLES,
  ...SCRATCH_ZONAL_ROLES,
  ...SCRATCH_HO_ROLES,
  ...SCRATCH_MIS_ROLES,
  'GIFSY_ADMIN',
  'GIFSY_STAFF',
] as const;

/**
 * §5.0 landing response — EXACTLY these four keys, nothing else. The two wheel keys were added by
 * SPIN-WHEEL-MODULE-PLAN.md §14.6; a web app that does not know them ignores them.
 */
export interface ScratchLandingResponse {
  scratchCards: boolean;
  scratchOnly: boolean;
  spinWheel: boolean;
  spinOnly: boolean;
}

/**
 * Message-template variable vocabulary (D20, M2b). A WhatsApp template's `bodyVars` is the ORDERED list of tokens
 * the messenger fills into {{1}}, {{2}}, …; an SMS DLT template's `vars` maps the DLT variable name → token.
 * `link` (the outlet's personal link, plain text in the body — M2b) is allowed ONLY in the link / link-resend
 * templates: the token is never stored, so any other kind could not re-send it without rotating the link.
 */
export const SCRATCH_TEMPLATE_TOKENS = [
  'outletName',
  'outletCode',
  'campaignName',
  'productLabel',
  'club',
  'cardCount',
  'ref',
  'endDate',
  'totalAmount',
  // The same amount as `totalAmount` without the ₹ sign ("1,250" / "250.50") — for a template that already writes
  // "₹{{n}}". Same rules as `totalAmount`: secret until revealed, so never in the link messages (D1′).
  'amountNumber',
  'link',
] as const;
/** Tokens that carry the redemption amount — refused in the link / link-resend messages (D1′, amount secret). */
export const SCRATCH_AMOUNT_TOKENS: readonly ScratchTemplateToken[] = ['totalAmount', 'amountNumber'];
export type ScratchTemplateToken = (typeof SCRATCH_TEMPLATE_TOKENS)[number];

/** WhatsApp template kinds kept in campaign settings (D20). */
export const SCRATCH_WHATSAPP_KINDS = ['link', 'linkResend', 'amountRevealed', 'approved', 'credited'] as const;
export type ScratchWhatsappKind = (typeof SCRATCH_WHATSAPP_KINDS)[number];
/** Kinds whose body MUST carry the link (M2b — no URL button). */
export const SCRATCH_LINK_KINDS: readonly ScratchWhatsappKind[] = ['link', 'linkResend'];

export interface ScratchWhatsappTemplate {
  /** MSG91 / Meta template name, registered in English (`en` — M2: the shared sender passes no languageCode). */
  templateName: string;
  bodyVars: ScratchTemplateToken[];
}

export interface ScratchSmsLinkTemplate {
  /** MSG91 SMS template id (the DLT-approved flow template). */
  dltTemplateId: string;
  /** The link prefix registered on DLT for THIS environment, e.g. `https://pladisindia.gifsy.in/sc/` (OQ-12). */
  registeredUrlPrefix: string;
  /** DLT variable name → token. Must include the `link` token. */
  vars: Record<string, ScratchTemplateToken>;
}

/** `ScratchCampaign.settings` (D20, D23). Every key optional at save; switch-on requires the set in §5.1. */
export interface ScratchCampaignSettings {
  gradient?: { from: string; to: string };
  productLabel?: string;
  termsUrl?: string;
  payoutPromiseText?: string;
  otp?: { msg91TemplateId: string };
  whatsapp?: Partial<Record<ScratchWhatsappKind, ScratchWhatsappTemplate>>;
  sms?: { link?: ScratchSmsLinkTemplate };
  /**
   * Sample outlet IDs entered with the outlet-ID format — shown as examples when the pattern can't be put in words
   * (F-c). SERVER-OWNED: set from `outletIdSamples` on a format save, kept on a settings save; a client copy is ignored.
   */
  outletIdSamples?: string[];
  /**
   * What the outlet's cumulative number measures (scratch/measure.ts): absent / 'CASES' = cumulative cases (default);
   * 'VALUE_INR' = total sales value in rupees. SERVER-OWNED: set through the campaign's `measure` field only
   * (locked once cards exist), kept on a settings save; a client copy inside `settings` is ignored.
   */
  measure?: ScratchMeasure;
}
