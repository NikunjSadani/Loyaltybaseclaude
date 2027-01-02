/**
 * Canonical re-KYC field map — SINGLE SOURCE OF TRUTH (frontend).
 *
 * Keyed by the `reKycFlags` boolean key stored on `Outlet.reKycFlags` (the admin's
 * per-field re-KYC request). Drives BOTH:
 *   - the sales KYC wizard: which field is editable + highlighted on re-entry, and
 *   - the approver highlight (sales-senior detail + Gifsy reviewer): what was requested.
 *
 * MUST stay in sync with:
 *   - the backend map            api/src/common/rekyc-fields.ts
 *   - the ReKycFlags interface    api/src/admin-outlets/admin-outlets.service.ts
 *   - KYC_FIELD_TO_REKYCFLAGS     api/src/kyc/kyc.service.ts (group membership)
 *
 * NOTE: the previous ad-hoc wizard highlight referenced the WRONG keys for three
 * fields (`businessDoc`/`mobile`/`shopAddressDoc` instead of `gstCertificate`/
 * `mobileNumber`/`addressProof`), so those never highlighted. This map is the fix —
 * consume it via isWizardFieldFlagged/isWizardFieldEditable, never index reKycFlags
 * by a wizard key directly.
 */

import { GOV_REG_DOC_TYPES, GOV_REG_HEADING } from './gov-registration';

export type ReKycFlagKey =
  | 'outletName'
  | 'ownerName'
  | 'mobileNumber'
  | 'gstNumber'
  | 'panNumber'
  | 'streetAddress'
  | 'city'
  | 'pincode'
  | 'state'
  | 'bankName'
  | 'accountHolderName'
  | 'accountNumber'
  | 'ifscCode'
  | 'upiId'
  | 'gstCertificate'
  | 'ownerPhoto'
  | 'addressProof'
  | 'storeBoardPhoto'
  | 'cancelledCheque'
  | 'selfDeclaration';

/** The 7 Gifsy field-verification groups (mirror of KYC_FIELD_TO_REKYCFLAGS). */
export type ReKycFieldGroup =
  | 'PAYMENT'
  | 'GST_VALIDATION'
  | 'GST_DOCUMENT'
  | 'ADDRESS'
  | 'ADDRESS_DOCUMENT'
  | 'BOARD_PHOTO'
  | 'OWNER_PHOTO';

export interface ReKycFieldDef {
  /** wizard `form` state key (text fields). Absent for document / identity flags. */
  formKey?: string;
  /** wizard document-slot key (DOC_TYPE_MAP key). Absent for text / identity flags. */
  docKey?: string;
  /** Prisma DocumentType for document flags (matches the KYC document `type`). Absent for text flags. */
  docType?: string;
  /** human label for badges / approver highlight. */
  label: string;
  /** Gifsy 7-field review group, or null when the flag has no group. */
  group: ReKycFieldGroup | null;
}

/** All 20 re-KYC flag keys, in a stable display order (identity → GST → address → payment → docs). */
export const REKYC_FIELD_KEYS: ReKycFlagKey[] = [
  'outletName',
  'ownerName',
  'mobileNumber',
  'gstNumber',
  'panNumber',
  'streetAddress',
  'city',
  'pincode',
  'state',
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
  'gstCertificate',
  'ownerPhoto',
  'addressProof',
  'storeBoardPhoto',
  'cancelledCheque',
  'selfDeclaration',
];

/**
 * The canonical definition per flag. `Record<ReKycFlagKey, …>` makes TypeScript enforce
 * that all 20 keys are present — a missing key is a compile error.
 *
 * `outletName` has NO wizard field: the outlet name lives on the Outlet master (edited by
 * the admin master-data upload), not the KYC wizard, so it can't be self-corrected here.
 * It is still surfaced in the approver highlight when flagged.
 */
