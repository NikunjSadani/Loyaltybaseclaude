/**
 * substockist-kyc.helper.ts — pure (no Prisma, no I/O) rules for the Sub-Stockist KYC policy + the ASM-level
 * declaration. Contract: platform/docs/plans/SUBSTOCKIST-KYC.md. Shared by KycService, GifsyService and the specs so
 * the messages / placeholder set / rendering can never diverge.
 */
import { createHash } from 'crypto';
import { PAN_REGEX } from '../common/gov-registration';
import { levelRank } from './kyc-live-approver';

export const SUBSTOCKIST_POLICY = 'SUBSTOCKIST_ASM_DECLARATION' as const;
export const KYC_POLICIES = ['STANDARD', SUBSTOCKIST_POLICY] as const;
export type KycPolicyValue = (typeof KYC_POLICIES)[number];

export const isSubstockistPolicy = (p: unknown): boolean => p === SUBSTOCKIST_POLICY;

// ── Messages (contract §2, §4, §5) ───────────────────────────────────────────────────────────────────────────
export const SS_SUBMITTER_MESSAGE = 'Only an XSR or SO can submit a Sub-Stockist KYC.';
export const SS_NO_SO_DECLARATION_MESSAGE = 'The SO Declaration flow is not available for Sub-Stockist KYC.';
export const SS_PAN_REQUIRED_MESSAGE = 'PAN is required for a Sub-Stockist KYC.';
export const SS_PAN_FORMAT_MESSAGE = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';
export const ssPanGstinMismatchMessage = (derived: string): string => `PAN must match the PAN inside the GSTIN (${derived}).`;
export const SS_GST_CERT_REQUIRED_MESSAGE = 'GST certificate upload is required when a GSTIN is entered.';
export const SS_PAN_CARD_REQUIRED_MESSAGE = 'PAN card upload is required when there is no GSTIN.';
export const ASM_DECLARATION_DOC_REFUSED_MESSAGE = 'The ASM declaration can only be attached at approval.';
export const DECLARATION_NOT_CONFIGURED_MESSAGE = 'Declaration text not set — ask Gifsy to configure it';
export const DECLARATION_NOT_NEEDED_MESSAGE = 'No declaration is needed at this approval step.';
export const DECLARATION_MISSING_PARTS_MESSAGE = 'Sign the declaration and verify the OTP sent to your mobile to approve.';
export const DECLARATION_CLIENT_PDF_MESSAGE =
  'The declaration PDF is built by the server — do not send approverDeclarationPdfFileKey.';
export const DECLARATION_SIGNATURE_IMAGE_MESSAGE = 'The signature must be a PNG or JPEG image.';
export const DECLARATION_PDF_STORE_FAILED_MESSAGE = 'Could not save the signed declaration — please try again.';
export const DECLARATION_INVALID_REF_MESSAGE = 'Invalid declaration document reference';
export const DECLARATION_CHANGED_MESSAGE = 'The declaration text changed — reload it, then sign and verify again.';
export const DECLARATION_NOT_FIELD_STAGE_MESSAGE = 'This KYC is not waiting for a manager approval.';
export const APPROVER_NO_PHONE_MESSAGE = 'Your profile has no mobile number — ask your admin to add it.';
export const DECLARATION_UNSIGNED_AT_GIFSY_MESSAGE =
  'This Sub-Stockist KYC has no signed ASM declaration — send it back to the manager.';
export const KYC_POLICY_OWNER_ONLY_MESSAGE = 'Only a Gifsy Admin can change the KYC policy or the declaration text.';
export const KYC_POLICY_INVALID_MESSAGE = 'kycPolicy must be STANDARD or SUBSTOCKIST_ASM_DECLARATION';

/** Max stored template length (contract §2). */
export const DECLARATION_TEMPLATE_MAX = 8000;

/** The placeholders a declaration template may use (contract §6), in display order. */
export const DECLARATION_PLACEHOLDERS = [
  'approverName',
  'approverRole',
  'approverEmployeeCode',
  'outletName',
  'outletCode',
  'outletAddress',
  'ownerName',
  'pan',
  'gstin',
  'submittedByName',
  'submittedAt',
  'date',
] as const;
export type DeclarationPlaceholder = (typeof DECLARATION_PLACEHOLDERS)[number];
export type DeclarationFields = Record<DeclarationPlaceholder, string>;

const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/**
 * Validate + normalise a template from the console. Returns `{ value }` (null = not configured: null / '' /
 * whitespace) or `{ error }` (a 400 message). Unknown `{placeholders}` are refused so a typo never prints literally.
 */
