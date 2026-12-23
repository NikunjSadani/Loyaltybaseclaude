/**
 * Sub-Stockist KYC policy + ASM-level declaration — frontend helpers.
 * Contract (source of truth): platform/docs/plans/SUBSTOCKIST-KYC.md. The SERVER enforces every rule; these helpers
 * only drive the UI (live document requirements, the console preview). Keep the placeholder list in step with
 * api/src/kyc/substockist-kyc.helper.ts DECLARATION_PLACEHOLDERS (the API also returns it per config row).
 */

export const SUBSTOCKIST_POLICY = 'SUBSTOCKIST_ASM_DECLARATION' as const;
export type KycPolicy = 'STANDARD' | typeof SUBSTOCKIST_POLICY;

export const isSubstockistPolicy = (p: unknown): boolean => p === SUBSTOCKIST_POLICY;

/** Contract §6, in display order, with a plain-words meaning for the console cheat-sheet. */
export const DECLARATION_PLACEHOLDER_HELP: { name: string; meaning: string; sample: string }[] = [
  { name: 'approverName', meaning: 'The approving manager’s name', sample: 'Ravi Kumar' },
  { name: 'approverRole', meaning: 'Their hierarchy level name', sample: 'Area Sales Manager' },
  { name: 'approverEmployeeCode', meaning: 'Their employee code', sample: 'EMP0042' },
  { name: 'outletName', meaning: 'Outlet name', sample: 'Shree Ganesh Traders' },
  { name: 'outletCode', meaning: 'Outlet code', sample: 'SS-10234' },
  { name: 'outletAddress', meaning: 'Address on this KYC', sample: '12 MG Road, Pune, Maharashtra, 411001' },
  { name: 'ownerName', meaning: 'Owner name on this KYC', sample: 'Suresh Patil' },
  { name: 'pan', meaning: 'PAN on this KYC', sample: 'ABCDE1234F' },
  { name: 'gstin', meaning: 'GSTIN on this KYC, or N/A', sample: '27ABCDE1234F1Z5' },
  { name: 'submittedByName', meaning: 'The rep who submitted', sample: 'Amit Shah' },
  { name: 'submittedAt', meaning: 'Submitted at (IST)', sample: '23-Dec-2026 14:05' },
  { name: 'date', meaning: 'Today’s date (IST)', sample: '23-Dec-2026' },
];

export const DECLARATION_PLACEHOLDERS = DECLARATION_PLACEHOLDER_HELP.map((p) => p.name);
export const DECLARATION_TEMPLATE_MAX = 8000;

const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/** Unknown `{tokens}` in a draft template (the server refuses them on save; this is the live hint). */
export function unknownPlaceholders(template: string, allowed: readonly string[] = DECLARATION_PLACEHOLDERS): string[] {
  const ok = new Set(allowed);
  return [...new Set([...template.matchAll(PLACEHOLDER_RE)].map((m) => m[1]).filter((n) => !ok.has(n)))];
}

/** Preview render — mirrors the server's renderDeclaration (blank → '—', unknown tokens left as-is). */
export function renderDeclarationPreview(
  template: string,
  values: Record<string, string> = Object.fromEntries(DECLARATION_PLACEHOLDER_HELP.map((p) => [p.name, p.sample])),
): string {
  return template.replace(PLACEHOLDER_RE, (whole, name: string) => {
    if (!(name in values)) return whole;
    const v = values[name];
    return typeof v === 'string' && v.trim() !== '' ? v : '—';
  });
}

/** Same PAN rule as the server (PAN_REGEX), after trim + upper-case. */
export const SS_PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const SS_PAN_FORMAT_MESSAGE = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';
export const SS_PAN_REQUIRED_MESSAGE = 'PAN is required for a Sub-Stockist KYC.';
export const SS_GST_CERT_REQUIRED_MESSAGE = 'GST certificate upload is required when a GSTIN is entered.';
export const SS_PAN_CARD_REQUIRED_MESSAGE = 'PAN card upload is required when there is no GSTIN.';
export const DECLARATION_NOT_SET_UI_MESSAGE = 'Declaration text isn’t set up yet — ask Gifsy.';

/** GET /v1/kyc/policy response (contract §3). */
export interface KycPolicyResponse {
  outletId: string;
  outletTypeCode: string | null;
  kycPolicy: KycPolicy;
  rules: {
    soDeclarationAllowed: boolean;
    panRequired: boolean;
    gstinRequired: boolean;
    gstCertificateRequiredWithGstin: boolean;
    panCardRequiredWithoutGstin: boolean;
    submitterLevels: string[];
    approverDeclarationAtAsmStep: boolean;
  } | null;
  canSubmit: boolean;
  cannotSubmitReason: string | null;
}

/**
 * Contract §4 S7/S8: which identity document is REQUIRED right now, given the GSTIN typed so far.
 * GSTIN present → GST certificate required, PAN card optional. No GSTIN → PAN card required.
 */
export function substockistDocRequirement(gstin: string | null | undefined): {
  gstCertificate: 'required' | 'hidden';
  panCard: 'required' | 'optional';
} {
  const has = (gstin ?? '').trim() !== '';
  return has ? { gstCertificate: 'required', panCard: 'optional' } : { gstCertificate: 'hidden', panCard: 'required' };
}