export const REKYC_FIELDS: Record<ReKycFlagKey, ReKycFieldDef> = {
  outletName: { label: 'Outlet Name', group: null },
  ownerName: { formKey: 'partnerName', label: 'Owner Name', group: null },
  mobileNumber: { formKey: 'mobile', label: 'Mobile Number', group: null },
  gstNumber: { formKey: 'gstNumber', label: 'GST Number', group: 'GST_VALIDATION' },
  panNumber: { formKey: 'panNumber', label: 'PAN Number', group: 'GST_VALIDATION' },
  streetAddress: { formKey: 'address', label: 'Street Address', group: 'ADDRESS' },
  city: { formKey: 'city', label: 'City', group: 'ADDRESS' },
  pincode: { formKey: 'pincode', label: 'Pincode', group: 'ADDRESS' },
  state: { formKey: 'state', label: 'State', group: 'ADDRESS' },
  bankName: { formKey: 'bankName', label: 'Bank Name', group: 'PAYMENT' },
  accountHolderName: { formKey: 'accountHolderName', label: 'Account Holder Name', group: 'PAYMENT' },
  accountNumber: { formKey: 'accountNumber', label: 'Account Number', group: 'PAYMENT' },
  ifscCode: { formKey: 'ifscCode', label: 'IFSC Code', group: 'PAYMENT' },
  upiId: { formKey: 'upiId', label: 'UPI ID', group: 'PAYMENT' },
  gstCertificate: { docKey: 'businessDoc', docType: 'GST_CERTIFICATE', label: 'GST Certificate', group: 'GST_DOCUMENT' },
  ownerPhoto: { docKey: 'ownerPhoto', docType: 'SELFIE', label: 'Owner Photo', group: 'OWNER_PHOTO' },
  addressProof: { docKey: 'shopAddressDoc', docType: 'SHOP_ESTABLISHMENT', label: 'Shop & Establishment Proof', group: 'ADDRESS_DOCUMENT' },
  storeBoardPhoto: { docKey: 'storeBoardPhoto', docType: 'STORE_BOARD_PHOTO', label: 'Store Board Photo', group: 'BOARD_PHOTO' },
  cancelledCheque: { docKey: 'cheque', docType: 'CANCELLED_CHEQUE', label: 'Cancelled Cheque', group: 'PAYMENT' },
  selfDeclaration: { docKey: 'selfDeclaration', docType: 'SELF_DECLARATION', label: 'Self Declaration', group: 'ADDRESS_DOCUMENT' },
};

/** The raw shape stored on Outlet.reKycFlags (20 booleans + a remarks string). */
export type ReKycFlags =
  | (Partial<Record<ReKycFlagKey, boolean>> & { remarks?: string })
  | null
  | undefined;

/** True when at least one field boolean is set (ignores `remarks`). This — not a bare
 *  null check — is the "re-KYC pending" signal, because a flags object always carries a
 *  `remarks` key even when no field is flagged. */
export function hasReKycFlags(flags: ReKycFlags): boolean {
  if (!flags || typeof flags !== 'object') return false;
  return REKYC_FIELD_KEYS.some((k) => flags[k] === true);
}

/** Submission statuses where a (re-)submission is under review in the approval pipeline.
 *  Mirrors the backend KYC_IN_FLIGHT_STATUSES. */
export const KYC_IN_FLIGHT_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'PENDING_SO_APPROVAL',
  'PENDING_ASM_APPROVAL',
  'PENDING_RSM_APPROVAL',
  'PENDING_GIFSY',
] as const;

/** True when the submission status is an under-review pipeline state. */
export function isKycInFlight(status: string | null | undefined): boolean {
  return !!status && (KYC_IN_FLIGHT_STATUSES as readonly string[]).includes(status);
}

/**
 * Re-KYC is ACTIONABLE (show "Re-KYC Required" / offer resubmit) only when the flags are
 * set AND no fresh submission is under review — the flags persist until approval, so a
 * just-resubmitted outlet still carries them while its new submission is in the pipeline.
 * Mirrors the backend isReKycActionable. (The approver highlight keeps using hasReKycFlags,
 * so it still shows during review.)
 */
export function isReKycActionable(flags: ReKycFlags, latestStatus: string | null | undefined): boolean {
  return hasReKycFlags(flags) && !isKycInFlight(latestStatus);
}

/** The admin's free-text re-KYC remark, or '' if none. */
export function reKycRemarks(flags: ReKycFlags): string {
  return flags && typeof flags.remarks === 'string' ? flags.remarks : '';
}

