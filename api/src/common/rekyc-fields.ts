/**
 * Canonical re-KYC field map — SINGLE SOURCE OF TRUTH (backend).
 *
 * Keyed by the `reKycFlags` boolean key stored on `Outlet.reKycFlags` (the admin's
 * per-field re-KYC request). Drives the backend-enforced re-KYC LOCK: on resubmit, a
 * non-flagged field's value is pinned to what is already stored — a tampered payload
 * cannot change a field the admin did not flag.
 *
 * MUST stay in sync with:
 *   - the frontend map           platform/src/lib/rekyc-fields.ts
 *   - the ReKycFlags interface    api/src/admin-outlets/admin-outlets.service.ts
 *   - KYC_FIELD_TO_REKYCFLAGS     api/src/kyc/kyc.service.ts (group membership)
 *
 * The `docType` strings below MUST match the KYC document `type` values used in the
 * submit payload (Prisma DocumentType): GST_CERTIFICATE, SELFIE, SHOP_ESTABLISHMENT,
 * STORE_BOARD_PHOTO, CANCELLED_CHEQUE, SELF_DECLARATION.
 */

import { GOV_REG_DOC_TYPES } from './gov-registration';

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

export type ReKycFieldGroup =
  | 'PAYMENT'
  | 'GST_VALIDATION'
  | 'GST_DOCUMENT'
  | 'ADDRESS'
  | 'ADDRESS_DOCUMENT'
  | 'BOARD_PHOTO'
  | 'OWNER_PHOTO';

export interface ReKycFieldDef {
  /** CreateKycDto property carrying this value (text fields only). */
  dtoField?: string;
  /** KYC document `type` (DocumentType) for document flags. */
  docType?: string;
  /** Gifsy 7-field review group, or null. */
  group: ReKycFieldGroup | null;
  /** human label (errors / logs). */
  label: string;
}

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
 * `Record<ReKycFlagKey, …>` makes TypeScript enforce all 20 keys are present.
 * `outletName` has no dtoField/docType: the outlet name is master data, not a KYC field.
 */
export const REKYC_FIELDS: Record<ReKycFlagKey, ReKycFieldDef> = {
  outletName: { group: null, label: 'Outlet Name' },
  ownerName: { dtoField: 'partnerName', group: null, label: 'Owner Name' },
  mobileNumber: { dtoField: 'mobile', group: null, label: 'Mobile Number' },
  gstNumber: { dtoField: 'gstNumber', group: 'GST_VALIDATION', label: 'GST Number' },
  panNumber: { dtoField: 'panNumber', group: 'GST_VALIDATION', label: 'PAN Number' },
  streetAddress: { dtoField: 'address', group: 'ADDRESS', label: 'Street Address' },
  city: { dtoField: 'city', group: 'ADDRESS', label: 'City' },
  pincode: { dtoField: 'pincode', group: 'ADDRESS', label: 'Pincode' },
  state: { dtoField: 'state', group: 'ADDRESS', label: 'State' },
  bankName: { dtoField: 'bankName', group: 'PAYMENT', label: 'Bank Name' },
  accountHolderName: { dtoField: 'accountHolderName', group: 'PAYMENT', label: 'Account Holder Name' },
  accountNumber: { dtoField: 'accountNumber', group: 'PAYMENT', label: 'Account Number' },
  ifscCode: { dtoField: 'ifscCode', group: 'PAYMENT', label: 'IFSC Code' },
  upiId: { dtoField: 'upiId', group: 'PAYMENT', label: 'UPI ID' },
  gstCertificate: { docType: 'GST_CERTIFICATE', group: 'GST_DOCUMENT', label: 'GST Certificate' },
  ownerPhoto: { docType: 'SELFIE', group: 'OWNER_PHOTO', label: 'Owner Photo' },
  addressProof: { docType: 'SHOP_ESTABLISHMENT', group: 'ADDRESS_DOCUMENT', label: 'Shop & Establishment Proof' },
  storeBoardPhoto: { docType: 'STORE_BOARD_PHOTO', group: 'BOARD_PHOTO', label: 'Store Board Photo' },
  cancelledCheque: { docType: 'CANCELLED_CHEQUE', group: 'PAYMENT', label: 'Cancelled Cheque' },
  selfDeclaration: { docType: 'SELF_DECLARATION', group: 'ADDRESS_DOCUMENT', label: 'Self Declaration' },
};

