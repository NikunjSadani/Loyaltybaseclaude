/**
 * kyc-review-dump.ts
 *
 * Pure, deterministic generator for the Lane A bulk KYC verification dump — one
 * Excel of all PENDING_GIFSY submissions with every filled field, clickable
 * document hyperlinks, and a Decision + Remark column per verification field for
 * Gifsy to fill offline (or reflecting prior Excel/portal state).
 *
 * Ported from platform/src/lib/kyc-review-dump.ts — the 40-column layout is kept
 * verbatim so the approvals UI round-trips it unchanged (owner: keep the columns).
 * No DB/I/O here; KycService assembles entries (real query + signed URLs) page by
 * page and the `kyc-review-dump` export kind streams kycReviewDumpCells() rows. Field keys come from the shared bridge
 * helper so the 7 fields are defined once.
 */

import { KycFieldKey, KycFieldDecision, KycFieldSource } from '@prisma/client';
import { KYC_FIELD_KEYS } from './kyc-verification.helper';
import type { XlsxCell } from '../common/xlsx-stream';
import { KYC_ROUTING_HEADER, kycRoutingLabel, type KycFastTrack } from './kyc-fast-track.helper';
import {
  GOV_REG_EXPORT_HEADERS,
  GOV_REG_FIELD_LABELS,
  type GovRegistrationSummary,
} from '../common/gov-registration';

// ─── Field order (7, fixed) — key + the human label used in the column header ───
const FIELD_LABELS: Record<KycFieldKey, string> = {
  PAYMENT: 'Payment (Bank/UPI)',
  GST_VALIDATION: 'GST Validation',
  GST_DOCUMENT: 'GST Document',
  ADDRESS: 'Address',
  ADDRESS_DOCUMENT: 'Address Document',
  BOARD_PHOTO: 'Store Board Photo',
  OWNER_PHOTO: 'Owner Photo',
};

export const KYC_FIELD_ORDER: { key: KycFieldKey; label: string }[] = KYC_FIELD_KEYS.map((key) => ({
  key,
  label: FIELD_LABELS[key],
}));

/**
 * Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §10, decisions 13/14): when ANY tenant in the
 * export's scope has `kycGovRegistrationDoc` ON, two field labels are renamed for EVERY row of the file — GST_DOCUMENT →
 * "Government Registration Document", GST_VALIDATION → "PAN Check". Field keys and values are unchanged; a flag-OFF-only
 * scope (Deoleo) keeps exactly KYC_FIELD_ORDER.
 */
const GOVREG_FIELD_LABEL_OVERRIDES: Partial<Record<KycFieldKey, string>> = {
  GST_DOCUMENT: GOV_REG_FIELD_LABELS.GST_DOCUMENT,
  GST_VALIDATION: GOV_REG_FIELD_LABELS.PAN_CHECK,
};

export const KYC_FIELD_ORDER_GOVREG: { key: KycFieldKey; label: string }[] = KYC_FIELD_ORDER.map(({ key, label }) => ({
  key,
  label: GOVREG_FIELD_LABEL_OVERRIDES[key] ?? label,
}));

/** The field order + labels for a dump: `govReg` (a flag-ON tenant in scope) → the renamed labels. */
export function kycFieldOrder(govReg = false): { key: KycFieldKey; label: string }[] {
  return govReg ? KYC_FIELD_ORDER_GOVREG : KYC_FIELD_ORDER;
}

/**
 * Every header label a field may carry in an uploaded sheet, NEW first then OLD (deduped) — the bulk-verify parser
 * accepts both so a file exported before / after the flag flip (or by an older export) still round-trips (§10).
 */
export function kycFieldHeaderLabels(key: KycFieldKey): string[] {
  const legacy = FIELD_LABELS[key];
  const renamed = GOVREG_FIELD_LABEL_OVERRIDES[key];
  return renamed && renamed !== legacy ? [renamed, legacy] : [legacy];
}

/** The two trailing flag-ON registration columns (review dump, rejected export). */
export const KYC_DUMP_GOVREG_HEADERS = [GOV_REG_EXPORT_HEADERS.type, GOV_REG_EXPORT_HEADERS.number] as const;

/** The two trailing registration cells: display label + number; '' for a legacy / absent summary. */
export function govRegistrationCells(g: GovRegistrationSummary | null | undefined): XlsxCell[] {
  if (!g || g.type == null) return ['', ''];
  return [g.label ?? '', g.number ?? ''];
}

/** Decision column header for a field label. MUST match the bulk-verify parser. */
export function kycFieldDecisionHeader(label: string): string {
  return `${label} — Decision`;
}

/** Remark column header for a field label. */
export function kycFieldRemarkHeader(label: string): string {
  return `${label} — Remark`;
}