/**
 * PAYMENT DETAILS ARE ONE GROUP (owner-approved platform-wide 2026-12-07): any ONE of these flags opens the WHOLE
 * payment section on that re-KYC — the bank/UPI method (within the permitted rails), every bank field, the UPI ID and
 * the cheque slot. The per-field flag columns stay accepted; any of them unlocks the group.
 * MUST match api/src/common/rekyc-fields.ts PAYOUT_GROUP_FLAG_KEYS.
 */
export const PAYOUT_GROUP_FLAG_KEYS: readonly ReKycFlagKey[] = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
  'cancelledCheque',
];

/** The single label the payment group is shown as (rep banner + approver highlight). */
export const PAYOUT_GROUP_LABEL = 'Payment details (Bank or UPI)';

/** True when any payment-group flag is set (→ the whole payment section is editable). */
export function isPayoutGroupOpen(flags: ReKycFlags): boolean {
  return !!flags && PAYOUT_GROUP_FLAG_KEYS.some((k) => flags[k] === true);
}

/** The keys withPayoutNotOnFile sets — the payout TEXT fields (the cheque then counts as flagged via the group). */
const PAYOUT_NOT_ON_FILE_OPEN_KEYS: readonly ReKycFlagKey[] = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
];

/**
 * "NOTHING ON FILE ⇒ PAYMENT OPENS" (owner-approved platform-wide 2027-01-01) — mirror of
 * api/src/common/rekyc-fields.ts withPayoutNotOnFile. On a FIELD-FLAGGED re-KYC whose partner has NO payout method on
 * file (server-judged: existingKyc.payoutNotOnFile — never re-judged here), the payment group is OPEN as if flagged:
 * the rep chooses bank or UPI within the permitted rails and must fill it. Returns the EFFECTIVE flags (the wizard's
 * lock decisions); the admin's own flags stay untouched for wording ("Re-KYC requested for …").
 */
export function withPayoutNotOnFile(flags: ReKycFlags, payoutNotOnFile: boolean): ReKycFlags {
  if (!payoutNotOnFile || !flags || !hasReKycFlags(flags) || isPayoutGroupOpen(flags)) return flags;
  const out: Partial<Record<ReKycFlagKey, boolean>> & { remarks?: string } = { ...flags };
  for (const k of PAYOUT_NOT_ON_FILE_OPEN_KEYS) out[k] = true;
  return out;
}

/**
 * Audit #11 (owner 2027-01-01): may THIS viewer act on the KYC at its CURRENT stage? The server's live-approval view
 * (`canAct`) decides field stages (SO / ASM / RSM); the Gifsy stage (PENDING_GIFSY) is actioned by Gifsy operators.
 * The reviewer warning is shown only when this is true.
 */
export function viewerCanActNow(status: string | null | undefined, canAct: boolean | undefined, role: string | null | undefined): boolean {
  if (canAct === true) return true;
  return status === 'PENDING_GIFSY' && typeof role === 'string' && role.startsWith('GIFSY');
}

/** Reviewer warning (server getOne payoutMissingAfterApproval): approval leaves the outlet unpayable. */
export const PAYOUT_MISSING_REVIEW_WARNING =
  'Approving leaves this outlet unable to receive payouts. Reject it and ask the rep to add bank or UPI in the remark.';

/** reKycOpenedFields entry the wizard sends when the payment group opened ONLY because nothing was on file — the server
 *  refuses (stale page) if a payout method was saved meanwhile. MUST equal api kyc.service REKYC_PAYMENT_NOT_ON_FILE_FIELD. */
export const REKYC_PAYMENT_OPENED_FIELD = 'paymentDetails';

/** Rep notice when the payment group opened ONLY because no payout method is on file (both rails allowed). */
export const PAYOUT_NOT_ON_FILE_NOTICE =
  'No payment details are on file for this outlet — choose Bank or UPI and enter the payment details.';

/** The rep notice for the rails this outlet may actually use (audit #5 — never offer a rail the rep can't pick). */
export function payoutNotOnFileNotice(rails: readonly ('bank' | 'upi')[]): string {
  if (rails.length === 1 && rails[0] === 'bank') return 'No payment details are on file for this outlet — enter the bank details.';
  if (rails.length === 1 && rails[0] === 'upi') return 'No payment details are on file for this outlet — enter a UPI ID.';
  return PAYOUT_NOT_ON_FILE_NOTICE;
}

