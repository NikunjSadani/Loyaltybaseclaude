/**
 * substockist-kyc.helper.ts — pure (no Prisma, no I/O) rules for the Sub-Stockist KYC policy. Contract:
 * platform/docs/plans/SUBSTOCKIST-KYC.md. Shared by KycService, GifsyService and the specs so the messages and
 * rules can never diverge. Approval follows the tenant's NORMAL chain — nothing here touches it.
 */
import { PAN_REGEX } from '../common/gov-registration';
import { levelRank } from './kyc-live-approver';
import { hasReKycFlags, isReKycFlagSet, type ReKycFlags } from '../common/rekyc-fields';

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
export function isSubstockistSubmitterLevel(
  levelCode: string | null | undefined,
  levelNumber?: number | null,
): boolean {
  // The canonical code first; a tenant-specific code (e.g. 'ISR') falls back to the level's numeric position on the
  // ladder (SalesHierarchyLevel.level: 1 = the bottom (XSR), 2 = the next (SO)) — never a role-name guess.
  const r = levelRank(levelCode) ?? (levelNumber === 1 || levelNumber === 2 ? levelNumber : null);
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

/** Audit F1: the identity-document entries whose upload carries no real file. */
export const ssFilelessDocMessage = (types: string[]): string =>
  `The ${types.map((t) => (t === 'PAN_CARD' ? 'PAN card' : 'GST certificate')).join(' and ')} upload has no file — upload it again.`;

/** Review F3: a GSTIN clear refused because this partner's GSTIN is the group GSTIN for `n` other linked outlets. */
export const ssGroupGstinSourceMessage = (n: number): string =>
  `This GST number is shared by ${n} linked outlet${n === 1 ? '' : 's'} in the same group — it can't be removed here. Ask Gifsy to ungroup them first.`;

/**
 * Review F5: a reviewer tried to set a GST Registration Type other than Unregistered on a Sub-Stockist KYC whose GST
 * number is being removed (approval applies the staged Unregistered).
 */
export const SS_GST_CLEAR_UNREGISTERED_MESSAGE =
  'GST Registration Type is set to Unregistered because the GST number is being removed in this KYC — it cannot be changed to Regular or Composition.';

/** A real `data:` URL (mime + base64 payload of meaningful length) — never a stub like "x". */
const REAL_DATA_URL = /^data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]{16,}={0,2}$/i;

/**
 * Audit F1: does this `documents[]` entry carry a REAL file — a storage key under `kyc/<clientId>/` (the same rule as
 * the post-create document loop) or a real data URL? A type-only placeholder (`{ type: 'PAN_CARD' }`) or a junk
 * data URL is not a document and must never satisfy the Sub-Stockist rule.
 */
export function hasRealDocumentFile(
  d: { fileKey?: string | null; dataUrl?: string | null } | null | undefined,
  clientId: string,
): boolean {
  if (!d) return false;
  if (typeof d.fileKey === 'string' && d.fileKey.startsWith(`kyc/${clientId}/`) && d.fileKey.length > `kyc/${clientId}/`.length) return true;
  return typeof d.dataUrl === 'string' && REAL_DATA_URL.test(d.dataUrl.trim());
}

/**
 * Audit F4: on a FIELD-FLAGGED Sub-Stockist re-KYC an unflagged PAN that is EMPTY / INVALID on file is OPENED (and
 * then demanded — S3) like a nothing-on-file text field; else the KYC could be approved with no valid PAN.
 * Returns the issue, or null (flagged / valid / no field flags).
 */
export function substockistPanIssueOnFile(flags: ReKycFlags, storedPan: unknown): 'MISSING' | 'INVALID' | null {
  if (!hasReKycFlags(flags) || isReKycFlagSet(flags, 'panNumber')) return null;
  const v = storedPan === null || storedPan === undefined ? '' : String(storedPan).trim().toUpperCase();
  if (v === '') return 'MISSING';
  return PAN_REGEX.test(v) ? null : 'INVALID';
}
