/**
 * outlet-upload.ts
 *
 * Pure-logic library for all three outlet bulk-upload flows:
 *   1. Outlet Addition   — admin creates new outlets (PENDING / isActive=false)
 *   2. Outlet Re-tagging — admin reassigns outlets to a different XSR
 *   3. Re-KYC Flagging   — admin marks which KYC fields must be re-captured
 *
 * No side-effects, no browser APIs — safe to import in tests and server code.
 */

import type {
  OutletUploadRow,
  OutletUploadRowResult,
  OutletUploadValidationResult,
  ReKYCFlagRow,
  ReKYCFlagRowResult,
  ReKYCFlagValidationResult,
  OutletRecord,
  ReKYCFlags,
  OutletDeactivateRow,
  OutletDeactivateRowResult,
  OutletDeactivateValidationResult,
  OutletParkValidationResult,
  OutletUnparkValidationResult,
} from '@/types';
import type { HierarchyEmployee, TenantHierarchyLevel } from '@/types';
import { KYCStatus } from '@/types';
import { parseOutletPaymentType } from '@/lib/payment-type';
import { getGifsySettings } from '@/lib/gifsy-settings';
import { leafIdHeaderForTenant, displayLabelForTenant } from '@/lib/employee-hierarchy';

// Latitude/Longitude are OPTIONAL, tenant-gated (features.outletMasterGeo) geo columns on the
// outlet-master upload (the fields live on OutletUploadRow in @/types). parseOutletUploadRows
// always emits them (blank when the columns are absent); the backend applies + validates them only
// when the tenant flag is on, and validateOutletUpload only range-checks them when geoEnabled is true.

// ─── Constants ────────────────────────────────────────────────────────────────

// 'Sub-Program' was formerly labelled 'Program Category' (owner rename). The underlying field
// is still `programCategory`; only the user-facing column label changed. Uploads carrying the
// OLD 'Program Category' header are still accepted (see parseOutletUploadRows + the header
// validator's backward-compat branch).
export const OUTLET_UPLOAD_HEADERS = [
  'Outlet ID',
  'Outlet Name',
  'Program Name',
  'Sub-Program',
  'Outlet Type',
  'Beat',
  'Distributor ID',
  'Distributor Name',
  'Metro',
  'City',
  'State',
  'Zone',
  'XSR ID',
  'Payout Method',
  'Parent ID',
] as const;

/**
 * All KYC field column names in the Re-KYC flag template.
 * Order matters — it mirrors the KYC form's visual flow.
 * 'Outlet Name' is first because outlet name corrections must go through
 * the KYC approval chain (cannot be edited directly via Outlet Master upload).
 */
export const REKYC_FIELD_KEYS = [
  'Outlet Name',
  'Owner / Contact Name',
  'Mobile Number',
  'GST Number',
  'PAN Number',
  'Street Address',
  'City',
  'Pincode',
  'State',
  'Payment details (Bank or UPI)',
  'GST Certificate (Document)',
  'Owner Photo (Document)',
  'Address Proof (Document)',
  'Store Board Photo (Document)',
  'Self Declaration (Document)',
] as const;

export const REKYC_FLAG_HEADERS = [
  'Outlet ID',
  ...REKYC_FIELD_KEYS,
  'Remarks',
] as const;

/**
 * PAYMENT DETAILS = ONE COLUMN (owner-approved 2027-01-01). "Yes" opens the WHOLE payment group on the re-KYC — the
 * rep chooses Bank OR UPI (within the outlet's payout mandate) and re-enters it; a changed bank account needs a new
 * cancelled cheque. It replaces the six per-field payment columns of the old template, which are still ACCEPTED on
 * upload (LEGACY_REKYC_PAYMENT_COLUMNS — any "Yes" opens the same group; both present → OR'd).
 */
export const REKYC_PAYMENT_COLUMN = 'Payment details (Bank or UPI)';

/** The old template's six payment columns — still accepted by the parser (backward compatible). */
export const LEGACY_REKYC_PAYMENT_COLUMNS = [
  'Bank Name',
  'Account Holder Name',
  'Account Number',
  'IFSC Code',
  'UPI ID',
  'Cancelled Cheque (Document)',
] as const;

/** The ReKYCFlagRow payment properties (the persisted payment-group flags). */
const REKYC_PAYMENT_ROW_PROPS = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
  'cancelledCheque',
  'paymentDetails',
] as const;

/** "Yes" when the row opens the payment group (any payment property "Yes"), else '' — the Payment column's value. */
export function reKycPaymentCell(row: Partial<ReKYCFlagRow> | undefined): string {
  if (!row) return '';
  return REKYC_PAYMENT_ROW_PROPS.some((p) => isYes(String(row[p] ?? ''))) ? 'Yes' : '';
}

/** Mapping from the per-field (non-payment) REKYC_FIELD_KEYS — and the legacy payment columns — to ReKYCFlags
 *  property names. The single Payment column has no one property: see REKYC_PAYMENT_COLUMN / reKycPaymentCell. */
export const REKYC_KEY_TO_FLAG: Record<string, keyof Omit<ReKYCFlags, 'remarks'>> = {
  'Outlet Name':                    'outletName',
  'Owner / Contact Name':          'ownerName',
  'Mobile Number':                  'mobileNumber',
  'GST Number':                     'gstNumber',
  'PAN Number':                     'panNumber',
  'Street Address':                 'streetAddress',
  'City':                           'city',
  'Pincode':                        'pincode',
  'State':                          'state',
  'Bank Name':                      'bankName',
  'Account Holder Name':            'accountHolderName',
  'Account Number':                 'accountNumber',
  'IFSC Code':                      'ifscCode',
  'UPI ID':                         'upiId',
  'GST Certificate (Document)':     'gstCertificate',
  'Owner Photo (Document)':         'ownerPhoto',
  'Address Proof (Document)':       'addressProof',
  'Store Board Photo (Document)':   'storeBoardPhoto',
  'Cancelled Cheque (Document)':    'cancelledCheque',
  'Self Declaration (Document)':    'selfDeclaration',
};

// ─── Utility helpers ──────────────────────────────────────────────────────────

/** "Yes" / "YES" / "yes" → true. Everything else → false. */
export function isYes(val: string): boolean {
  return val.trim().toLowerCase() === 'yes';
}

/** Is a row completely blank (all fields empty)? */
function isBlankOutletRow(row: OutletUploadRow): boolean {
  return (
    !row.outletId.trim() &&
    !row.outletName.trim() &&
    !row.programName.trim() &&
    !row.programCategory.trim() &&
    !row.outletType.trim() &&
    !row.beat.trim() &&
    !row.city.trim() &&
    !row.state.trim() &&
    !row.xsrId.trim()
  );
}

// ─── Header validators ────────────────────────────────────────────────────────

/** Columns that may be absent from the upload (still shipped in the template so users
 *  CAN fill them, but not compulsory). Owner 2026-06-25: Beat + Metro are optional.
 *  Payout Method is optional too — a blank cell defaults the outlet mandate to BANK.
 *  Parent ID is optional — grouping is opt-in, so a blank cell must never be a "required" error. */
// Latitude/Longitude are OPTIONAL for every tenant — they only carry data when the geo feature is
// on, and even then a blank cell is a no-op. They are listed here so the header validator never
// treats them as required.
export const OPTIONAL_OUTLET_HEADERS = ['Beat', 'Metro', 'Payout Method', 'Parent ID', 'Latitude', 'Longitude'] as const;

export function validateOutletUploadHeaders(headers: readonly string[]): string | null {
  const optional = new Set<string>(OPTIONAL_OUTLET_HEADERS);
  const missing = (OUTLET_UPLOAD_HEADERS as readonly string[])
    .filter(h => !optional.has(h) && !headers.includes(h))
    // Backward-compat: the 'Sub-Program' column (renamed from 'Program Category') is still
    // satisfied by a file that carries the OLD 'Program Category' header, so existing upload
    // files keep working after the rename.
    .filter(h => !(h === 'Sub-Program' && headers.includes('Program Category')))
    // Backward-compat: the leaf-id column 'XSR ID' is satisfied by the Bajaj header 'ISR Code'.
    .filter(h => !(h === 'XSR ID' && headers.includes('ISR Code')));
  if (missing.length === 0) return null;
  return `Missing required column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`;
}

export function validateReKYCFlagHeaders(headers: readonly string[]): string | null {
  const missing = (REKYC_FLAG_HEADERS as readonly string[])
    .filter(h => !headers.includes(h))
    // Backward-compat: a file made from the OLD template (six per-field payment columns) satisfies the single
    // 'Payment details (Bank or UPI)' column.
    .filter(h => !(h === REKYC_PAYMENT_COLUMN && LEGACY_REKYC_PAYMENT_COLUMNS.some(c => headers.includes(c))));
  if (missing.length === 0) return null;
  return `Missing required column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`;
}

// ─── Row parsers ──────────────────────────────────────────────────────────────

/**
 * Coerce a spreadsheet cell to a trimmed string. SheetJS returns NUMBERS for numeric
 * cells (e.g. a Distributor ID typed as `304077`, or a numeric Outlet ID / Pincode),
 * so a bare `(v ?? '').trim()` throws "trim is not a function" — which the upload
 * handlers caught and mis-reported as "Failed to read file". This guards the whole
 * row-parse layer against that class of crash regardless of how the sheet was read.
 */
const cell = (v: unknown): string => String(v ?? '').trim();