export type ReKycFlags =
  | (Partial<Record<ReKycFlagKey, boolean>> & { remarks?: string })
  | null
  | undefined;

/** True when at least one field boolean is set (ignores `remarks`). The "re-KYC pending"
 *  signal — mirrors isReKycPending() but flag-aware, not just key-count. */
export function hasReKycFlags(flags: ReKycFlags): boolean {
  if (!flags || typeof flags !== 'object') return false;
  return REKYC_FIELD_KEYS.some((k) => flags[k] === true);
}

/**
 * PAYMENT DETAILS ARE ONE GROUP (owner-approved platform-wide 2026-12-07): any ONE of these flags opens the WHOLE
 * payment section on that re-KYC — the bank/UPI method (within the permitted rails), every bank field, the UPI ID and
 * the cheque slot. The per-field flag columns stay accepted (backward compatible); any of them unlocks the group.
 * MUST match platform/src/lib/rekyc-fields.ts PAYOUT_GROUP_FLAG_KEYS.
 */
export const PAYOUT_GROUP_FLAG_KEYS: readonly ReKycFlagKey[] = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
  'cancelledCheque',
];

/** True when any payment-group flag is set (→ the whole payment section is editable). */
export function isPayoutGroupOpen(flags: ReKycFlags): boolean {
  return !!flags && PAYOUT_GROUP_FLAG_KEYS.some((k) => flags[k] === true);
}

/**
 * The flag keys set by withPayoutNotOnFile — the payout TEXT fields (the cheque is then group-flagged through
 * flaggedKeys; it is deliberately NOT set itself, so a cheque on file is still carried forward when the rep sends none).
 */
const PAYOUT_NOT_ON_FILE_OPEN_KEYS: readonly ReKycFlagKey[] = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
];

/**
 * "NOTHING ON FILE ⇒ PAYMENT OPENS" (owner-approved platform-wide 2027-01-01). On a FIELD-FLAGGED re-KYC of a partner
 * with NO payout method on file (payout-rail.helper isPayoutMissingOnFile: no UPI ID AND no complete bank account —
 * account number + IFSC), the payment group is treated as OPEN exactly as if the admin had flagged it: the rep picks
 * bank or UPI (within the mandate / tenant UPI gate), fills it, and the cheque slot opens with it. Returns the EFFECTIVE
 * flags for every lock decision of THIS submission (never persisted). Unchanged when the partner has a payout method
 * on file, when there are no field flags (blanket re-KYC — already fully editable) or the group is already open.
 * MUST match platform/src/lib/rekyc-fields.ts withPayoutNotOnFile.
 */
export function withPayoutNotOnFile(flags: ReKycFlags, payoutNotOnFile: boolean): ReKycFlags {
  if (!payoutNotOnFile || !flags || !hasReKycFlags(flags) || isPayoutGroupOpen(flags)) return flags;
  const out: Partial<Record<ReKycFlagKey, boolean>> & { remarks?: string } = { ...flags };
  for (const k of PAYOUT_NOT_ON_FILE_OPEN_KEYS) out[k] = true;
  return out;
}

/**
 * Flagged keys (true booleans), in canonical order — THE single place the payment group is expanded: when any
 * payment-group flag is set, every payment-group key counts as flagged. Every lock decision (text lock, document
 * lock, payout editability, canProvide) reads flags through this (or isReKycFlagSet), so they all see the group.
 */
export function flaggedKeys(flags: ReKycFlags): ReKycFlagKey[] {
  if (!flags) return [];
  const group = isPayoutGroupOpen(flags);
  return REKYC_FIELD_KEYS.filter((k) => flags[k] === true || (group && PAYOUT_GROUP_FLAG_KEYS.includes(k)));
}