export function normalizeDeclarationTemplate(raw: unknown): { value: string | null } | { error: string } {
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') return { error: 'approverDeclarationTemplate must be text or null.' };
  // Normalise line endings only — the owner's wording/spacing is kept exactly.
  const v = raw.replace(/\r\n?/g, '\n');
  if (v.trim() === '') return { value: null };
  if (v.length > DECLARATION_TEMPLATE_MAX) {
    return { error: `The declaration text is too long (max ${DECLARATION_TEMPLATE_MAX} characters).` };
  }
  const allowed = new Set<string>(DECLARATION_PLACEHOLDERS);
  const unknown = [...new Set([...v.matchAll(PLACEHOLDER_RE)].map((m) => m[1]).filter((n) => !allowed.has(n)))];
  if (unknown.length) {
    return {
      error: `Unknown placeholder(s) in the declaration text: ${unknown.map((u) => `{${u}}`).join(', ')}. Allowed: ${DECLARATION_PLACEHOLDERS.map((p) => `{${p}}`).join(', ')}.`,
    };
  }
  return { value: v };
}

/** Render: every known `{name}` → its value ('—' when blank). Unknown tokens are left as-is (never stored — refused on save). */
export function renderDeclaration(template: string, fields: Partial<DeclarationFields>): string {
  return template.replace(PLACEHOLDER_RE, (whole, name: string) => {
    if (!(DECLARATION_PLACEHOLDERS as readonly string[]).includes(name)) return whole;
    const v = fields[name as DeclarationPlaceholder];
    return typeof v === 'string' && v.trim() !== '' ? v : '—';
  });
}

export const declarationTextHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function istParts(d: Date) {
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  return {
    dd: String(ist.getUTCDate()).padStart(2, '0'),
    mon: MONTHS[ist.getUTCMonth()],
    yyyy: ist.getUTCFullYear(),
    hh: String(ist.getUTCHours()).padStart(2, '0'),
    mi: String(ist.getUTCMinutes()).padStart(2, '0'),
  };
}
/** IST `dd-MMM-yyyy`. */
export function istDate(d: Date): string {
  const p = istParts(d);
  return `${p.dd}-${p.mon}-${p.yyyy}`;
}
/** IST `dd-MMM-yyyy HH:mm`. */
export function istDateTime(d: Date): string {
  const p = istParts(d);
  return `${p.dd}-${p.mon}-${p.yyyy} ${p.hh}:${p.mi}`;
}

/** Contract §4 S1: XSR (rank 1) or SO (rank 2) on the canonical ladder — by level CODE rank, not role names. */
export function isSubstockistSubmitterLevel(levelCode: string | null | undefined): boolean {
  const r = levelRank(levelCode);
  return r === 1 || r === 2;
}

/**
 * Contract §4 S3–S8: the submission-time identity + document rule for a Sub-Stockist KYC. Pure; returns the 400
 * message or null. `pan` / `gstin` = the effective (re-KYC-lock-applied) values; `panEditable` = PAN can be provided
 * this submission (a locked PAN is never demanded — decision mirrors the registration-document flow);
 * `hasGstCertificate` / `hasPanCard` = the document WILL be on the submission (uploaded now or carried forward).
 */
export function substockistSubmissionError(args: {
  pan: string | null | undefined;
  gstin: string | null | undefined;
  panEditable: boolean;
  hasGstCertificate: boolean;
  hasPanCard: boolean;
}): string | null {
  const pan = (args.pan ?? '').trim().toUpperCase();
  const gstin = (args.gstin ?? '').trim().toUpperCase();
  if (!pan) {
    if (args.panEditable) return SS_PAN_REQUIRED_MESSAGE;
  } else if (!PAN_REGEX.test(pan)) {
    return SS_PAN_FORMAT_MESSAGE;
  }
  if (gstin) {
    const derived = gstin.slice(2, 12);
    if (pan && pan !== derived) return ssPanGstinMismatchMessage(derived);
    if (!args.hasGstCertificate) return SS_GST_CERT_REQUIRED_MESSAGE;
  } else if (!args.hasPanCard) {
    return SS_PAN_CARD_REQUIRED_MESSAGE;
  }
  return null;
}

/** Last-10 masked phone for display (`******3210`). */
export const maskPhone = (p: string | null | undefined): string | null => {
  const d = String(p ?? '').replace(/\D/g, '');
  return d.length >= 4 ? `******${d.slice(-4)}` : null;
};