export function parseOutletUploadRows(rawRows: Record<string, unknown>[]): OutletUploadRow[] {
  return rawRows.map((raw, idx) => ({
    rowNum:          idx + 2,  // row 1 = header
    outletId:        cell(raw['Outlet ID']),
    outletName:      cell(raw['Outlet Name']),
    programName:     cell(raw['Program Name']),
    // Read the current 'Sub-Program' header first, falling back to the legacy 'Program Category'
    // header so files created before the rename still parse. Field name is unchanged.
    programCategory: cell(raw['Sub-Program'] ?? raw['Program Category']),
    outletType:      cell(raw['Outlet Type']),
    beat:            cell(raw['Beat']),
    distributorId:   cell(raw['Distributor ID']),
    distributorName: cell(raw['Distributor Name']),
    metro:           cell(raw['Metro']),
    city:            cell(raw['City']),
    state:           cell(raw['State']),
    zone:            cell(raw['Zone']),
    // Read the current leaf-id header first, falling back to the legacy 'XSR ID' so files created
    // before the Bajaj rename ("ISR Code") still parse. Field name (xsrId) is unchanged.
    xsrId:           cell(raw['ISR Code'] ?? raw['XSR ID']),
    payoutMethod:    cell(raw['Payout Method']),
    // Parent ID = the parent's partnerCode (e.g. CPP01) linking this outlet to an owner group.
    // A blank cell yields '' — the backend treats '' as a no-op (grouping unchanged), so a
    // routine re-upload that leaves the column blank never un-groups. Always emit the key.
    parentId:        cell(raw['Parent ID']),
    // Optional geo columns (tenant-gated). Always emitted (blank when the columns are absent) so
    // they flow through to the backend upsert unchanged; the backend applies them only when the
    // tenant's geo flag is on.
    latitude:        cell(raw['Latitude']),
    longitude:       cell(raw['Longitude']),
  }));
}

/**
 * Parse Re-KYC flag rows. Payment (owner 2027-01-01): the NEW single 'Payment details (Bank or UPI)' column "Yes" sets
 * the five payout TEXT flags (bank name, account holder, account number, IFSC, UPI ID) — which opens the whole payment
 * group, cheque slot included (the cheque itself is not flagged, so a cheque on file is kept unless the bank account
 * changes — then the KYC form demands a new one). The OLD six payment columns are still read cell-for-cell; when both
 * are present they are OR'd. No new key is posted, so the backend contract (ReKycFlagRowDto) is unchanged.
 */
export function parseReKYCFlagRows(rawRows: Record<string, unknown>[]): ReKYCFlagRow[] {
  return rawRows.map((raw, idx) => {
    const payOpen = isYes(cell(raw[REKYC_PAYMENT_COLUMN]));
    const payText = (legacy: string): string => (payOpen ? 'Yes' : cell(raw[legacy]));
    return {
      rowNum:          idx + 2,
      outletId:        cell(raw['Outlet ID']),
      outletName:      cell(raw['Outlet Name']),
      ownerName:       cell(raw['Owner / Contact Name']),
      mobileNumber:    cell(raw['Mobile Number']),
      gstNumber:       cell(raw['GST Number']),
      panNumber:       cell(raw['PAN Number']),
      streetAddress:   cell(raw['Street Address']),
      city:            cell(raw['City']),
      pincode:         cell(raw['Pincode']),
      state:           cell(raw['State']),
      bankName:          payText('Bank Name'),
      accountHolderName: payText('Account Holder Name'),
      accountNumber:     payText('Account Number'),
      ifscCode:        payText('IFSC Code'),
      upiId:           payText('UPI ID'),
      gstCertificate:  cell(raw['GST Certificate (Document)']),
      ownerPhoto:      cell(raw['Owner Photo (Document)']),
      addressProof:    cell(raw['Address Proof (Document)']),
      storeBoardPhoto: cell(raw['Store Board Photo (Document)']),
      // Legacy column only — the new Payment column opens the cheque slot through the payment group instead.
      cancelledCheque: cell(raw['Cancelled Cheque (Document)']),
      selfDeclaration: cell(raw['Self Declaration (Document)']),
      // Raw new-template cell (also ORed server-side) — kept so a non-"Yes" value can be WARNED about, never lost.
      paymentDetails:  cell(raw[REKYC_PAYMENT_COLUMN]),
      remarks:         cell(raw['Remarks']),
    };
  });
}

/** Notice shown when a file uses the older (per-field payment columns) template (audit #12). */
export const REKYC_OLD_TEMPLATE_NOTICE =
  `This file uses the older template — download the new one. Its Bank Name / Account Holder Name / Account Number / IFSC Code / UPI ID / Cancelled Cheque columns are read as "${REKYC_PAYMENT_COLUMN}".`;
/** Row warning: an old-template row whose only payment flag is the cheque now opens the whole payment section (#4). */
export const REKYC_CHEQUE_MERGED_WARNING =
  `The old "Cancelled Cheque" column is now part of "${REKYC_PAYMENT_COLUMN}" — this opens the outlet's whole payment section (Payment details = Yes), and a new cancelled cheque will be required if the outlet is paid by bank.`;

/** Header → ReKYCFlagRow property for every flag column a file may carry (new + old template). */
const REKYC_ROW_PROP_BY_HEADER: Readonly<Record<string, keyof ReKYCFlagRow>> = {
  ...(REKYC_KEY_TO_FLAG as Record<string, keyof ReKYCFlagRow>),
  [REKYC_PAYMENT_COLUMN]: 'paymentDetails',
};

