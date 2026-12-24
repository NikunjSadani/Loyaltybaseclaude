/**
 * substockist-kyc.helper.ts — pure (no Prisma, no I/O) rules for the Sub-Stockist KYC policy. Contract:
 * platform/docs/plans/SUBSTOCKIST-KYC.md. Shared by KycService, GifsyService and the specs so the messages and
 * rules can never diverge. Approval follows the tenant's NORMAL chain — nothing here touches it.
 */
import { PAN_REGEX } from '../common/gov-registration';
import { levelRank } from './kyc-live-approver';

export const SUBSTOCKIST_POLICY = 'SUBSTOCKIST' as const;
export const KYC_POLICIES = ['STANDARD', SUBSTOCKIST_POLICY] as const;
export type KycPolicyValue = (typeof KYC_POLICIES)[number];

export const isSubstockistPolicy = (p: unknown): boolean => p === SUBSTOCKIST_POLICY;

// ── Messages (contract §2, §4) ───────────────────────────────────────────────────────────────────────────────
export const SS_SUBMITTER_MESSAGE = 'Only an XSR or SO can submit a Sub-Stockist KYC.';
export const SS_NO_SO_DECLARATION_MESSAGE = 'The SO Declaration flow is not available for Sub-Stockist KYC.';
export const SS_PAN_REQUIRED_MESSAGE = 'PAN is required for a Sub-Stockist KYC.';
export const SS_PAN_FORMAT_MESSAGE = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';
export const ssPanGstinMismatchMessage = (derived: string): string => `PAN must match the PAN inside the GSTIN (${derived}).`;
export const SS_GST_CERT_REQUIRED_MESSAGE = 'GST certificate upload is required when a GSTIN is entered.';
export const SS_PAN_CARD_REQUIRED_MESSAGE = 'PAN card upload is required when there is no GSTIN.';
export const KYC_POLICY_OWNER_ONLY_MESSAGE = 'Only a Gifsy Admin can change the KYC policy.';
export const KYC_POLICY_INVALID_MESSAGE = 'kycPolicy must be STANDARD or SUBSTOCKIST';

/** Contract §4 S1: XSR (rank 1) or SO (rank 2) on the canonical ladder — by level CODE rank, not role names. */
export function isSubstockistSubmitterLevel(levelCode: string | null | undefined): boolean {
  const r = levelRank(levelCode);
  return r === 1 || r === 2;
}

/**
 * Contract §4 S3–S8: the submission-time identity + document rule for a Sub-Stockist KYC. Pure; returns the 400
 * message or null. `pan` / `gstin` = the effective (re-KYC-lock-applied) values; `panEditable` = PAN can be provided
 * this submission (a locked PAN is never demanded); `hasGstCertificate` / `hasPanCard` = the document WILL be on the
 * submission (uploaded now or carried forward).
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
