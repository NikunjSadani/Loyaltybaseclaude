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
 * Review F2 — THE GSTIN the server judges for "no GSTIN" (KycService.create text.gstNumber after the re-KYC text lock):
 * a LOCKED GST number is pinned to the stored one whatever the form holds; an editable one is what the wizard SENDS
 * (blank when a non-GST registration document is picked). Every Sub-Stockist "no GSTIN" decision in the wizard (the
 * registration-document optional rule, the PAN-card slot, the S7/S8 document rule) reads this one value.
 */
export function substockistEffectiveGstin(args: {
  gstLocked: boolean;
  storedGstin: string | null | undefined;
  typedGstin: string | null | undefined;
  nonGstDocPicked: boolean;
}): string {
  if (args.gstLocked) return (args.storedGstin ?? '').trim();
  return args.nonGstDocPicked ? '' : (args.typedGstin ?? '').trim();
}

/** MIRROR of the server's ssNoGstin (planGovRegistration / create): blank effective GSTIN only. */
export const substockistNoGstin = (effectiveGstin: string | null | undefined): boolean =>
  (effectiveGstin ?? '').trim() === '';

/**
 * Review F5 (admin review): the submission removes the GST number (staged `gstNumber: null`) and stages UNREGISTERED
 * under the Sub-Stockist policy → the GST Registration Type is locked to Unregistered (the server refuses others).
 */
export function isSsGstClearUnregistered(kycPolicy: unknown, proposedPartner: unknown): boolean {
  if (!isSubstockistPolicy(kycPolicy)) return false;
  if (!proposedPartner || typeof proposedPartner !== 'object' || Array.isArray(proposedPartner)) return false;
  const p = proposedPartner as Record<string, unknown>;
  return 'gstNumber' in p && p.gstNumber === null && p.gstRegistrationType === 'UNREGISTERED';
}

export const SS_GST_CLEAR_UNREGISTERED_NOTE = 'Set to Unregistered because the GST number is being removed.';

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