/** Banner suffix (audit #6): tells the rep up front that payment opened because nothing is on file. */
export const PAYOUT_NOT_ON_FILE_BANNER = `${PAYOUT_GROUP_LABEL} — none on file, required`;

/** Lock note (audit #8): a payout captured at redemption and not yet verified IS on file (hidden from the rep). */
export const PAYOUT_HIDDEN_ON_FILE_NOTE =
  'This outlet has a payout on file that is not yet verified, so payment can’t be changed in this re-KYC.';

/**
 * The flagged keys (booleans that are true), in canonical order — THE single place the payment group is expanded:
 * when any payment-group flag is set, every payment-group key counts as flagged, so isWizardFieldFlagged /
 * isWizardFieldEditable / lib/payout-rail (editable fields, reachable rails, the method toggle) all see the group.
 */
export function flaggedKeys(flags: ReKycFlags): ReKycFlagKey[] {
  if (!flags) return [];
  const group = isPayoutGroupOpen(flags);
  return REKYC_FIELD_KEYS.filter((k) => flags[k] === true || (group && PAYOUT_GROUP_FLAG_KEYS.includes(k)));
}

/** Is a wizard field (looked up by its form key OR doc key) flagged for re-KYC? */
export function isWizardFieldFlagged(flags: ReKycFlags, wizardKey: string): boolean {
  if (!hasReKycFlags(flags)) return false;
  return flaggedKeys(flags).some((k) => {
    const d = REKYC_FIELDS[k];
    return d.formKey === wizardKey || d.docKey === wizardKey;
  });
}

/** Why a required text value on file can't stand (server-judged — api/src/common/rekyc-fields textIssueOnFile). */
export type TextIssue = 'MISSING' | 'INVALID';

/**
 * What the outlet has ON FILE from its previous KYC (re-KYC only) — BOTH judged by the server, never here:
 *   - `docTypes`: the document types on the previous submission — existingKyc.onFileDocTypes (the SAME submission
 *     the server carries documents forward from). Absent / null = unknown (older server) → no relaxation.
 *   - `textIssues`: existingKyc.onFileTextIssues — the unflagged REQUIRED text fields (partnerName, address, city,
 *     state, pincode) whose value on file is MISSING / INVALID, judged from exactly the columns the server pins — plus
 *     `mobile: 'MISSING'` when the partner has NO phone on file (a stored mobile is never format-judged).
 */
export interface ReKycOnFile {
  docTypes?: readonly string[] | null;
  textIssues?: Partial<Record<string, TextIssue>> | null;
}

/**
 * ⚖️ OWNER DECISION (2026-12-07): Option A — THE one switch for the scope of the "nothing on file" rule.
 *   'WHEN_RELATED_FIELDS_FLAGGED' (DECIDED, active): owner photo / address proof / board photo / self-declaration
 *       (and the 5 required text fields) always open when missing; an empty CHEQUE opens only when the re-KYC is
 *       changing PAYOUT details — any of bankName, accountHolderName, accountNumber, ifscCode OR upiId flagged
 *       ("bank account details" = bank OR UPI, owner) — and only in bank mode with the bank rail reachable (UPI
 *       mode → no cheque); an empty GST / registration document opens only when GST number or PAN is flagged.
 *   'ALWAYS' (previous): every unflagged empty document slot opens on ANY field-flagged re-KYC.
 * MUST stay equal to api/src/common/rekyc-fields.ts notOnFileScope().
 */
export type NotOnFileScope = 'ALWAYS' | 'WHEN_RELATED_FIELDS_FLAGGED';
export function notOnFileScope(): NotOnFileScope {
  return 'WHEN_RELATED_FIELDS_FLAGGED';
}

/** Whether the "nothing on file" rule applies to this flag key on this re-KYC (scope switch above).
 *  "Changing payout details" = the payment group is open (any bank field / UPI / cheque flagged). */
export function isNotOnFileRuleInScope(k: ReKycFlagKey, flags: ReKycFlags, scope: NotOnFileScope = notOnFileScope()): boolean {
  if (scope === 'ALWAYS' || !flags) return true;
  if (k === 'cancelledCheque') return isPayoutGroupOpen(flags);
  if (k === 'gstCertificate') return flags.gstNumber === true || flags.panNumber === true;
  return true;
}