/** Per-row warnings: non-"Yes" flag values (ignored, audit #10) + a cheque-only old-template row (audit #4). */
function reKycRowWarnings(row: ReKYCFlagRow): string[] {
  const out: string[] = [];
  const rec = row as unknown as Record<string, unknown>;
  for (const [header, prop] of Object.entries(REKYC_ROW_PROP_BY_HEADER)) {
    const v = String(rec[prop] ?? '').trim();
    if (v && !isYes(v)) out.push(`"${header}" has "${v}" — only "Yes" flags a field, so it was ignored`);
  }
  const textPayYes = (['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'upiId'] as const).some((p) => isYes(row[p]));
  if (isYes(row.cancelledCheque) && !textPayYes && !isYes(row.paymentDetails ?? '')) out.push(REKYC_CHEQUE_MERGED_WARNING);
  return out;
}

/**
 * Case-INSENSITIVE lookup that returns the CONFIGURED (canonical) spelling, or undefined
 * if there's no match. Program Name / Sub-Program are matched this way so an upload of
 * "trade loyalty" resolves to the configured "Trade Loyalty" — and the caller rewrites the
 * cell to the canonical value so what's stored (and later filtered on) has consistent casing.
 * (Outlet Type is already case-insensitive via its own uppercased set.)
 */
function canonicalValue(value: string, list: string[]): string | undefined {
  const needle = value.trim().toLowerCase();
  return list.find((v) => v.trim().toLowerCase() === needle);
}

// ─── Outlet-type options (per-tenant display label) ─────────────────────────────

/**
 * One enabled outlet type for the tenant: the stored `code` (the identifier persisted on the
 * outlet and resolved server-side) and the `label` to DISPLAY in the template/guide/list and to
 * ACCEPT as an upload alias. `label` = `OutletTypeClientConfig.displayName ?? code`, so a tenant
 * WITHOUT a displayName (e.g. Deoleo) has `label === code` and every surface is byte-identical to
 * before. The template + validator take `(string | OutletTypeOption)[]`: a bare string is treated
 * as `{ code: s, label: s }` (label === code), so legacy callers that pass plain codes are a strict
 * no-op — they keep displaying and accepting exactly the code, as today.
 */
export interface OutletTypeOption {
  code:  string;
  label: string;
  /** The outlet type's GLOBAL `name` (OutletType.name). Optional — a bare-string option has none.
   *  It is NOT displayed anywhere (display stays `label` = `displayName ?? code`); it is only an
   *  additional ACCEPTED alias on upload, so the value the "Download Outlet Master" export emits
   *  (`displayName ?? name`) round-trips back in for a type where name ≠ code and no displayName. */
  name?: string;
}

/** Normalize a code string OR a {code,label,name?} option to the full shape (string ⇒ label===code,
 *  no name). `name` is carried through when present so it can be accepted as an upload alias. */
function normOutletType(t: string | OutletTypeOption): OutletTypeOption {
  return typeof t === 'string'
    ? { code: t, label: t }
    : { code: t.code, label: t.label || t.code, name: t.name };
}

// ─── Outlet Addition Validation ───────────────────────────────────────────────

export function validateOutletUpload(
  rows:              OutletUploadRow[],
  existingOutlets:   Pick<OutletRecord, 'outletId' | 'isActive'>[],
  validPrograms:     string[],
  validCategories:   string[],
  /** Enabled outlet types: either plain codes (string) or {code,label} options. The row's "Outlet
   *  Type" cell is accepted when it matches EITHER the code or the label (case-insensitive). A bare
   *  string ⇒ label===code, so code-only callers are unchanged. See OutletTypeOption. */
  validOutletTypes:  (string | OutletTypeOption)[],
  employees:         HierarchyEmployee[],
  leafRoleCode:      string,
  /** The tenant's existing owner-group parent codes (partnerCode). When provided, a non-blank
   *  Parent ID that isn't in this set is flagged HERE (upfront) instead of silently passing the
   *  preview and failing on the backend — the exact silent failure that let the outlet's own name
   *  be typed into Parent ID unnoticed. `undefined` = list not loaded ⇒ skip (backend still checks);
   *  an EMPTY set (tenant has no groups) still enforces (any Parent ID is then invalid). Matched
   *  case-sensitively, exactly like the backend `parentByCode` lookup, so a case/space typo is caught. */
  validParentCodes?: Set<string>,
  /** Outlet IDs currently PARKED (hidden from reps). A row targeting one is marked `parked` (a
   *  warning, not an error): the upsert applies field changes but the outlet stays hidden until
   *  un-parked. Lets the master upload surface it instead of a silent "OK". */
  parkedOutletIds?:  Set<string>,
  /** When true (tenant feature `outletMasterGeo` on), a non-blank Latitude/Longitude cell is
   *  range-validated (finite number within WGS84 bounds). Blank cells are always allowed, and
   *  when false the columns are ignored entirely — so other tenants' uploads are unaffected. */
  geoEnabled: boolean = false,
  /** Tenant slug — drives the leaf hierarchy column header/label in error messages ("ISR Code"/"ISR"
   *  for Bajaj). Default '' keeps "XSR ID"/"XSR", so other tenants' messages are byte-identical. */
  slug: string = '',
): OutletUploadValidationResult {
  const leafHeader   = leafIdHeaderForTenant(slug);
  const leafLabel    = displayLabelForTenant(slug, leafRoleCode);
  const existingMap  = new Map(existingOutlets.map(o => [o.outletId, o]));
  const seenInUpload = new Map<string, number>(); // outletId → first rowNum
  const empById      = new Map(employees.map(e => [e.id, e]));
  // Outlet types come from the tenant's enabled OutletTypeClientConfig (passed in by the
  // page from GET /admin/outlets) — NOT a hardcoded list — so FE validation matches what
  // the backend upsert will actually accept. Empty ⇒ none enabled for this tenant.
  // A row's "Outlet Type" cell is accepted when it matches the stored code, the per-tenant display
  // label, OR the global `name` (all case-insensitive) — so Bajaj's "SSS" accepts "SSS", "Retailer",
  // and the global name; Deoleo (label===code) accepts the code and (for a type where name ≠ code)
  // the name too. The global-name alias closes the export→re-upload round-trip (the "Download Outlet
  // Master" export emits `displayName ?? name`). The hint + rejection message still list only the
  // LABELS (what the template instructs users to type).
  const typeOpts = validOutletTypes.map(normOutletType);
  const validTypeSet = new Set<string>();
  for (const t of typeOpts) {
    validTypeSet.add(t.code.trim().toUpperCase());
    if (t.label) validTypeSet.add(t.label.trim().toUpperCase());
    // Also accept the global `name` (when present) — mirrors the backend upsert's typeIdByCode map
    // and closes the export→re-upload round-trip (the export emits `displayName ?? name`). Not
    // displayed anywhere; the hint/rejection message still lists only the LABELS.
    if (t.name) validTypeSet.add(t.name.trim().toUpperCase());
  }
  const typeHint = typeOpts.length
    ? `must be one of: ${typeOpts.map(t => t.label).join(', ')}`
    : 'no outlet types are enabled for this tenant — ask Gifsy to enable outlet types before adding outlets';

  // Per-tenant UPI gate (default OFF). A "UPI" payout cell is rejected — not silently
  // coerced — when the tenant has UPI disabled. This mirrors the backend guard in
  // AdminOutletsService.upsert (the authoritative one); the backend re-checks on POST.
  const upiEnabled = getGifsySettings().salesApp?.upiEnabled === true;

  const rowResults: OutletUploadRowResult[] = [];

  for (const row of rows) {
    // Skip blank rows silently
    if (isBlankOutletRow(row)) continue;

    const errors: string[] = [];

    // Determine action: CREATE, UPDATE (existing active), or REACTIVATE (existing inactive)
    const existingRecord = row.outletId ? existingMap.get(row.outletId) : undefined;
    let action: 'CREATE' | 'UPDATE' | 'REACTIVATE' = 'CREATE';
    if (existingRecord) {
      action = existingRecord.isActive ? 'UPDATE' : 'REACTIVATE';
    }

    // 1. Outlet ID required
    if (!row.outletId) {
      errors.push('Outlet ID is required');
    } else {
      // Outlet ID accepts ANY characters (owner 2026-06-26): real distributor/outlet
      // codes carry slashes, dots, spaces, ampersands, etc. This mirrors the
      // employee-hierarchy ID rule (required + unique only — no format restriction).
      // Export safety is handled by cellSafe (AF-5), so a crafted value like "=cmd()"
      // cannot inject a live spreadsheet formula downstream. Backend persists the ID
      // verbatim (DTO is @IsString only; no @Matches).

      // 2. Duplicate within upload
      if (seenInUpload.has(row.outletId)) {
        errors.push(`Duplicate Outlet ID "${row.outletId}" — first seen at row ${seenInUpload.get(row.outletId)}`);
      } else {
        seenInUpload.set(row.outletId, row.rowNum);
      }
    }

    if (action === 'CREATE') {
      // ── Full validation for new outlets ──────────────────────────────

      // 4. Outlet Name required (cannot be edited via this upload for existing outlets)
      if (!row.outletName) {
        errors.push('Outlet Name is required');
      }

      // 5. Program Name must be in the configured list (case-insensitive; canonicalised).
      if (!row.programName) {
        errors.push('Program Name is required');
      } else {
        const canon = canonicalValue(row.programName, validPrograms);
        if (!canon) {
          errors.push(`Program Name "${row.programName}" is not in the configured list. Valid values: ${validPrograms.join(', ')}`);
        } else {
          row.programName = canon; // store the configured spelling regardless of the cell's case
        }
      }

      // 6. Sub-Program is OPTIONAL (owner 2026-07-03); if provided it must be a configured value
      //    (case-insensitive; canonicalised).
      if (row.programCategory) {
        const canon = canonicalValue(row.programCategory, validCategories);
        if (!canon) {
          errors.push(`Sub-Program "${row.programCategory}" is not in the configured list. Valid values: ${validCategories.join(', ')}`);
        } else {
          row.programCategory = canon;
        }
      }

      // 7. Outlet Type must be valid enum (accepts the code OR the per-tenant display label)
      if (!row.outletType) {
        errors.push('Outlet Type is required');
      } else if (!validTypeSet.has(row.outletType.trim().toUpperCase())) {
        errors.push(`Outlet Type "${row.outletType}" is invalid — ${typeHint}`);
      }

      // 8. Beat is OPTIONAL (owner 2026-06-25) — no requirement.

      // 9. Metro is OPTIONAL; if provided it must be Yes or No.
      if (row.metro && !['yes', 'no'].includes(row.metro.toLowerCase())) {
        errors.push(`Metro "${row.metro}" is invalid — must be "Yes" or "No"`);
      }

      // 10. City required
      if (!row.city) {
        errors.push('City is required');
      }

      // 11. State required
      if (!row.state) {
        errors.push('State is required');
      }

      // 12. Leaf-rep ID required for new outlets
      if (!row.xsrId) {
        errors.push(`${leafHeader} is required`);
      } else {
        const emp = empById.get(row.xsrId);
        if (!emp) {
          errors.push(`${leafHeader} "${row.xsrId}" not found in the employee hierarchy. Add the employee via Employee Hierarchy upload first.`);
        } else if (emp.roleCode !== leafRoleCode) {
          errors.push(`${leafHeader} "${row.xsrId}" has role "${emp.roleCode}" — only ${leafLabel} (field-level) employees can be assigned outlets`);
        }
      }

    } else {
      // ── Partial validation for UPDATE / REACTIVATE ───────────────────
      // Outlet Name is silently ignored (cannot be edited via master upload).
      // Only provided (non-blank) fields are validated.
      // For UPDATE: at least one updatable field must be provided.
      // For REACTIVATE: no minimum field requirement (reactivation itself is the action).

      if (action === 'UPDATE') {
        const hasAnyUpdatableField = !!(
          row.programName || row.programCategory || row.outletType ||
          row.beat        || row.distributorId   || row.distributorName ||
          row.metro       || row.city            || row.state || row.xsrId
        );
        if (!hasAnyUpdatableField) {
          errors.push('At least one field must be provided for an update — only the Outlet ID was supplied');
        }
      }

      // Validate any provided fields (Program Name / Category: case-insensitive; canonicalised).
      if (row.programName) {
        const canon = canonicalValue(row.programName, validPrograms);
        if (!canon) {
          errors.push(`Program Name "${row.programName}" is not in the configured list. Valid values: ${validPrograms.join(', ')}`);
        } else {
          row.programName = canon;
        }
      }

      if (row.programCategory) {
        const canon = canonicalValue(row.programCategory, validCategories);
        if (!canon) {
          errors.push(`Sub-Program "${row.programCategory}" is not in the configured list. Valid values: ${validCategories.join(', ')}`);
        } else {
          row.programCategory = canon;
        }
      }

      if (row.outletType && !validTypeSet.has(row.outletType.trim().toUpperCase())) {
        errors.push(`Outlet Type "${row.outletType}" is invalid — ${typeHint}`);
      }

      if (row.metro && !['yes', 'no'].includes(row.metro.toLowerCase())) {
        errors.push(`Metro "${row.metro}" is invalid — must be "Yes" or "No"`);
      }

      // Leaf-rep ID optional for updates/reactivations; if provided must be valid + leaf
      if (row.xsrId) {
        const emp = empById.get(row.xsrId);
        if (!emp) {
          errors.push(`${leafHeader} "${row.xsrId}" not found in the employee hierarchy. Add the employee via Employee Hierarchy upload first.`);
        } else if (emp.roleCode !== leafRoleCode) {
          errors.push(`${leafHeader} "${row.xsrId}" has role "${emp.roleCode}" — only ${leafLabel} (field-level) employees can be assigned outlets`);
        }
      }
    }

    // Payout Method — OPTIONAL for every action. Blank → the outlet mandate defaults to BANK
    // downstream (no error). If provided it must be BANK/UPI/ANY (case-insensitive), and a UPI
    // value is rejected when the tenant has UPI disabled (ANY is allowed — bank-only downstream).
    if (row.payoutMethod && row.payoutMethod.trim()) {
      const parsed = parseOutletPaymentType(row.payoutMethod);
      if (parsed === null) {
        errors.push(`Payout Method "${row.payoutMethod}" is invalid — must be BANK, UPI, or ANY`);
      } else if (parsed === 'UPI' && !upiEnabled) {
        errors.push('UPI is disabled for this tenant — cannot set outlet to UPI');
      }
    }

    // Parent ID (owner-group link) — validate EXISTENCE upfront when the parent list is loaded.
    // Applies to every action (the backend links the group on CREATE, UPDATE, and REACTIVATE).
    // Blank = no grouping change (fine). Matched exactly (case-sensitive) like the backend, so a
    // wrong code — e.g. the outlet's own name typed here — is caught in the preview, not silently
    // after Confirm. Skipped when the list didn't load (undefined); enforced even for an empty set.
    if (row.parentId && validParentCodes && !validParentCodes.has(row.parentId)) {
      errors.push(`Parent ID "${row.parentId}" is not an existing owner group. Create it under Owner Groups first, or leave the Parent ID column blank.`);
    }

    // Latitude / Longitude — only range-checked when the tenant's geo feature is on AND the cell is
    // non-blank. A blank cell is always a no-op (the columns are optional for every tenant), and
    // when geoEnabled is false the values are not validated at all. Mirrors the backend guard.
    if (geoEnabled) {
      if (row.latitude && row.latitude.trim()) {
        const lat = Number(row.latitude);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
          errors.push(`Latitude "${row.latitude}" is invalid — must be a number between -90 and 90`);
        }
      }
      if (row.longitude && row.longitude.trim()) {
        const lng = Number(row.longitude);
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
          errors.push(`Longitude "${row.longitude}" is invalid — must be a number between -180 and 180`);
        }
      }
      // Both-or-neither: a lone coordinate is a meaningless point. Require the pair together.
      const hasLat = !!(row.latitude && row.latitude.trim());
      const hasLng = !!(row.longitude && row.longitude.trim());
      if (hasLat !== hasLng) {
        errors.push('Latitude and Longitude must be provided together — fill both or leave both blank');
      }
    }

    // Parked target — a WARNING, not an error: the upsert still applies field changes, but the
    // outlet stays hidden from reps until it is un-parked. Surfaced so the master upload never
    // silently "succeeds" on a parked outlet.
    const parked = !!(row.outletId && parkedOutletIds?.has(row.outletId));

    rowResults.push({
      rowNum:   row.rowNum,
      outletId: row.outletId,
      status:   errors.length > 0 ? 'ERROR' : 'OK',
      errors,
      action,
      parked,
    });
  }

  const hasErrors   = rowResults.some(r => r.status === 'ERROR');
  const creates     = rowResults.filter(r => r.status === 'OK' && r.action === 'CREATE').length;
  const updates     = rowResults.filter(r => r.status === 'OK' && r.action === 'UPDATE').length;
  const reactivates = rowResults.filter(r => r.status === 'OK' && r.action === 'REACTIVATE').length;

  return {
    headerError: null,
    rows:        rowResults,
    hasErrors,
    canProceed:  !hasErrors && rowResults.length > 0,
    summary:     {
      total: rowResults.length,
      creates,
      updates,
      reactivates,
      errors: rowResults.filter(r => r.status === 'ERROR').length,
    },
  };
}