/** Is this flag key set — group-aware (a payment-group key is set when any payment-group flag is)? */
export function isReKycFlagSet(flags: ReKycFlags, key: string): boolean {
  return (flaggedKeys(flags) as string[]).includes(key);
}

/** dtoField names that ARE flagged (editable text fields). */
export function flaggedDtoFields(flags: ReKycFlags): string[] {
  return flaggedKeys(flags)
    .map((k) => REKYC_FIELDS[k].dtoField)
    .filter((f): f is string => !!f);
}

/**
 * Document `type` values the rep is ALLOWED to (re)submit on this resubmission:
 *   - no field flags (first-time / blanket) → null, meaning "all documents allowed"
 *   - field flags present → the flagged document types PLUS every re-KYC document slot that has
 *     NOTHING on file (see isDocSlotMissingOnFile) — an unflagged slot with no previous document
 *     must be capturable, or a re-KYC that requires it can never complete (imported outlets).
 * A null return is the caller's signal to process every document unchanged.
 *
 * `onFileDocTypes` = the document types on the previous submission (the SAME submission the
 * carry-forward copies from). Omitted → only flagged types (the pre-2026-12 behaviour).
 * A slot that HAS a document on file is never added: it stays locked (carried forward) unless flagged.
 */
export function allowedDocTypes(
  flags: ReKycFlags,
  onFileDocTypes?: Iterable<string> | null,
  ctx?: NotOnFileContext,
): Set<string> | null {
  if (!hasReKycFlags(flags)) return null;
  const out = new Set<string>();
  for (const k of flaggedKeys(flags)) {
    // Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §6.4): the `gstCertificate` flag governs the
    // registration document of EVERY type (GST + the five GOVREG_*), so a flagged rep may switch / re-upload any of
    // them and carry-forward excludes all six. Inert for flag-OFF tenants — the server rejects GOVREG_* there (§5.1).
    for (const t of docTypesForFlag(k)) out.add(t);
  }
  for (const t of notOnFileDocTypes(flags, onFileDocTypes, ctx)) out.add(t);
  if (substockistPanCardOpen(flags, onFileDocTypes, ctx)) out.add('PAN_CARD');
  // Sub-Stockist (audit F2): a flagged GSTIN may change, and a changed GSTIN needs its own certificate — so the GST
  // certificate upload opens whenever the GSTIN is flagged (the caller keeps the prior one when the rep sends none and
  // the GSTIN is unchanged, and refuses a carried one when it changed).
  if (ctx?.substockistPolicy === true && isReKycFlagSet(flags, 'gstNumber')) out.add('GST_CERTIFICATE');
  return out;
}

/** GSTIN / PAN-side re-KYC flags: the keys whose change can make the Sub-Stockist rule demand a PAN card. */
const SUBSTOCKIST_PAN_CARD_TRIGGER_KEYS = ['gstNumber', 'panNumber', 'gstCertificate'] as const;

/**
 * Sub-Stockist KYC (platform/docs/plans/SUBSTOCKIST-KYC.md §4 S8): no re-KYC flag governs the PAN card, so a
 * field-flagged re-KYC would drop a PAN card upload — while the policy's document rule demands one whenever there is
 * no GSTIN (deadlock: GSTIN flagged + cleared, nothing on file). The PAN card is therefore OPEN on a Sub-Stockist
 * re-KYC whenever its document rule could require it: the GSTIN / PAN / GST-document side is flagged, or no PAN card
 * is on file. The caller still carries the prior PAN card forward when the rep sends none. STANDARD (flag false /
 * absent) → never (unchanged).
 */
export function substockistPanCardOpen(
  flags: ReKycFlags,
  onFileDocTypes?: Iterable<string> | null,
  ctx?: NotOnFileContext,
): boolean {
  if (ctx?.substockistPolicy !== true || !hasReKycFlags(flags)) return false;
  if (SUBSTOCKIST_PAN_CARD_TRIGGER_KEYS.some((k) => isReKycFlagSet(flags, k))) return true;
  if (!onFileDocTypes) return false; // on-file list unknown → only the flag triggers (conservative)
  return ![...onFileDocTypes].includes('PAN_CARD');
}