/** The canonical flag key behind a wizard key (form key or doc key), if any. */
function flagKeyFor(wizardKey: string): ReKycFlagKey | undefined {
  return REKYC_FIELD_KEYS.find((k) => REKYC_FIELDS[k].formKey === wizardKey || REKYC_FIELDS[k].docKey === wizardKey);
}

/** The server-judged issue with an unflagged required text field on file (field-flagged re-KYC only), or null. */
export function wizardTextIssue(flags: ReKycFlags, wizardKey: string, onFile?: ReKycOnFile | null): TextIssue | null {
  if (!onFile?.textIssues || !hasReKycFlags(flags) || isWizardFieldFlagged(flags, wizardKey)) return null;
  const issue = onFile.textIssues[wizardKey];
  return issue === 'MISSING' || issue === 'INVALID' ? issue : null;
}

/**
 * THE "nothing on file" rule (mirror of the server's notOnFileDocTypes / reKycTextIssues). True only on a
 * FIELD-FLAGGED re-KYC, for a slot the admin did NOT flag, when:
 *   - a DOCUMENT slot has no document of its type(s) on the previous submission (the GST / registration slot
 *     `businessDoc` counts any registration type) and the rule is in scope (notOnFileScope), or
 *   - the server reports the REQUIRED text field MISSING / INVALID on file (onFileTextIssues).
 * Such a slot is EDITABLE (and required wherever the normal rules require it) — the wizard shows a
 * "Not on file — …" / "Invalid on file — …" note. A slot that HAS a document / a valid value stays locked unless
 * flagged. (The cheque's extra bank-rail condition lives in the wizard, which owns the rail context.)
 */
export function isWizardFieldMissingOnFile(flags: ReKycFlags, wizardKey: string, onFile?: ReKycOnFile | null): boolean {
  if (!onFile || !hasReKycFlags(flags) || isWizardFieldFlagged(flags, wizardKey)) return false;
  const k = flagKeyFor(wizardKey);
  if (!k) return false;
  const def = REKYC_FIELDS[k];
  if (def.docKey === wizardKey) {
    if (!onFile.docTypes || !isNotOnFileRuleInScope(k, flags)) return false;
    const types: readonly string[] = k === 'gstCertificate' ? GOV_REG_DOC_TYPES : def.docType ? [def.docType] : [];
    return types.length > 0 && !types.some((t) => onFile.docTypes!.includes(t));
  }
  return wizardTextIssue(flags, wizardKey, onFile) !== null;
}

/** A document slot that HAS a document on file (server list known) — the server carries it forward. */
export function isDocOnFile(wizardKey: string, onFile?: ReKycOnFile | null): boolean {
  if (!onFile?.docTypes) return false;
  const k = flagKeyFor(wizardKey);
  if (!k) return false;
  const def = REKYC_FIELDS[k];
  if (def.docKey !== wizardKey) return false;
  const types: readonly string[] = k === 'gstCertificate' ? GOV_REG_DOC_TYPES : def.docType ? [def.docType] : [];
  return types.some((t) => onFile.docTypes!.includes(t));
}

/** Reviewer tag for a field / document captured in a slot that had NOTHING on file (server getOne reKycNotOnFile). */
export const NEWLY_CAPTURED_TAG = 'Newly captured — nothing was on file';
/** Labels for reKycNotOnFile.fields (CreateKycDto names) and .docTypes (KYC document types). */
export const NOT_ON_FILE_FIELD_LABELS: Readonly<Record<string, string>> = {
  partnerName: 'Owner / contact name',
  mobile: 'Mobile number',
  address: 'Street address',
  city: 'City',
  state: 'State',
  pincode: 'Pincode',
  // Sub-Stockist KYC only (audit F4): a PAN empty / invalid on file, opened and re-entered on a re-KYC.
  panNumber: 'PAN',
  // The payment group opened because NO payout method was on file (withPayoutNotOnFile) and the rep set one.
  paymentDetails: 'Payment details (Bank or UPI)',
};
export const NOT_ON_FILE_DOC_LABELS: Readonly<Record<string, string>> = {
  SELFIE: 'Owner photo',
  SHOP_ESTABLISHMENT: 'Address proof',
  STORE_BOARD_PHOTO: 'Store board photo',
  CANCELLED_CHEQUE: 'Cancelled cheque',
  SELF_DECLARATION: 'Self declaration',
  GST_CERTIFICATE: 'GST certificate',
  GOVREG_FSSAI_LICENSE: 'FSSAI licence',
  GOVREG_TRADE_LICENSE: 'Trade licence',
  GOVREG_SHOP_ESTABLISHMENT: 'Shop & Establishment registration',
  GOVREG_UDYAM_CERTIFICATE: 'Udyam certificate',
  GOVREG_OTHER: 'Registration document (other)',
};