// ─── Re-KYC Flag Validation ───────────────────────────────────────────────────

export function validateReKYCFlagUpload(
  rows:            ReKYCFlagRow[],
  existingOutlets: Pick<OutletRecord, 'outletId' | 'kycStatus'>[],
  /** The file's header row — drives the older-template notice (audit #12). Omitted → no file-level notice. */
  headers?:        readonly string[],
): ReKYCFlagValidationResult {
  const existingMap  = new Map(existingOutlets.map(o => [o.outletId, o]));
  const seenInUpload = new Map<string, number>();

  const rowResults: ReKYCFlagRowResult[] = [];

  for (const row of rows) {
    const errors: string[] = [];

    // 1. Outlet ID required
    if (!row.outletId) {
      errors.push('Outlet ID is required');
    } else {
      // 2. Must exist in system (and not be NOT_STARTED — H3)
      const existing = existingMap.get(row.outletId);
      if (!existing) {
        errors.push(`Outlet ID "${row.outletId}" not found in the system`);
      } else if (existing.kycStatus === KYCStatus.NOT_STARTED) {
        errors.push(`Outlet "${row.outletId}" has no KYC data yet (status: NOT_STARTED) — re-KYC flagging requires at least one completed KYC submission`);
      }
      // 3. No duplicate outlet ID
      if (seenInUpload.has(row.outletId)) {
        errors.push(`Duplicate Outlet ID "${row.outletId}" — first seen at row ${seenInUpload.get(row.outletId)}`);
      } else {
        seenInUpload.set(row.outletId, row.rowNum);
      }
    }

    // Count "Yes" flags
    const flagCount = (REKYC_FIELD_KEYS as readonly string[]).reduce((n, key) => {
      if (key === REKYC_PAYMENT_COLUMN) return n + (isYes(reKycPaymentCell(row)) ? 1 : 0);
      const propKey = REKYC_KEY_TO_FLAG[key] ?? key;
      const rowVal  = (row as unknown as Record<string, string>)[propKey];
      return n + (isYes(rowVal ?? '') ? 1 : 0);
    }, 0);

    // 4. At least one field must be flagged
    if (flagCount === 0) {
      errors.push('At least one field must be marked "Yes" for re-KYC to be triggered');
    }

    const warnings = reKycRowWarnings(row);
    rowResults.push({
      rowNum:    row.rowNum,
      outletId:  row.outletId,
      status:    errors.length > 0 ? 'ERROR' : 'OK',
      errors,
      ...(warnings.length ? { warnings } : {}),
      flagCount,
    });
  }

  const hasErrors = rowResults.some(r => r.status === 'ERROR');
  const flagged   = rowResults.filter(r => r.status === 'OK').length;
  const notices   = headers && LEGACY_REKYC_PAYMENT_COLUMNS.some((c) => headers.includes(c)) ? [REKYC_OLD_TEMPLATE_NOTICE] : [];

  return {
    headerError: null,
    ...(notices.length ? { notices } : {}),
    rows:        rowResults,
    hasErrors,
    canProceed:  !hasErrors && rowResults.length > 0,
    summary:     { total: rowResults.length, flagged, errors: rowResults.filter(r => r.status === 'ERROR').length },
  };
}

// ─── Template data ────────────────────────────────────────────────────────────

export interface OutletTemplateData {
  headers:      string[];
  exampleRows:  string[][];
  dosAndDonts:  string[][];
}

// Formula-injection guard. Re-exported from the shared sanitizer so there is a
// single source of truth (AF-5). Tenant-configured Program/Category values flow
// into the downloaded template, so a crafted value like `=cmd()` would otherwise
// execute when an admin opens it; cellSafe prefixes an apostrophe to force text.
export { cellSafe } from '@/lib/xlsx-safe';
import { cellSafe } from '@/lib/xlsx-safe';

/** Apply cellSafe to every cell of an array-of-arrays template matrix. */
function safeMatrix(rows: string[][]): string[][] {
  return rows.map((r) => r.map(cellSafe));
}

export function getOutletAdditionTemplateData(
  validPrograms:    string[],
  validCategories:  string[],
  /** Enabled outlet types: plain codes (string) or {code,label} options. The template's "Outlet
   *  Type" column reference + examples show the LABEL (displayName ?? code). A bare string ⇒
   *  label===code, so code-only callers get the exact pre-feature template. See OutletTypeOption. */
  validOutletTypes: (string | OutletTypeOption)[],
  leafRoleCode:     string,
  /** When true (tenant feature `outletMasterGeo` on), the template gains optional Latitude/Longitude
   *  columns + guidance. When false the template is unchanged, so other tenants never see them. */
  geoEnabled: boolean = false,
  /** Tenant slug — drives the leaf hierarchy column header/label (Bajaj: "ISR Code"/"ISR"). Deoleo
   *  (and default '') keep "XSR ID"/"XSR", so the template is byte-identical for other tenants. */
  slug: string = '',
): OutletTemplateData {
  // Leaf hierarchy column is tenant-aware: "ISR Code"/"ISR" for Bajaj, "XSR ID"/"XSR" otherwise.
  const leafHeader = leafIdHeaderForTenant(slug);
  const leafLabel = displayLabelForTenant(slug, leafRoleCode);
  const headers = [
    ...OUTLET_UPLOAD_HEADERS.map(h => (h === 'XSR ID' ? leafHeader : h)),
    ...(geoEnabled ? ['Latitude', 'Longitude'] : []),
  ];

  // Outlet types are tenant-specific (the enabled OutletTypeClientConfig). The template MUST use
  // the same source as validateOutletUpload, or it would instruct users to type a value the
  // validator/backend then reject. The column reference + examples show the LABEL (displayName ??
  // code) — so Bajaj's template instructs "Retailer"; Deoleo (label===code) shows exactly the code.
  // Examples fall back only if the tenant has no enabled types (column reference then says so).
  const typeOpts = validOutletTypes.map(normOutletType);
  const exType1 = typeOpts[0]?.label ?? 'RETAILER';
  const exType2 = typeOpts[1]?.label ?? exType1;
  const outletTypeRef = typeOpts.length
    ? `Must be exactly one of: ${typeOpts.map(t => t.label).join(', ')}`
    : 'No outlet types are enabled for this tenant yet — ask Gifsy to enable outlet types before adding outlets';

  const exampleRows: string[][] = [
    ['OUT-2026-001', 'Verma Traders', validPrograms[0] ?? 'Trade Loyalty', validCategories[0] ?? 'Standard', exType1, 'Andheri Beat',  'DIST-01', 'ABC Distributors', 'Yes', 'Mumbai', 'Maharashtra', 'West Zone',   `${leafLabel}-M001`, 'BANK', 'CPP01', ...(geoEnabled ? ['19.0760', '72.8777'] : [])],
    ['OUT-2026-002', 'Patel Kirana',  validPrograms[0] ?? 'Trade Loyalty', validCategories[1] ?? 'Premium',  exType2, 'Borivali Beat', 'DIST-02', 'XYZ Distributors', 'No',  'Pune',   'Maharashtra', '',            `${leafLabel}-P001`, 'ANY',  '',      ...(geoEnabled ? ['18.5204', '73.8567'] : [])],
  ];

  const dosAndDonts: string[][] = [
    ['OUTLET ADDITION — Dos & Don\'ts', ''],
    ['', ''],
    ['COLUMN REFERENCE', ''],
    ['Outlet ID',         'Unique outlet code you assign — e.g. OUT-2026-001. Any characters are accepted (letters, numbers, spaces, /, ., &, etc.). Once created, this ID cannot be changed via upload.'],
    ['Outlet Name',       'Shop/store name as it appears on the board'],
    ['Program Name',      `Must be one of: ${validPrograms.join(', ')}`],
    ['Sub-Program',       `Must be one of: ${validCategories.join(', ')}`],
    ['Outlet Type',       outletTypeRef],
    ['Beat',              'Optional — beat/area name this outlet belongs to, or leave blank'],
    ['Distributor ID',    'Reference only — enter distributor code if known, or leave blank'],
    ['Distributor Name',  'Reference only — distributor\'s business name, or leave blank'],
    ['Metro',             'Optional — if filled, enter Yes or No only; otherwise leave blank'],
    ['City',              'City where the outlet is located'],
    ['State',             'State where the outlet is located'],
    ['Zone',              'Geographic sales zone this outlet belongs to (e.g. "West Zone", "North Zone"). Leave blank if not applicable.'],
    [leafHeader,          `Employee ID of the ${leafLabel} (field sales rep) this outlet is assigned to. Must exist in the Employee Hierarchy.`],
    ['Payout Method',     'Optional — BANK, UPI, or ANY (case-insensitive). Blank defaults to BANK. UPI only if UPI payouts are enabled for your tenant, else the row is rejected.'],
    ['Parent ID',         'Optional — the Owner Group / Parent ID (parent code) to link this outlet to an owner group. Leave blank if the outlet is standalone.'],
    ...(geoEnabled ? [
      ['Latitude',  'Optional — outlet location latitude in decimal degrees between -90 and 90 (e.g. 19.0760). Leave blank if unknown.'],
      ['Longitude', 'Optional — outlet location longitude in decimal degrees between -180 and 180 (e.g. 72.8777). Leave blank if unknown.'],
    ] : []),
    ['', ''],
    ['✓ DOs', ''],
    ['DO',  'Use whatever Outlet ID coding scheme you like — any characters are accepted, just keep each ID unique'],
    ['DO',  `Ensure the ${leafHeader} exists in the Employee Hierarchy before uploading`],
    ['DO',  'If you fill the Metro column, enter exactly "Yes" or "No" (without quotes)'],
    ['DO',  'Use the exact Program Name and Sub-Program values from the configured list'],
    ['DO',  'Keep Outlet IDs unique — this system does not allow editing via this upload'],
    ['', ''],
    ['✗ DON\'Ts', ''],
    ['DON\'T', 'Re-upload an existing Outlet ID — it will be rejected. This upload is for new outlets only.'],
    ['DON\'T', `Enter an ${leafHeader} that belongs to a non-field role (SO, ASM, RSM, ZNM, NSM) — only ISR-level IDs are accepted`],
    ['DON\'T', `Leave Outlet ID, Outlet Name, Program Name, Sub-Program, Outlet Type, City, State, or ${leafHeader} blank (Beat, Metro, Payout Method and Parent ID may be left blank)`],
    ['DON\'T', 'Enter UPI in Payout Method when UPI payouts are not enabled for your tenant — the row will be rejected'],
    ['', ''],
    ['COMMON MISTAKES', ''],
    ['MISTAKE', `Using a SO/ASM ID in the ${leafHeader} column — only leaf-level (ISR) IDs are accepted`],
    ['MISTAKE', 'Entering "Yes " (with trailing space) in Metro — trim all spaces'],
    ['MISTAKE', 'Uploading the same Outlet ID twice in one file — both rows will be marked as errors'],
    ['MISTAKE', 'Program Name or Sub-Program that doesn\'t exactly match the configured list (case-sensitive)'],
  ];

  // Sanitise every cell — the tenant-configured program/category values are
  // interpolated above and must not be able to inject a live spreadsheet formula.
  return { headers: headers.map(cellSafe), exampleRows: safeMatrix(exampleRows), dosAndDonts: safeMatrix(dosAndDonts) };
}