// ─── Column groups (kept verbatim from the demo so the UI round-trips) ──────────
/** Context columns (20) — read-only reference. "Partner Class" is the legacy
 *  label that actually carries the outlet TYPE value (per the real model). */
export const KYC_DUMP_CONTEXT_HEADERS = [
  'Submission ID',
  'Outlet Code',
  'Outlet Name',
  'Owner Name',
  'Mobile',
  'Partner Class',
  'GST Number',
  'PAN',
  'Address',
  'City',
  'State',
  'Pincode',
  'Payment Mode',
  'Bank Name',
  'Account Holder',
  'Account Number',
  'IFSC',
  'UPI ID',
  'Board Geo',
  'Name Mismatch',
] as const;

/** Document columns (6) — clickable hyperlinks to KYC documents. */
export const KYC_DUMP_DOC_HEADERS = [
  'GST Certificate',
  'Address Document',
  'Self-Declaration',
  'Store Board Photo',
  'Owner Photo',
  'Cancelled Cheque',
] as const;

/** 20 context + 6 doc + 14 per-field (7 × 2) = 40 — the established layout (every flag-off scope, incl. Deoleo). */
export const KYC_DUMP_TOTAL_COLUMN_COUNT = 40;

/**
 * Column count for a dump. `routing` = at least one tenant in the export's scope has `gifsyRejectFastTrack` ON (Bajaj):
 * then ONE trailing read-only "Routing" column is APPENDED after every original column (41), so the 40 established
 * columns keep their positions; the bulk-verify parser keys cells by header label, so both shapes round-trip.
 */
export function kycDumpTotalColumnCount(routing: boolean, govReg = false): number {
  return KYC_DUMP_TOTAL_COLUMN_COUNT + (routing ? 1 : 0) + (govReg ? KYC_DUMP_GOVREG_HEADERS.length : 0);
}

/** The 6 document headers; `govReg` → the first ("GST Certificate") becomes "Government Registration Document". */
function kycDumpDocHeaders(govReg: boolean): string[] {
  return KYC_DUMP_DOC_HEADERS.map((h) => (govReg && h === 'GST Certificate' ? GOV_REG_EXPORT_HEADERS.doc : h));
}

export interface KycReviewDumpFieldState {
  decision: KycFieldDecision;
  remark?: string;
  source?: KycFieldSource;
}

export interface KycReviewDumpEntry {
  submissionId: string;
  outletCode: string;
  outletName: string;
  ownerName: string;
  mobile: string;
  /** Populates the legacy-labeled "Partner Class" column — outlet type value. */
  outletType: string;
  gstNumber: string;
  panNumber: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  paymentMode: string;
  bankName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  boardGeo?: { lat: number; lng: number };
  nameMismatch: boolean;
  documents: {
    gstCertificateUrl?: string;
    addressDocUrl?: string;
    selfDeclarationUrl?: string;
    boardPhotoUrl?: string;
    ownerPhotoUrl?: string;
    chequeUrl?: string;
  };
  fields: Record<KycFieldKey, KycReviewDumpFieldState>;
  /** GIFSY-reject fast-track marker → the "Routing" cell (absent/null = routed normally → blank). */
  fastTrack?: KycFastTrack | null;
  govRegistration?: import('../common/gov-registration').GovRegistrationSummary | null; // KYC-GOV-REGISTRATION §4.6
  /**
   * Bajaj Sub-D ASM declaration (SUBSTOCKIST-KYC.md §5.8) → the trailing "ASM Declaration" cell. Absent/null = not a
   * Sub-D KYC (blank). `url` absent on a signed one = the link could not be signed here (said in the cell, never blank).
   */
  asmDeclaration?: { signed: boolean; url?: string } | null;
}

/** Trailing review-dump / Outlet Master column for the Bajaj Sub-D ASM declaration PDF. */
export const ASM_DECLARATION_HEADER = 'ASM Declaration';
/** Cell text when a Sub-D KYC has no declaration on file (it passed the approver step before it was required). */
export const ASM_DECLARATION_NOT_ON_FILE = 'Not on file';
/** Cell text when the declaration is signed but no link could be made for this file. */
export const ASM_DECLARATION_NO_LINK = 'Signed — open it in the portal';

/** The "ASM Declaration" cell: a hyperlink, or a loud text when there is no link; '' for a non-Sub-D row. */
export function asmDeclarationCell(a: { signed: boolean; url?: string } | null | undefined): XlsxCell {
  if (!a) return '';
  if (!a.signed) return ASM_DECLARATION_NOT_ON_FILE;
  return a.url ? { __hyperlink: true, text: 'Open', target: a.url } : ASM_DECLARATION_NO_LINK;
}