/** KycDocument.metadata key/value marking a document captured in a slot OPENED by the "nothing on file" rule
 *  (reviewers see "Newly captured — nothing was on file"). The submission's DRAFT status-history row also records
 *  { reKycNotOnFile: { fields, docTypes } } — see KycService.create(). */
export const REKYC_OPENED_META_KEY = 'openedBecause';
export const REKYC_OPENED_NOT_ON_FILE = 'NOT_ON_FILE';

/** Extra facts the "nothing on file" rule needs (all optional → the conservative reading). */
export interface NotOnFileContext {
  /**
   * The BANK rail is reachable on this re-KYC: account number AND IFSC each flagged OR already stored (the
   * VISIBLE stored value — a hidden self-captured payout counts as empty), exactly as the wizard's
   * lib/payout-rail isRailReachable('bank'). A cheque only verifies a bank account, so an empty cheque slot is
   * opened only when there is a bank account to verify. Absent → treated as NOT reachable (cheque stays shut).
   */
  bankRailReachable?: boolean;
  /** The submission is under the Sub-Stockist KYC policy (SUBSTOCKIST) — see substockistPanCardOpen. */
  substockistPolicy?: boolean;
}

/**
 * ⚖️ OWNER DECISION (2026-12-07): Option A — THE one switch for the scope of the "nothing on file" rule.
 *   'WHEN_RELATED_FIELDS_FLAGGED' (DECIDED, active): owner photo / address proof / board photo / self-declaration
 *       (and the 5 required text fields) always open when missing; an empty CHEQUE opens only when the re-KYC is
 *       changing PAYOUT details — any of bankName, accountHolderName, accountNumber, ifscCode OR upiId flagged
 *       ("bank account details" = bank OR UPI, owner) — and still only when the bank rail is reachable (UPI mode →
 *       no cheque); an empty GST / registration document opens only when GST number or PAN is flagged.
 *   'ALWAYS' (previous): every unflagged empty document slot opens on ANY field-flagged re-KYC.
 * MUST stay equal to platform/src/lib/rekyc-fields.ts notOnFileScope().
 */
export type NotOnFileScope = 'ALWAYS' | 'WHEN_RELATED_FIELDS_FLAGGED';
export function notOnFileScope(): NotOnFileScope {
  return 'WHEN_RELATED_FIELDS_FLAGGED';
}

/** Whether the "nothing on file" rule applies to this document flag key on this re-KYC (scope switch above).
 *  "Changing payout details" = the payment group is open (any of bank fields / UPI / cheque flagged). */
export function isNotOnFileRuleInScope(k: ReKycFlagKey, flags: ReKycFlags, scope: NotOnFileScope = notOnFileScope()): boolean {
  if (scope === 'ALWAYS' || !flags) return true;
  if (k === 'cancelledCheque') return isPayoutGroupOpen(flags);
  if (k === 'gstCertificate') return isReKycFlagSet(flags, 'gstNumber') || isReKycFlagSet(flags, 'panNumber');
  return true;
}

/**
 * The document types OPENED by the "nothing on file" rule on this re-KYC: unflagged doc slots with nothing on
 * file and in scope (notOnFileScope). Empty when there are no field flags or the on-file list is unknown.
 * NOTE (cheque): under Option A the cheque is in scope only when the PAYMENT GROUP is open — and then it is already
 * (group-)flagged, so the cheque branch below never fires today; it only matters under the 'ALWAYS' scope, where an
 * empty cheque slot additionally needs a reachable bank rail.
 */
export function notOnFileDocTypes(
  flags: ReKycFlags,
  onFileDocTypes?: Iterable<string> | null,
  ctx?: NotOnFileContext,
): Set<string> {
  const out = new Set<string>();
  if (!hasReKycFlags(flags) || !onFileDocTypes) return out;
  const onFile = new Set(onFileDocTypes);
  for (const k of REKYC_DOC_FLAG_KEYS) {
    if (isReKycFlagSet(flags, k)) continue;
    if (!isDocSlotMissingOnFile(k, onFile) || !isNotOnFileRuleInScope(k, flags)) continue;
    if (k === 'cancelledCheque' && ctx?.bankRailReachable !== true) continue;
    for (const t of docTypesForFlag(k)) out.add(t);
  }
  return out;
}