/**
 * Payment wording built from the rails this programme allows (audit #5): the tenant UPI gate decides whether the sales
 * team may pick UPI at all (per-outlet mandates narrow it further, which the KYC form enforces).
 */
function reKycPaymentWording(upiEnabled: boolean): { what: string; short: string; must: string; guide: string } {
  return upiEnabled
    ? {
        what: 'The sales team chooses Bank OR UPI (as the outlet\'s payout method allows) and enters it.',
        short: 'the sales team picks Bank or UPI and enters it',
        must: 'add bank or UPI',
        guide: 'The ISR/SO picks <strong>Bank</strong> or <strong>UPI</strong> (as the outlet\'s payout method allows) — you don\'t choose which.',
      }
    : {
        what: 'The sales team enters the bank details (UPI is not enabled for this programme).',
        short: 'the sales team enters the bank details',
        must: 'enter the bank details',
        guide: 'The ISR/SO enters the <strong>bank details</strong> (UPI is not enabled for this programme).',
      };
}

export function getReKYCFlagTemplateData(): OutletTemplateData {
  const headers = [...REKYC_FLAG_HEADERS];
  const pay = reKycPaymentWording(getGifsySettings().salesApp?.upiEnabled === true);

  // Built FROM the headers so every example value sits under its own column (the old hand-written row had 21 cells
  // for 22 headers — every value after 'Bank Name' was shifted one column left).
  const exampleByHeader: Partial<Record<(typeof REKYC_FLAG_HEADERS)[number], string>> = {
    'Outlet ID': 'OUT-2026-001',
    'Owner / Contact Name': 'Yes',
    'Payment details (Bank or UPI)': 'Yes',
    'Owner Photo (Document)': 'Yes',
    'Remarks': 'Owner moved shop — re-capture name, photo and payment details',
  };
  const exampleRow: string[] = headers.map((h) => exampleByHeader[h] ?? '');

  const dosAndDonts: string[][] = [
    ['RE-KYC FLAGGING — Dos & Don\'ts', ''],
    ['', ''],
    ['WHAT THIS DOES', ''],
    ['IMPORTANT', 'This upload does NOT change any KYC data. It flags which fields the sales team must re-capture. The ISR/SO will see a "Re-KYC Required" badge on the outlet and must re-fill the flagged fields via the normal KYC form.'],
    ['', ''],
    ['COLUMN REFERENCE', ''],
    ['Outlet ID', 'The outlet whose KYC needs refreshing — must exist in the system'],
    ['Each field column', 'Enter "Yes" to flag that field for re-capture. Leave blank to keep existing data (see AUTOMATIC below for the one exception).'],
    [REKYC_PAYMENT_COLUMN, `"Yes" opens the outlet's payment details. ${pay.what} If the bank account changes, they must upload a new cancelled cheque.`],
    ['Remarks', 'Optional note to the sales team explaining why re-KYC is needed'],
    ['', ''],
    ['FIELD TYPE GUIDE', ''],
    ['Text fields', 'Owner Name, Mobile, GST, PAN, Address, City, Pincode, State — sales team re-types these'],
    [REKYC_PAYMENT_COLUMN, `One column for all payment details — ${pay.short} (a cancelled cheque for a new bank account). The cheque can't be requested on its own.`],
    ['Document fields (marked "Document")', 'Sales team must re-upload the actual file/photo via the KYC form'],
    ['', ''],
    ['AUTOMATIC', ''],
    ['No payment details on file', `If an outlet has no bank account or UPI ID on file, its payment details ALWAYS open on any re-KYC (even when "${REKYC_PAYMENT_COLUMN}" is blank) — the sales team must ${pay.must} before submitting. Any payout on file counts, including one that is not yet verified (e.g. captured at redemption or waiting for re-capture).`],
    ['Older template', `Files from the older template (separate Bank Name / Account Holder Name / Account Number / IFSC Code / UPI ID / Cancelled Cheque columns) are still accepted — "Yes" in any of them opens "${REKYC_PAYMENT_COLUMN}" the same way. Download the new template for future uploads.`],
    ['', ''],
    ['✓ DOs', ''],
    ['DO', 'Enter "Yes" (exactly) in the columns that need to be refreshed — any other value (Y, TRUE, 1…) is ignored and shown as a warning'],
    ['DO', 'Add a clear note in the Remarks column so the sales team understands what to re-capture and why'],
    ['DO', 'Flag the minimum necessary fields — unflagged fields keep their current values (except payment details when none are on file, see AUTOMATIC)'],
    ['', ''],
    ['✗ DON\'Ts', ''],
    ['DON\'T', 'Leave all field columns blank — at least one must be "Yes" or the row is rejected'],
    ['DON\'T', 'Enter "No" explicitly — just leave the column blank for fields that don\'t need updating'],
    ['DON\'T', 'Upload an Outlet ID that does not exist in the system'],
    ['DON\'T', 'Expect this upload to immediately update any data — it only triggers the re-capture workflow'],
    ['', ''],
    ['COMMON MISTAKES', ''],
    ['MISTAKE', 'Marking "Yes" in a document column expecting to paste a file — documents must be re-uploaded via the KYC form by the ISR/SO on ground'],
    ['MISTAKE', 'Uploading the same outlet twice in one file'],
  ];

  return { headers: headers.map(cellSafe), exampleRows: safeMatrix([exampleRow]), dosAndDonts: safeMatrix(dosAndDonts) };
}

// ─── Outlet Deactivation ──────────────────────────────────────────────────────

export const DEACTIVATE_HEADERS = ['Outlet ID'] as const;

/** Validate that the upload has exactly the required header. */
export function validateDeactivateHeaders(headers: readonly string[]): string | null {
  const missing = (DEACTIVATE_HEADERS as readonly string[]).filter(h => !headers.includes(h));
  return missing.length > 0
    ? `Missing required column(s): ${missing.join(', ')}`
    : null;
}

/**
 * Parse raw XLSX rows (each row is a Record<string, string>) into typed
 * OutletDeactivateRow objects, skipping blank rows.
 * Row numbers start at 2 (row 1 = header).
 */
export function parseDeactivateRows(
  raw: Record<string, unknown>[],
): OutletDeactivateRow[] {
  const result: OutletDeactivateRow[] = [];
  raw.forEach((r, idx) => {
    const outletId = cell(r['Outlet ID']);
    if (!outletId) return; // skip blank rows silently
    result.push({ rowNum: idx + 2, outletId });
  });
  return result;
}

/**
 * Validate all deactivation rows in one pass.
 * Rules:
 *   1. Outlet must exist in the system.
 *   2. Outlet must currently be active (isActive = true).
 *   3. No duplicate Outlet ID within the upload.
 *
 * Outlet ID accepts ANY characters (owner 2026-06-26) — it must match an existing
 * outlet's code EXACTLY, so a format restriction here would only block deactivating
 * legitimately-created outlets whose IDs contain spaces/special characters. Blank
 * rows are already dropped by parseDeactivateRows, so every row has a non-empty ID.
 */
