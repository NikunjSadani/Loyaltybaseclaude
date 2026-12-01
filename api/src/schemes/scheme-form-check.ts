/**
 * scheme-form-check.ts — the ONE definition of "is this stored enrollment form good enough to
 * go live", applying EXACTLY the rules a form save applies (UpsertEnrollmentFormAdminDto:
 * `campaignType` ∈ CAMPAIGN_TYPES + `validateFormSchema`), plus activation's own "the form must
 * exist with ≥1 field" rule.
 *
 * Used by SchemeAdminService.assertActivatable (the server gate), by "Copy scheme" (its
 * NEEDS_FIX notes), and by the offline checker api/scripts/readonly/check-scheme-forms.ts — so
 * all three can never drift apart. Pure: no DB, no Nest.
 */
import { CAMPAIGN_TYPES, validateFormSchema } from './enrollment-form.helper';
import { plainFormProblem } from './scheme-copy.helper';

/** Activation's own message when there is no form, or a form with no fields. */
export const NO_FORM_MESSAGE = 'Add an enrollment form with at least one field before activating.';

export interface FormActivationCheck {
  /** True when there is no form / the form has no fields (activation's first form rule). */
  missingForm: boolean;
  /** Plain-language problems; empty = the form may go live. */
  problems: string[];
}

/** The campaign-type rule the form-save DTO applies (@IsIn(CAMPAIGN_TYPES)), in plain words. */
export function campaignTypeProblem(campaignType: unknown): string | null {
  return typeof campaignType === 'string' && (CAMPAIGN_TYPES as readonly string[]).includes(campaignType)
    ? null
    : `The campaign type "${String(campaignType ?? '')}" is not valid — pick one on the Enrollment form tab.`;
}

/**
 * Check a STORED form (`scheme_enrollment_forms` row: campaignType + formSchema, or null when
 * the scheme has none) against the activation rules.
 */
export function checkFormForActivation(
  form: { campaignType: unknown; formSchema: unknown } | null | undefined,
): FormActivationCheck {
  const fields = (form?.formSchema as { fields?: unknown } | null | undefined)?.fields;
  if (!form || !Array.isArray(fields) || fields.length === 0) {
    return { missingForm: true, problems: [NO_FORM_MESSAGE] };
  }
  const ct = campaignTypeProblem(form.campaignType);
  return {
    missingForm: false,
    problems: [...(ct ? [ct] : []), ...validateFormSchema(form.formSchema).map(plainFormProblem)],
  };
}

/** The exact 400 text assertActivatable throws for a form with problems. */
export function formProblemsMessage(problems: string[]): string {
  return `Fix the enrollment form before activating (${problems.length} problem${problems.length === 1 ? '' : 's'}): ${problems.join(' | ')}`;
}
