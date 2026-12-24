/**
 * Sub-Stockist KYC policy — frontend helpers.
 * Contract (source of truth): platform/docs/plans/SUBSTOCKIST-KYC.md. The SERVER enforces every rule; these helpers
 * only drive the UI (the console selector, the wizard's live document requirements).
 */
import { flaggedKeys, hasReKycFlags, type ReKycFlags } from '@/lib/rekyc-fields';

export const SUBSTOCKIST_POLICY = 'SUBSTOCKIST' as const;
export type KycPolicy = 'STANDARD' | typeof SUBSTOCKIST_POLICY;

export const isSubstockistPolicy = (p: unknown): boolean => p === SUBSTOCKIST_POLICY;

/** Same PAN rule as the server (PAN_REGEX), after trim + upper-case. */
export const SS_PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const SS_PAN_FORMAT_MESSAGE = 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).';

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

/**
 * MIRROR of api/src/common/rekyc-fields.ts substockistPanCardOpen — on a FIELD-FLAGGED re-KYC of a Sub-Stockist outlet
 * the PAN card upload is open when its document rule could require it: the GSTIN / PAN / GST-document side is flagged,
 * or no PAN card is on file (on-file list unknown → only the flags open it). No field flags (first KYC / blanket) →
 * open. The server carries the prior PAN card when the rep sends none.
 */
export function substockistPanCardOpen(flags: ReKycFlags, onFileDocTypes?: readonly string[] | null): boolean {
  if (!hasReKycFlags(flags)) return true;
  const keys = flaggedKeys(flags) as string[];
  if (['gstNumber', 'panNumber', 'gstCertificate'].some((k) => keys.includes(k))) return true;
  if (!onFileDocTypes) return false;
  return !onFileDocTypes.includes('PAN_CARD');
}