/** The re-KYC flag keys that govern a DOCUMENT slot (ownerPhoto, addressProof, cheque, GST/registration doc …). */
export const REKYC_DOC_FLAG_KEYS: ReKycFlagKey[] = REKYC_FIELD_KEYS.filter((k) => !!REKYC_FIELDS[k].docType);

/** The document types a flag key governs (gstCertificate → all six registration types). */
export function docTypesForFlag(k: ReKycFlagKey): readonly string[] {
  if (k === 'gstCertificate') return GOV_REG_DOC_TYPES;
  const t = REKYC_FIELDS[k].docType;
  return t ? [t] : [];
}

/**
 * THE "nothing on file" rule for a re-KYC document slot (mirror: platform/src/lib/rekyc-fields.ts
 * isWizardFieldMissingOnFile). True when the slot's flag key governs a document and NONE of its
 * document types is on the previous submission. Such a slot is EDITABLE in a field-flagged re-KYC
 * even when not flagged (and required wherever the normal rules require it).
 */
export function isDocSlotMissingOnFile(k: ReKycFlagKey, onFileDocTypes: Iterable<string>): boolean {
  const types = docTypesForFlag(k);
  if (types.length === 0) return false;
  const onFile = onFileDocTypes instanceof Set ? (onFileDocTypes as Set<string>) : new Set(onFileDocTypes);
  return !types.some((t) => onFile.has(t));
}

/**
 * Required TEXT fields (CreateKycDto validators) whose stored value, when INVALID / EMPTY on file, would
 * deadlock a field-flagged re-KYC: the field is locked (pinned to the stored value) yet the DTO / wizard
 * gate demands a valid value. Such a field is treated as editable.
 * Payout / GST / PAN fields are NOT here — their locked-empty case is already never demanded
 * (canProvide / resolveReKycPayout). Mobile is deliberately excluded from FORMAT judging: it is the owner's login
 * identity and the consent-OTP target, so a stored number changes only when an admin flags it — but an EMPTY stored
 * mobile is reported MISSING by reKycTextIssues (nothing to pin; else blank + locked + required).
 * SINGLE definition: the server judges it (here) and sends the result to the wizard as
 * existingKyc.onFileTextIssues (sales.service) — the wizard never re-judges. A value is valid only when the DTO rule
 * passes on BOTH the raw value (exactly what the wizard pre-fills and re-sends) and the trimmed value (no
 * whitespace-padded junk), so " 411001" is INVALID (the DTO's /^\d{6}$/ would refuse it on resubmit).
 */
export const REQUIRED_TEXT_ON_FILE: Readonly<Record<string, (v: string) => boolean>> = {
  partnerName: (v) => v.length >= 2,
  address: (v) => v.length >= 5,
  city: (v) => v.length >= 2,
  state: (v) => v.length >= 2,
  pincode: (v) => /^\d{6}$/.test(v),
};

/** Why a required text value on file can't stand: nothing there, or something the DTO would refuse. */
export type TextIssue = 'MISSING' | 'INVALID';

/** The issue with a required text field's stored value, or null when it is valid / not a required field. */
export function textIssueOnFile(dtoField: string, stored: unknown): TextIssue | null {
  const valid = REQUIRED_TEXT_ON_FILE[dtoField];
  if (!valid) return null;
  const raw = stored === null || stored === undefined ? '' : String(stored);
  if (raw.trim() === '') return 'MISSING';
  return valid(raw) && valid(raw.trim()) ? null : 'INVALID';
}

/** True when a required text field's stored value is empty / invalid (see REQUIRED_TEXT_ON_FILE). */
export function isTextMissingOnFile(dtoField: string, stored: unknown): boolean {
  return textIssueOnFile(dtoField, stored) !== null;
}