export function validateDeactivateUpload(
  rows:    OutletDeactivateRow[],
  outlets: Array<{ outletId: string; isActive: boolean }>,
): OutletDeactivateValidationResult {
  const outletMap = new Map(outlets.map(o => [o.outletId, o]));
  const seenInUpload = new Map<string, number>(); // outletId → first rowNum
  const rowResults: OutletDeactivateRowResult[] = [];

  for (const row of rows) {
    const errors: string[] = [];

    // 1. Must exist in system
    const existing = outletMap.get(row.outletId);
    if (!existing) {
      errors.push(`Outlet ID "${row.outletId}" not found in the system`);
    } else if (!existing.isActive) {
      // 2. Must be currently active
      errors.push(`Outlet ID "${row.outletId}" is already inactive`);
    }

    // 3. No duplicates within the upload
    if (seenInUpload.has(row.outletId)) {
      errors.push(`Duplicate Outlet ID "${row.outletId}" — first seen at row ${seenInUpload.get(row.outletId)}`);
    } else {
      seenInUpload.set(row.outletId, row.rowNum);
    }

    rowResults.push({
      rowNum:   row.rowNum,
      outletId: row.outletId,
      status:   errors.length > 0 ? 'ERROR' : 'OK',
      errors,
    });
  }

  const hasErrors     = rowResults.some(r => r.status === 'ERROR');
  const deactivates   = rowResults.filter(r => r.status === 'OK').length;
  const errorCount    = rowResults.filter(r => r.status === 'ERROR').length;

  return {
    headerError: null,
    rows:        rowResults,
    hasErrors,
    canProceed:  !hasErrors && rowResults.length > 0,
    summary:     { total: rowResults.length, deactivates, errors: errorCount },
  };
}

export function getDeactivateTemplateData(): OutletTemplateData {
  const headers = [...DEACTIVATE_HEADERS];

  const exampleRows: string[][] = [
    ['OUT-2026-001'],
    ['OUT-2026-002'],
  ];

  const dosAndDonts: string[][] = [
    ['OUTLET DEACTIVATION — Dos & Don\'ts', ''],
    ['', ''],
    ['WHAT THIS DOES', ''],
    ['IMPORTANT', 'This upload marks the listed outlets as inactive. Inactive outlets are hidden from the sales team\'s KYC queue and are excluded from target calculations. This action can be reversed by an admin but not via upload.'],
    ['', ''],
    ['COLUMN REFERENCE', ''],
    ['Outlet ID', 'The exact Outlet ID of the outlet to deactivate — must exist in the system and must currently be active'],
    ['', ''],
    ['✓ DOs', ''],
    ['DO', 'Confirm the Outlet ID exists in the system before uploading'],
    ['DO', 'Verify the outlet is currently active (not already inactive)'],
    ['DO', 'Co-ordinate with the field team before deactivating — the ISR will lose access immediately'],
    ['', ''],
    ['✗ DON\'Ts', ''],
    ['DON\'T', 'Include outlets that are already inactive — those rows will be rejected'],
    ['DON\'T', 'Use the same Outlet ID twice in one file'],
    ['DON\'T', 'Deactivate without cross-checking open KYC submissions — those remain in-flight and must be manually handled'],
    ['', ''],
    ['COMMON MISTAKES', ''],
    ['MISTAKE', 'Mis-typing the Outlet ID — it must match the stored ID exactly (including any spaces or special characters it was created with)'],
    ['MISTAKE', 'Deactivating an outlet that still has active targets assigned for the current month'],
  ];

  return { headers, exampleRows, dosAndDonts };
}

// ─── Outlet Park / Un-park (KYC-queue removal) ────────────────────────────────
//
// "Parking" fully removes a KYC-pending outlet from the sales team's KYC queue
// (hidden from reps) without deleting it; "un-parking" returns it to the queue.
// The upload is the same single-column ('Outlet ID') shape as deactivation, so
// the PARSER (parseDeactivateRows) and HEADER validator (validateDeactivateHeaders)
// are reused verbatim — only the row-level rules + template copy differ.

export const PARK_HEADERS = ['Outlet ID'] as const;

/** Outlet must exist to be parked; already-PARKED outlets and duplicates are rejected.
 *  The KYC-pending predicate (only KYC-pending outlets are actually parked) is enforced
 *  server-side and surfaced back via the `notFound` list, so it is NOT re-guessed here. */
export function validateParkUpload(
  rows:    OutletDeactivateRow[],
  outlets: Array<{ outletId: string; kycStatus: string }>,
): OutletParkValidationResult {
  const outletMap    = new Map(outlets.map(o => [o.outletId, o]));
  const seenInUpload = new Map<string, number>();
  const rowResults: OutletDeactivateRowResult[] = [];

  for (const row of rows) {
    const errors: string[] = [];

    const existing = outletMap.get(row.outletId);
    if (!existing) {
      errors.push(`Outlet ID "${row.outletId}" not found in the system`);
    } else if (existing.kycStatus === 'PARKED') {
      errors.push(`Outlet ID "${row.outletId}" is already parked`);
    }

    if (seenInUpload.has(row.outletId)) {
      errors.push(`Duplicate Outlet ID "${row.outletId}" — first seen at row ${seenInUpload.get(row.outletId)}`);
    } else {
      seenInUpload.set(row.outletId, row.rowNum);
    }

    rowResults.push({
      rowNum:   row.rowNum,
      outletId: row.outletId,
      status:   errors.length > 0 ? 'ERROR' : 'OK',
      errors,
    });
  }

  const hasErrors  = rowResults.some(r => r.status === 'ERROR');
  const parked     = rowResults.filter(r => r.status === 'OK').length;
  const errorCount = rowResults.filter(r => r.status === 'ERROR').length;

  return {
    headerError: null,
    rows:        rowResults,
    hasErrors,
    canProceed:  !hasErrors && rowResults.length > 0,
    summary:     { total: rowResults.length, parked, errors: errorCount },
  };
}

/** Outlet must exist AND currently be PARKED to be un-parked; duplicates are rejected. */
export function validateUnparkUpload(
  rows:    OutletDeactivateRow[],
  outlets: Array<{ outletId: string; kycStatus: string }>,
): OutletUnparkValidationResult {
  const outletMap    = new Map(outlets.map(o => [o.outletId, o]));
  const seenInUpload = new Map<string, number>();
  const rowResults: OutletDeactivateRowResult[] = [];

  for (const row of rows) {
    const errors: string[] = [];

    const existing = outletMap.get(row.outletId);
    if (!existing) {
      errors.push(`Outlet ID "${row.outletId}" not found in the system`);
    } else if (existing.kycStatus !== 'PARKED') {
      errors.push(`Outlet ID "${row.outletId}" is not currently parked`);
    }

    if (seenInUpload.has(row.outletId)) {
      errors.push(`Duplicate Outlet ID "${row.outletId}" — first seen at row ${seenInUpload.get(row.outletId)}`);
    } else {
      seenInUpload.set(row.outletId, row.rowNum);
    }

    rowResults.push({
      rowNum:   row.rowNum,
      outletId: row.outletId,
      status:   errors.length > 0 ? 'ERROR' : 'OK',
      errors,
    });
  }

  const hasErrors  = rowResults.some(r => r.status === 'ERROR');
  const unparked   = rowResults.filter(r => r.status === 'OK').length;
  const errorCount = rowResults.filter(r => r.status === 'ERROR').length;

  return {
    headerError: null,
    rows:        rowResults,
    hasErrors,
    canProceed:  !hasErrors && rowResults.length > 0,
    summary:     { total: rowResults.length, unparked, errors: errorCount },
  };
}

export function getParkTemplateData(): OutletTemplateData {
  const headers = [...PARK_HEADERS];

  const exampleRows: string[][] = [
    ['OUT-2026-001'],
    ['OUT-2026-002'],
  ];

  const dosAndDonts: string[][] = [
    ['OUTLET PARKING — Dos & Don\'ts', ''],
    ['', ''],
    ['WHAT THIS DOES', ''],
    ['IMPORTANT', 'This upload PARKS the listed outlets — they are fully removed from the sales team\'s KYC queue and hidden from reps. Use it to bulk-remove KYC-pending outlets you are not pursuing. Parking is reversible: use the Un-park upload to return an outlet to the queue.'],
    ['', ''],
    ['COLUMN REFERENCE', ''],
    ['Outlet ID', 'The exact Outlet ID to park — must exist in the system. Only KYC-pending outlets are parked; any outlet that is already parked or no longer KYC-pending is reported back as "not parked".'],
    ['', ''],
    ['✓ DOs', ''],
    ['DO', 'Confirm the Outlet ID exists in the system before uploading'],
    ['DO', 'Use this for KYC-pending outlets you have decided not to pursue right now'],
    ['DO', 'Un-park later if you decide to pursue the outlet again'],
    ['', ''],
    ['✗ DON\'Ts', ''],
    ['DON\'T', 'Include outlets that are already parked — those rows will be rejected'],
    ['DON\'T', 'Use the same Outlet ID twice in one file'],
    ['', ''],
    ['COMMON MISTAKES', ''],
    ['MISTAKE', 'Mis-typing the Outlet ID — it must match the stored ID exactly (including any spaces or special characters it was created with)'],
  ];

  return { headers, exampleRows, dosAndDonts };
}

export function getUnparkTemplateData(): OutletTemplateData {
  const headers = [...PARK_HEADERS];

  const exampleRows: string[][] = [
    ['OUT-2026-001'],
    ['OUT-2026-002'],
  ];

  const dosAndDonts: string[][] = [
    ['OUTLET UN-PARKING — Dos & Don\'ts', ''],
    ['', ''],
    ['WHAT THIS DOES', ''],
    ['IMPORTANT', 'This upload UN-PARKS the listed outlets — they are returned to the sales team\'s KYC queue and become visible to reps again.'],
    ['', ''],
    ['COLUMN REFERENCE', ''],
    ['Outlet ID', 'The exact Outlet ID to un-park — must exist in the system and must currently be parked'],
    ['', ''],
    ['✓ DOs', ''],
    ['DO', 'Confirm the outlet is currently parked before uploading'],
    ['DO', 'Un-park an outlet when you decide to pursue its KYC again'],
    ['', ''],
    ['✗ DON\'Ts', ''],
    ['DON\'T', 'Include outlets that are not currently parked — those rows will be rejected'],
    ['DON\'T', 'Use the same Outlet ID twice in one file'],
    ['', ''],
    ['COMMON MISTAKES', ''],
    ['MISTAKE', 'Mis-typing the Outlet ID — it must match the stored ID exactly (including any spaces or special characters it was created with)'],
  ];

  return { headers, exampleRows, dosAndDonts };
}