/**
 * The header strings in order: 20 context + 6 document + 14 per-field Decision/Remark (40), plus a trailing "Routing"
 * ONLY when `routing` (a gifsyRejectFastTrack tenant is in scope). Default false → the established 40 columns.
 * `asmDecl` (a Bajaj Sub-D policy in scope) appends ONE trailing "ASM Declaration" column after everything.
 */
export function kycReviewDumpHeaders(routing = false, govReg = false, asmDecl = false): string[] {
  const perFieldHeaders: string[] = [];
  for (const { label } of kycFieldOrder(govReg)) {
    perFieldHeaders.push(kycFieldDecisionHeader(label));
    perFieldHeaders.push(kycFieldRemarkHeader(label));
  }
  const headers = [...KYC_DUMP_CONTEXT_HEADERS, ...kycDumpDocHeaders(govReg), ...perFieldHeaders];
  if (routing) headers.push(KYC_ROUTING_HEADER);
  // Government Registration Document (§10): `govReg` = a kycGovRegistrationDoc tenant is in scope → the doc header +
  // two field labels are renamed above and TWO trailing columns are appended after everything (Routing included).
  if (govReg) headers.push(...KYC_DUMP_GOVREG_HEADERS);
  if (asmDecl) headers.push(ASM_DECLARATION_HEADER);
  return headers;
}

/** Column widths (characters): header length + 2, at least 14. */
export function kycDumpColumnWidths(headers: readonly string[]): number[] {
  return headers.map((label) => Math.max(label.length + 2, 14));
}

/**
 * One review-dump row (40 cells; 41 with the trailing Routing cell when `routing` — MUST match kycReviewDumpHeaders). A document cell is a real hyperlink showing "Open" ('' when there is no document);
 * a field Decision is '' for PENDING, 'APPROVE'/'REJECT' for terminal states (reflecting prior Excel/portal work so
 * re-export is a faithful round-trip). Written by the `kyc-review-dump` export kind (exports/kinds/batch1/kyc-dumps.ts).
 */
export function kycReviewDumpCells(e: KycReviewDumpEntry, routing = false, govReg = false, asmDecl = false): XlsxCell[] {
  const link = (url?: string): XlsxCell => (url ? { __hyperlink: true, text: 'Open', target: url } : '');
  const row: XlsxCell[] = [
    e.submissionId,
    e.outletCode,
    e.outletName,
    e.ownerName,
    e.mobile,
    e.outletType,
    e.gstNumber,
    e.panNumber,
    e.address,
    e.city,
    e.state,
    e.pincode,
    e.paymentMode,
    e.bankName ?? '',
    e.accountHolderName ?? '',
    e.accountNumber ?? '',
    e.ifscCode ?? '',
    e.upiId ?? '',
    e.boardGeo ? `${e.boardGeo.lat},${e.boardGeo.lng}` : '',
    e.nameMismatch ? 'Yes' : 'No',
    link(e.documents.gstCertificateUrl),
    link(e.documents.addressDocUrl),
    link(e.documents.selfDeclarationUrl),
    link(e.documents.boardPhotoUrl),
    link(e.documents.ownerPhotoUrl),
    link(e.documents.chequeUrl),
  ];
  for (const { key } of KYC_FIELD_ORDER) {
    const fs = e.fields[key];
    const decision = fs.decision === 'PENDING' ? '' : fs.decision === 'APPROVED' ? 'APPROVE' : 'REJECT';
    row.push(decision);
    // A REJECT must carry a remark or the bulk-verify parser rejects the row on re-import; emit a placeholder if one
    // is somehow missing (write paths enforce it).
    row.push(decision === 'REJECT' ? fs.remark || 'Rejected (no remark on file)' : (fs.remark ?? ''));
  }
  if (routing) row.push(kycRoutingLabel(e.fastTrack));
  if (govReg) row.push(...govRegistrationCells(e.govRegistration));
  if (asmDecl) row.push(asmDeclarationCell(e.asmDeclaration));
  return row;
}

// ─── Rejected-outlets export ────────────────────────────────────────────────────
/**
 * One row per REJECTED KycSubmission with the full KYC payload PLUS exactly which
 * fields the Gifsy admin rejected and the per-field remark. Distinct from the Lane
 * A review-dump above: this is a read-only operational report (no round-trip /
 * re-import), so there are no APPROVE/REJECT verb cells and no doc hyperlinks — it
 * carries human-readable verdicts (OK / REJECTED / PENDING) and remarks.
 *
 * Pure & deterministic (no DB / I/O); KycService.rejectedExportPage assembles the rows.
 * Every string cell routes through the same AF-5 safe path (the streaming writer's
 * `cellSafe`) — KYC values are user-supplied, so this export is a formula-injection
 * sink and must be neutralised like every other workbook in this codebase.
 */