/**
 * The unflagged required text fields OPENED by the "nothing on file" rule on this field-flagged re-KYC, with
 * their issue. `stored` MUST be keyed by dtoField and hold exactly the columns KycService.create() pins to
 * (partnerName ← ChannelPartner.ownerName, address ← Outlet.addressLine1, city / state / pincode ← Outlet).
 * {} when there are no field flags (everything is editable anyway).
 */
export function reKycTextIssues(flags: ReKycFlags, stored: Record<string, unknown>): Record<string, TextIssue> {
  const out: Record<string, TextIssue> = {};
  if (!hasReKycFlags(flags)) return out;
  const flagged = new Set(flaggedDtoFields(flags));
  for (const f of Object.keys(REQUIRED_TEXT_ON_FILE)) {
    if (flagged.has(f)) continue;
    const issue = textIssueOnFile(f, stored[f]);
    if (issue) out[f] = issue;
  }
  // Mobile (login identity / consent-OTP target) is never re-judged for FORMAT — but when NOTHING is on file (an
  // imported partner with no phone) pinning it would leave the wizard's mobile BLANK + LOCKED + REQUIRED and the
  // re-KYC deadlocks. So an EMPTY stored mobile (only when the caller passes the key) opens it like the 5 fields above.
  if (!flagged.has('mobile') && 'mobile' in stored) {
    const m = stored.mobile;
    if (m === null || m === undefined || String(m).trim() === '') out.mobile = 'MISSING';
  }
  return out;
}

/** Normalise a stored/incoming scalar for lock comparison (null/''/undefined collapse). */
function norm(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

export interface ReKycLockResult<T> {
  /** the values to persist: non-flagged text fields pinned to `stored`, flagged taken from `incoming`. */
  effective: T;
  /** dtoFields whose incoming value differed from stored but were LOCKED back (tamper/observability signal). */
  blocked: string[];
  /** unflagged dtoFields OPENED by the "nothing on file" rule (reKycTextIssues) — taken from `incoming`. */
  opened: string[];
}

/**
 * Enforce the re-KYC lock on the TEXT fields of a resubmission.
 *
 * Fail-safe by design: a non-flagged field can NEVER change — its incoming value is
 * discarded in favour of what is already stored — so a hand-crafted payload cannot edit a
 * field the admin did not flag. Returns the blocked field names so the caller can log a
 * warning (we pin rather than 400 to avoid false positives from formatting drift; the FE
 * never legitimately sends a changed non-flagged value because it pre-fills from `stored`).
 *
 * Only meaningful when hasReKycFlags(flags) is true; with no flags the whole form is
 * editable, so `incoming` passes through untouched.
 *
 * @param flags     the outlet's current reKycFlags
 * @param incoming  the incoming DTO (a subset with the mapped text dtoFields)
 * @param stored    the currently-persisted values, keyed by the SAME dtoField names
 */
export function applyReKycTextLock<T extends Record<string, unknown>>(
  flags: ReKycFlags,
  incoming: T,
  stored: Record<string, unknown>,
): ReKycLockResult<T> {
  if (!hasReKycFlags(flags)) return { effective: incoming, blocked: [], opened: [] };
  const flagged = new Set(flaggedDtoFields(flags));
  const issues = reKycTextIssues(flags, stored);
  const effective: Record<string, unknown> = { ...incoming };
  const blocked: string[] = [];
  const opened: string[] = [];
  for (const key of REKYC_FIELD_KEYS) {
    const dtoField = REKYC_FIELDS[key].dtoField;
    if (!dtoField || flagged.has(dtoField)) continue; // unmapped or flagged → leave as incoming
    // Nothing valid on file for a REQUIRED text field → editable (else the re-KYC deadlocks).
    if (issues[dtoField]) {
      opened.push(dtoField);
      continue;
    }
    // Only pin fields the incoming payload actually carries (don't invent keys).
    if (!(dtoField in incoming)) continue;
    if (norm(incoming[dtoField]) !== norm(stored[dtoField])) blocked.push(dtoField);
    effective[dtoField] = stored[dtoField];
  }
  return { effective: effective as T, blocked, opened };
}