// ─── HTML Operations Guide ────────────────────────────────────────────────────

export function generateOutletGuideHtml(validOutletTypes: (string | OutletTypeOption)[] = [], slug: string = ''): string {
  const leafHeader = leafIdHeaderForTenant(slug);
  // Same tenant source as the template/validator so the guide can't contradict them. Shows the
  // LABEL (displayName ?? code); Deoleo (label===code) renders exactly the code, as before.
  const typeOpts = validOutletTypes.map(normOutletType);
  const outletTypeCell = typeOpts.length
    ? 'Exactly one of: ' + typeOpts.map(t => `<code>${t.label}</code>`).join(', ')
    : 'No outlet types are enabled for this tenant yet — ask Gifsy to enable outlet types first';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Outlet Management — Operations Guide</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
         font-size: 14px; line-height: 1.6; color: #1a1a1a; background: #f8f9fa; }
  .container { max-width: 900px; margin: 0 auto; padding: 32px 24px; }
  h1 { font-size: 24px; font-weight: 700; color: #1A1A2E; border-bottom: 3px solid #22c55e;
       padding-bottom: 12px; margin-bottom: 24px; }
  h2 { font-size: 18px; font-weight: 600; color: #1A1A2E; margin: 32px 0 12px;
       padding-left: 12px; border-left: 4px solid #22c55e; }
  h3 { font-size: 15px; font-weight: 600; color: #374151; margin: 20px 0 8px; }
  p  { margin-bottom: 10px; color: #374151; }
  ul, ol { padding-left: 20px; margin-bottom: 12px; }
  li { margin-bottom: 6px; color: #374151; }
  .card { background: white; border: 1px solid #e5e7eb; border-radius: 12px;
          padding: 20px; margin-bottom: 20px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 9999px;
           font-size: 12px; font-weight: 600; }
  .badge-green  { background: #dcfce7; color: #15803d; }
  .badge-blue   { background: #dbeafe; color: #1d4ed8; }
  .badge-amber  { background: #fef3c7; color: #92400e; }
  .badge-red    { background: #fee2e2; color: #991b1b; }
  .flow { display: flex; gap: 8px; align-items: flex-start; margin-bottom: 12px; flex-wrap: wrap; }
  .flow-step { background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px;
               padding: 8px 12px; font-size: 13px; font-weight: 500; color: #15803d;
               min-width: 140px; flex: 1; }
  .flow-arrow { color: #9ca3af; font-size: 20px; padding-top: 8px; }
  .warn  { background: #fffbeb; border: 1px solid #fcd34d; border-radius: 8px;
           padding: 12px 16px; margin: 12px 0; font-size: 13px; color: #78350f; }
  .info  { background: #eff6ff; border: 1px solid #93c5fd; border-radius: 8px;
           padding: 12px 16px; margin: 12px 0; font-size: 13px; color: #1e40af; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th    { background: #f3f4f6; text-align: left; padding: 8px 12px; font-size: 12px;
          font-weight: 600; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em; }
  td    { padding: 8px 12px; border-bottom: 1px solid #f3f4f6; font-size: 13px; color: #374151; }
  tr:last-child td { border-bottom: none; }
  code  { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; font-family: monospace;
          font-size: 13px; color: #1f2937; }
  hr    { border: none; border-top: 1px solid #e5e7eb; margin: 24px 0; }
</style>
</head>
<body>
<div class="container">

<h1>Outlet Management — Operations Guide</h1>
<p>This guide covers all three outlet management operations: adding new outlets, re-assigning outlets to a different field rep, and flagging outlets for re-KYC. Read the relevant section before performing any bulk operation.</p>

<hr/>

<h2>1. Adding New Outlets (Outlet Addition Upload)</h2>

<h3>When to use this</h3>
<p>Use this when you need to register new outlets into the system. Once uploaded, the outlet appears in the assigned ISR's KYC dropdown and they can begin the KYC process.</p>

<h3>Full flow after upload</h3>
<div class="flow">
  <div class="flow-step">1. Admin uploads outlet list → outlets created (PENDING)</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">2. Assigned ISR sees outlet in KYC dropdown</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">3. ISR fills KYC form, verifies mobile via OTP</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">4. SO → ASM → Gifsy approval chain</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">5. Gifsy approves → outlet activated (isActive = true)</div>
</div>

<h3>Template column requirements</h3>
<table>
  <tr><th>Column</th><th>Required?</th><th>Rules</th></tr>
  <tr><td><code>Outlet ID</code></td><td><span class="badge badge-red">Required</span></td><td>Any characters accepted (letters, numbers, spaces, /, ., &, etc.). Must be unique — upload rejected if ID already exists.</td></tr>
  <tr><td><code>Outlet Name</code></td><td><span class="badge badge-red">Required</span></td><td>Shop name as it appears</td></tr>
  <tr><td><code>Program Name</code></td><td><span class="badge badge-red">Required</span></td><td>Must match a value from Settings → Programs</td></tr>
  <tr><td><code>Sub-Program</code></td><td><span class="badge badge-red">Required</span></td><td>Must match a value from Settings → Program Categories</td></tr>
  <tr><td><code>Outlet Type</code></td><td><span class="badge badge-red">Required</span></td><td>${outletTypeCell}</td></tr>
  <tr><td><code>Beat</code></td><td><span class="badge badge-green">Optional</span></td><td>Beat name for this outlet, or leave blank</td></tr>
  <tr><td><code>Distributor ID</code></td><td><span class="badge badge-green">Optional</span></td><td>Reference only — stored as-is, not validated</td></tr>
  <tr><td><code>Distributor Name</code></td><td><span class="badge badge-green">Optional</span></td><td>Reference only</td></tr>
  <tr><td><code>Metro</code></td><td><span class="badge badge-green">Optional</span></td><td>If filled, enter exactly <code>Yes</code> or <code>No</code></td></tr>
  <tr><td><code>City</code></td><td><span class="badge badge-red">Required</span></td><td></td></tr>
  <tr><td><code>State</code></td><td><span class="badge badge-red">Required</span></td><td></td></tr>
  <tr><td><code>${leafHeader}</code></td><td><span class="badge badge-red">Required</span></td><td>Must be a valid ISR-level employee ID in the Employee Hierarchy</td></tr>
  <tr><td><code>Payout Method</code></td><td><span class="badge badge-green">Optional</span></td><td>Per-outlet payout mandate — <code>BANK</code>, <code>UPI</code>, or <code>ANY</code> (case-insensitive). Blank defaults to <code>BANK</code>. <code>UPI</code> is only accepted when UPI payouts are enabled for your tenant, otherwise the row is rejected.</td></tr>
  <tr><td><code>Parent ID</code></td><td><span class="badge badge-green">Optional</span></td><td>The Owner Group / Parent ID (parent code) to link this outlet to an owner group. Leave blank if the outlet is standalone.</td></tr>
</table>

<div class="warn">⚠ <strong>Outlet IDs are permanent.</strong> This upload only creates new outlets. If an Outlet ID already exists in the system, that row is rejected. To reassign an outlet to a different ISR, use the Re-tagging Upload.</div>

<h3>Common error scenarios</h3>
<ul>
  <li><strong>Row rejected: "already exists"</strong> — The Outlet ID was previously uploaded. Remove that row.</li>
  <li><strong>Row rejected: "not found in employee hierarchy"</strong> — The ${leafHeader} in the last column doesn't exist. Upload the employee first via Employee Hierarchy upload.</li>
  <li><strong>Row rejected: "only ISR-level employees"</strong> — You entered an SO or ASM ID in the ${leafHeader} column. Only ISR (field-rep level) IDs are accepted.</li>
  <li><strong>Row rejected: "program name not in configured list"</strong> — Go to Settings and check the exact program name configured.</li>
</ul>

<hr/>

<h2>2. Re-tagging Outlets to a Different ISR</h2>

<h3>When to use this</h3>
<p>Use when an ISR resigns, transfers, or when you need to redistribute outlet assignments across your field team.</p>

<h3>Template: 3 columns only</h3>
<table>
  <tr><th>Column</th><th>Rules</th></tr>
  <tr><td><code>Outlet ID</code></td><td>Must already exist in the system</td></tr>
  <tr><td><code>Sales Team Hierarchy</code></td><td>Must be <code>ISR</code> — no other role accepted</td></tr>
  <tr><td><code>Sales Team ID</code></td><td>The new ISR's employee ID — must exist in Employee Hierarchy and must match the role in the hierarchy column</td></tr>
</table>

<h3>What happens after upload</h3>
<ul>
  <li>The outlet is reassigned to the new ISR</li>
  <li>The full hierarchy chain (SO, ASM, RSM, ZNM, NSM above the new ISR) is automatically derived and updated</li>
  <li>If the outlet's KYC is still PENDING (not started), the new ISR picks it up from their queue</li>
  <li>If the outlet was already KYC-approved and active, it continues to be active under the new ISR</li>
  <li>Mid-month target changes: if the new ISR is in a different territory/config, the outlet's targets will reflect the new territory's config from the next resolution</li>
</ul>

<div class="info">ℹ <strong>Hierarchy is auto-derived.</strong> You only need to provide the ISR ID — the system automatically links the outlet to the ISR's SO, ASM, RSM, ZNM, and NSM chain from the Employee Hierarchy table.</div>

<h3>Common error scenarios</h3>
<ul>
  <li><strong>"Sales Team Hierarchy must be ISR"</strong> — Only ISR-level IDs are accepted. Do not use SO or ASM IDs.</li>
  <li><strong>"Sales Team ID not found"</strong> — The ISR doesn't exist in the employee hierarchy. Add them via Employee Hierarchy upload first.</li>
  <li><strong>"Hierarchy does not match actual role"</strong> — The employee ID you entered belongs to a different role (e.g., you typed an SO ID but put ISR in the Hierarchy column).</li>
</ul>

<hr/>

<h2>3. Flagging Outlets for Re-KYC</h2>

<h3>When to use this</h3>
<p>Use when KYC data for an outlet needs to be refreshed — e.g., owner changed, bank account changed, documents expired, address changed.</p>

<h3>How it works</h3>
<p>This upload does <strong>not</strong> change any KYC data directly. It flags which fields must be re-captured by the sales team in the field.</p>
<div class="flow">
  <div class="flow-step">1. Admin uploads Re-KYC flag file with "Yes" in relevant columns</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">2. Outlet shows "Re-KYC Required" badge in sales team's KYC list</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">3. ISR/SO opens the outlet — pre-filled with existing data except flagged fields</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">4. They re-enter/re-upload the flagged fields only</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">5. Same approval chain: SO → ASM → Gifsy</div>
  <div class="flow-arrow">→</div>
  <div class="flow-step">6. Outlet stays active throughout</div>
</div>

<h3>Template columns</h3>
<p>The template has one column for each KYC field (one shared column for all payment details). Enter <code>Yes</code> in any column where the data needs to be re-captured. Leave blank for fields that are fine as-is (payment details with nothing on file are the one exception — see below). Add a <strong>Remarks</strong> note to explain to the sales team why re-KYC is happening.</p>

<h3>Text fields vs Document fields</h3>
<table>
  <tr><th>Type</th><th>Fields</th><th>What the sales team does</th></tr>
  <tr><td><span class="badge badge-blue">Text</span></td><td>Owner Name, Mobile, GST, PAN, Address, City, Pincode, State</td><td>Re-types the value in the KYC form</td></tr>
  <tr><td><span class="badge badge-blue">Payment</span></td><td>Payment details (Bank or UPI) — one column</td><td>${reKycPaymentWording(getGifsySettings().salesApp?.upiEnabled === true).guide} A changed bank account needs a new cancelled cheque.</td></tr>
  <tr><td><span class="badge badge-amber">Document</span></td><td>GST Certificate, Owner Photo, Address Proof, Store Board Photo, Self Declaration</td><td>Re-uploads the file or retakes the photo via the KYC form camera</td></tr>
</table>

<h3>Payment details (Bank or UPI)</h3>
<ul>
  <li><code>Yes</code> in <strong>Payment details (Bank or UPI)</strong> opens the outlet's whole payment section. ${reKycPaymentWording(getGifsySettings().salesApp?.upiEnabled === true).guide}</li>
  <li>If they enter a <strong>different bank account</strong>, they must upload a <strong>new cancelled cheque</strong> for it. No cheque is needed for UPI. The cheque can't be requested on its own — use this column.</li>
  <li>An outlet with <strong>no bank account or UPI ID on file</strong> always gets its payment details opened on any re-KYC — even if this column is blank — and the KYC can't be submitted until payment details are added. Any payout on file counts, including one that is <strong>not yet verified</strong> (captured at redemption or waiting for re-capture) — payment then stays locked unless this column is <code>Yes</code>.</li>
  <li>Files made from the older template (separate Bank Name / Account Holder Name / Account Number / IFSC Code / UPI ID / Cancelled Cheque columns) are still accepted — <code>Yes</code> in any of them works the same way, and the upload shows a notice asking you to download the new template.</li>
  <li>Only the exact word <code>Yes</code> flags a field. Any other value (Y, TRUE, 1…) is ignored and listed as a warning on that row.</li>
</ul>

<div class="warn">⚠ <strong>Documents cannot be submitted via Excel.</strong> Flagging a document column as "Yes" means the ISR/SO must re-upload or re-photograph that document via the KYC form when they visit the outlet.</div>

<h3>Rules</h3>
<ul>
  <li>At least one column must be <code>Yes</code> — a row with no flags is rejected</li>
  <li>The outlet must exist in the system</li>
  <li>The outlet stays active (login not affected) while re-KYC is in progress</li>
  <li>Do not enter <code>No</code> explicitly — just leave the column blank</li>
</ul>

<hr/>

<h2>4. Edge Cases and Special Situations</h2>

<h3>ISR resigned — what happens to their outlets?</h3>
<ol>
  <li>Mark the ISR as resigned via Employee Hierarchy (PLACEHOLDER status or removed)</li>
  <li>Use Re-tagging Upload to assign their outlets to the replacement ISR</li>
  <li>Any pending KYC approvals will escalate automatically to the next manager in the chain</li>
</ol>

<h3>Outlet needs both re-tagging AND re-KYC</h3>
<ol>
  <li>Do the Re-tagging upload first (change the ISR)</li>
  <li>Then do the Re-KYC flag upload</li>
  <li>The new ISR will see the Re-KYC Required badge and handle it</li>
</ol>

<h3>Mid-month outlet activation for targets</h3>
<p>When an outlet is activated mid-month (KYC approved after the month has started), the admin can optionally include this outlet's ID in the target Excel upload for that month. Go to <strong>Admin → Targets</strong>, download the template for the relevant config, add the outlet's row with target values, and re-upload.</p>

<h3>New outlet not appearing in ISR's KYC dropdown</h3>
<ul>
  <li>Confirm the upload validation passed with no errors</li>
  <li>Check that the ${leafHeader} in the upload matches the ISR who is logged in</li>
  <li>Verify the outlet's kycStatus is <code>PENDING</code> (not already started)</li>
</ul>

</div>
</body>
</html>`;
}

// ─── Bulk-upload error reports (full file + per-row errors) ───────────────────
//
// Reproduce the UPLOADED file (every original column + all rows) and append an
// annotation column carrying each row's validation errors, so an admin can see
// exactly which field on which row failed and re-upload after fixing. Rows are
// joined to the parsed input by rowNum; the leading "Row" column is the original
// spreadsheet row number (locator). Clean rows get an empty annotation cell.

export interface UploadErrorReport {
  /** Column headers in order (includes leading 'Row' + the template headers). */
  columns: string[];
  /** One record per validated row, keyed by `columns`, plus `__errors: string[]`. */
  rows: Record<string, unknown>[];
  /** Annotation column header ('Remarks' or, for Re-KYC, 'Validation Errors'). */
  errorHeader: string;
}

/** Outlet Master (Addition/Upsert) error report — full 15-column file + Remarks. */
export function buildOutletUploadErrorReport(
  result: OutletUploadValidationResult,
  parsed: OutletUploadRow[],
  /** Tenant slug — the leaf hierarchy column echoes the tenant's header ("ISR Code"/"XSR ID") so the
   *  re-uploadable error report matches the template the admin downloaded. Default '' keeps "XSR ID". */
  slug: string = '',
): UploadErrorReport {
  const leafHeader = leafIdHeaderForTenant(slug);
  const byRow = new Map(parsed.map(p => [p.rowNum, p]));
  const rows = result.rows.map(r => {
    const p = byRow.get(r.rowNum);
    return {
      'Row':              r.rowNum,
      'Outlet ID':        p?.outletId ?? r.outletId,
      'Outlet Name':      p?.outletName ?? '',
      'Program Name':     p?.programName ?? '',
      // Key must match the renamed 'Sub-Program' column header (the report maps columns → row keys).
      'Sub-Program':      p?.programCategory ?? '',
      'Outlet Type':      p?.outletType ?? '',
      'Beat':             p?.beat ?? '',
      'Distributor ID':   p?.distributorId ?? '',
      'Distributor Name': p?.distributorName ?? '',
      'Metro':            p?.metro ?? '',
      'City':             p?.city ?? '',
      'State':            p?.state ?? '',
      'Zone':             p?.zone ?? '',
      [leafHeader]:       p?.xsrId ?? '',
      'Payout Method':    p?.payoutMethod ?? '',
      'Parent ID':        p?.parentId ?? '',
      __errors:           r.errors,
    } as Record<string, unknown>;
  });
  const columns = ['Row', ...OUTLET_UPLOAD_HEADERS.map(h => (h === 'XSR ID' ? leafHeader : h))];
  return { columns, rows, errorHeader: 'Remarks' };
}

/** Re-KYC flag error report — full template-column file (REKYC_FLAG_HEADERS) + a distinct 'Validation Errors'
 *  column (the template already has an admin-authored 'Remarks' column, kept intact). */
export function buildReKYCErrorReport(
  result: ReKYCFlagValidationResult,
  parsed: ReKYCFlagRow[],
): UploadErrorReport {
  const byRow = new Map(parsed.map(p => [p.rowNum, p]));
  const rows = result.rows.map(r => {
    const p = byRow.get(r.rowNum);
    const pRec = p as unknown as Record<string, string> | undefined;
    const row: Record<string, unknown> = {
      'Row':       r.rowNum,
      'Outlet ID': p?.outletId ?? r.outletId,
    };
    for (const key of REKYC_FIELD_KEYS) {
      if (key === REKYC_PAYMENT_COLUMN) { row[key] = reKycPaymentCell(p); continue; }
      const prop = REKYC_KEY_TO_FLAG[key];
      row[key] = pRec?.[prop] ?? '';
    }
    row['Remarks'] = p?.remarks ?? '';
    // Warnings are written too (prefixed) so nothing changes silently — e.g. an old "Cancelled Cheque = Yes" row now
    // shows "Payment details (Bank or UPI) = Yes" plus the reason (audit #4), a non-"Yes" value that was ignored (#10).
    row.__errors = [...r.errors, ...(r.warnings ?? []).map((w) => `Warning: ${w}`)];
    return row;
  });
  return { columns: ['Row', ...REKYC_FLAG_HEADERS], rows, errorHeader: 'Validation Errors' };
}

/** Deactivate error report — Outlet ID column + Remarks (its template has one column).
 *  The param is widened to just `{ rows }` so the identical single-column error report
 *  can be reused by the Park / Un-park flows (their result types share the row shape). */
export function buildDeactivateErrorReport(
  result: { rows: OutletDeactivateRowResult[] },
): UploadErrorReport {
  const rows = result.rows.map(r => ({
    'Row':       r.rowNum,
    'Outlet ID': r.outletId,
    __errors:    r.errors,
  } as Record<string, unknown>));
  return { columns: ['Row', ...DEACTIVATE_HEADERS], rows, errorHeader: 'Remarks' };
}