/** Was THIS field flagged by the admin itself (not merely opened by the payment group)? Drives wording only. */
export function isWizardFieldFlaggedItself(flags: ReKycFlags, wizardKey: string): boolean {
  if (!flags) return false;
  return REKYC_FIELD_KEYS.some(
    (k) => flags[k] === true && (REKYC_FIELDS[k].formKey === wizardKey || REKYC_FIELDS[k].docKey === wizardKey),
  );
}

/**
 * Editability of a mapped KYC field during wizard re-entry:
 *   - no field flags present (first-time OR blanket rejection) → editable (full form)
 *   - field flags present → editable if THIS field is the one the admin flagged, OR (when `onFile` is given) it has
 *     nothing on file (isWizardFieldMissingOnFile)
 *
 * NOTE: this governs the MAPPED KYC data fields only. The consent step (OTP, signature,
 * terms) is always re-collected on resubmit and must stay active regardless.
 */
export function isWizardFieldEditable(flags: ReKycFlags, wizardKey: string, onFile?: ReKycOnFile | null): boolean {
  if (!hasReKycFlags(flags)) return true;
  return isWizardFieldFlagged(flags, wizardKey) || isWizardFieldMissingOnFile(flags, wizardKey, onFile);
}

/**
 * Human labels of the flagged fields (approver highlight + wizard summary).
 * `opts.govReg` = the record's tenant has `kycGovRegistrationDoc` ON (review screens: the server's `govRegistration`
 * key is present; capture wizard: the tenant feature) → `gstCertificate` reads "Government Registration Document".
 * Omitted / false → exactly today's labels (flag-OFF tenants, incl. Deoleo).
 */
export function flaggedLabels(flags: ReKycFlags, opts?: { govReg?: boolean }): string[] {
  const out: string[] = [];
  for (const k of flaggedKeys(flags)) {
    // The payment group is listed ONCE (owner 2026-12-07), at the position of its first key.
    if (PAYOUT_GROUP_FLAG_KEYS.includes(k)) {
      if (!out.includes(PAYOUT_GROUP_LABEL)) out.push(PAYOUT_GROUP_LABEL);
      continue;
    }
    out.push(opts?.govReg === true && k === 'gstCertificate' ? GOV_REG_HEADING : REKYC_FIELDS[k].label);
  }
  return out;
}

/** Prisma DocumentType values whose flag is set — to badge flagged document tabs/rows in the reviewer. */
export function flaggedDocTypes(flags: ReKycFlags): string[] {
  const types = new Set<string>();
  for (const k of flaggedKeys(flags)) {
    // Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §8.2): `gstCertificate` governs the
    // registration document of every type, so a flagged FSSAI / Udyam / … doc is badged too. Flag-OFF tenants never
    // hold GOVREG_* docs, so their badges are unchanged.
    if (k === 'gstCertificate') {
      for (const t of GOV_REG_DOC_TYPES) types.add(t);
      continue;
    }
    const t = REKYC_FIELDS[k].docType;
    if (t) types.add(t);
  }
  return [...types];
}

/** Flagged Gifsy review groups (dedup), for the 7-field reviewer highlight. */
export function flaggedGroups(flags: ReKycFlags): ReKycFieldGroup[] {
  const gs = new Set<ReKycFieldGroup>();
  for (const k of flaggedKeys(flags)) {
    const g = REKYC_FIELDS[k].group;
    if (g) gs.add(g);
  }
  return [...gs];
}
