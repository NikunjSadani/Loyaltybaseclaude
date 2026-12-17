/**
 * "Hide the tier from reps and outlets" (owner-approved 2026-12-07, TENANT-SCOPED — Pladis first).
 *
 * A per-client switch in `clients.features.scratchHideTier`, edited by Gifsy only (Gifsy console → client → feature
 * toggles, shown when the Scratch cards module is on; the console PATCH audits every change). Default OFF: an absent
 * key, `false` or any non-boolean is OFF — a strict no-op for every other tenant.
 *
 * When ON:
 *  - the LOWEST sales rung (role SALES_ISR — Pladis "XSR") never sees which club / tier (Classic / Privilege / Elite) a
 *    card is: every response they get leaves the club out (name AND id), held cards are one combined "cards in hand"
 *    total, and refusal messages never name a club. The redeem flow still picks the club from the cases server-side.
 *  - the OUTLET page (public API) shows no club name, and a link / outlet message whose template uses the `club`
 *    variable is refused (never sent with the tier in it) — campaign setup refuses that variable while it is ON.
 *  - SALES_SO and above, head office, Gifsy and MIS see the tiers as today.
 */
import type { EntitlementRefusal } from './redeem/redeem.rules';
import type { ScratchMeasure } from './measure';

export const SCRATCH_HIDE_TIER_FEATURE = 'scratchHideTier';

/** The tenant switch — only an explicit boolean `true` counts. */
export function scratchHideTierOn(features: unknown): boolean {
  const f = features && typeof features === 'object' && !Array.isArray(features) ? (features as Record<string, unknown>) : {};
  return f[SCRATCH_HIDE_TIER_FEATURE] === true;
}

/** The lowest sales rung — the only staff role the tier is hidden from. */
export const TIER_HIDDEN_ROLE = 'SALES_ISR';

/** True when this staff caller must not see clubs / tiers (role SALES_ISR on a tenant with the switch ON). */
export function hidesTierFor(role: string | null | undefined, features: unknown): boolean {
  return role === TIER_HIDDEN_ROLE && scratchHideTierOn(features);
}

/** Plain refusal words that never name a club — for a tier-hidden caller (redeem quote / submit). */
export const TIER_NEUTRAL_REFUSALS: Record<EntitlementRefusal | 'NOT_ENOUGH_CARDS' | 'CARDS_MOVING', string> = {
  CASES_DOWN: "The cases can't go down from what this outlet already has — check the number.",
  BELOW_LOWEST_CLUB: 'These cases are too few for any cards in this campaign.',
  OTHER_CLUB: "You don't have the right cards for this outlet's cases — ask your manager.",
  NO_BAND: 'No cards are set up for these cases — ask your manager to check with Gifsy.',
  OUTLET_CAP_REACHED: 'This outlet already has the most cards allowed.',
  MOBILE_CAP_REACHED: 'This mobile has already received the most cards allowed.',
  NOTHING_NEW: 'No new cards for these cases yet — the outlet already has the cards they earn.',
  NOT_ENOUGH_CARDS: "You don't have the right cards for this outlet's cases — ask your manager to allocate more.",
  CARDS_MOVING: 'Some of your cards are being moved right now. Nothing was saved — try again in a moment.',
};

/**
 * The same tier-neutral refusals for a campaign that measures the outlet's total PURCHASE VALUE in rupees
 * (scratch/measure.ts `VALUE_INR`) — never "cases". Codes without a cases word are the same text.
 */
export const TIER_NEUTRAL_REFUSALS_VALUE: Record<keyof typeof TIER_NEUTRAL_REFUSALS, string> = {
  ...TIER_NEUTRAL_REFUSALS,
  CASES_DOWN: "The purchase value can't go down from what this outlet already has — check the amount.",
  BELOW_LOWEST_CLUB: 'This purchase value is too low for any cards in this campaign.',
  OTHER_CLUB: "You don't have the right cards for this outlet's purchase value — ask your manager.",
  NO_BAND: 'No cards are set up for this purchase value — ask your manager to check with Gifsy.',
  NOTHING_NEW: 'No new cards for this purchase value yet — the outlet already has the cards it earns.',
  NOT_ENOUGH_CARDS: "You don't have the right cards for this outlet's purchase value — ask your manager to allocate more.",
};

/**
 * Refusal CODE for a tier-hidden caller — a code that names a club (BELOW_LOWEST_CLUB / OTHER_CLUB) is replaced by a
 * neutral one; every other code is kept.
 */
export function neutralCode<C extends string>(code: C): C | 'TOO_FEW_CASES' | 'WRONG_CARDS' {
  if (code === 'BELOW_LOWEST_CLUB') return 'TOO_FEW_CASES';
  if (code === 'OTHER_CLUB') return 'WRONG_CARDS';
  return code;
}

/** The refusal text for this caller: the rule's own words, or the tier-neutral words when the tier is hidden. */
export function refusalFor(code: keyof typeof TIER_NEUTRAL_REFUSALS, message: string, hideTier: boolean, measure: ScratchMeasure = 'CASES'): string {
  if (!hideTier) return message;
  return (measure === 'VALUE_INR' ? TIER_NEUTRAL_REFUSALS_VALUE : TIER_NEUTRAL_REFUSALS)[code];
}

/** Refusal when a template uses the `club` variable while the tier is hidden (setup + send time). */
export const CLUB_VARIABLE_HIDDEN_MESSAGE =
  'This message uses the club (tier) variable, but "Hide the tier from reps and outlets" is ON for this client — remove the club variable from the template.';

/**
 * Campaign setup: while the tier is hidden, no WhatsApp / SMS template may use the `club` variable (it would put the
 * tier in the outlet's message). Pure — the setup service passes the tenant switch. [] when OFF or unused.
 */
export function clubVariableErrors(settings: unknown, hideTier: boolean): string[] {
  if (!hideTier || !settings || typeof settings !== 'object') return [];
  const s = settings as { whatsapp?: Record<string, { bodyVars?: unknown } | undefined>; sms?: { link?: { vars?: unknown } } };
  const errors: string[] = [];
  for (const [kind, tpl] of Object.entries(s.whatsapp ?? {})) {
    if (Array.isArray(tpl?.bodyVars) && tpl!.bodyVars.includes('club')) errors.push(`WhatsApp "${kind}" template: ${CLUB_VARIABLE_HIDDEN_MESSAGE}`);
  }
  const vars = s.sms?.link?.vars;
  if (vars && typeof vars === 'object' && Object.values(vars as Record<string, unknown>).includes('club')) {
    errors.push(`SMS link template: ${CLUB_VARIABLE_HIDDEN_MESSAGE}`);
  }
  return errors;
}