export interface RejectedKycFieldState {
  decision: KycFieldDecision;
  remark?: string;
}

export interface RejectedKycRow {
  outletCode: string;
  outletName: string;
  ownerName: string;
  mobile: string;
  salesRep: string;
  submittedDate: string;
  rejectedDate: string;
  rejectedBy: string;
  rejectionReason: string;
  slaAgeHrs?: number;
  fields: Record<KycFieldKey, RejectedKycFieldState>;
  gstNumber: string;
  panNumber: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  bankName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  /** GIFSY-reject fast-track marker → the trailing "Routing" cell (absent/null = blank). */
  fastTrack?: KycFastTrack | null;
  govRegistration?: import('../common/gov-registration').GovRegistrationSummary | null; // KYC-GOV-REGISTRATION §4.6
}

/** Identity / outcome columns (left block). */
export const REJECTED_KYC_IDENTITY_HEADERS = [
  'Outlet ID',
  'Outlet Name',
  'Owner Name',
  'Mobile',
  'Sales Rep',
  'Submitted Date',
  'Rejected Date',
  'Rejected By',
  'Overall Rejection Reason',
  'Rejected Fields',
] as const;

/** KYC value columns (right block). */
export const REJECTED_KYC_VALUE_HEADERS = [
  'GST Number',
  'PAN',
  'Address',
  'City',
  'State',
  'Pincode',
  'Bank Name',
  'Account Holder',
  'Account Number',
  'IFSC',
  'UPI ID',
  'SLA Age (hrs)',
] as const;

/** Verdict column header for a field label. */
export function rejectedFieldVerdictHeader(label: string): string {
  return `${label} — Verdict`;
}
/** Remark column header for a field label. */
export function rejectedFieldRemarkHeader(label: string): string {
  return `${label} — Remark`;
}

/** Human-readable verdict for a field decision. */
function verdictLabel(d: KycFieldDecision): string {
  return d === 'APPROVED' ? 'OK' : d === 'REJECTED' ? 'REJECTED' : 'PENDING';
}

/**
 * The rejected-outlets header strings in order: identity + per-field Verdict/Remark + KYC values, plus a trailing
 * "Routing" ONLY when `routing` (a gifsyRejectFastTrack tenant is in the export's scope).
 */
export function rejectedKycHeaders(routing = false, govReg = false): string[] {
  const perFieldHeaders: string[] = [];
  for (const { label } of kycFieldOrder(govReg)) {
    perFieldHeaders.push(rejectedFieldVerdictHeader(label));
    perFieldHeaders.push(rejectedFieldRemarkHeader(label));
  }
  const headers = [...REJECTED_KYC_IDENTITY_HEADERS, ...perFieldHeaders, ...REJECTED_KYC_VALUE_HEADERS];
  if (routing) headers.push(KYC_ROUTING_HEADER);
  // Government Registration Document (§10 + §14-2): same field-label renames as the review dump + two trailing columns.
  if (govReg) headers.push(...KYC_DUMP_GOVREG_HEADERS);
  return headers;
}

/** One rejected-outlets row (written by the `kyc-rejected` export kind). */
export function rejectedKycCells(r: RejectedKycRow, routing = false, govReg = false): XlsxCell[] {
  // Comma-joined human list of the fields the admin rejected (flag-ON scope → the renamed labels, §14-2).
  const rejectedFields = kycFieldOrder(govReg).filter(({ key }) => r.fields[key]?.decision === 'REJECTED')
    .map(({ label }) => label)
    .join(', ');
  const row: XlsxCell[] = [
    r.outletCode,
    r.outletName,
    r.ownerName,
    r.mobile,
    r.salesRep,
    r.submittedDate,
    r.rejectedDate,
    r.rejectedBy,
    r.rejectionReason,
    rejectedFields,
  ];
  for (const { key } of KYC_FIELD_ORDER) {
    const fs = r.fields[key];
    row.push(verdictLabel(fs?.decision ?? 'PENDING'));
    row.push(fs?.remark ?? '');
  }
  row.push(
    r.gstNumber,
    r.panNumber,
    r.address,
    r.city,
    r.state,
    r.pincode,
    r.bankName ?? '',
    r.accountHolderName ?? '',
    r.accountNumber ?? '',
    r.ifscCode ?? '',
    r.upiId ?? '',
    r.slaAgeHrs != null ? String(r.slaAgeHrs) : '',
  );
  if (routing) row.push(kycRoutingLabel(r.fastTrack));
  if (govReg) row.push(...govRegistrationCells(r.govRegistration));
  return row;
}
